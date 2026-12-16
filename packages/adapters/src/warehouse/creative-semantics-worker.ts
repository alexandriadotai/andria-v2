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

const llmBatchItemSchema = z
  .object({
    assetKey: z.string().optional(),
    k: z.string().optional(),
    angle: z.string().optional(),
    a: z.string().optional(),
    hook: z.string().optional(),
    h: z.string().optional(),
    format: z.string().optional(),
    f: z.string().optional(),
    offer: z.string().optional(),
    o: z.string().optional(),
    creator: z.string().optional(),
    c: z.string().optional(),
    aspectRatio: z.string().optional(),
    ar: z.string().optional(),
    deliveryIdentity: z.string().optional(),
    d: z.string().optional(),
    confidence: z.number().min(0).max(1).optional(),
    p: z.number().min(0).max(1).optional(),
    evidenceQuote: z.string().optional(),
    q: z.string().optional(),
  })
  .transform((raw) => ({
    assetKey: (raw.assetKey ?? raw.k ?? "").trim(),
    angle: (raw.angle ?? raw.a ?? "").trim(),
    hook: (raw.hook ?? raw.h ?? "").trim(),
    format: (raw.format ?? raw.f ?? "Unknown").trim() || "Unknown",
    offer: (raw.offer ?? raw.o ?? "").trim(),
    creator: (raw.creator ?? raw.c ?? "").trim(),
    aspectRatio: (raw.aspectRatio ?? raw.ar ?? "Unknown").trim() || "Unknown",
    deliveryIdentity: (raw.deliveryIdentity ?? raw.d ?? "").trim() || undefined,
    confidence: raw.confidence ?? raw.p ?? 0,
    evidenceQuote: (raw.evidenceQuote ?? raw.q ?? "").trim(),
  }))
  .refine((item) => item.assetKey.length > 0 && item.angle.length > 0);

const llmBatchSchema = z.object({
  items: z.array(llmBatchItemSchema),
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
        query:
          "What are this brand's canonical creative angles, taxonomy, and primary conversion event?",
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

type ResolvedRunModel = Awaited<ReturnType<typeof resolveRunModel>>;

async function resolveFastBatchModel(ctx: RunContext): Promise<ResolvedRunModel | null> {
  try {
    const base = await resolveRunModel(ctx.deps, {
      userId: ctx.run.userId,
      spaceId: ctx.run.spaceId,
      botId: ctx.bot.id,
    });
    // Preserve the exact authorized model provider/id (respecting Space lock & org restrictions);
    // only disable extended thinking for fast structured JSON classification.
    return base ? { ...base, thinkingLevel: null } : base;
  } catch (err) {
    getLogger().warn("brand_warehouse.creative_model_resolve_failed", {
      "space.id": ctx.run.spaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function runModelWithModelConfig(
  ctx: RunContext,
  model: ResolvedRunModel,
  opSuffix: string,
  instructions: string,
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let finalText = "";
  try {
    for await (const event of ctx.deps.runtime.run(
      {
        botId: ctx.bot.id,
        threadId: ctx.thread.id + ":" + opSuffix,
        runId: ctx.runId + ":" + opSuffix,
        usageOperationKind: "setup",
        prompt,
        instructions,
        history: [],
        tools: [],
        model,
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

async function runFastStructuredModel(
  ctx: RunContext,
  opSuffix: string,
  instructions: string,
  prompt: string,
  timeoutMs: number,
  preResolvedModel?: ResolvedRunModel | null,
): Promise<string> {
  const model =
    preResolvedModel !== undefined ? preResolvedModel : await resolveFastBatchModel(ctx);
  if (!model) return "";
  return runModelWithModelConfig(ctx, model, opSuffix, instructions, prompt, timeoutMs);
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

export const DEFAULT_CREATIVE_ENRICH_BATCH_SIZE = 20;
export const DEFAULT_CREATIVE_ENRICH_CONCURRENCY = 5;
export const MAX_CREATIVE_ENRICH_SYNC_BATCH = 1050;
export const DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS = 45_000;
export const DEFAULT_CREATIVE_ENRICH_BACKGROUND_BUDGET_MS = 600_000;

export interface BatchedClassificationStats {
  totalItems: number;
  batches: number;
  classifiedCount: number;
  failedBatches: number;
}

export async function runBatchedCreativeClassification<TItem extends { assetKey: string }>(
  items: readonly TItem[],
  classifyBatch: (
    batch: TItem[],
    batchIndex: number,
  ) => Promise<Map<string, LlmCreativeClassification>>,
  options: {
    batchSize?: number;
    concurrency?: number;
    retrySplitOnEmpty?: boolean;
    onBatchComplete?: (
      batchResults: Map<string, LlmCreativeClassification>,
      batchIndex: number,
    ) => Promise<void> | void;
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
  const onBatchComplete = options.onBatchComplete;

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
      let batchMap = await classifyBatch(chunk, idx).catch(
        () => new Map<string, LlmCreativeClassification>(),
      );
      if (batchMap.size === 0 && retrySplitOnEmpty && chunk.length > 1) {
        const mid = Math.ceil(chunk.length / 2);
        const left = await classifyBatch(chunk.slice(0, mid), idx * 100 + 1).catch(
          () => new Map<string, LlmCreativeClassification>(),
        );
        const right = await classifyBatch(chunk.slice(mid), idx * 100 + 2).catch(
          () => new Map<string, LlmCreativeClassification>(),
        );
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
      if (batchMap.size === 0) {
        failedBatches++;
      } else {
        for (const [k, v] of batchMap) results.set(k, v);
        if (onBatchComplete) {
          try {
            await onBatchComplete(batchMap, idx);
          } catch {
            // Checkpoint I/O failure must not abort in-flight classification
          }
        }
      }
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
  options: {
    batchSize?: number;
    concurrency?: number;
    budgetMs?: number;
    onBatchComplete?: (
      batchResults: Map<string, LlmCreativeClassification>,
      batchIndex: number,
    ) => Promise<void> | void;
  } = {},
): Promise<Map<string, LlmCreativeClassification>> {
  if (items.length === 0) return new Map();

  const startedAt = Date.now();
  const deadline = startedAt + (options.budgetMs ?? DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS);
  const [brandContext, preResolvedModel] = await Promise.all([
    loadBrandBrainContext(ctx),
    resolveFastBatchModel(ctx),
  ]);
  if (!preResolvedModel) return new Map();
  const instructions = creativeEnrichmentInstructions();
  const anglesCopy = [...canonicalAngles];

  const { results, stats } = await runBatchedCreativeClassification(
    items,
    async (batch, batchIdx) => {
      const batchOut = new Map<string, LlmCreativeClassification>();
      const remainingMs = deadline - Date.now();
      if (remainingMs < 5_000) return batchOut;
      try {
        const prompt = buildCreativeEnrichmentBatchPrompt(batch, anglesCopy, brandContext);
        const finalText = await runFastStructuredModel(
          ctx,
          "creative-enrich-b" + batchIdx,
          instructions,
          prompt,
          Math.min(55_000, remainingMs),
          preResolvedModel,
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
