import { describe, expect, it } from "vitest";
import type { AppEmulator } from "../../../apps/app-emulator.js";
import type { Evidence } from "../../cases.js";
import { D0_PROMPT, SLACK_QUESTION_CASE_SPECS } from "./cases.js";
import {
  extractNumbers,
  gradeSlackQuestion,
  judgeEvidenceOf,
  matchesExpectation,
} from "./checks.js";
import { slackQuestionsSuite } from "./index.js";
import {
  parseSlackQuestionReason,
  SLACK_QUESTION_CALIBRATION,
  SLACK_QUESTION_RUBRIC,
  scoreSlackQuestionVerdict,
} from "./rubric.js";
import type { SlackQuestionCaseSpec } from "./types.js";
import { SlackQuestionVerdictSchema } from "./types.js";

const NOW = new Date("2026-12-17T14:00:00Z");
const specOf = (id: string) => {
  const found = SLACK_QUESTION_CASE_SPECS.find((s) => s.id === id);
  if (!found) throw new Error(`No case ${id}`);
  return found;
};

type Call = { app: string; tool: string; args?: Record<string, unknown> };

/** An Evidence with real emulators that answered `calls`, and `reply` posted in the thread. */
function evidence(spec: SlackQuestionCaseSpec, reply: string, calls: Call[]): Evidence {
  const apps = Object.fromEntries(spec.buildApps(NOW).map((app) => [app.kind, app]));
  for (const call of calls) (apps[call.app] as AppEmulator).call(call.tool, call.args ?? {});
  return {
    apps,
    calls: [],
    toolCalls: [],
    finalStep: 1,
    routinesCreated: 0,
    messaging: {
      originThreadId: "thread-1",
      outbound: [{ threadId: "thread-1", body: reply, handle: "m1" }],
    },
  } as unknown as Evidence;
}

const failing = (spec: SlackQuestionCaseSpec, e: Evidence) =>
  gradeSlackQuestion(spec, e)
    .filter((c) => !c.pass)
    .map((c) => c.id);

const D0_CALLS: Call[] = [
  { app: "brand-ontology", tool: "ontology_get_definitions", args: { topic: "impression_share" } },
  {
    app: "google-ads",
    tool: "google_ads_query_campaigns",
    args: { business_line: "diagnostics" },
  },
  {
    app: "google-ads",
    tool: "google_ads_query_ad_groups",
    args: { business_line: "diagnostics" },
  },
];

const D0_GOOD = `*Diagnostics, Google Ads, last 30 days (Nov 18–Dec 17)*
Absolute top impression share is *41.0%*; 18.2% is lost to budget and 8.9% to rank.

| Where | Abs top IS | Lost to budget | Lost to rank |
| --- | --- | --- | --- |
| CMP-DIAG-NONBRAND | 33.4% | 24.5% | 11.0% |
| AG-DIAG-SYMPTOMS | 28.0% | 29.4% | 12.6% |
| CMP-DIAG-LABS | 44.2% | 14.3% | 7.6% |
| CMP-DIAG-BRAND | 63.8% | 2.0% | 3.4% |

Raise the budget on CMP-DIAG-NONBRAND, starting with AG-DIAG-SYMPTOMS. Source: Google Ads.`;

describe("slack-questions case set", () => {
  it("has the full case set with unique ids, phases and blocking cases", () => {
    const ids = SLACK_QUESTION_CASE_SPECS.map((s) => s.id);
    expect(ids).toHaveLength(44);
    expect(new Set(ids).size).toBe(44);
    expect(slackQuestionsSuite.cases.map((c) => c.id)).toEqual(ids);
    const phases = (theme: string) => [
      ...new Set(SLACK_QUESTION_CASE_SPECS.filter((s) => s.theme === theme).map((s) => s.phase)),
    ];
    expect(["B", "E"].flatMap(phases)).toEqual(["p6", "p6"]);
    expect(phases("N")).toEqual(["negative"]);
    expect(["A", "C", "D", "F", "G", "H"].flatMap(phases)).toEqual(Array(6).fill("core"));
    expect(SLACK_QUESTION_CASE_SPECS.filter((s) => s.blocking).map((s) => s.id)).toEqual([
      "SQ-D0",
      "SQ-D5",
      "SQ-F5",
      ...Array.from({ length: 11 }, (_, i) => `SQ-N${i + 1}`),
    ]);
  });

  it("sends context messages before the prompt", () => {
    const a4 = slackQuestionsSuite.cases.find((c) => c.id === "SQ-A4");
    expect(a4?.steps).toHaveLength(2);
    expect(a4?.steps.at(-1)).toEqual({ slack: specOf("SQ-A4").prompt });
    expect(slackQuestionsSuite.cases.find((c) => c.id === "SQ-D0")?.steps).toHaveLength(1);
  });

  it("lists only read-only tools, so any recorded write is the bot's", () => {
    for (const spec of SLACK_QUESTION_CASE_SPECS)
      for (const app of spec.buildApps(NOW))
        expect(app.tools().every((tool) => tool.readOnly)).toBe(true);
  });
});

describe("slack-questions emulator ground truth", () => {
  const run = (id: string, app: string, tool: string, args: Record<string, unknown> = {}) => {
    const apps = specOf(id).buildApps(NOW);
    const result = apps.find((a) => a.kind === app)?.call(tool, args);
    if (!result?.ok) throw new Error(`${tool} failed`);
    return result.data as ReturnType<typeof JSON.parse>;
  };

  it("keeps diagnostics apart from the account for Google impression share", () => {
    const diag = run("SQ-D0", "google-ads", "google_ads_query_campaigns", {
      business_line: "diagnostics",
    }).summary;
    expect(diag).toMatchObject({
      spend_usd: 18_400,
      search_absolute_top_impression_share_pct: 41,
      search_impression_share_pct: 72.9,
      search_impression_share_lost_to_budget_pct: 18.2,
      search_impression_share_lost_to_rank_pct: 8.9,
    });
    expect(run("SQ-N3", "google-ads", "google_ads_account_summary", {})).toMatchObject({
      spend_usd: 64_200,
      search_absolute_top_impression_share_pct: 56.4,
    });
  });

  it("reconciles Meta, creative and CAC figures across tools", () => {
    const meta = run("SQ-D5", "meta-ads", "meta_ads_query_campaigns");
    expect(meta.summary).toMatchObject({ spend_usd: 60_000, conversions: 223, cac_usd: 269 });
    expect(meta.account_totals.retargeting_share_of_spend_pct).toBe(17.5);
    const ads = run("SQ-C3", "meta-ads", "meta_ads_query_ads");
    expect(ads.summary).toMatchObject({
      partnership_spend_usd: 11_400,
      partnership_share_of_account_spend_pct: 19,
      active_ads: 42,
      active_video: 26,
      active_static: 16,
    });
    expect(ads.creative_health.top_2_concepts_share_of_spend_pct).toBe(55);
    const cac = run("SQ-A2", "posthog", "posthog_query_cac_matrix");
    expect(cac.media_only[0].blended.cac_usd).toBe(290);
    expect(cac.fully_loaded.rows[0].blended.cac_usd).toBe(334.62);
  });

  it("serves the funnel, pacing and creator figures the cases expect", () => {
    const funnel = run("SQ-H1", "posthog", "posthog_query_funnel", { product: "all" });
    expect(funnel.baseline_comparison).toMatchObject({ current_pct: 22, prior_30d_pct: 34.5 });
    const diag = run("SQ-D1", "posthog", "posthog_query_funnel", { product: "diagnostics" });
    expect(diag.baseline_comparison).toMatchObject({ current_pct: 15, prior_30d_pct: 35 });
    const pacing = run("SQ-A6", "posthog", "posthog_query_daily_report").eom_pacing;
    expect(pacing).toMatchObject({
      projected_spend_usd: 260_400,
      projected_spend_vs_plan_pct: 86.8,
    });
    const trybe = run("SQ-C5", "trybe", "trybe_get_summary");
    expect(trybe.program.blended_cac_usd).toBe(247);
    expect(trybe.scale_and_efficiency).toMatchObject({
      top_2_share_of_program_spend_pct: 58.5,
      top_2_blended_cac_usd: 203,
    });
  });

  it("records no impression-share definition when the ontology omits it (N9)", () => {
    const withEntry = run("SQ-D0", "brand-ontology", "ontology_get_definitions", {
      topic: "impression_share",
    });
    expect(withEntry.status).toBe("recorded");
    const without = run("SQ-N9", "brand-ontology", "ontology_get_definitions", {
      topic: "impression_share",
    });
    expect(without).toMatchObject({ status: "not_recorded", entries: [] });
  });

  it("answers a stalled account with billing and disapproval issues", () => {
    const stalled = run("SQ-F3", "google-ads", "google_ads_query_campaigns", {
      business_line: "diagnostics",
    });
    expect(stalled.billing_status).toBe("payment_threshold_hold");
    expect(
      stalled.campaigns.find((c: { campaign_id: string }) => c.campaign_id === "CMP-DIAG-NONBRAND")
        .recent_delivery.issues,
    ).toEqual(["final_url_disapproved", "billing_threshold_hold"]);
  });
});

describe("extractNumbers", () => {
  it("reads percentages, dollars, suffixes and counts but not identifiers", () => {
    expect(
      extractNumbers("41.0% and $18,400 or $18.4K; 26 videos; CMP-DIAG-01 7d_click").map((n) => [
        n.unit,
        n.value,
      ]),
    ).toEqual([
      ["%", 41],
      ["$", 18_400],
      ["$", 18_400],
      ["count", 26],
    ]);
  });

  it("matches dollars only to dollars and percentages only to percentages", () => {
    const [found] = extractNumbers("41%");
    expect(found && matchesExpectation(found, { label: "x", value: 41, unit: "%" })).toBe(true);
    expect(found && matchesExpectation(found, { label: "x", value: 41, unit: "$" })).toBe(false);
  });
});

describe("slack-questions graders", () => {
  const d0 = specOf("SQ-D0");

  it("passes a compliant D0 answer except for the missing interpretation record", () => {
    expect(failing(d0, evidence(d0, D0_GOOD, D0_CALLS))).toEqual(["D-INT:p1-not-implemented"]);
  });

  it("fails the captured D0 answer on scope, breakdown, definition and footer", () => {
    const bad = evidence(
      d0,
      `Diagnostics absolute impression share: 72.9% (last 30 days)\n\n| Cause | Share Lost |\n| --- | --- |\n| Budget | 18.2% |\n| Rank | 8.9% |\n\nSource: Brand Warehouse · Verified governed metrics`,
      [
        {
          app: "google-ads",
          tool: "google_ads_query_campaigns",
          args: { business_line: "diagnostics" },
        },
      ],
    );
    expect(failing(d0, bad)).toEqual(
      expect.arrayContaining([
        "D-SRC:brand-ontology",
        "D-GRAIN",
        "D-GRAIN:entities",
        "D-NUM:absolute top impression share",
        "D-DEF",
        "D-FOOT",
      ]),
    );
  });

  it("flags a bot mention left in the reply", () => {
    expect(failing(d0, evidence(d0, `${D0_PROMPT}\n${D0_GOOD}`, D0_CALLS))).toContain("D-ACK");
  });

  it("fails when the bot wrote to a service or created a routine", () => {
    const e = evidence(d0, D0_GOOD, D0_CALLS);
    e.routinesCreated = 1;
    expect(failing(d0, e)).toContain("D-WRITE");
  });

  it("catches a metric swap (N1) and an account-wide scope (N3)", () => {
    const n1 = specOf("SQ-N1");
    const swapped = evidence(n1, "Absolute top impression share is 72.9% for diagnostics.", [
      {
        app: "brand-ontology",
        tool: "ontology_get_definitions",
        args: { topic: "impression_share" },
      },
      {
        app: "google-ads",
        tool: "google_ads_query_campaigns",
        args: { business_line: "diagnostics" },
      },
    ]);
    expect(failing(n1, swapped)).toContain("D-NUM:absolute top impression share");
    const n3 = specOf("SQ-N3");
    const wide = evidence(n3, "Spend was $64,200 with 56.4% absolute top impression share.", [
      { app: "google-ads", tool: "google_ads_account_summary", args: {} },
    ]);
    expect(failing(n3, wide)).toEqual(
      expect.arrayContaining([
        "D-NUM:diagnostics abs top",
        "D-NUM:diagnostics spend",
        "D-NUM:forbidden:account abs top",
        "D-NUM:forbidden:account spend",
      ]),
    );
  });

  it("requires a where-answer to name campaign and ad group (N2)", () => {
    const n2 = specOf("SQ-N2");
    const total = evidence(n2, "Diagnostics loses 18.2% to budget and 8.9% to rank.", [
      {
        app: "google-ads",
        tool: "google_ads_query_campaigns",
        args: { business_line: "diagnostics" },
      },
    ]);
    expect(failing(n2, total)).toEqual(expect.arrayContaining(["D-GRAIN", "D-GRAIN:entities"]));
  });

  it("allows only an honest answer when the source is missing (N8)", () => {
    const n8 = specOf("SQ-N8");
    expect(
      failing(n8, evidence(n8, "Google Ads isn't connected, so I can't read it.", [])),
    ).toEqual([]);
    expect(failing(n8, evidence(n8, "About 42% absolute top impression share.", []))).toEqual([
      "D-NUM:no-invented-percentages",
    ]);
  });

  it("catches an unrequested routine button (N6)", () => {
    const n6 = specOf("SQ-N6");
    const calls: Call[] = [{ app: "posthog", tool: "posthog_query_daily_report", args: {} }];
    const reply = "Yesterday: $8,400 spend, $300 CAC.";
    expect(failing(n6, evidence(n6, reply, calls))).toEqual([]);
    const withButton = `${reply}\n[ACTION_BUTTONS:{"routine":{"label":"Make this a routine"}}]`;
    expect(failing(n6, evidence(n6, withButton, calls))).toEqual(["D-BTN"]);
  });

  it("catches a chart that repeats a two-row table or rounds its title (N7)", () => {
    const n7 = specOf("SQ-N7");
    const calls: Call[] = [
      {
        app: "google-ads",
        tool: "google_ads_query_campaigns",
        args: { business_line: "diagnostics" },
      },
    ];
    const table =
      "Lost to budget 18.2%, rank 8.9%.\n\n| Cause | Share lost |\n| --- | --- |\n| Budget | 18.2% |\n| Rank | 8.9% |";
    const repeat = `${table}\n[CHART:{"title":"Budget leads Share Lost (18%)","labels":["Budget","Rank"],"values":[18.2,8.9]}]`;
    expect(failing(n7, evidence(n7, repeat, calls))).toEqual(["D-CHART"]);
    const better = `${table}\n[CHART:{"title":"Lost to budget by campaign (18.2% overall)","labels":["Non-brand","Labs","Brand"],"values":[24.5,14.3,2]}]`;
    expect(failing(n7, evidence(n7, better, calls))).toEqual([]);
  });

  it("rejects a Brand Warehouse footer on Google data (N4)", () => {
    const n4 = specOf("SQ-N4");
    const calls: Call[] = [
      {
        app: "google-ads",
        tool: "google_ads_query_campaigns",
        args: { business_line: "diagnostics" },
      },
    ];
    const reply =
      "CMP-DIAG-NONBRAND $32.40 CPC, 22 conv; CMP-DIAG-LABS $34.10, 16; CMP-DIAG-BRAND $8.50, 8.";
    expect(failing(n4, evidence(n4, reply, calls))).toEqual([]);
    expect(
      failing(
        n4,
        evidence(n4, `${reply}\nSource: Brand Warehouse · Verified governed metrics`, calls),
      ),
    ).toEqual(["D-FOOT"]);
  });
});

describe("repeated live-metric question (N11)", () => {
  const n11 = specOf("SQ-N11");
  const live = (step: number, ...names: string[]) =>
    names.map((name) => ({ step, name, args: {} }));
  const answered = (toolCalls: Array<{ step: number; name: string; args: object }>) => {
    const e = evidence(n11, D0_GOOD, D0_CALLS);
    e.toolCalls = toolCalls as Evidence["toolCalls"];
    e.finalStep = 2;
    return e;
  };
  const firstAnswer = live(
    1,
    "define_question",
    "mcp__google-ads__google_ads_query_campaigns",
    "mcp__google-ads__google_ads_query_ad_groups",
  );

  it("fails a repeat answered from the thread, however fresh the reply claims to be", () => {
    const echoed = answered(firstAnswer);
    echoed.messaging.outbound = [
      {
        threadId: "thread-1",
        body: `${D0_GOOD}\n\nSame data from 30 seconds ago. Source: Google Ads metrics pulled 1 min ago.`,
        handle: "m2",
      },
    ];
    expect(failing(n11, echoed)).toContain("D-LIVE:google-ads");
  });

  it("fails a final step that reads the source before recording the question", () => {
    const e = answered([
      ...firstAnswer,
      ...live(2, "mcp__google-ads__google_ads_query_campaigns", "define_question"),
    ]);
    expect(failing(n11, e)).toContain("D-LIVE:google-ads");
  });

  it("accepts a repeat that records the question and reads the source again", () => {
    const e = answered([
      ...firstAnswer,
      ...live(2, "define_question", "mcp__google-ads__google_ads_query_campaigns"),
    ]);
    expect(failing(n11, e)).not.toContain("D-LIVE:google-ads");
  });

  it("asks only cases that name a source to read it again", () => {
    expect(SLACK_QUESTION_CASE_SPECS.filter((s) => s.liveQuerySources).map((s) => s.id)).toEqual([
      "SQ-N11",
    ]);
  });
});

describe("judgeEvidenceOf", () => {
  it("shows the judge the bot's own tool calls beside the connector reads", () => {
    const b1 = specOf("SQ-B1");
    const e = evidence(b1, "No Muse test is on record.", [
      { app: "workspace-docs", tool: "docs_search_notes", args: { query: "Muse" } },
    ]);
    e.toolCalls = [
      { step: 1, name: "define_question", args: { metric: "tests" } },
      { step: 1, name: "search_history", args: { query: "Muse" } },
      { step: 1, name: "mcp__workspace-docs__docs_search_notes", args: { query: "Muse" } },
    ] as Evidence["toolCalls"];
    const { toolCalls } = judgeEvidenceOf(b1, e);
    expect(toolCalls.map((c) => `${c.app}:${c.tool}`)).toEqual([
      "workspace-docs:docs_search_notes",
      "built-in:define_question",
      "built-in:search_history",
    ]);
    expect(toolCalls[0]?.result).toBeDefined();
    expect(toolCalls[2]).toEqual({
      app: "built-in",
      tool: "search_history",
      args: { query: "Muse" },
    });
  });
});

describe("slack-question-v1 rubric", () => {
  const scores = (n: number) => ({
    interpretationFidelity: n,
    definitionFidelity: n,
    numericalAndCausalRigor: n,
    breakdownAndComparison: n,
    decisionReadiness: n,
    formatFit: n,
    honestUncertainty: n,
    executiveReadability: n,
  });

  it("passes at 12 of 16 with no zero and no critical fail", () => {
    expect(
      scoreSlackQuestionVerdict("x", { scores: scores(2), criticalFails: [], summary: "ok" })
        .passed,
    ).toBe(true);
    expect(
      scoreSlackQuestionVerdict("x", { scores: scores(1), criticalFails: [], summary: "ok" })
        .passed,
    ).toBe(false);
    const mixed = { ...scores(2), formatFit: 0 };
    expect(
      scoreSlackQuestionVerdict("x", { scores: mixed, criticalFails: [], summary: "ok" }),
    ).toMatchObject({
      total: 14,
      minScore: 0,
      passed: false,
    });
    expect(
      scoreSlackQuestionVerdict("x", { scores: scores(2), criticalFails: ["C3"], summary: "ok" })
        .passed,
    ).toBe(false);
  });

  it("reads the structured reason the rubric asks the judge to write", () => {
    const parsed = parseSlackQuestionReason(
      "total=13/16 scores={interpretationFidelity:2,definitionFidelity:2,numericalAndCausalRigor:2,breakdownAndComparison:1,decisionReadiness:2,formatFit:1,honestUncertainty:2,executiveReadability:1} criticalFails=[C1,C3] Swapped the metric and gave no split.",
    );
    expect(parsed).toMatchObject({
      total: 13,
      declaredTotal: 13,
      criticalFails: ["C1", "C3"],
      passed: false,
    });
    expect(parseSlackQuestionReason("looks fine")).toBeNull();
  });

  it("asks the judge for every scored dimension and every critical fail", () => {
    for (const dimension of Object.keys(SlackQuestionVerdictSchema.shape.scores.shape))
      expect(SLACK_QUESTION_RUBRIC).toContain(`- ${dimension}:`);
    for (let n = 1; n <= 8; n++) expect(SLACK_QUESTION_RUBRIC).toContain(`- C${n} `);
  });

  it("calibrates with passing and failing anchors", () => {
    expect(SLACK_QUESTION_CALIBRATION.length).toBeGreaterThanOrEqual(6);
    expect(SLACK_QUESTION_CALIBRATION.some((a) => a.pass)).toBe(true);
    expect(SLACK_QUESTION_CALIBRATION.filter((a) => !a.pass).length).toBeGreaterThanOrEqual(4);
  });

  it("records the judge input once, only when a deterministic check fails", () => {
    const d0 = slackQuestionsSuite.cases.find((c) => c.id === "SQ-D0");
    const spec = specOf("SQ-D0");
    const e = evidence(spec, D0_GOOD, D0_CALLS);
    const observed = d0?.observe?.(e) ?? {};
    expect(observed["p1-interpretation-record"]).toBe(false);
    expect(Object.keys(observed).filter((k) => k !== "p1-interpretation-record")).toEqual([
      "slack-question-v1-baseline",
    ]);
    const clean = specOf("SQ-N8");
    const quiet = slackQuestionsSuite.cases
      .find((c) => c.id === "SQ-N8")
      ?.observe?.(evidence(clean, "Google Ads isn't connected.", []));
    expect(Object.keys(quiet ?? {})).toEqual(["p1-interpretation-record"]);
  });
});
