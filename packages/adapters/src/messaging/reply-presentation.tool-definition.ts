import type { ConnectorTool } from "@alexandria/adapter-kit";
import { ReplyActionsSchema, ReplyChartSchema } from "@alexandria/contracts";
import { z } from "zod";

export const presentationTools: ConnectorTool[] = [
  {
    name: "prepare_reply_chart",
    description:
      "Set the chart for your final chat reply. Match each series to the labels. A later call replaces it.",
    inputSchema: z.toJSONSchema(z.strictObject({ chart: ReplyChartSchema }), { io: "input" }),
    readOnly: true,
  },
  {
    name: "prepare_reply_actions",
    description:
      "Set proposed actions or an opt-in routine for your final chat reply. Does not run them.",
    inputSchema: z.toJSONSchema(ReplyActionsSchema, { io: "input" }),
    readOnly: true,
  },
];
