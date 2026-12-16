import {
  evaluateCreatorDueDiligence,
  evaluateDraftEvals,
  evaluatePayoutEvals,
  fmtHandle,
} from "./creator-compliance.js";
import type { DurableActionGateStore, ShippedAdRecord } from "./creator-gate-store.js";
import { andriaActionGate } from "./creator-gate-store.js";
export function buildDay0ConnectSummary(brandSlugRaw: string): string {
  const slug =
    brandSlugRaw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "brand";
  const origin = (
    process.env.WEB_ORIGIN ??
    process.env.API_URL ??
    "https://rakazo-production-87cf361e.up.railway.app"
  ).replace(/\/+$/, "");
  const integrationsUrl = origin + "/app?integrations";
  const mcpSetupUrl = origin + "/integrations/setup";
  return [
    "*Onboard `brand-" +
      slug +
      "` in Andria v2* (OAuth tokens stay in Andria's encrypted vault; rules & ontology version per brand):",
    "1. *Connect 3rd-party apps (Zernio for Meta Ads, Gmail, Google Drive, PostHog, Slack, Notion)* — <" +
      integrationsUrl +
      "|Open Andria Integrations>",
    "   *(Custom MCP server / API URL: <" + mcpSetupUrl + "|Add MCP Server>)*",
    "2. *Run the parallel Onboarding Agent Swarm* — reply `Andria, onboard brand " +
      slug +
      "` once connected to fan out read-only subagents across every connected source and enrich the brand ontology.",
  ].join("\n");
}

export function buildOnboardingSwarmPrompt(brandSlugRaw: string): string {
  const slug =
    brandSlugRaw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "brand";
  return [
    "Run the parallel Day-0 Onboarding Agent Swarm for brand `" +
      slug +
      "` across ALL currently connected read-only tools (Gmail, Google Drive, PostHog, Notion, Slack — skip any source not connected).",
    "STRICT SAFETY: Read-only only. Zero emails sent, zero files modified externally, zero ad/PostHog writes.",
    "EXECUTION — call `run_subagent` in parallel right now for each connected source:",
    "1. `gmail-creator-analyst`: Search connected Gmail (read-only) for creator outreach, rate quotes, agency fees/markups, Supermetrics/performance reports, and creative feedback threads. Return concrete rates, agency patterns, and recurring objections with thread dates.",
    "2. `drive-tracker-analyst`: Search connected Google Drive (read-only) for media trackers, creative performance / hit-rate trackers, creator rosters, UGC briefs, and recent creative exports. Return top/bottom performers, hit rates, naming conventions, and winning hook patterns with file names.",
    "3. `posthog-cac-analyst`: Query connected PostHog MCP (read-only) for live conversion funnels, attribution/UTM cohorts, and recent CAC or conversion-rate anomalies. Return exact numbers and date windows.",
    "4. `zernio-ads-analyst` (if Zernio MCP is connected): Query Zernio read-only (`accounts_*`, `ad_*`, `analytics_*`) for active Meta ad accounts, top/bottom spend campaigns, creative performance, and recent spend pacing. Never pause, edit, or launch ads.",
    "5. `docs-standards-analyst` (only if Notion or Slack docs are connected): Pull brand voice rules, prohibited claims, competitor blocklist, and visual standards.",
    "SYNTHESIS (after all subagents return):",
    "- Update/enrich the `" +
      slug +
      "` Creator Ontology Page in Andria with a timestamped 'Live Swarm Enrichment' section citing every source file/thread/query.",
    "- Reply in Slack with Viktor-style operator copy: 1-line headline verdict, bulleted 'What the swarm added to the ontology' (grouped by Gmail / Drive / PostHog with exact numbers), concrete next actions, and explicit source gaps.",
  ].join("\n");
}

export interface QuoteCounterInput {
  handle: string;
  feeUsd: number;
  expectedViews?: number;
  ctr?: number;
  cvr?: number;
  targetCacUsd?: number;
}

export interface QuoteCounterResult {
  handle: string;
  feeUsd: number;
  expectedViews: number;
  ctr: number;
  cvr: number;
  expectedClicks: number;
  expectedConversions: number;
  projectedCacUsd: number;
  targetCacUsd: number;
  maxFlatFeeUsd: number;
  verdict: "accept" | "counter" | "pass";
  evalViolations: string[];
  counterOfferText: string;
  slackSummary: string;
}

export function evaluateCreatorQuote(
  input: QuoteCounterInput,
  store: DurableActionGateStore = andriaActionGate,
): QuoteCounterResult {
  const handle = input.handle.startsWith("@") ? input.handle : "@" + input.handle;
  const hCode = fmtHandle(handle);
  const feeUsd = Math.max(1, Math.round(input.feeUsd));
  const expectedViews =
    input.expectedViews === undefined ? 50_000 : Math.max(0, Math.round(input.expectedViews));
  const ctr = input.ctr && input.ctr > 0 && input.ctr < 1 ? input.ctr : 0.015;
  const cvr = input.cvr && input.cvr > 0 && input.cvr < 1 ? input.cvr : 0.02;
  const targetCacUsd = input.targetCacUsd && input.targetCacUsd > 0 ? input.targetCacUsd : 300;

  const expectedClicks = Math.round(expectedViews * ctr);
  const exactConversions = expectedViews * ctr * cvr;
  const expectedConversions = Math.round(exactConversions);
  const exactProjectedCac =
    exactConversions <= 0 ? Number.POSITIVE_INFINITY : feeUsd / exactConversions;
  const projectedCacUsd =
    exactConversions <= 0 ? Number.POSITIVE_INFINITY : Math.round(exactProjectedCac);
  const maxFlatFeeUsd = Math.floor(exactConversions * targetCacUsd);

  const payoutEval = evaluatePayoutEvals(feeUsd, store);
  const evalViolations = payoutEval.violations;

  let verdict: "accept" | "counter" | "pass";
  if (evalViolations.length > 0 || exactProjectedCac > targetCacUsd * 2.5) {
    verdict = exactProjectedCac > targetCacUsd * 2.5 ? "pass" : "counter";
  } else if (exactProjectedCac <= targetCacUsd) {
    verdict = "accept";
  } else {
    verdict = "counter";
  }

  const activeCaps = store
    .listEvalRules()
    .filter((r) => r.kind === "max_flat_fee" && typeof r.maxUsd === "number")
    .map((r) => r.maxUsd!);
  const capFloor = activeCaps.length > 0 ? Math.min(...activeCaps) : Number.POSITIVE_INFINITY;
  const counterFee = Math.min(maxFlatFeeUsd, feeUsd, capFloor);
  const kickerPerConv = Math.round(targetCacUsd * 0.4);
  const counterOfferText =
    verdict === "accept"
      ? "Love the fit — we can lock $" +
        feeUsd.toLocaleString("en-US") +
        " flat for 90-day paid usage."
      : "We would love to work together. Based on our CAC model, we can do $" +
        counterFee.toLocaleString("en-US") +
        " flat + $" +
        kickerPerConv +
        " per member above " +
        Math.max(1, Math.ceil(exactConversions)) +
        " conversions (90-day paid usage).";

  const verdictLabel =
    verdict === "accept"
      ? "ACCEPT — beats $" + targetCacUsd + " target CAC"
      : verdict === "counter"
        ? "COUNTER at $" +
          counterFee.toLocaleString("en-US") +
          " flat + $" +
          kickerPerConv +
          "/sub kicker"
        : exactConversions <= 0
          ? "PASS — 0 projected conversions"
          : "PASS — " +
            (projectedCacUsd / targetCacUsd).toFixed(1) +
            "x above $" +
            targetCacUsd +
            " target CAC";

  const lines = [
    "*Quote check for " + hCode + ": " + verdictLabel + "*",
    "• Quoted: $" +
      feeUsd.toLocaleString("en-US") +
      " flat · Assumed " +
      expectedViews.toLocaleString("en-US") +
      " views (" +
      (ctr * 100).toFixed(1) +
      "% CTR × " +
      (cvr * 100).toFixed(1) +
      "% CVR = " +
      expectedConversions +
      " subs)",
    "• Projected CAC: *" +
      (Number.isFinite(projectedCacUsd)
        ? "$" + projectedCacUsd.toLocaleString("en-US")
        : "N/A (0 conversions)") +
      "* vs $" +
      targetCacUsd +
      " target · Max justified flat fee: *$" +
      maxFlatFeeUsd.toLocaleString("en-US") +
      "*",
    ...evalViolations.map((v) => "• " + v),
    "",
    "*Ready-to-send reply:*",
    ">" + counterOfferText,
  ];

  return {
    handle,
    feeUsd,
    expectedViews,
    ctr,
    cvr,
    expectedClicks,
    expectedConversions,
    projectedCacUsd,
    targetCacUsd,
    maxFlatFeeUsd,
    verdict,
    evalViolations,
    counterOfferText,
    slackSummary: lines.join("\n"),
  };
}

function slugToken(raw: string, maxLen: number): string {
  return (
    raw
      .replace(/^@+/, "")
      .replace(/[^A-Za-z0-9]+/g, "")
      .toUpperCase()
      .slice(0, maxLen) || "CREATOR"
  );
}

export function buildSuperpowerMetaAdName(input: {
  handle: string;
  theme: string;
  hook: string;
  seq?: number;
  now?: Date;
}): string {
  const now = input.now ?? new Date();
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const code = String(input.seq ?? 1).padStart(4, "0");
  const creator = slugToken(input.handle, 18);
  const theme = slugToken(input.theme, 16);
  const hook = slugToken(input.hook, 24);
  return (
    yy +
    mm +
    dd +
    "_VID_SP-" +
    code +
    "-B1H1-9x16_AG-" +
    creator +
    "_" +
    theme +
    "_UGC_NA_" +
    hook +
    "_[LP].mp4"
  );
}

export function prepareMetaShipperLaunch(
  input: {
    handle: string;
    theme: string;
    hook: string;
    dailyBudgetUsd?: number;
    actor: string;
  },
  store: DurableActionGateStore = andriaActionGate,
):
  | { ok: true; record: ShippedAdRecord; blocks: unknown[]; slackSummary: string }
  | { ok: false; slackSummary: string } {
  const handle = input.handle.startsWith("@") ? input.handle : "@" + input.handle;
  const hCode = fmtHandle(handle);

  if (store.isFrozen()) {
    return {
      ok: false,
      slackSummary:
        "*Blocked MetaShipper for " + hCode + "* — lane is paused. Say `Andria, resume` first.",
    };
  }

  const evalIssues = evaluateDraftEvals(input.theme + " " + input.hook, store);
  const dd = evaluateCreatorDueDiligence({ handle, text: input.theme + " " + input.hook });
  if (dd.verdict === "block") {
    evalIssues.push("Remove the " + dd.findings.map((f) => f.match).join(", ") + " mention.");
  }
  if (evalIssues.length > 0) {
    return {
      ok: false,
      slackSummary:
        "*Blocked MetaShipper for " +
        hCode +
        "* — failed live compliance gate:\n" +
        evalIssues.map((i) => "• " + i).join("\n"),
    };
  }

  const dailyBudgetUsd = Math.max(20, Math.round(input.dailyBudgetUsd ?? 200));
  const adName = buildSuperpowerMetaAdName({
    handle,
    theme: input.theme,
    hook: input.hook,
    seq: Object.keys(store.getDecisions()).length + 1,
  });
  const record = store.queueShippedAd({
    handle,
    adName,
    theme: input.theme,
    hook: input.hook,
    dailyBudgetUsd,
    createdBy: input.actor,
  });

  const slackSummary =
    "*MetaShipper queued (`" +
    record.id +
    "`)* for " +
    hCode +
    " — launches *PAUSED* via Zernio ($" +
    dailyBudgetUsd +
    "/day)\n" +
    "• Name: `" +
    adName +
    "`\n" +
    '• Hook: "' +
    input.hook +
    '"';

  const blocks = [
    {
      type: "section",
      text: { type: "mrkdwn", text: slackSummary },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Launch paused via Zernio" },
          style: "primary",
          action_id: "andria_ship_launch:" + record.id,
          value: record.id,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Cancel" },
          action_id: "andria_ship_cancel:" + record.id,
          value: record.id,
        },
      ],
    },
  ];

  return { ok: true, record, blocks, slackSummary };
}

export function parseQuoteCommand(rawText: string): QuoteCounterInput | null {
  const m = rawText
    .trim()
    .match(
      /^andria[,:\s]+(?:quote|counter)\s+(@?[A-Za-z0-9._-]+)\s+\$?([0-9,]+(?:\.[0-9]+)?)([km])?(?=[\s<]|$)(?:\s+([0-9,]+(?:\.[0-9]+)?)([km])?(?=[\s<]|$))?(?:\s+([0-9.]+)%?(?=[\s<]|$))?(?:\s+([0-9.]+)%?(?=[\s<]|$))?/i,
    );
  if (!m) return null;
  const handle = m[1]!;
  const feeUnit = (m[3] ?? "").toLowerCase();
  const feeMult = feeUnit === "m" ? 1_000_000 : feeUnit === "k" ? 1_000 : 1;
  const feeUsd = Math.round(Number(m[2]!.replace(/,/g, "")) * feeMult);
  if (!Number.isFinite(feeUsd) || feeUsd <= 0) return null;
  let expectedViews: number | undefined;
  if (m[4] !== undefined) {
    const base = Number(m[4].replace(/,/g, ""));
    const unit = (m[5] ?? "").toLowerCase();
    const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
    if (Number.isFinite(base) && base >= 0) expectedViews = Math.round(base * mult);
  }
  const ctr = m[6] ? Number(m[6]) / 100 : undefined;
  const cvr = m[7] ? Number(m[7]) / 100 : undefined;
  return { handle, feeUsd, expectedViews, ctr, cvr };
}

export function buildZernioPausedApprovalSummary(record: ShippedAdRecord): string {
  return (
    "*Approved for PAUSED Zernio launch (" +
    record.id +
    "):* `" +
    record.adName +
    "` ($" +
    record.dailyBudgetUsd +
    "/day · $0 spend until unpaused).\n" +
    "Next: reply `@Andria Pilot create paused Meta ad " +
    record.adName +
    " at $" +
    record.dailyBudgetUsd +
    "/day via Zernio` to execute through this workspace's encrypted Zernio MCP connection."
  );
}
