import { resolveBusinessLine, resolveMetricDefinition } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { readBrandOntology } from "../warehouse/brand-ontology-store.js";
import {
  DEFINE_QUESTION_TOOL,
  QuestionInterpretationSchema,
} from "./define-question.tool-definition.js";

export const defineQuestionHandlers: ToolHandlers = {
  async [DEFINE_QUESTION_TOOL](ctx, call) {
    const parsed = QuestionInterpretationSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: z.prettifyError(parsed.error) });
    const interpretation = parsed.data;
    const ontology = await bestEffort(
      "define_question brand ontology lookup",
      readBrandOntology(ctx.run.spaceId),
    );
    const metricMatch = ontology ? resolveMetricDefinition(ontology, interpretation.metric) : null;
    const lineMatch = ontology ? resolveBusinessLine(ontology, interpretation.business_line) : null;
    return call.finish({
      recorded: true,
      interpretation,
      ...(metricMatch ? { ontologyMetric: metricMatch } : {}),
      ...(lineMatch ? { ontologyBusinessLine: lineMatch } : {}),
    });
  },
};
