import type {
  BrandAngleOntologyEntry,
  CreativeAssetInput,
  LlmCreativeClassification,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { parseModelJson } from "../models/model-json.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { resolveRunModel } from "../runs/turn/run-model.js";
import {
  brandTaxonomyDiscoveryInstructions,
  buildBrandTaxonomyDiscoveryPrompt,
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

const taxonomySchema = z.object({
  canonicalAngles: z
    .array(
      z.object({
        canonicalAngle: z.string().min(2).max(60),
        description: z.string().optional(),
      }),
    )
    .min(3)
    .max(10),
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

async function runFastStructuredModel(
  ctx: RunContext,
  opSuffix: string,
  instructions: string,
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  const model = await resolveRunModel(ctx.deps, {
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
    botId: ctx.bot.id,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let finalText = "";
  const fastModel = { ...model, thinkingLevel: null };
  try {
    for await (const event of ctx.deps.runtime.run(
      {
        botId: ctx.bot.id,
        threadId: ctx.thread.id,
        runId: ctx.runId + ":" + opSuffix,
        usageOperationKind: "setup",
        prompt,
        instructions,
        history: [],
        tools: [],
        model: fastModel,
      },
      {
        operationId: opSuffix + ":" + ctx.runId,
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
  return finalText;
}

export async function discoverBrandCanonicalAngles(
  ctx: RunContext,
  sampleAssets: readonly CreativeAssetInput[],
): Promise<BrandAngleOntologyEntry[]> {
  if (sampleAssets.length === 0) return [];
  try {
    const brandContext = await loadBrandBrainContext(ctx);
    const prompt = buildBrandTaxonomyDiscoveryPrompt(sampleAssets, brandContext);
    const finalText = await runFastStructuredModel(
      ctx,
      "ontology-angles",
      brandTaxonomyDiscoveryInstructions(),
      prompt,
      30_000,
    );
    const parsed = parseModelJson(finalText, taxonomySchema);
    if (parsed) {
      return parsed.canonicalAngles.slice(0, 8);
    }
  } catch (err) {
    getLogger().warn("brand_warehouse.ontology_taxonomy_failed", {
      "space.id": ctx.run.spaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return [];
}

export const DEFAULT_CREATIVE_ENRICH_BATCH_SIZE = 35;
export const DEFAULT_CREATIVE_ENRICH_CONCURRENCY = 6;
export const MAX_CREATIVE_ENRICH_SYNC_BATCH = 1050;

export interface BatchedClassificationStats {
  totalItems: number;
  batches: number;
  classifiedCount: number;
  failedBatches: number;
}

export async function runBatchedCreativeClassification<TItem extends { assetKey: string }>(
  items: readonly TItem[],
  classifyBatch: (batch: TItem[], batchIndex: number) => Promise<Map<string, LlmCreativeClassification>>,
  options: {
    batchSize?: number;
    concurrency?: number;
    retrySplitOnEmpty?: boolean;
  } = {},
): Promise<{ results: Map<string, LlmCreativeClassification>; stats: BatchedClassificationStats }> {
  const results = new Map<string, LlmCreativeClassification>();
  if (items.length === 0) {
    return {
      results,
      stats: { totalItems: 0, batches: 0, classifiedCount: 0, failedBatches: 0 },
    };
  }
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_CREATIVE_ENRICH_BATCH_SIZE);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CREATIVE_ENRICH_CONCURRENCY);
  const retrySplitOnEmpty = options.retrySplitOnEmpty ?? true;

  const chunks: TItem[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    chunks.push(items.slice(i, i + batchSize));
  }

  let nextIdx = 0;
  let failedBatches = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= chunks.length) return;
      const chunk = chunks[idx]!;
      let batchMap = await classifyBatch(chunk, idx).catch(() => new Map<string, LlmCreativeClassification>());
      if (batchMap.size === 0 && retrySplitOnEmpty && chunk.length > 1) {
        const mid = Math.ceil(chunk.length / 2);
        const [left, right] = await Promise.all([
          classifyBatch(chunk.slice(0, mid), idx * 100 + 1).catch(
            () => new Map<string, LlmCreativeClassification>(),
          ),
          classifyBatch(chunk.slice(mid), idx * 100 + 2).catch(
            () => new Map<string, LlmCreativeClassification>(),
          ),
        ]);
        batchMap = new Map<string, LlmCreativeClassification>([...left, ...right]);
      } else if (batchMap.size < chunk.length && retrySplitOnEmpty) {
        const missing = chunk.filter((item) => !batchMap.has(item.assetKey));
        if (missing.length > 0 && missing.length < chunk.length) {
          const retryMissing = await classifyBatch(missing, idx * 100 + 3).catch(
            () => new Map<string, LlmCreativeClassification>(),
          );
          for (const [k, v] of retryMissing) batchMap.set(k, v);
        }
      }
      if (batchMap.size === 0) failedBatches++;
      for (const [k, v] of batchMap) results.set(k, v);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker());
  await Promise.all(workers);

  return {
    results,
    stats: {
      totalItems: items.length,
      batches: chunks.length,
      classifiedCount: results.size,
      failedBatches,
    },
  };
}

export async function classifyUniqueCreativesWithLlm(
  ctx: RunContext,
  items: Array<{ assetKey: string; asset: CreativeAssetInput }>,
  canonicalAngles: readonly BrandAngleOntologyEntry[] = [],
  options: { batchSize?: number; concurrency?: number } = {},
): Promise<Map<string, LlmCreativeClassification>> {
  if (items.length === 0) return new Map();

  const startedAt = Date.now();
  const brandContext = await loadBrandBrainContext(ctx);
  const instructions = creativeEnrichmentInstructions();
  const anglesCopy = [...canonicalAngles];

  const { results, stats } = await runBatchedCreativeClassification(
    items,
    async (batch, batchIdx) => {
      const batchOut = new Map<string, LlmCreativeClassification>();
      try {
        const prompt = buildCreativeEnrichmentBatchPrompt(batch, anglesCopy, brandContext);
        const finalText = await runFastStructuredModel(
          ctx,
          "creative-enrich-b" + batchIdx,
          instructions,
          prompt,
          45_000,
        );
        const parsed = parseModelJson(finalText, llmBatchSchema);
        if (parsed) {
          for (const item of parsed.items) {
            batchOut.set(item.assetKey, item);
          }
        } else {
          getLogger().warn("brand_warehouse.creative_llm_parse_failed", {
            "space.id": ctx.run.spaceId,
            batchIdx,
            itemCount: batch.length,
            responseLength: finalText.length,
          });
        }
      } catch (err) {
        getLogger().warn("brand_warehouse.creative_llm_failed", {
          "space.id": ctx.run.spaceId,
          batchIdx,
          itemCount: batch.length,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return batchOut;
    },
    options,
  );

  getLogger().info("brand_warehouse.creative_enrich_batches", {
    "space.id": ctx.run.spaceId,
    ...stats,
    durationMs: Date.now() - startedAt,
  });

  return results;
}
