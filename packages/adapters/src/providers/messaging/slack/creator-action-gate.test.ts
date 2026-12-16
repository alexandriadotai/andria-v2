import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inferReadOnlyFromToolName } from "../../../integrations/read-only-tool-name.js";
import {
  buildDay0ConnectSummary,
  buildEvalCompiledSummary,
  buildEvalListSummary,
  buildOnboardingSwarmPrompt,
  buildSlackDay45Scorecard,
  buildSuperpowerMetaAdName,
  buildZernioPausedApprovalSummary,
  checkDraftComplianceWithMcp,
  compileSlackCorrectionToEval,
  DurableActionGateStore,
  evaluateCreatorDueDiligence,
  evaluateCreatorQuote,
  evaluatePayoutEvals,
  evaluateSlackDraftCompliance,
  HOLD_WINDOW_MS,
  issueCreatorLinkWithMcp,
  parseQuoteCommand,
  prepareMetaShipperLaunch,
} from "./creator-action-gate.js";
import {
  buildQuickChartUrl,
  buildSlackChartMessageBlocks,
  hasRichSlackFormatting,
} from "./slack-charts.js";

describe("M2 creator due-diligence gate", () => {
  it("blocks direct biomarker competitors, telehealth sponsors, and MLMs", () => {
    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_md",
        text: "Scientific Advisor at Hundred Health and KINSYN",
      }).verdict,
    ).toBe("block");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_glp1",
        text: "9 months on @freyameds and WeightWatchers",
      }).verdict,
    ).toBe("block");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_mlm",
        text: "Franchise partner Unicity natural GLP-1 tea + fiber",
      }).verdict,
    ).toBe("block");
  });

  it("flags own clinic or agency and passes clean creators", () => {
    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_clinic",
        text: "Cardiologist, Founder of Synthetic Heart Clinic",
      }).verdict,
    ).toBe("flag");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_clean",
        text: "Board-certified endocrinologist at Community Hospital",
      }).verdict,
    ).toBe("clean");
  });
});

describe("M2 durable Action Gate (10-min hold + Andria, stop freeze)", () => {
  it("persists carousel & decisions across restarts with 10-min cancellable hold and freeze/resume", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-gate-"));
    const stateFile = path.join(dir, "gate.json");
    const store1 = new DurableActionGateStore(stateFile);

    store1.saveCarousel({
      id: "c1",
      title: "Round 1 Vetted",
      index: 0,
      cards: [
        {
          handle: "@synthetic_1",
          summary: "Visual 9.5/10 · 34% · 109K · MD",
          url: "https://example.com/1",
        },
        {
          handle: "@synthetic_2",
          summary: "Visual 8.5/10 · 28% · 477K · MD",
          url: "https://example.com/2",
        },
      ],
    });

    const t0 = new Date("2026-12-12T00:00:00.000Z");
    const approved = store1.recordDecision({
      carouselId: "c1",
      cardIndex: 0,
      handle: "@synthetic_1",
      decision: "approved",
      decidedBy: "operator",
      now: t0,
    });
    expect(approved.blockedByFreeze).toBe(false);
    expect(approved.record.holdStatus).toBe("holding");
    expect(approved.record.holdEndsAt).toBe(new Date(t0.getTime() + HOLD_WINDOW_MS).toISOString());

    // Reload from disk to prove durability across restarts
    const store2 = new DurableActionGateStore(stateFile);
    expect(store2.getCarousel("c1")?.cards[0]?.decision).toBe("approved");

    // "Andria, stop" freezes every holding send and blocks new approvals
    const frozen = store2.freezeLane("operator", t0);
    expect(frozen.frozenCount).toBe(1);
    expect(store2.isFrozen()).toBe(true);

    const blocked = store2.recordDecision({
      carouselId: "c1",
      cardIndex: 1,
      handle: "@synthetic_2",
      decision: "approved",
      decidedBy: "operator",
      now: t0,
    });
    expect(blocked.blockedByFreeze).toBe(true);

    // "Andria, resume" restarts frozen holds and allows canceling inside the 10-min window
    const resumed = store2.resumeLane(t0);
    expect(resumed.resumedCount).toBe(1);
    expect(store2.isFrozen()).toBe(false);
    expect(store2.cancelHold("@synthetic_1")?.holdStatus).toBe("cancelled");

    // Scoreboard reflects cancelled hold and unfrozen lane
    const board = store2.getScoreboard();
    expect(board.frozen).toBe(false);
    expect(board.holding).toBe(0);
  });
});

describe("M3 Slack Auto-Compliance & M4 Paid/Scorecard", () => {
  it("auto-bounces non-compliant drafts and locks clean drafts with #ad", () => {
    const bounced = evaluateSlackDraftCompliance("@dr_test", "This protocol cures diabetes!");
    expect(bounced.outcome).toBe("bounce_to_creator");
    expect(bounced.issues.length).toBeGreaterThanOrEqual(2);

    const locked = evaluateSlackDraftCompliance("@dr_test", "How I review labs with patients. #ad");
    expect(locked.outcome).toBe("lock_for_review");
    expect(locked.issues).toHaveLength(0);
  });

  it("persists M4 Paid records and builds Day-45 Graduation Scorecard", () => {
    const tmp = path.join(os.tmpdir(), `andria-m4-${Date.now()}.json`);
    const store = new DurableActionGateStore(tmp);
    const paid = store.recordPaid("@dr_test", 2500, "DQ");
    expect(paid.amountUsd).toBe(2500);
    const reloaded = new DurableActionGateStore(tmp);
    const card = buildSlackDay45Scorecard(reloaded.getDecisions(), reloaded.getPaidRecords());
    expect(card).toContain("@dr_test");
    expect(card).toContain("Graduate");
    fs.rmSync(tmp, { force: true });
  });
});

describe("Slack inline charts", () => {
  it("converts [CHART:{...}] tags into native Slack image blocks with crisp QuickChart URLs", () => {
    const body = [
      "**Couple UGC leads at $512 CAC.**",
      '[CHART:{"type":"horizontalBar","title":"PostHog CAC by Archetype (180d)","labels":["Couple UGC","Athlete","Clinician/MD","Generic UGC"],"values":[512,665,738,1730],"unit":"$"}]',
      "Cut the generic UGC tail next.",
    ].join("\n");
    const blocks = buildSlackChartMessageBlocks(body) as Array<{
      type: string;
      image_url?: string;
    }>;
    expect(blocks.map((b) => b.type)).toEqual(["section", "image", "section"]);
    expect(blocks[1]?.image_url).toContain("https://quickchart.io/chart?");
    expect(buildQuickChartUrl({ title: "CAC", labels: ["A"], values: [100], unit: "$" })).toContain(
      "quickchart.io",
    );
  });

  it("wires creator link and draft compliance to Alexandria MCP when configured and falls back offline", async () => {
    const prevUrl = process.env.ALEXANDRIA_MCP_URL;
    const prevTok = process.env.ALEXANDRIA_MCP_TOKEN;
    try {
      delete process.env.ALEXANDRIA_MCP_URL;
      delete process.env.ALEXANDRIA_MCP_TOKEN;
      const localLink = await issueCreatorLinkWithMcp("@dr.maybakir");
      expect(localLink.source).toBe("local_fallback");
      expect(localLink.url).toContain("/creator/");

      process.env.ALEXANDRIA_MCP_URL = "https://example.alexandria.test/api/mcp/andria";
      process.env.ALEXANDRIA_MCP_TOKEN = "test-token";
      const mockFetch = (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { params?: { name?: string } };
        if (body.params?.name === "issue_creator_link") {
          return new Response(
            JSON.stringify({
              result: {
                structuredContent: { url: "https://portal.example.test/creator/mcp-tok-1" },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            result: {
              structuredContent: {
                outcome: "bounce_to_creator",
                issues: [{ message: "Remove unapproved claim" }],
              },
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const remoteLink = await issueCreatorLinkWithMcp("@dr.maybakir", mockFetch);
      expect(remoteLink).toEqual({
        handle: "@dr.maybakir",
        url: "https://portal.example.test/creator/mcp-tok-1",
        source: "alexandria_mcp",
      });

      const remoteCompliance = await checkDraftComplianceWithMcp(
        "@dr.maybakir",
        "test draft",
        mockFetch,
      );
      expect(remoteCompliance.source).toBe("alexandria_mcp");
      expect(remoteCompliance.outcome).toBe("bounce_to_creator");
      expect(remoteCompliance.slackSummary).toContain("Remove unapproved claim");
    } finally {
      if (prevUrl === undefined) delete process.env.ALEXANDRIA_MCP_URL;
      else process.env.ALEXANDRIA_MCP_URL = prevUrl;
      if (prevTok === undefined) delete process.env.ALEXANDRIA_MCP_TOKEN;
      else process.env.ALEXANDRIA_MCP_TOKEN = prevTok;
    }
  });

  it("builds parallel read-only Onboarding Agent Swarm directive for a brand", () => {
    const prompt = buildOnboardingSwarmPrompt("Superpower Health");
    expect(prompt).toContain("run_subagent");
    expect(prompt).toContain("gmail-creator-analyst");
    expect(prompt).toContain("drive-tracker-analyst");
    expect(prompt).toContain("posthog-cac-analyst");
    expect(prompt).toContain("Read-only only");
  });

  it("renders Day-0 read-only OAuth connect checklist for a brand", () => {
    const summary = buildDay0ConnectSummary("Superpower Health");
    expect(summary).toContain("brand-superpower-health");
    expect(summary).toContain("/app?integrations");
    expect(summary).toContain("/integrations/setup");
    expect(summary).toContain("encrypted vault");
  });
});

describe("Slack Correction -> Live Eval", () => {
  it("compiles blocked_term, required_term, and max_flat_fee rules and enforces them immediately", () => {
    const store = new DurableActionGateStore(
      path.join(fs.mkdtempSync(path.join(os.tmpdir(), "andria-eval-")), "gate.json"),
    );

    const blockRule = compileSlackCorrectionToEval(
      "never mention Whoop or Oura in creator drafts",
      "dq",
      store,
    );
    expect(blockRule.id).toBe("EVAL-001");
    expect(blockRule.kind).toBe("blocked_term");
    expect(blockRule.terms).toEqual(["Whoop", "Oura"]);
    expect(buildEvalCompiledSummary(blockRule)).toContain("EVAL-001");

    const bounced = evaluateSlackDraftCompliance(
      "@dr.maybakir",
      "Better than Whoop for sleep recovery. #ad",
      store,
    );
    expect(bounced.outcome).toBe("bounce_to_creator");
    expect(bounced.issues.some((i) => i.includes("[EVAL-001]") && i.includes("Whoop"))).toBe(true);

    const reqRule = compileSlackCorrectionToEval("always include #superpowerpartner", "dq", store);
    expect(reqRule.id).toBe("EVAL-002");
    expect(reqRule.kind).toBe("required_term");
    const missingReq = evaluateSlackDraftCompliance(
      "@dr.maybakir",
      "Here is my biomarker routine. #ad",
      store,
    );
    expect(missingReq.outcome).toBe("bounce_to_creator");
    expect(missingReq.issues.some((i) => i.includes("[EVAL-002]"))).toBe(true);

    compileSlackCorrectionToEval("never mention Ro or example.com", "dq", store);
    const clean = evaluateSlackDraftCompliance(
      "@dr.maybakir",
      "Here is my biomarker routine. #ad #superpowerpartner",
      store,
    );
    expect(clean.outcome).toBe("lock_for_review");

    const capRule = compileSlackCorrectionToEval(
      "never pay over $5,000 flat without a performance kicker",
      "dq",
      store,
    );
    expect(capRule.id).toBe("EVAL-004");
    expect(capRule.kind).toBe("max_flat_fee");
    expect(capRule.maxUsd).toBe(5000);

    const blockedPay = evaluatePayoutEvals(6500, store);
    expect(blockedPay.allowed).toBe(false);
    expect(blockedPay.violations[0]).toContain("[EVAL-004]");

    const allowedPay = evaluatePayoutEvals(4500, store);
    expect(allowedPay.allowed).toBe(true);

    const summary = buildEvalListSummary(store.listEvalRules());
    expect(summary).toContain("EVAL-001");
    expect(summary).toContain("triggered 1x");
    expect(summary).toContain("EVAL-004");

    expect(store.removeEvalRule("EVAL-001")?.active).toBe(false);
    expect(store.listEvalRules().map((r) => r.id)).toEqual(["EVAL-002", "EVAL-003", "EVAL-004"]);
  });
});

describe("Track B: Quote Counter, MetaShipper, and read-only tool inference", () => {
  it("calculates projected CAC, enforces live payout eval caps, and generates counter-offers", () => {
    const store = new DurableActionGateStore(
      path.join(fs.mkdtempSync(path.join(os.tmpdir(), "andria-quote-")), "gate.json"),
    );
    const counter = evaluateCreatorQuote(
      { handle: "@dr.maybakir", feeUsd: 6000, expectedViews: 50000 },
      store,
    );
    expect(counter.expectedConversions).toBe(15);
    expect(counter.projectedCacUsd).toBe(400);
    expect(counter.maxFlatFeeUsd).toBe(4500);
    expect(counter.verdict).toBe("counter");
    expect(counter.slackSummary).toContain("$4,500");

    const accept = evaluateCreatorQuote(
      { handle: "@dr.maybakir", feeUsd: 3000, expectedViews: 50000 },
      store,
    );
    expect(accept.verdict).toBe("accept");

    compileSlackCorrectionToEval("never pay over $5,000 flat", "dq", store);
    const capped = evaluateCreatorQuote(
      { handle: "@dr.maybakir", feeUsd: 6000, expectedViews: 120000 },
      store,
    );
    expect(capped.evalViolations.length).toBe(1);
    expect(capped.verdict).toBe("counter");
    expect(capped.slackSummary).toContain("$5,000");
  });

  it("formats Superpower Meta ad names and enforces frozen + live eval gates in MetaShipper", () => {
    const store = new DurableActionGateStore(
      path.join(fs.mkdtempSync(path.join(os.tmpdir(), "andria-ship-")), "gate.json"),
    );
    const name = buildSuperpowerMetaAdName({
      handle: "@dr.maybakir",
      theme: "GLP1 Clinician",
      hook: "Annual checkup checks 12",
      seq: 42,
      now: new Date("2026-12-13T00:00:00Z"),
    });
    expect(name).toBe(
      "261213_VID_SP-0042-B1H1-9x16_AG-DRMAYBAKIR_GLP1CLINICIAN_UGC_NA_ANNUALCHECKUPCHECKS12_[LP].mp4",
    );

    compileSlackCorrectionToEval("never mention Whoop", "dq", store);
    const blocked = prepareMetaShipperLaunch(
      { handle: "@dr.maybakir", theme: "Recovery", hook: "Better than Whoop", actor: "dq" },
      store,
    );
    expect(blocked.ok).toBe(false);

    const ok = prepareMetaShipperLaunch(
      { handle: "@dr.maybakir", theme: "GLP1", hook: "Annual checkup checks 12", actor: "dq" },
      store,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.record.id).toMatch(/^SHIP-[A-Z0-9]+-001$/);
  });

  it("infers read-only only for allowlisted first-party hosts and never for mutating or untrusted tools", () => {
    const zernio = "https://mcp.zernio.com/mcp";
    expect(inferReadOnlyFromToolName("ad_campaigns_get_ad_tree", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("accounts_list", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("analytics_query", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("ad_campaigns_pause", zernio)).toBe(false);
    expect(inferReadOnlyFromToolName("posts_create", zernio)).toBe(false);
    expect(inferReadOnlyFromToolName("email_send", zernio)).toBe(false);
    expect(
      inferReadOnlyFromToolName("googledrive__find_file", "https://connect.composio.dev/mcp"),
    ).toBe(true);
    expect(
      inferReadOnlyFromToolName(
        "googledrive__find_file",
        "https://app.composio.dev/tool_router/v3/trs_demo/mcp",
      ),
    ).toBe(true);
    expect(inferReadOnlyFromToolName("gmail_send_email", "https://connect.composio.dev/mcp")).toBe(
      false,
    );
    expect(
      inferReadOnlyFromToolName("posthog__mcp_exec", "https://mcp.posthog.com/mcp"),
    ).toBeUndefined();
    expect(
      inferReadOnlyFromToolName("ad_campaigns_get_ad_tree", "https://untrusted.example.com/mcp"),
    ).toBeUndefined();
    expect(inferReadOnlyFromToolName("ad_campaigns_get_ad_tree")).toBeUndefined();
  });

  it("parses decimal views (12.5k, 1.2m), zero views, and trailing rate-card URLs in quote commands", () => {
    const parsed = parseQuoteCommand(
      "Andria, quote @dr.maybakir $6000 12.5k 1.5% 2.0% <https://drive.google.com/rate-card>",
    );
    expect(parsed).toEqual({
      handle: "@dr.maybakir",
      feeUsd: 6000,
      expectedViews: 12500,
      ctr: 0.015,
      cvr: 0.02,
    });
    const parsedM = parseQuoteCommand("Andria, counter @creator $25,000 1.2m");
    expect(parsedM?.expectedViews).toBe(1200000);
    const parsedShorthand = parseQuoteCommand("Andria, quote @creator $6k 50k");
    expect(parsedShorthand?.feeUsd).toBe(6000);
    const parsedZero = parseQuoteCommand("Andria, quote @creator $5000 0");
    expect(parsedZero?.expectedViews).toBe(0);
    const zeroEval = evaluateCreatorQuote(parsedZero!);
    expect(zeroEval.verdict).toBe("pass");
    expect(zeroEval.maxFlatFeeUsd).toBe(0);
    const microAccept = evaluateCreatorQuote({ handle: "@micro", feeUsd: 75, expectedViews: 1000 });
    expect(microAccept.projectedCacUsd).toBe(250);
    expect(microAccept.verdict).toBe("accept");
    const tinyViews = evaluateCreatorQuote({ handle: "@creator", feeUsd: 200, expectedViews: 20 });
    expect(tinyViews.verdict).toBe("pass");
  });

  it("hands off PAUSED launch cleanly to workspace Zernio MCP without reading process.env secrets", () => {
    const msg = buildZernioPausedApprovalSummary({
      id: "SHIP-001",
      handle: "@dr.maybakir",
      adName: "test.mp4",
      theme: "GLP1",
      hook: "Hook",
      dailyBudgetUsd: 200,
      status: "queued",
      createdBy: "dq",
      createdAt: new Date().toISOString(),
    });
    expect(msg).toContain("Approved for PAUSED Zernio launch");
    expect(msg).toContain("encrypted Zernio MCP connection");
  });
});

describe("Visual Slack Block Kit renderer (tables, charts, dividers, caveats)", () => {
  it("converts Markdown pipe tables into native Slack table blocks with right-aligned numeric columns", () => {
    const md = [
      "**Couple/UGC is #1 at $512 PH CAC ($157K spend, Jun–Dec).**",
      '[CHART:{"type":"horizontalBar","title":"Superpower CAC by Angle","subtitle":"PostHog CAC · 180d","labels":["Couple UGC","Celebrity","Clinician"],"values":[512,752,784],"unit":"$"}]',
      "| Angle | Spend | Share | CAC |",
      "| --- | --- | --- | --- |",
      "| Couple/Lifestyle UGC | $157K | 6% | $512 |",
      "| Celebrity/Athlete | $1.11M | 43% | $752 |",
      "| Clinician/MD | $564K | 22% | $784 |",
      "Source caveat: Archetype-level CAC from 180d ontology.",
    ].join("\n");

    expect(hasRichSlackFormatting(md)).toBe(true);
    const blocks = buildSlackChartMessageBlocks(md) as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === "image")).toBe(true);
    const table = blocks.find((b) => b.type === "table") as {
      rows: unknown[][];
      column_settings: Array<{ align?: string; is_wrapped?: boolean }>;
    };
    expect(table).toBeDefined();
    expect(table.rows).toHaveLength(4);
    expect(table.column_settings[0]?.is_wrapped).toBe(true);
    expect(table.column_settings[1]?.align).toBe("right");
    expect(table.column_settings[3]?.align).toBe("right");
    expect(blocks.some((b) => b.type === "context")).toBe(true);
  });

  it("falls back cleanly to monospace code block for a second table in the same message", () => {
    const md = [
      "| A | B |",
      "| --- | --- |",
      "| X | 10 |",
      "",
      "| C | D |",
      "| --- | --- |",
      "| Y | 20 |",
    ].join("\n");
    const blocks = buildSlackChartMessageBlocks(md) as Array<Record<string, unknown>>;
    expect(blocks.filter((b) => b.type === "table")).toHaveLength(1);
    expect(blocks.some((b) => b.type === "section")).toBe(true);
  });

  it("preserves escaped pipes in campaign names and reports truncation on oversized tables or >50 blocks", () => {
    const escaped = [
      "| Campaign | Spend | CAC |",
      "| --- | --- | --- |",
      "| Prospecting \\| UGC | $12K | $210 |",
    ].join("\n");
    const blocks = buildSlackChartMessageBlocks(escaped) as Array<{
      type: string;
      rows?: Array<Array<{ text?: string }>>;
    }>;
    const table = blocks.find((b) => b.type === "table");
    expect(table?.rows?.[1]?.[0]?.text).toBe("Prospecting | UGC");
    expect(table?.rows?.[1]?.[2]?.text).toBe("$210");

    const hugeRows = [
      "| Row | Val |",
      "| --- | --- |",
      ...Array.from({ length: 105 }, (_, i) => `| R${i} | ${i} |`),
    ].join("\n");
    const hugeBlocks = buildSlackChartMessageBlocks(hugeRows) as Array<{
      type: string;
      rows?: Array<Array<{ text?: string }>>;
    }>;
    const hugeTable = hugeBlocks.find((b) => b.type === "table");
    expect(hugeTable?.rows?.at(-1)?.[0]?.text).toContain("+7 more rows omitted");

    const manySections = [
      ...Array.from({ length: 55 }, (_, i) => `## Section ${i}`),
      "Source caveat: Final attribution note.",
    ].join("\n");
    const capped = buildSlackChartMessageBlocks(manySections) as Array<{
      type: string;
      elements?: Array<{ text?: string }>;
    }>;
    expect(capped).toHaveLength(50);
    expect(capped[48]?.elements?.[0]?.text).toContain("omitted to fit Slack's 50-block limit");
    expect(capped[49]?.elements?.[0]?.text).toContain("Final attribution note");
  });
});
