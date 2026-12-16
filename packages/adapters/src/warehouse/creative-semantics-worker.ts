import type { CreativeAssetInput, LlmCreativeClassification } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { parseModelJson } from "../models/model-json.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { resolveRunModel } from "../runs/turn/run-model.js";
import {
  buildCreativeEnrichmentBatchPrompt,
  creativeEnrichmentInstructions,
} from "./creative-enrichment.prompt.js";

const llmBatchSchema = z.object({
  items: z.array(
    z.object({
      assetKey: z.string(),
      angle: z.string(),
      hook: z.string().optional().default(""),
      format: z.string().optional().default("Unknown"),
      offer: z.string().optional().default(""),
      creator: z.string().optional().default(""),
      aspectRatio: z.string().optional().default("Unknown"),
      confidence: z.number().min(0).max(1),
      evidenceQuote: z.string().default(""),
    }),
  ),
});

async function loadBrandBrainContext(ctx: RunContext): Promise<string> {
  if (ctx.source.channelId || !ctx.memory.semantic?.reflect || !ctx.memory.scope) return "";
  try {
    const res = await ctx.memory.semantic.reflect(
      {
        query: "What are this brand's canonical creative angles, taxonomy, and primary conversion event?",
        botId: ctx.bot.id,
        scope: ctx.memory.scope,
      },
      ctx.context,
    );
    return res.ok ? res.value.trim().slice(0, 1200) : "";
  } catch {
    return "";
  }
}

export async function classifyUniqueCreativesWithLlm(
  ctx: RunContext,
  items: Array<{ assetKey: string; asset: CreativeAssetInput }>,
): Promise<Map<string, LlmCreativeClassification>> {
  const out = new Map<string, LlmCreativeClassification>();
  if (items.length === 0) return out;

  try {
    const model = await resolveRunModel(ctx.deps, {
      userId: ctx.run.userId,
      spaceId: ctx.run.spaceId,
      botId: ctx.bot.id,
    });
    const brandContext = await loadBrandBrainContext(ctx);
    const prompt = buildCreativeEnrichmentBatchPrompt(items, [], brandContext);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    let finalText = "";
    const fastModel = { ...model, thinkingLevel: null };
    try {
      for await (const event of ctx.deps.runtime.run(
        {
          botId: ctx.bot.id,
          threadId: ctx.thread.id,
          runId: ctx.runId + ":creative-enrich",
          usageOperationKind: "setup",
          prompt,
          instructions: creativeEnrichmentInstructions(),
          history: [],
          tools: [],
          model: fastModel,
        },
        {
          operationId: "creative-enrich:" + ctx.runId,
          traceId: ctx.context.traceId,
          spaceId: ctx.run.spaceId,
          userId: ctx.run.userId,
          signal: controller.signal,
        },
      )) {
        if (event.type === "text") finalText += event.text;
        else if (event.type === "done" && event.text) finalText = event.text;
      }
    } finally {
      clearTimeout(timer);
    }

    const parsed = parseModelJson(finalText, llmBatchSchema);
    if (parsed) {
      for (const item of parsed.items) {
        out.set(item.assetKey, item);
      }
    } else {
      getLogger().warn("brand_warehouse.creative_llm_parse_failed", {
        "space.id": ctx.run.spaceId,
        itemCount: items.length,
        responseLength: finalText.length,
      });
    }
  } catch (err) {
    getLogger().warn("brand_warehouse.creative_llm_failed", {
      "space.id": ctx.run.spaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return out;
}
