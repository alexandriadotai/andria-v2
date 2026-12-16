import { beforeEach, describe, expect, it } from "vitest";
import type { VisualChartSpec } from "./visual-planner.js";
import { planVisual } from "./visual-planner.js";
import {
  clearThreadVisualsForTest,
  getLastThreadQuestion,
  getLastThreadVisual,
  recordThreadQuestion,
  recordThreadVisual,
  reviseThreadVisual,
} from "./visual-thread-state.js";

describe("planVisual — systems-level chart intent & data-shape compiler", () => {
  it("upgrades lazy horizontalBar on chronological time series to line", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "December pacing vs plan",
        labels: ["Dec 6", "Dec 7", "Dec 8", "Dec 9", "Dec 10"],
        values: [20000, 44000, 71000, 95000, 120000],
        unit: "$",
      },
      { question: "Are we on pace for our December spend target?" },
    );
    expect(res.chosenType).toBe("line");
    expect(res.upgraded).toBe(true);
    expect(res.inferredIntent).toBe("pacing");
  });

  it("infers trend intent for multi-day 'over last N days' performance questions and renders time-series line", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Superpower Angle Daily CAC (Dec 8-14)",
        labels: ["Dec 8", "Dec 9", "Dec 10", "Dec 11", "Dec 12", "Dec 13", "Dec 14"],
        datasets: [
          { label: "Catch it early", data: [215, 208, 199, 204, 210, 198, 206] },
          { label: "Physical comparison", data: [295, 310, 322, 318, 330, 324, 316] },
        ],
        unit: "$",
        targetValue: 300,
      },
      { question: "whats the top performing angle for superpower over last 7 days" },
    );
    expect(res.inferredIntent).toBe("trend");
    expect(res.chosenType).toBe("line");
    expect(res.upgraded).toBe(true);
  });

  it("upgrades lazy bar on time-indexed dual-scale metrics to dual-axis combo", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "bar",
        title: "Daily spend and CAC",
        labels: ["Dec 6", "Dec 7", "Dec 8", "Dec 9"],
        datasets: [
          { label: "Spend", data: [20500, 24000, 27500, 24400] },
          { label: "CAC", data: [250, 339, 404, 400] },
        ],
        unit: "$",
        secondaryUnit: "$",
      },
      { question: "How did daily spend and CAC move from Dec 6 through Dec 9?" },
    );
    expect(res.chosenType).toBe("combo");
    expect(res.upgraded).toBe(true);
    expect(res.spec.datasets?.[0]?.type).toBe("bar");
    expect(res.spec.datasets?.[1]?.type).toBe("line");
    expect(res.spec.datasets?.[1]?.yAxisID).toBe("y1");
  });

  it("upgrades lazy horizontalBar with embedded spend labels on scale-vs-cut tradeoff to scatter", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Retargeting beats prospecting by 2x on CAC",
        labels: [
          "Retargeting 30D · $11.9K (7%)",
          "Prospecting Scale · $12.4K (8%)",
          "Prospecting Test · $7.2K (5%)",
        ],
        values: [158, 366, 1029],
        unit: "$",
      },
      {
        question:
          "Which campaigns should we scale vs. cut based on spend and CAC over the last 7 days?",
      },
    );
    expect(res.chosenType).toBe("scatter");
    expect(res.upgraded).toBe(true);
    expect(res.spec.points).toEqual([
      { label: "Retargeting 30D", x: 11900, y: 158 },
      { label: "Prospecting Scale", x: 12400, y: 366 },
      { label: "Prospecting Test", x: 7200, y: 1029 },
    ]);
  });

  it("upgrades lazy bar with signed deltas to waterfall", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "bar",
        title: "Sep to Oct conversion bridge",
        labels: ["Sep Base", "Price Cut", "Creative", "Mix Shift", "Oct Total"],
        values: [1200, 420, -140, 80, 1560],
      },
      { question: "What changed from September to October?" },
    );
    expect(res.chosenType).toBe("waterfall");
    expect(res.upgraded).toBe(true);
  });

  it("upgrades lazy bar with monotonic funnel stages to funnel", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Checkout drop-off",
        labels: ["Landing Visit", "Quiz Start", "Checkout", "Paid Order"],
        values: [10000, 4200, 1400, 520],
      },
      { question: "Where are users dropping off in checkout?" },
    );
    expect(res.chosenType).toBe("funnel");
    expect(res.upgraded).toBe(true);
  });

  it("upgrades lazy bar on time-indexed mix to stackedBar", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "bar",
        title: "Spend mix over time",
        labels: ["W1", "W2", "W3", "W4"],
        datasets: [
          { label: "Prospecting", data: [18000, 21000, 19500, 22000] },
          { label: "Retargeting", data: [6000, 7500, 8000, 9000] },
        ],
        unit: "$",
      },
      { question: "How did our prospecting vs retargeting mix over time change?" },
    );
    expect(res.chosenType).toBe("stackedBar");
    expect(res.upgraded).toBe(true);
  });

  it("keeps horizontalBar for genuine single-metric ranked comparisons", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Top creative angles by conversions",
        labels: ["Catch it early", "Told it's normal", "Annual physical"],
        values: [64, 48, 37],
      },
      { question: "Which creative angle drove the most conversions?" },
    );
    expect(res.chosenType).toBe("horizontalBar");
    expect(res.upgraded).toBe(false);
  });

  it("always respects explicit user chart-type steering", () => {
    const res = planVisual<VisualChartSpec>(
      {
        type: "line",
        title: "Daily spend",
        labels: ["Dec 6", "Dec 7", "Dec 8"],
        values: [20000, 24000, 27000],
        unit: "$",
      },
      { question: "Make that a bar chart instead" },
    );
    expect(res.chosenType).toBe("horizontalBar");
    expect(res.upgraded).toBe(true);
  });

  it("handles numeric labels without throwing, preserves signed time-series as line, avoids empty scatter, and infers ROAS axis meta", () => {
    const numLabels = planVisual<VisualChartSpec>(
      {
        type: "bar",
        title: "Annual totals",
        labels: [2024, 2025, 2026] as unknown as string[],
        values: [100, 150, 210],
      },
      { question: "Annual totals" },
    );
    expect(numLabels.chosenType).toBe("horizontalBar");

    const signedTrend = planVisual<VisualChartSpec>(
      {
        type: "bar",
        title: "Daily net margin",
        labels: ["Dec 6", "Dec 7", "Dec 8", "Dec 9"],
        values: [120, -40, 25, 90],
        unit: "$",
      },
      { question: "How did daily net margin move?" },
    );
    expect(signedTrend.chosenType).toBe("line");

    const emptyScatter = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Top angles",
        labels: ["Angle A", "Angle B", "Angle C"],
        values: [10, 20, 30],
      },
      { question: "Switch that to a scatter plot" },
    );
    expect(emptyScatter.chosenType).toBe("horizontalBar");

    const roasScatter = planVisual<VisualChartSpec>(
      {
        type: "horizontalBar",
        title: "Campaign spend vs ROAS",
        labels: ["Alpha · $10K", "Beta · $15K", "Gamma · $8K"],
        values: [3.2, 2.1, 4.5],
      },
      { question: "Which campaigns should we scale vs cut on spend and ROAS?" },
    );
    expect(roasScatter.chosenType).toBe("scatter");
    expect(roasScatter.spec.yLabel).toBe("ROAS");
    expect(roasScatter.spec.unit).toBe("x");
  });
});

describe("visual-thread-state — Grok-style in-place revision without re-fetching", () => {
  beforeEach(() => clearThreadVisualsForTest());

  it("persists question + chart per thread and revises in place", () => {
    const threadId = "slack:D123:1700000000.000100";
    recordThreadQuestion(
      threadId,
      "Which campaigns should we scale vs cut based on spend and CAC?",
    );
    expect(getLastThreadQuestion(threadId)).toContain("scale vs cut");

    recordThreadVisual(threadId, {
      type: "horizontalBar",
      title: "Campaign CAC",
      labels: ["Retargeting · $12K", "Scale · $24K", "Test · $8K"],
      values: [160, 250, 520],
      unit: "$",
    });

    const revised = reviseThreadVisual(threadId, {
      type: "scatter",
      targetValue: 300,
      excludeLabels: ["Retargeting"],
    });
    expect(revised?.type).toBe("scatter");
    expect(revised?.targetValue).toBe(300);
    expect(revised?.labels).toEqual(["Scale", "Test"]);
    expect(getLastThreadVisual(threadId)?.type).toBe("scatter");
  });
});
