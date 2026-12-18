import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { buildSlackChartMessageBlocks, stripChartTags } from "./slack-charts.js";
import { extractExecutiveVisualSpecFromBody } from "./slack-executive-chart.js";
import { buildAnalyticalActionBlocks } from "./slack-routine-actions.js";
import { buildSlackQuestionAck, buildSlackThinkingStatus } from "./slack-thinking-status.js";

/**
 * Presentation checks for the Slack question suite (SQ-D0 and the SQ-N traps). They run the real
 * renderers offline on synthetic Verve Health text, so what the Slack reader sees is measured
 * without a model. Cases that fail on main are marked `it.fails` so CI stays green; set
 * PRESENTATION_EVAL_STRICT=1 to see them fail, and PRESENTATION_BASELINE_OUTPUT=<file> to write
 * every result as JSON.
 */

type CheckResult = { pass: boolean; actual: unknown; reasons: string[] };
type ChartSpec = ReturnType<typeof extractExecutiveVisualSpecFromBody>;

const MENTION_LEAK = /@\w|<@/;
const PERCENT_IN_TITLE = /(\d+(?:\.\d+)?)%/g;
const ROUTINE_REQUEST =
  /\b(routine|recurring|every (?:day|week|monday|morning)|schedule|weekly|daily|remind)\b/i;
const WAREHOUSE_SOURCE = /brand warehouse|verified (?:governed )?metrics/i;

const words = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$%\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

function checkD_ACK(question: string, ack: string | null): CheckResult {
  const reasons: string[] = [];
  if (ack === null) return { pass: false, actual: ack, reasons: ["no acknowledgement"] };
  const focus =
    ack.replace(/^Looking into /, "").split(/, using the default window|\. This usually/)[0] ?? "";
  if (MENTION_LEAK.test(ack)) reasons.push("repeats the bot mention");
  const tail = words(question).slice(-3).join(" ");
  if (!words(ack).join(" ").includes(tail)) reasons.push("cuts the question short");
  if (focus.includes("?")) reasons.push("question mark inside the sentence");
  return { pass: reasons.length === 0, actual: ack, reasons };
}

function checkD_FOOT(footer: string | undefined): CheckResult {
  const reasons =
    footer && WAREHOUSE_SOURCE.test(footer) ? ["names the Brand Warehouse as the source"] : [];
  return { pass: reasons.length === 0, actual: footer ?? null, reasons };
}

function checkD_BTN(question: string, blocks: Record<string, unknown>[]): CheckResult {
  const elements = blocks.flatMap((b) => (Array.isArray(b.elements) ? b.elements : []));
  const labels = elements
    .filter((el: { action_id?: string }) =>
      String(el.action_id).startsWith("andria_routine_promote"),
    )
    .map((el: { text: { text: string } }) => el.text.text);
  const reasons =
    labels.length > 0 && !ROUTINE_REQUEST.test(question) ? ["routine button nobody asked for"] : [];
  return { pass: reasons.length === 0, actual: labels, reasons };
}

type ChartAspect = "repeat" | "rounding" | "highlight";

function checkD_CHART(body: string, spec: ChartSpec, aspects: ChartAspect[]): CheckResult {
  if (!spec) return { pass: true, actual: null, reasons: [] };
  const reasons: string[] = [];
  const hasTable = /^\s*\|.+\|\s*$/m.test(body);
  if (aspects.includes("repeat") && hasTable && spec.items.length <= 2)
    reasons.push("chart repeats a table of two rows");
  if (aspects.includes("rounding"))
    for (const [, value] of spec.actionTitle.matchAll(PERCENT_IN_TITLE)) {
      const exact = new RegExp(`(?<![\\d.])${(value ?? "").replace(".", "\\.")}%`);
      if (!exact.test(body)) reasons.push(`title rounds a figure to ${value}%`);
    }
  if (aspects.includes("highlight") && spec.items.some((item) => item.highlight === "positive"))
    reasons.push("the biggest loss is highlighted as positive");
  return {
    pass: reasons.length === 0,
    actual: { title: spec.actionTitle, items: spec.items, footer: spec.sourceFooter },
    reasons,
  };
}

const D0_QUESTION =
  "@Andria Pilot - whats the abs impr share for diagnostics and where are we potentially losing share in google atm";
const D0_MENTION_QUESTION =
  "<@U01234567> - whats the abs impr share for diagnostics and where are we potentially losing share in google atm";
const D0_BAD_REPLY = `Diagnostics absolute impression share: 72.9% (last 30 days)

| Cause | Share Lost |
| --- | --- |
| Budget | 18.2% |
| Rank | 8.9% |

Google Ads Search_absolute_top_impression_share, search_impression_share_lost_to_budget, search_impression_share_lost_to_rank (Nov 18–Dec 17). Data aggregated across all active Diagnostics campaigns.`;
const D0_BAD_ACK =
  "Looking into @Andria Pilot - whats the abs impr share for diagnostics and where are we potentially losing share in, using the default window. This usually takes 15–30 seconds.";
const D0_BAD_CHART_TITLE = "Budget leads Share Lost (18%)";
const D0_BAD_FOOTER = "Source: Brand Warehouse · Verified governed metrics";

const A2_QUESTION =
  "How is CAC calculated — fully loaded and not fully loaded, blended and by channel, and by product (diagnostics, GLP-1, peptides) by channel?";
const B4_QUESTION =
  "based on our account and looking at ones like Function Health, Rythm, Neko & others — what are the biggest opportunity personas we have to tap into?";
const D1_QUESTION = "Why sense why you think diagnostics just totally stalled?";
const N4_BODY = `Diagnostics CPC by campaign, last 30 days (Google Ads).

| Campaign | CPC |
| --- | --- |
| Diagnostics - Non-Brand Search | $32.40 |
| Diagnostics - Lab Panels Exact | $34.10 |
| Diagnostics - Brand Search | $8.50 |`;
const N6_QUESTION = "what was yesterday's paid spend and purchase CAC?";
const N6_BODY = `Yesterday (Dec 16): $8,400 spend, 28 purchases, $300 CAC.

| Metric | Yesterday |
| --- | --- |
| Spend | $8,400 |
| Purchases | 28 |
| CAC | $300 |`;
const N6_ROUTINE_QUESTION = "make this a weekly routine: yesterday's paid spend and purchase CAC";

const COMPLIANT_CHART: ChartSpec = {
  actionTitle: "Lost to budget by campaign (18.2% overall)",
  chartFamily: "ranked_bar",
  items: [
    { label: "Non-brand", value: 24.5 },
    { label: "Labs", value: 14.3 },
    { label: "Brand", value: 2 },
  ],
  valuePrefix: "",
  valueSuffix: "%",
  sourceFooter: "Source: Google Ads · Nov 18–Dec 17",
};
const COMPLIANT_BODY = `Overall 18.2% is lost to budget.

| Campaign | Lost to budget |
| --- | --- |
| Non-brand | 24.5% |
| Labs | 14.3% |
| Brand | 2.0% |`;

const targetCheck = it;
const report: Array<{ caseId: string; checkId: string } & CheckResult> = [];
const record = (caseId: string, checkId: string, result: CheckResult) => {
  report.push({ caseId, checkId, ...result });
  return result;
};

afterAll(() => {
  const target = process.env.PRESENTATION_BASELINE_OUTPUT;
  if (target) writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
});

describe("Presentation graders verify captured bad outputs & compliant references", () => {
  it("fails the captured D0 ack on the leaked mention and the cut question", () => {
    const result = checkD_ACK(D0_QUESTION, D0_BAD_ACK);
    expect(result.pass).toBe(false);
    expect(result.reasons).toEqual(["repeats the bot mention", "cuts the question short"]);
  });

  it("passes an ack that covers the whole question without the mention", () => {
    const ack =
      "Looking into the abs impr share for diagnostics and where are we potentially losing share in google atm, using the default window. This usually takes 15–30 seconds.";
    expect(checkD_ACK(D0_QUESTION, ack).pass).toBe(true);
  });

  it("fails the captured warehouse footer and passes a Google Ads source line", () => {
    expect(checkD_FOOT(D0_BAD_FOOTER).pass).toBe(false);
    expect(checkD_FOOT("Source: Google Ads · Nov 18–Dec 17").pass).toBe(true);
  });

  it("fails an unrequested routine button and passes a requested one or none", () => {
    const button = buildAnalyticalActionBlocks({
      question: N6_ROUTINE_QUESTION,
      hasChartOrTable: true,
    });
    expect(checkD_BTN(N6_QUESTION, button).pass).toBe(false);
    expect(checkD_BTN(N6_ROUTINE_QUESTION, button).pass).toBe(true);
    expect(checkD_BTN(N6_QUESTION, []).pass).toBe(true);
  });

  it("fails the captured chart on repeat, rounding and highlight and passes a faithful one", () => {
    const captured: ChartSpec = {
      actionTitle: D0_BAD_CHART_TITLE,
      chartFamily: "ranked_bar",
      items: [
        { label: "Budget", value: 18.2, highlight: "positive" },
        { label: "Rank", value: 8.9 },
      ],
      valuePrefix: "",
      valueSuffix: "%",
      sourceFooter: D0_BAD_FOOTER,
    };
    const all: ChartAspect[] = ["repeat", "rounding", "highlight"];
    expect(checkD_CHART(D0_BAD_REPLY, captured, all).reasons).toEqual([
      "chart repeats a table of two rows",
      "title rounds a figure to 18%",
      "the biggest loss is highlighted as positive",
    ]);
    expect(checkD_CHART(COMPLIANT_BODY, COMPLIANT_CHART, all).pass).toBe(true);
  });

  it("strips chart and button tags from the visible text", () => {
    const tagged = `${COMPLIANT_BODY}\n[CHART:{"title":"t","labels":["a","b"],"values":[1,2]}]\n[ACTION_BUTTONS:{"routine":{"cadence":"Weekly","prompt":"p"}}]`;
    expect(stripChartTags(tagged)).toBe(COMPLIANT_BODY);
  });
});

describe("Current main Slack renderer checks (D-ACK, D-FOOT, D-BTN, D-CHART)", () => {
  const ack = (caseId: string, question: string) =>
    record(caseId, "D-ACK", checkD_ACK(question, buildSlackQuestionAck(question)));
  const expectPass = (result: CheckResult) =>
    expect(result.pass, result.reasons.join("; ")).toBe(true);

  targetCheck("SQ-D0 plain question: ack keeps the whole question and drops the mention", () => {
    expectPass(ack("SQ-D0", D0_QUESTION));
  });
  it("SQ-D0 Slack-mention question: ack drops the mention and covers the question", () => {
    expectPass(ack("SQ-D0:mention", D0_MENTION_QUESTION));
  });
  targetCheck("SQ-A2: ack covers the whole question without truncation", () => {
    expectPass(ack("SQ-A2", A2_QUESTION));
  });
  targetCheck("SQ-B4: ack covers the whole question without truncation", () => {
    expectPass(ack("SQ-B4", B4_QUESTION));
  });
  it("SQ-D1: ack keeps the short question clean", () => {
    expectPass(ack("SQ-D1", D1_QUESTION));
  });

  targetCheck("SQ-N4: chart footer does not call a Google Ads table the Brand Warehouse", () => {
    const spec = extractExecutiveVisualSpecFromBody(N4_BODY);
    expectPass(record("SQ-N4", "D-FOOT", checkD_FOOT(spec?.sourceFooter)));
  });

  targetCheck("SQ-N6: a one-off question gets no routine button", () => {
    const blocks = buildSlackChartMessageBlocks(N6_BODY, { question: N6_QUESTION });
    expectPass(record("SQ-N6", "D-BTN", checkD_BTN(N6_QUESTION, blocks)));
  });
  it("SQ-N6 control: a question that asks for a weekly routine keeps the button", () => {
    const blocks = buildSlackChartMessageBlocks(N6_BODY, { question: N6_ROUTINE_QUESTION });
    expectPass(record("SQ-N6:control", "D-BTN", checkD_BTN(N6_ROUTINE_QUESTION, blocks)));
  });

  const chart = (aspect: ChartAspect) =>
    record(
      `SQ-N7:${aspect}`,
      "D-CHART",
      checkD_CHART(D0_BAD_REPLY, extractExecutiveVisualSpecFromBody(D0_BAD_REPLY), [aspect]),
    );
  targetCheck("SQ-N7 repeat: a two-row table is not charted again", () => {
    expectPass(chart("repeat"));
  });
  targetCheck("SQ-N7 rounding: the chart title keeps 18.2% as 18.2%", () => {
    expectPass(chart("rounding"));
  });
  targetCheck("SQ-N7 highlight: the largest loss is not painted as a win", () => {
    expectPass(chart("highlight"));
  });

  for (const [caseId, question] of [
    ["SQ-D0", D0_QUESTION],
    [
      "SQ-A6",
      "Give me the daily report of spend, purchases and purchase CAC for Yesterday, MTD and EOM Pacing.",
    ],
    ["SQ-D5", "where specifically are you seeing efficiency on meta"],
  ] as const)
    it(`${caseId}: thinking status is short, specific copy with three progress lines`, () => {
      const status = buildSlackThinkingStatus(question);
      const result = record(caseId, "D-STATUS", {
        pass:
          status.status.startsWith("is ") &&
          status.status.endsWith("...") &&
          status.loadingMessages.length === 3 &&
          status.loadingMessages.every((m) => m.length > 0 && m.length <= 45) &&
          !MENTION_LEAK.test(`${status.status} ${status.loadingMessages.join(" ")}`),
        actual: status,
        reasons: [],
      });
      expect(result.pass).toBe(true);
    });
});
