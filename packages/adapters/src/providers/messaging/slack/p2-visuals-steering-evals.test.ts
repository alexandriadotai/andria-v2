import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { messageSteersRun } from "../../../../../core/src/runs/run-state.js";

const promptFileText = fs.readFileSync(
  path.resolve("packages/core/src/messaging/messaging.prompt.ts"),
  "utf8",
);

import { classifyQueryDifficulty } from "./model-routing.js";
import {
  buildQuickChartUrl,
  computePacingSummary,
  validateVisualFidelity,
  buildSlackChartMessageBlocks,
} from "./slack-charts.js";

describe("P2 Evals: Steering (E1), Pacing (E2), Visual Fidelity (E3), Confound Honesty (E6) & Routing", () => {
  it("Eval E1: Slack in-thread follow-up steers active Slack run in same channel; separate channels stay independent", () => {
    expect(messageSteersRun("messaging", "messaging", "D0CRXEPMJP4", "D0CRXEPMJP4")).toBe(true);
    expect(messageSteersRun("messaging", "messaging", "C_OTHER", "D0CRXEPMJP4")).toBe(false);
    expect(messageSteersRun("webhook", "messaging", "D0CRXEPMJP4", "D0CRXEPMJP4")).toBe(false);
    expect(promptFileText).toContain("drop superseded sources from the final reply and chart");
  });

  it("Eval E2: Complete pacing computes exact 101.7% / 80.0% while keeping Meta conversions separate; partial refuses overall pace", () => {
    const complete = computePacingSummary({
      spendActualUsd: 61_000,
      spendPlanUsd: 60_000,
      posthogMembersActual: 240,
      posthogMembersPlan: 300,
      metaConversions: 185,
    });
    expect(complete.spendPacePct).toBe(101.7);
    expect(complete.membersPacePct).toBe(80.0);
    expect(complete.metaConversionsSeparate).toBe(185);
    expect(complete.overallPaceStatus).toBe("behind");
    expect(complete.verifiedSliceNote).toContain("Meta pixel conversions reported separately: 185");

    const partial = computePacingSummary({
      spendActualUsd: 61_000,
      missingAccounts: ["tiktok_print"],
    });
    expect(partial.overallPaceStatus).toBe("undetermined");
    expect(partial.missingInputs).toContain("spend_plan");
    expect(partial.missingInputs).toContain("missing_accounts:tiktok_print");
  });

  it("Eval E3 (Grok Visual Fidelity): fails missing partial-day marker, unlabeled stretch goal, or dropped gate; passes compliant chart", () => {
    const bad = validateVisualFidelity(
      {
        type: "bar",
        title: "Dec Pacing",
        labels: ["Dec 1-11", "Dec 12"],
        values: [560, 210],
        stretchGoalValue: 700,
        stretchGoalLabel: "Target",
      },
      {
        hasPartialDay: true,
        hasStretchGoal: true,
        requiredGates: ["Compliance", "Budget Cap", "Spend Floor", "Paused Launch"],
        renderedText: "Compliance and Budget Cap verified.",
      },
    );
    expect(bad.passed).toBe(false);
    expect(bad.violations.some((v) => v.includes("Partial day"))).toBe(true);
    expect(bad.violations.some((v) => v.includes("Stretch goal"))).toBe(true);
    expect(bad.violations.some((v) => v.includes("Spend Floor"))).toBe(true);
    expect(bad.violations.some((v) => v.includes("Paused Launch"))).toBe(true);

    const goodSpec = {
      type: "bar" as const,
      title: "Dec Pacing",
      subtitle: "Spend vs Plan",
      labels: ["Dec 1-11", "Dec 12"],
      values: [560, 210],
      targetValue: 500,
      targetLabel: "Plan target",
      stretchGoalValue: 700,
      stretchGoalLabel: "Stretch goal",
      partialDayIndex: 1,
      annotations: [
        { label: "Price drop $499→$199", dateOrIndex: "2026-09-18", kind: "price_change" as const },
      ],
    };
    const good = validateVisualFidelity(goodSpec, {
      hasPartialDay: true,
      hasStretchGoal: true,
      requiredGates: ["Compliance", "Budget Cap"],
      renderedText: "Compliance and Budget Cap enforced.",
    });
    expect(good.passed).toBe(true);

    const url = decodeURIComponent(buildQuickChartUrl(goodSpec));
    expect(url).toContain("Dec 12 (partial)");
    expect(url).toContain("#f59e0b");
    expect(url).toContain("Plan target");
    expect(url).toContain("Stretch goal");
    expect(url).toContain("2026-09-18: Price drop");
  });

  it("Eval E6 + Difficulty Routing: routes routine lookups fast and causal/confound questions frontier", () => {
    expect(classifyQueryDifficulty("What was yesterday's Meta spend?").tier).toBe("fast");
    expect(classifyQueryDifficulty("What drove the shift in volume in Sep and Oct?").tier).toBe(
      "frontier",
    );
    expect(promptFileText).toContain("INDEXED BUSINESS EVENTS & CONFOUNDS");
  });

  it("compiles question-driven combo, waterfall, funnel, scatter, and stackedBar charts cleanly", () => {
    const comboUrl = buildQuickChartUrl({
      type: "combo",
      title: "Spend vs CVR by Week",
      labels: ["W1", "W2", "W3"],
      datasets: [
        { label: "Spend", data: [18000, 22000, 24000], type: "bar" },
        { label: "CVR", data: [3.2, 4.1, 4.8], type: "line", yAxisID: "y1" },
      ],
      unit: "$",
      secondaryUnit: "%",
      targetValue: 4.5,
      targetLabel: "CVR Target",
    });
    const decodedCombo = decodeURIComponent(comboUrl);
    expect(decodedCombo).toContain("y1:");
    expect(decodedCombo).toContain('"label":"CVR Target"');
    expect(decodedCombo).toContain("c.dataset.yAxisID==='y1'");
    expect(decodedCombo).toContain('v+"%"');

    const wfUrl = buildQuickChartUrl({
      type: "waterfall",
      title: "Oct Volume Bridge",
      labels: ["Sep", "Price Hike", "ASC Scale", "Oct"],
      values: [200, -90, 35, 145],
    });
    expect(decodeURIComponent(wfUrl)).toContain("[110,200]");

    const funnelUrl = buildQuickChartUrl({
      type: "funnel",
      title: "PDP to Paid Funnel",
      labels: ["Visit", "Quiz", "Checkout", "Paid"],
      values: [10000, 4200, 1260, 252],
    });
    expect(decodeURIComponent(funnelUrl)).toContain("Quiz (42%)");
    expect(decodeURIComponent(funnelUrl)).toContain("Paid (20%)");

    const scatterSpec = {
      type: "scatter" as const,
      title: "Campaign Efficiency (Spend vs CAC)",
      labels: [],
      points: [
        { label: "ASC Scale", x: 23292, y: 250 },
        { label: "Creative Test", x: 23754, y: 424 },
      ],
      xLabel: "Spend",
      yLabel: "CAC",
      xUnit: "$",
      unit: "$",
      targetValue: 300,
    };
    expect(validateVisualFidelity(scatterSpec).passed).toBe(true);
    expect(decodeURIComponent(buildQuickChartUrl(scatterSpec))).toContain("type:'scatter'");

    const stackedUrl = buildQuickChartUrl({
      type: "stackedBar",
      title: "Prospecting vs Retargeting Mix",
      labels: ["W1", "W2"],
      datasets: [
        { label: "Prospecting", data: [15000, 19000] },
        { label: "Retargeting", data: [3000, 4000] },
      ],
      unit: "$",
    });
    expect(decodeURIComponent(stackedUrl)).toContain("stacked:true");
  });

  it("auto-upgrades lazy horizontalBar on scale-vs-cut spend+CAC question into a live scatter block", () => {
    const body = [
      "*Scale Retargeting, cut Prospecting Test*",
      '[CHART:{"type":"horizontalBar","title":"Retargeting beats prospecting by 2x on CAC","labels":["Retargeting 30D · $11.9K (7%)","Prospecting Scale · $12.4K (8%)","Prospecting Test · $7.2K (5%)"],"values":[158,366,1029],"unit":"$"}]',
    ].join("\n");
    const blocks = buildSlackChartMessageBlocks(body, {
      question: "Which campaigns should we scale vs. cut based on spend and CAC over the last 7 days?",
      threadId: "slack:D0TEST:1700000001.000100",
    }) as Array<{ type?: string; image_url?: string }>;
    const img = blocks.find((b) => b.type === "image");
    expect(img?.image_url).toBeTruthy();
    expect(img!.image_url!.length).toBeLessThanOrEqual(3000);
    const decoded = decodeURIComponent(img!.image_url!);
    expect(decoded).toContain("type:'scatter'");
    expect(decoded).toContain('"x":11900,"y":158');
  });

  it("compacts 13-campaign scatter under 3000 chars, drops 999999 sentinel outlier, and never leaks raw CHART tags", () => {
    const body = [
      "*Only 2 of 13 active campaigns beat $300 target*",
      '[CHART:{"type":"horizontalBar","title":"Retargeting at $158 CAC crushes prospecting","subtitle":"Meta pixel · Dec 6-12 · 13 campaigns","labels":["Retargeting 30D · $11.9K (7%)","Prosp ASC Scale · $23.3K (15%)","Prosp Holiday-Dec · $7.9K (5%)","Prosp Essentials · $5.2K (3%)","Prosp Attention IA · $12.4K (8%)","Prosp Video Test · $23.8K (15%)","Prosp Static Test · $10.5K (7%)","Prosp Trybe Winners · $12.2K (8%)","Prosp Partners · $2.9K (2%)","Prosp Trybe Test · $20.2K (13%)","Holiday Bundle · $14.8K (10%)","Prosp ASC Test · $7.2K (5%)","Ryan Whitelist · $1.4K (1%)"],"values":[158,248,316,349,366,417,455,489,578,612,642,1029,999999],"unit":"$"}]',
    ].join("\n");
    const blocks = buildSlackChartMessageBlocks(body, {
      question: "Which campaigns should we scale vs. cut based on spend and CAC from Dec 6 through Dec 12?",
    }) as Array<{ type?: string; image_url?: string; text?: { text?: string } }>;
    const img = blocks.find((b) => b.type === "image");
    expect(img?.image_url).toBeTruthy();
    expect(img!.image_url!.length).toBeLessThanOrEqual(3000);
    const decoded = decodeURIComponent(img!.image_url!);
    expect(decoded).toContain("type:'scatter'");
    expect(decoded).not.toContain("999999");
    expect(JSON.stringify(blocks)).not.toContain("[CHART:");
  });

  it("flattens multi-dataset scatter specs (Scale/Hold/Cut) instead of dropping datasets[1..N]", () => {
    const url = buildQuickChartUrl({
      type: "scatter",
      title: "Campaign scale vs cut map",
      labels: [],
      datasets: [
        { label: "Scale", color: "#059669", data: [{ label: "Retargeting", x: 17848, y: 165 }] },
        { label: "Hold", color: "#d97706", data: [{ label: "Holiday-Dec", x: 7900, y: 316 }] },
        { label: "Cut", color: "#dc2626", data: [{ label: "Video Test", x: 23800, y: 417 }] },
      ],
    });
    expect(url.length).toBeLessThanOrEqual(3000);
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain("Retargeting");
    expect(decoded).toContain("Holiday-Dec");
    expect(decoded).toContain("Video Test");
    expect(decoded).toContain("#059669");
    expect(decoded).toContain("#dc2626");
  });

  it("keeps low-spend Scale campaigns and strips multibyte labels / majority-999999 sentinels under 3000 chars", () => {
    const url = buildQuickChartUrl({
      type: "scatter",
      title: "Campaign scale vs cut map",
      targetValue: 300,
      labels: [],
      datasets: [
        {
          label: "Scale",
          color: "#059669",
          data: [
            { label: "🚀 Retargeting 中文测试名称非常长", x: 1800, y: 165 },
            { label: "🚀 ASC Scale 中文测试名称非常长", x: 4200, y: 257 },
          ],
        },
        {
          label: "Cut",
          color: "#dc2626",
          data: [
            { label: "🔥 ZeroConv-1 中文测试名称", x: 12000, y: 999999 },
            { label: "🔥 ZeroConv-2 中文测试名称", x: 11000, y: 999999 },
            { label: "🔥 ZeroConv-3 中文测试名称", x: 10000, y: 999999 },
            { label: "🔥 ZeroConv-4 中文测试名称", x: 9000, y: 999999 },
            { label: "🔥 Loser-1 中文测试名称非常长", x: 24000, y: 420 },
            { label: "🔥 Loser-2 中文测试名称非常长", x: 22000, y: 455 },
            { label: "🔥 Loser-3 中文测试名称非常长", x: 20000, y: 490 },
            { label: "🔥 Loser-4 中文测试名称非常长", x: 19000, y: 510 },
            { label: "🔥 Loser-5 中文测试名称非常长", x: 18000, y: 530 },
            { label: "🔥 Loser-6 中文测试名称非常长", x: 17000, y: 560 },
          ],
        },
      ],
    });
    expect(url.length).toBeLessThanOrEqual(3000);
    const decoded = decodeURIComponent(url);
    expect(decoded).not.toContain("999999");
    expect(decoded).toContain('"x":1800,"y":165');
    expect(decoded).toContain("#059669");
  });
});
