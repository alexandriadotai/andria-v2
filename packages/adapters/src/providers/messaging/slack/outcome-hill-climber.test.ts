import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatHillClimbSlackMarkdown,
  gradeDecisionOutcomes,
  runBrandHillClimb,
} from "./outcome-hill-climber.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

describe("P4 Closed-Loop Outcome Hill-Climbing", () => {
  it("detects false winners, confounds, and human overrides, excludes unobserved from accuracy, and proposes brand eval updates", () => {
    const report = gradeDecisionOutcomes("superpower", [
      {
        decisionId: "d1",
        entityKey: "Angle A",
        priorCall: "Scale",
        predictedCacUsd: 240,
        observedCacUsd: 245,
        observedRefundRatePct: 3,
      },
      {
        decisionId: "d2",
        entityKey: "Angle B",
        priorCall: "Scale",
        predictedCacUsd: 200,
        observedCacUsd: 390,
        observedRefundRatePct: 24,
      },
      {
        decisionId: "d3",
        entityKey: "Sep Lift",
        priorCall: "Credit creative",
        activeConfound: "2026-09-18 price_change",
      },
      { decisionId: "d4", entityKey: "Print Ad", priorCall: "Auto-approve", humanOverridden: true },
      { decisionId: "d5", entityKey: "Pending Ad", priorCall: "Hold" }, // unobserved!
    ]);

    expect(report.evaluatedDecisions).toBe(5);
    expect(report.observedDecisions).toBe(4);
    expect(report.accurateCount).toBe(1);
    expect(report.accuracyPct).toBe(25);
    expect(report.reworkRatePct).toBe(25);
    expect(report.driftDetected).toBe(true);
    expect(report.graded[4]?.grade).toBe("unobserved");
    expect(report.proposals.map((p) => p.targetFile)).toEqual([
      "evals/E4-false-winner-net-cac.json",
      "evals/E6-causal-confound.json",
      "policies/autonomy.json",
    ]);

    const md = formatHillClimbSlackMarkdown(report);
    const blocks = buildSlackChartMessageBlocks(md);
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });

  it("reports STABLE with zero fabricated drift for a brand with no recorded outcomes", () => {
    process.env.ANDRIA_BRAND_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p4-"));
    const report = runBrandHillClimb("ws_empty_" + Date.now(), "fresh-brand");
    expect(report.evaluatedDecisions).toBe(0);
    expect(report.driftDetected).toBe(false);
    expect(report.accuracyPct).toBeNull();
    expect(report.proposals).toHaveLength(0);
  });
});
