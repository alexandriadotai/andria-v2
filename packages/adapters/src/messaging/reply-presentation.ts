import type { MessageBlock, ReplyPresentation } from "@alexandria/contracts";
import { ReplyActionsSchema, ReplyChartSchema } from "@alexandria/contracts";
import { containsSecret } from "@alexandria/core";
import { z } from "zod";
import { buildSlackChartMessageBlocks } from "../providers/messaging/slack/slack-charts.js";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";

export const presentationHandlers: ToolHandlers = {
  async prepare_reply_chart(ctx, call) {
    const result = ReplyChartSchema.safeParse(call.args.chart);
    if (!result.success) return call.finish({ error: z.prettifyError(result.error) });
    if (containsSecret(result.data, ctx.secrets))
      return call.finish({ error: "Cannot include a secret in a chart." });
    const blocks = buildSlackChartMessageBlocks("", { presentation: { chart: result.data } });
    if (!blocks.some((block) => block.type === "image"))
      return call.finish({
        error: "Chart exceeds the inline image limit. Shorten labels or use fewer points.",
      });
    ctx.state.presentation = { ...ctx.state.presentation, chart: result.data };
    return call.finish({ prepared: true });
  },
  async prepare_reply_actions(ctx, call) {
    const result = ReplyActionsSchema.safeParse(call.args);
    if (!result.success) return call.finish({ error: z.prettifyError(result.error) });
    if (containsSecret(result.data, ctx.secrets))
      return call.finish({ error: "Cannot include a secret in an action." });
    ctx.state.presentation = { ...ctx.state.presentation, buttons: result.data };
    return call.finish({ prepared: true });
  },
};

export function attachPresentation(
  blocks: MessageBlock[],
  presentation: ReplyPresentation | undefined,
  secrets: string[],
) {
  if (!presentation || containsSecret(presentation, secrets)) return;
  const text = blocks.find((b) => b.kind === "text");
  if (text) text.presentation = presentation;
}
