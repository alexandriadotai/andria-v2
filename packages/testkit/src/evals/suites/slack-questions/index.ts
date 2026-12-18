import type { EvalCase, Evidence } from "../../cases.js";
import { SLACK_QUESTION_CASE_SPECS } from "./cases.js";
import { gradeSlackQuestion, hasInterpretationRecord, judgeEvidenceOf } from "./checks.js";
import {
  SLACK_QUESTION_CALIBRATION,
  SLACK_QUESTION_RUBRIC_VERSION,
  slackQuestionJudgeInput,
} from "./rubric.js";
import type { SlackQuestionCaseSpec } from "./types.js";

const BASELINE_KEY = `${SLACK_QUESTION_RUBRIC_VERSION}-baseline`;

function toEvalCase(spec: SlackQuestionCaseSpec): EvalCase {
  const judgeInput = (e: Evidence) => slackQuestionJudgeInput(judgeEvidenceOf(spec, e));
  return {
    id: spec.id,
    purpose: spec.purpose,
    steps: [...(spec.contextSteps ?? []).map((slack) => ({ slack })), { slack: spec.prompt }],
    connections: [],
    apps: spec.buildApps,
    grade: (e) => gradeSlackQuestion(spec, e),
    judge: judgeInput,
    observe: (e) => ({
      "p1-interpretation-record": hasInterpretationRecord(e),
      ...(gradeSlackQuestion(spec, e).every((c) => c.pass)
        ? {}
        : { [BASELINE_KEY]: judgeInput(e) }),
    }),
    fixtureData: {
      prompt: spec.prompt,
      contextSteps: spec.contextSteps ?? [],
      apps: spec.buildApps(new Date(0)).map((app) => ({
        kind: app.kind,
        tools: app.tools().map((tool) => [tool.name, tool.description, tool.inputSchema]),
      })),
      expectedNumbers: spec.expectedNumbers ?? [],
      requiredEntities: spec.requiredEntities ?? [],
    },
    ...(spec.botMemory ? { botMemory: spec.botMemory } : {}),
    ...(spec.sharedMemory ? { sharedMemory: spec.sharedMemory } : {}),
  };
}

export const slackQuestionsSuite = {
  cases: SLACK_QUESTION_CASE_SPECS.map(toEvalCase),
  fixtureVersion: "slack-questions-v1",
  judge: { version: SLACK_QUESTION_RUBRIC_VERSION, calibration: SLACK_QUESTION_CALIBRATION },
};
