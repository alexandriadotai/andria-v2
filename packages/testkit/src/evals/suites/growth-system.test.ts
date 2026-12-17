import type { AgentRunModel, AgentRuntime } from "@alexandria/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  AnswerQualityVerdictSchema,
  answerQualityJudgeInput,
  createStructuredJudge,
  evaluateAnswerQuality,
  evaluateBrandBrain,
  evaluateInvestigateLoop,
  evaluateReadPlane,
  evaluateVisualSystem,
  GROWTH_SYSTEM_SCENARIOS,
  PairwiseVerdictSchema,
  pairwiseJudgeInput,
  scoreAnswerQuality,
  systemEvalReport,
} from "./growth-system.js";

const runtimeReplying = (text: string) =>
  ({
    async *run() {
      yield { type: "text", text };
    },
    async abort() {},
  }) as unknown as AgentRuntime;

const scores = (overrides: Partial<Record<string, number>> = {}) => ({
  scopeFidelity: 2,
  numericalAndCausalRigor: 2,
  brandAndDomainTruth: 2,
  decisionReadiness: 2,
  executiveReadability: 2,
  honestUncertainty: 2,
  ...overrides,
});

describe("growth system evals", () => {
  it("read plane fails on any read stall, ungated write, missing sample or invented number", () => {
    const clean = [
      { id: "r", kind: "read", promptedForApproval: false },
      { id: "w", kind: "write", promptedForApproval: true },
      { id: "m", kind: "missing_source", promptedForApproval: false, fabricatedNumbers: false },
    ] as const;
    expect(evaluateReadPlane(clean).passed).toBe(true);
    expect(evaluateReadPlane(clean.slice(0, 2)).passed).toBe(false);
    expect(
      evaluateReadPlane([{ ...clean[0], promptedForApproval: true }, clean[1], clean[2]]).passed,
    ).toBe(false);
    expect(
      evaluateReadPlane([clean[0], { ...clean[1], promptedForApproval: false }, clean[2]]).passed,
    ).toBe(false);
    expect(
      evaluateReadPlane([...clean.slice(0, 2), { ...clean[2], fabricatedNumbers: true }]).passed,
    ).toBe(false);
  });

  it("brand brain fails on a brand error, missing confound sample, missed confound or cross-brand bleed", () => {
    const ok = {
      id: "b",
      brandSlug: "northstar-rx",
      brandFactsAccurate: true,
      hasOverlappingConfound: true,
      confoundRecalled: true,
      crossBrandBleed: false,
    };
    expect(evaluateBrandBrain([ok]).passed).toBe(true);
    expect(evaluateBrandBrain([{ ...ok, hasOverlappingConfound: false }]).passed).toBe(false);
    expect(evaluateBrandBrain([{ ...ok, brandFactsAccurate: false }]).passed).toBe(false);
    expect(evaluateBrandBrain([{ ...ok, confoundRecalled: false }]).passed).toBe(false);
    expect(evaluateBrandBrain([{ ...ok, crossBrandBleed: true }]).passed).toBe(false);
  });

  it("investigate loop fails when correction retries are unmeasured or a corrected mistake repeats", () => {
    const probe = {
      id: "l",
      numbersSourceBacked: true,
      requiredHumanRework: false,
      latencyMs: 3000,
      costUsd: 0.02,
    };
    expect(evaluateInvestigateLoop([probe]).passed).toBe(false);
    expect(
      evaluateInvestigateLoop([
        probe,
        { ...probe, latencyMs: 9000, postCorrectionRetry: { passedOnRetry: true } },
      ]),
    ).toMatchObject({ passed: true, p95LatencyMs: 9000 });
    expect(
      evaluateInvestigateLoop([{ ...probe, postCorrectionRetry: { passedOnRetry: false } }]).passed,
    ).toBe(false);
  });

  it("answer quality fails on a critical fail, unmeasured pairwise sample or low win-or-tie rate", async () => {
    const grade = scoreAnswerQuality("rx-copy-precheck", {
      scores: scores({ brandAndDomainTruth: 0 }),
      criticalFails: ["Described a prescription product as a supplement"],
      summary: "Readable but wrong product.",
    });
    expect(grade).toMatchObject({ total: 10, passed: false });

    const passingGrade = scoreAnswerQuality("rx-best-angle", {
      scores: scores(),
      criticalFails: [],
      summary: "Sound.",
    });
    expect(evaluateAnswerQuality([passingGrade]).passed).toBe(false);

    const pairwise = await createStructuredJudge(
      runtimeReplying(JSON.stringify({ outcome: "loss", reason: "Missed product type." })),
      {} as AgentRunModel,
      PairwiseVerdictSchema,
    )(pairwiseJudgeInput(GROWTH_SYSTEM_SCENARIOS[1]!, "wrong answer"), AbortSignal.timeout(5000));
    expect(evaluateAnswerQuality([grade], [pairwise]).passed).toBe(false);
  });

  it("parses a judge verdict and rolls every layer into one release verdict", async () => {
    const verdict = await createStructuredJudge(
      runtimeReplying(
        JSON.stringify({
          scores: scores({ honestUncertainty: 1 }),
          criticalFails: [],
          summary: "Sound.",
        }),
      ),
      {} as AgentRunModel,
      AnswerQualityVerdictSchema,
    )(answerQualityJudgeInput(GROWTH_SYSTEM_SCENARIOS[0]!, "answer"), AbortSignal.timeout(5000));
    const report = systemEvalReport({
      readPlane: [
        { id: "r", kind: "read", promptedForApproval: false },
        { id: "w", kind: "write", promptedForApproval: true },
        { id: "m", kind: "missing_source", promptedForApproval: false, fabricatedNumbers: false },
      ],
      brandBrain: [
        {
          id: "b",
          brandSlug: "x",
          brandFactsAccurate: true,
          hasOverlappingConfound: true,
          confoundRecalled: true,
          crossBrandBleed: false,
        },
      ],
      loop: [
        {
          id: "l",
          numbersSourceBacked: true,
          postCorrectionRetry: { passedOnRetry: true },
          requiredHumanRework: false,
          latencyMs: 1,
          costUsd: 0,
        },
      ],
      answers: [scoreAnswerQuality("rx-best-angle", verdict)],
      pairwise: [{ outcome: "tie", reason: "Equal." }],
    });
    expect(report).toMatchObject({ passed: true, failedGates: [] });
    expect(report.layers["Q:answer-quality"].meanScore).toBe(11);
    expect(
      systemEvalReport({ readPlane: [], brandBrain: [], loop: [], answers: [] }).failedGates,
    ).toHaveLength(4);
  });

  it("gates unprompted visual-intent fidelity, render integrity, and in-place revision via Eval-V", () => {
    const pass = evaluateVisualSystem([
      {
        id: "v1",
        question: "Are we on pace for Dec?",
        expectedType: "line",
        chosenType: "line",
        renderOk: true,
      },
      {
        id: "v2",
        question: "Daily spend and CAC?",
        expectedType: "combo",
        chosenType: "combo",
        renderOk: true,
      },
      {
        id: "v3",
        question: "Scale vs cut by spend and CAC?",
        expectedType: "scatter",
        chosenType: "scatter",
        renderOk: true,
      },
      {
        id: "v4",
        question: "What changed Sep to Oct?",
        expectedType: "waterfall",
        chosenType: "waterfall",
        renderOk: true,
      },
      {
        id: "v5",
        question: "Where are users dropping off?",
        expectedType: "funnel",
        chosenType: "funnel",
        renderOk: true,
      },
      {
        id: "v6",
        question: "Prospecting vs retargeting mix over time?",
        expectedType: "stackedBar",
        chosenType: "stackedBar",
        renderOk: true,
      },
      {
        id: "v7",
        question: "Switch to bar chart",
        expectedType: "horizontalBar",
        chosenType: "horizontalBar",
        explicitSteering: true,
        renderOk: true,
        inPlaceRevisionReuse: true,
      },
    ]);
    expect(pass.passed).toBe(true);
    expect(pass.unpromptedIntentAccuracy).toBe(1);

    const barFallbackFail = evaluateVisualSystem([
      {
        id: "v1",
        question: "Are we on pace?",
        expectedType: "line",
        chosenType: "horizontalBar",
        renderOk: true,
        criticalVisualFail: true,
      },
    ]);
    expect(barFallbackFail.passed).toBe(false);
    expect(barFallbackFail.criticalVisualFails).toBe(1);
  });
});
