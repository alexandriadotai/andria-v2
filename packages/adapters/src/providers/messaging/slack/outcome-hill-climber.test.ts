import { describe, expect, it } from "vitest";
import { formatHillClimbSlackMarkdown, gradeDecisionOutcomes } from "./outcome-hill-climber.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

describe("P4 Closed-Loop Outcome Hill-Climbing", () => {
  it("detects false winners, confounds, and human overrides, and generates versioned brand-<slug> eval proposals", () => {
    const report = gradeDecisionOutcomes("superpower", [
      { decisionId: "d1", entityKey: "Angle A", priorCall: "Scale", predictedCacUsd: 240, observedCacUsd: 245, observedRefundRatePct: 3 },
      { decisionId: "d2", entityKey: "Angle B", priorCall: "Scale", predictedCacUsd: 200, observedCacUsd: 390, observedRefundRatePct: 24 },
      { decisionId: "d3", entityKey: "Sep Lift", priorCall: "Credit creative", activeConfound: "2026-09-18 price_change" },
      { decisionId: "d4", entityKey: "Print Ad", priorCall: "Auto-approve", humanOverridden: true },
    ]);

    expect(report.evaluatedDecisions).toBe(4);
    expect(report.accurateCount).toBe(1);
    expect(report.falseWinnerCount).toBe(1);
    expect(report.overriddenCount).toBe(1);
    expect(report.accuracyPct).toBe(25);
    expect(report.reworkRatePct).toBe(25);
    expect(report.driftDetected).toBe(true);
    expect(report.proposals.map((p) => p.targetFile)).toEqual([
      "evals/E4-false-winner-net-cac.json",
      "evals/E6-causal-confound.json",
      "policies/autonomy.json",
    ]);

    const md = formatHillClimbSlackMarkdown(report);
    const blocks = buildSlackChartMessageBlocks(md);
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });

  it("reports STABLE with zero proposals when all graded outcomes are accurate", () => {
    const report = gradeDecisionOutcomes("superpower", [
      { decisionId: "d1", entityKey: "Angle A", priorCall: "Scale", predictedCacUsd: 240, observedCacUsd: 235, observedRefundRatePct: 4 },
    ]);
    expect(report.driftDetected).toBe(false);
    expect(report.accuracyPct).toBe(100);
    expect(report.proposals).toHaveLength(0);
  });
});
