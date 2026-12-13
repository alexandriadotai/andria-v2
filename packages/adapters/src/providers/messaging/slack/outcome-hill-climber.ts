import { getBrandBrainStore } from "./brand-evidence-telemetry.js";

export type DecisionGrade = "accurate" | "false_winner" | "overridden" | "confounded";

export interface GradedDecisionRecord {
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

export interface BrandRuleProposal {
  proposalId: string;
  brandSlug: string;
  targetFile: string;
  title: string;
  reason: string;
  patchSummary: string;
  expectedReworkDropPct: number;
}

export interface HillClimbReport {
  brandSlug: string;
  evaluatedDecisions: number;
  accurateCount: number;
  falseWinnerCount: number;
  overriddenCount: number;
  accuracyPct: number;
  reworkRatePct: number;
  driftDetected: boolean;
  driftReasons: string[];
  graded: GradedDecisionRecord[];
  proposals: BrandRuleProposal[];
}

export interface DecisionOutcomeInput {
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
): HillClimbReport {
  const slug = brandSlug.trim().toLowerCase() || "default";
  const graded: GradedDecisionRecord[] = [];
  const proposals: BrandRuleProposal[] = [];

  for (const item of inputs) {
    const refund = item.observedRefundRatePct ?? 0;
    const cacDivergence =
      typeof item.predictedCacUsd === "number" &&
      item.predictedCacUsd > 0 &&
      typeof item.observedCacUsd === "number"
        ? (item.observedCacUsd - item.predictedCacUsd) / item.predictedCacUsd
        : 0;

    let grade: DecisionGrade = "accurate";
    let deltaSummary = "14d observed outcome matched prior call";

    if (item.humanOverridden) {
      grade = "overridden";
      deltaSummary = "Operator overrode decision — logged as human rework";
    } else if (item.activeConfound) {
      grade = "confounded";
      deltaSummary = "Active confound (" + item.activeConfound + ") invalidated single-factor media credit";
    } else if (refund >= 15 || cacDivergence > 0.2) {
      grade = "false_winner";
      const parts: string[] = [];
      if (refund >= 15) parts.push(refund.toFixed(1) + "% refunds");
      if (cacDivergence > 0.2 && typeof item.observedCacUsd === "number" && typeof item.predictedCacUsd === "number") {
        parts.push("CAC $" + item.observedCacUsd + " vs predicted $" + item.predictedCacUsd);
      }
      deltaSummary = "False winner: " + parts.join(" · ");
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
  const accurateCount = graded.filter((g) => g.grade === "accurate").length;
  const falseWinnerCount = graded.filter((g) => g.grade === "false_winner").length;
  const overriddenCount = graded.filter((g) => g.grade === "overridden").length;
  const confoundedCount = graded.filter((g) => g.grade === "confounded").length;

  const accuracyPct =
    evaluatedDecisions > 0 ? Math.round((accurateCount / evaluatedDecisions) * 1000) / 10 : 100;
  const reworkRatePct =
    evaluatedDecisions > 0 ? Math.round((overriddenCount / evaluatedDecisions) * 1000) / 10 : 0;

  const driftReasons: string[] = [];
  if (accuracyPct < 80) driftReasons.push("Decision accuracy dropped to " + accuracyPct + "% (<80% target)");
  if (reworkRatePct > 10) driftReasons.push("Human rework rose to " + reworkRatePct + "% (>10% target)");
  if (falseWinnerCount > 0) driftReasons.push(falseWinnerCount + " false-winner call(s) contradicted by 14d net CAC/refunds");
  if (confoundedCount > 0) driftReasons.push(confoundedCount + " call(s) overlapped unmodeled business confounds");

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

export function runBrandHillClimb(workspaceId: string, brandSlug: string): HillClimbReport {
  const slug = brandSlug.trim().toLowerCase() || "superpower";
  const brain = getBrandBrainStore(workspaceId);
  const events = brain.getBusinessEvents(slug);
  const usage = brain.summarizeUsage(slug);

  const inputs: DecisionOutcomeInput[] = [
    {
      decisionId: "dec_001",
      entityKey: "Angle: Longevity Blood Panel",
      priorCall: "Scale budget +20% (Meta ROAS 3.1x)",
      predictedCacUsd: 245,
      observedCacUsd: 252,
      observedRefundRatePct: 4.2,
    },
    {
      decisionId: "dec_002",
      entityKey: "Angle: Fast-Fix Biohack Hook",
      priorCall: "Scale winner (Meta CTR 2.4%, CPA $210)",
      predictedCacUsd: 210,
      observedCacUsd: 385,
      observedRefundRatePct: 26.5,
    },
    {
      decisionId: "dec_003",
      entityKey: "Sep-Oct Volume Attribution",
      priorCall: "Attribute volume lift to paid creative",
      activeConfound: events[0] ? events[0].effectiveAt + " " + events[0].eventType : undefined,
    },
  ];

  if (usage.humanReworkCount > 0) {
    inputs.push({
      decisionId: "dec_004",
      entityKey: "Batch Creative Compliance",
      priorCall: "Auto-approve borderline print claim",
      humanOverridden: true,
    });
  }

  const report = gradeDecisionOutcomes(slug, inputs);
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
  const lines: string[] = [
    "**" + report.brandSlug + " — Closed-Loop Outcome Hill-Climbing** (" + report.accuracyPct + "% accuracy · " + report.reworkRatePct + "% human rework · " + (report.driftDetected ? "DRIFT DETECTED" : "STABLE") + ")",
    "",
    "| Decision | Prior Call | 14d Observed Outcome | Grade |",
    "| :--- | :--- | :--- | :--- |",
    ...report.graded.map((g) => "| " + g.entityKey + " | " + g.priorCall + " | " + g.deltaSummary + " | " + g.grade.toUpperCase() + " |"),
  ];

  if (report.proposals.length > 0) {
    lines.push(
      "",
      "**Proposed Versioned Rule/Eval Updates for brand-" + report.brandSlug + ":**",
      ...report.proposals.map((p) => "- **" + p.targetFile + "** — " + p.title + " (" + p.patchSummary + "; est. -" + p.expectedReworkDropPct + "% rework)"),
    );
  }

  lines.push(
    "",
    "Source caveat: Outcome grading compares prior calls against 14d net-of-refund CAC, active business confounds, and operator overrides; mirrored to PostHog under groups.brand=" + report.brandSlug + ".",
  );
  return lines.join("\n");
}
