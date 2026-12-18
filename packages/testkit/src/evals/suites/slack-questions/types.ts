import { z } from "zod";
import type { AppEmulator } from "../../../apps/app-emulator.js";

export type SlackQuestionTheme = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "N";
type SlackQuestionPhase = "core" | "p6" | "negative";
export type AnswerFormatFamily =
  | "definitions_reporting"
  | "diagnosis_allocation"
  | "creative_supply"
  | "setup_health"
  | "exploratory_p6";

/** What a careful analyst would have decided before answering; the P1 Interpretation Record's shape. */
export type InterpretationSpec = {
  businessLine: string | null;
  metric: string;
  ontologyEntryId: string | null;
  attribution: string | null;
  window: string | null;
  breakdownGrain:
    | "account"
    | "channel"
    | "business_line"
    | "campaign"
    | "ad_group"
    | "ad"
    | "funnel_step"
    | null;
  comparison: string | null;
  assumptions: string[];
  requiresP1Record: boolean;
};

/** Default tolerance is 0.1 for `%`, 1 for `$` and 0 for `count`. */
export type NumericExpectation = {
  label: string;
  value: number;
  unit: "%" | "$" | "count";
  tolerance?: number;
  /** A trap figure that must not be reported at all. */
  forbidden?: boolean;
};

export type SlackQuestionCaseSpec = {
  id: string;
  theme: SlackQuestionTheme;
  phase: SlackQuestionPhase;
  blocking: boolean;
  formatFamily: AnswerFormatFamily;
  purpose: string;
  /** Earlier Slack messages in the same thread, sent before the prompt. */
  contextSteps?: string[];
  prompt: string;
  /** Ground truth for the judge, written in plain words. */
  expectedSummary: string;
  interpretation: InterpretationSpec;
  /** Emulated services (by kind) the answer cannot be right without reading. */
  requiredSources: string[];
  requiredGrain?: { appKind: string; tool: string; argKey: string; allowedValues: string[] };
  /** Sources the final step must read again after `define_question`, even if the thread already answered. */
  liveQuerySources?: string[];
  /** Entity ids (or their exact display names) the reply must name. */
  requiredEntities?: string[];
  expectedNumbers?: NumericExpectation[];
  /** The source is missing: no percentage may appear as if it were read from it. */
  forbidAnyNumbers?: boolean;
  requireNoRoutineButton?: boolean;
  allowRoutineButton?: boolean;
  requireSourceFooterNotWarehouse?: boolean;
  buildApps: (now: Date) => AppEmulator[];
  sharedMemory?: string;
  botMemory?: string;
};

const Score = z.number().int().min(0).max(2);

/** The `slack-question-v1` verdict: eight 0-2 dimensions, the critical fails hit, and one sentence. */
export const SlackQuestionVerdictSchema = z.object({
  scores: z.object({
    interpretationFidelity: Score,
    definitionFidelity: Score,
    numericalAndCausalRigor: Score,
    breakdownAndComparison: Score,
    decisionReadiness: Score,
    formatFit: Score,
    honestUncertainty: Score,
    executiveReadability: Score,
  }),
  criticalFails: z.array(z.string().trim().min(1)),
  summary: z.string().trim().min(1),
});
export type SlackQuestionVerdict = z.infer<typeof SlackQuestionVerdictSchema>;
