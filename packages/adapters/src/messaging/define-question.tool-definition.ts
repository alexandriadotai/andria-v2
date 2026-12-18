import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const DEFINE_QUESTION_TOOL = "define_question";

export const QuestionInterpretationSchema = z.object({
  metric: z.string().trim().min(1).max(240).describe("Metric or question"),
  definition: z.string().trim().min(1).max(400).describe("Ontology rule/ID or not_recorded"),
  business_line: z.string().trim().min(1).max(120).describe("Business line or scope"),
  grain: z.string().trim().min(1).max(120).describe("Entity grain"),
  window: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("Time window (platform default; last_30d when pairing Google IS with Meta)"),
  source: z.string().trim().min(1).max(200).describe("Connected source(s)"),
  attribution: z.string().trim().max(160).optional().describe("Attribution basis"),
  assumptions: z
    .array(z.string().trim().min(1).max(240))
    .max(8)
    .optional()
    .describe("Assumptions to state"),
});

export const defineQuestionTool: ConnectorTool = {
  name: DEFINE_QUESTION_TOOL,
  description:
    "Record metric, ontology definition, business line, grain, window, source and assumptions before querying ad/analytics data.",
  inputSchema: z.toJSONSchema(QuestionInterpretationSchema, { io: "input" }),
  readOnly: true,
};
