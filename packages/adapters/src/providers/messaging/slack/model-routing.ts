export type RoutingTier = "fast" | "frontier";

export interface ModelRoutingDecision {
  tier: RoutingTier;
  model: string;
  reason: string;
  estimatedSavingsPct: number;
}

const FRONTIER_SIGNAL_RE =
  /\b(why|drove|shift|confound|price\s*change|reconcil|conflict|attribution|discrepancy|borderline|compare.*across|multi-source|root\s*cause|anomaly|refund)\b/i;

export function classifyQueryDifficulty(prompt: string): ModelRoutingDecision {
  const cleaned = prompt.trim();
  if (!cleaned || cleaned.length > 260 || FRONTIER_SIGNAL_RE.test(cleaned)) {
    return {
      tier: "frontier",
      model: "claude-sonnet-4.6",
      reason: "Complex causal, multi-source, or reconciliation reasoning requires frontier model.",
      estimatedSavingsPct: 0,
    };
  }
  return {
    tier: "fast",
    model: "claude-haiku-4.5",
    reason: "Routine single-source status/lookup query routed to fast tier.",
    estimatedSavingsPct: 75,
  };
}
