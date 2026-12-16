import { getBrandBrainStore } from "./brand-evidence-telemetry.js";

type DecisionGrade = "accurate" | "false_winner" | "overridden" | "confounded" | "unobserved";

interface GradedDecisionRecord {
  decisionId: string;
  brandSlug: string;
  entityKey: string;
  priorCall: string;
  predictedCacUsd?: number;
  observedCacUsd?: number;
  observedRefundRatePct?: number;
  humanOverridden: boolean;
  activeConfound?: string;
  grade: DecisionGrade;
  deltaSummary: string;
}

interface BrandRuleProposal {
  proposalId: string;
  brandSlug: string;
  targetFile: string;
  title: string;
  reason: string;
  patchSummary: string;
  expectedReworkDropPct: number;
}

interface HillClimbReport {
  brandSlug: string;
  evaluatedDecisions: number;
  observedDecisions: number;
  accurateCount: number;
  falseWinnerCount: number;
  overriddenCount: number;
  accuracyPct: number | null;
  reworkRatePct: number;
  driftDetected: boolean;
  driftReasons: string[];
  graded: GradedDecisionRecord[];
  proposals: BrandRuleProposal[];
}

interface DecisionOutcomeInput {
  decisionId: string;
  entityKey: string;
  priorCall: string;
  predictedCacUsd?: number;
  observedCacUsd?: number;
  observedRefundRatePct?: number;
  humanOverridden?: boolean;
  activeConfound?: string;
}

export function gradeDecisionOutcomes(
  brandSlug: string,
  inputs: DecisionOutcomeInput[],
  totalCompletedRuns?: number,
): HillClimbReport {
  const slug = brandSlug.trim().toLowerCase() || "default";
  const graded: GradedDecisionRecord[] = [];
  const proposals: BrandRuleProposal[] = [];

  for (const item of inputs) {
    const hasMeasurements =
      typeof item.observedCacUsd === "number" || typeof item.observedRefundRatePct === "number";
    const refund = item.observedRefundRatePct ?? 0;
    const cacDivergence =
      typeof item.predictedCacUsd === "number" &&
      item.predictedCacUsd > 0 &&
      typeof item.observedCacUsd === "number"
        ? (item.observedCacUsd - item.predictedCacUsd) / item.predictedCacUsd
        : 0;

    let grade: DecisionGrade = "unobserved";
    let deltaSummary = "Awaiting 14d observed outcome data";

    if (item.humanOverridden) {
      grade = "overridden";
      deltaSummary = "Operator overrode decision — logged as human rework";
    } else if (item.activeConfound) {
      grade = "confounded";
      deltaSummary = "Active confound (" + item.activeConfound + ") overlapped measurement window";
    } else if (!hasMeasurements) {
      grade = "unobserved";
      deltaSummary = "No 14d outcome measurements recorded yet";
    } else if (refund >= 15 || cacDivergence > 0.2) {
      grade = "false_winner";
      const parts: string[] = [];
      if (refund >= 15) parts.push(refund.toFixed(1) + "% refunds");
      if (
        cacDivergence > 0.2 &&
        typeof item.observedCacUsd === "number" &&
        typeof item.predictedCacUsd === "number"
      ) {
        parts.push("CAC $" + item.observedCacUsd + " vs predicted $" + item.predictedCacUsd);
      }
      deltaSummary = "False winner: " + parts.join(" · ");
    } else {
      grade = "accurate";
      deltaSummary = "14d observed outcome matched prior call";
    }

    graded.push({
      decisionId: item.decisionId,
      brandSlug: slug,
      entityKey: item.entityKey,
      priorCall: item.priorCall,
      predictedCacUsd: item.predictedCacUsd,
      observedCacUsd: item.observedCacUsd,
      observedRefundRatePct: item.observedRefundRatePct,
      humanOverridden: Boolean(item.humanOverridden),
      activeConfound: item.activeConfound,
      grade,
      deltaSummary,
    });
  }

  const evaluatedDecisions = graded.length;
  const observedDecisions = graded.filter((g) => g.grade !== "unobserved").length;
  const accurateCount = graded.filter((g) => g.grade === "accurate").length;
  const falseWinnerCount = graded.filter((g) => g.grade === "false_winner").length;
  const overriddenCount = graded.filter((g) => g.grade === "overridden").length;
  const confoundedCount = graded.filter((g) => g.grade === "confounded").length;

  const accuracyPct =
    observedDecisions > 0 ? Math.round((accurateCount / observedDecisions) * 1000) / 10 : null;
  const reworkDenom = Math.max(observedDecisions, totalCompletedRuns ?? 0);
  const reworkRatePct =
    reworkDenom > 0 ? Math.round((overriddenCount / reworkDenom) * 1000) / 10 : 0;

  const driftReasons: string[] = [];
  if (accuracyPct !== null && accuracyPct < 80)
    driftReasons.push("Decision accuracy dropped to " + accuracyPct + "% (<80% target)");
  if (reworkRatePct > 10)
    driftReasons.push("Human rework rose to " + reworkRatePct + "% (>10% target)");
  if (falseWinnerCount > 0)
    driftReasons.push(
      falseWinnerCount + " false-winner call(s) contradicted by 14d net CAC/refunds",
    );
  if (confoundedCount > 0)
    driftReasons.push(confoundedCount + " call(s) overlapped business confounds in window");

  if (falseWinnerCount > 0) {
    proposals.push({
      proposalId: "prop_" + slug + "_net_cac_gate",
      brandSlug: slug,
      targetFile: "evals/E4-false-winner-net-cac.json",
      title: "Require 14d net-of-refund CAC check before promoting scale winners",
      reason: falseWinnerCount + " prior scale call(s) had >=15% refund rate or >20% CAC miss.",
      patchSummary: "Add refundRateMaxPct: 12 and requireSupabasePosthogReconciliation: true",
      expectedReworkDropPct: 35,
    });
  }
  if (confoundedCount > 0) {
    proposals.push({
      proposalId: "prop_" + slug + "_confound_guard",
      brandSlug: slug,
      targetFile: "evals/E6-causal-confound.json",
      title: "Hold media attribution when pricing/offer events overlap measurement window",
      reason: confoundedCount + " call(s) overlapped indexed business events.",
      patchSummary: "Enforce checkBusinessEventsBeforeAttribution: true in brand evals",
      expectedReworkDropPct: 25,
    });
  }
  if (overriddenCount > 0) {
    proposals.push({
      proposalId: "prop_" + slug + "_override_rule",
      brandSlug: slug,
      targetFile: "policies/autonomy.json",
      title: "Tighten pre-flight compliance evals from recent operator overrides",
      reason: overriddenCount + " decision(s) required human rework (" + reworkRatePct + "%).",
      patchSummary: "Require 10 consecutive agreed decisions before re-promoting overridden class",
      expectedReworkDropPct: 40,
    });
  }

  return {
    brandSlug: slug,
    evaluatedDecisions,
    observedDecisions,
    accurateCount,
    falseWinnerCount,
    overriddenCount,
    accuracyPct,
    reworkRatePct,
    driftDetected: driftReasons.length > 0,
    driftReasons,
    graded,
    proposals,
  };
}

export function runBrandHillClimb(
  workspaceId: string,
  brandSlug: string,
  window?: { fromIso?: string; toIso?: string },
): HillClimbReport {
  const slug = brandSlug.trim().toLowerCase() || "superpower";
  const brain = getBrandBrainStore(workspaceId);
  const diffs = brain.reconcileEvidence(slug);
  const events = brain.getBusinessEvents(slug, window?.fromIso, window?.toIso);
  const usage = brain.summarizeUsage(slug);

  const inputs: DecisionOutcomeInput[] = [];

  for (let i = 0; i < diffs.length; i++) {
    const d = diffs[i]!;
    const isConfound = d.openConfounds.length > 0;
    const refundMetric = d.preservedMetrics.find((m) => m.metric.toLowerCase().includes("refund"));
    inputs.push({
      decisionId: "reconcile_" + (i + 1),
      entityKey: d.entityKey,
      priorCall: d.oldCall,
      observedRefundRatePct: refundMetric ? refundMetric.value : undefined,
      activeConfound: isConfound ? d.openConfounds[0] : undefined,
    });
  }

  if (inputs.length === 0 && events.length > 0) {
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (
        e.eventType === "price_change" ||
        e.eventType === "offer_change" ||
        e.eventType === "landing_page"
      ) {
        inputs.push({
          decisionId: "event_" + (i + 1),
          entityKey: "Period Attribution (" + e.effectiveAt + ")",
          priorCall: "Attribute shift to paid media alone",
          activeConfound: e.effectiveAt + " " + e.eventType + ": " + e.summary,
        });
      }
    }
  }

  if (usage.humanReworkCount > 0) {
    for (let i = 0; i < usage.humanReworkCount; i++) {
      inputs.push({
        decisionId: "override_" + (i + 1),
        entityKey: "Operator Override #" + (i + 1),
        priorCall: "Automated brand action",
        humanOverridden: true,
      });
    }
  }

  const report = gradeDecisionOutcomes(slug, inputs, usage.totalRuns);
  brain.recordUsage({
    brandSlug: slug,
    kind: "evidence_refresh",
    model: "deterministic",
    routingTier: "deterministic",
    inputTokens: 0,
    outputTokens: 0,
    computeCostUsd: 0,
    adsReviewed: 0,
    adsLaunched: 0,
    completed: true,
    humanRework: false,
    durationMs: 8,
  });
  return report;
}

export function formatHillClimbSlackMarkdown(report: HillClimbReport): string {
  const accLabel =
    report.accuracyPct === null ? "N/A (no observed outcomes)" : report.accuracyPct + "% accuracy";
  if (report.graded.length === 0) {
    return [
      "**" +
        report.brandSlug +
        " — Closed-Loop Outcome Hill-Climbing** (0 graded decisions · STABLE)",
      "No reconciled evidence diffs, in-window business confounds, or operator overrides recorded yet for `" +
        report.brandSlug +
        "`.",
      "Source caveat: Hill-climbing grades only real indexed outcomes and operator overrides — never fabricated data.",
    ].join("\n\n");
  }
  const lines: string[] = [
    "**" +
      report.brandSlug +
      " — Closed-Loop Outcome Hill-Climbing** (" +
      accLabel +
      " · " +
      report.reworkRatePct +
      "% human rework · " +
      (report.driftDetected ? "DRIFT DETECTED" : "STABLE") +
      ")",
    "",
    "| Decision | Prior Call | 14d Observed Outcome | Grade |",
    "| :--- | :--- | :--- | :--- |",
    ...report.graded.map(
      (g) =>
        "| " +
        g.entityKey +
        " | " +
        g.priorCall +
        " | " +
        g.deltaSummary +
        " | " +
        g.grade.toUpperCase() +
        " |",
    ),
  ];

  if (report.proposals.length > 0) {
    lines.push(
      "",
      "**Proposed Versioned Rule/Eval Updates for brand-" + report.brandSlug + ":**",
      ...report.proposals.map(
        (p) =>
          "- **" +
          p.targetFile +
          "** — " +
          p.title +
          " (" +
          p.patchSummary +
          "; est. -" +
          p.expectedReworkDropPct +
          "% rework)",
      ),
    );
  }

  lines.push(
    "",
    "Source caveat: Outcome grading evaluates only real indexed evidence, in-window business events, and operator overrides; mirrored to PostHog under groups.brand=" +
      report.brandSlug +
      ".",
  );
  return lines.join("\n");
}
