import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveBrandWarehouseDir } from "../warehouse/brand-warehouse.js";

interface WorkflowTraceRecord {
  id: string;
  workflowKey: string;
  steps: string[];
  inputTokens: number;
  outputTokens: number;
  modelTurns: number;
  toolCalls: number;
  costUsd: number;
  verifiedAccuracy: number;
  recordedAt: string;
}

interface PromotedScriptRecord {
  workflowKey: string;
  steps: string[];
  scriptName: string;
  baselineAvgTokens: number;
  candidateTokens: number;
  tokenReductionPct: number;
  baselineAvgTurns: number;
  candidateTurns: number;
  verifiedAccuracy: number;
  promotedAt: string;
}

interface MetaLoopStore {
  version: 1;
  spaceId: string;
  traces: WorkflowTraceRecord[];
  promotedScripts: PromotedScriptRecord[];
}

interface RecordWorkflowTraceInput {
  workflowKey: string;
  steps: string[];
  inputTokens: number;
  outputTokens: number;
  modelTurns: number;
  toolCalls: number;
  costUsd: number;
  verifiedAccuracy: number;
}

interface ScriptPromotionCandidate {
  workflowKey: string;
  scriptName: string;
  inputTokens: number;
  outputTokens: number;
  modelTurns: number;
  costUsd: number;
  verifiedAccuracy: number;
}

const META_LOOP_FILENAME = "meta_loop.json";
const MIN_REPETITIONS_FOR_COMPRESSION = 3;
const writeLocks = new Map<string, Promise<void>>();

function metaLoopPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), META_LOOP_FILENAME);
}

async function withMetaLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const previous = writeLocks.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  writeLocks.set(filePath, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(filePath) === chained) {
      writeLocks.delete(filePath);
    }
  }
}

async function readMetaStore(spaceId: string, baseDir?: string): Promise<MetaLoopStore> {
  const filePath = metaLoopPath(spaceId, baseDir);
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<MetaLoopStore>;
    if (
      parsed.version === 1 &&
      Array.isArray(parsed.traces) &&
      Array.isArray(parsed.promotedScripts)
    ) {
      return {
        version: 1,
        spaceId,
        traces: parsed.traces,
        promotedScripts: parsed.promotedScripts,
      };
    }
  } catch {
    // No meta-loop store yet.
  }
  return { version: 1, spaceId, traces: [], promotedScripts: [] };
}

async function writeMetaStore(
  spaceId: string,
  store: MetaLoopStore,
  baseDir?: string,
): Promise<void> {
  const filePath = metaLoopPath(spaceId, baseDir);
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
  await rename(tempPath, filePath);
}

export async function recordWorkflowTrace(
  spaceId: string,
  input: RecordWorkflowTraceInput,
  baseDir?: string,
): Promise<{ trace: WorkflowTraceRecord; eligibleForCompression: boolean }> {
  const filePath = metaLoopPath(spaceId, baseDir);
  return withMetaLock(filePath, async () => {
    const store = await readMetaStore(spaceId, baseDir);
    const trace: WorkflowTraceRecord = {
      id: `trace_${randomUUID()}`,
      workflowKey: input.workflowKey,
      steps: input.steps,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      modelTurns: input.modelTurns,
      toolCalls: input.toolCalls,
      costUsd: input.costUsd,
      verifiedAccuracy: input.verifiedAccuracy,
      recordedAt: new Date().toISOString(),
    };
    const nextTraces = [...store.traces, trace];
    await writeMetaStore(spaceId, { ...store, traces: nextTraces }, baseDir);

    const matching = nextTraces.filter(
      (t) => t.workflowKey === input.workflowKey && t.steps.join("->") === input.steps.join("->"),
    );
    return {
      trace,
      eligibleForCompression: matching.length >= MIN_REPETITIONS_FOR_COMPRESSION,
    };
  });
}

export async function evaluateScriptPromotion(
  spaceId: string,
  candidate: ScriptPromotionCandidate,
  baseDir?: string,
): Promise<{
  promoted: boolean;
  reason?: "insufficient_repetitions" | "accuracy_regression" | "no_efficiency_gain";
  record?: PromotedScriptRecord;
}> {
  const filePath = metaLoopPath(spaceId, baseDir);
  return withMetaLock(filePath, async () => {
    const store = await readMetaStore(spaceId, baseDir);
    const baseline = store.traces.filter((t) => t.workflowKey === candidate.workflowKey);
    if (baseline.length < MIN_REPETITIONS_FOR_COMPRESSION) {
      return { promoted: false, reason: "insufficient_repetitions" };
    }

    const avgAccuracy = baseline.reduce((sum, t) => sum + t.verifiedAccuracy, 0) / baseline.length;
    const avgTokens =
      baseline.reduce((sum, t) => sum + t.inputTokens + t.outputTokens, 0) / baseline.length;
    const avgTurns = baseline.reduce((sum, t) => sum + t.modelTurns, 0) / baseline.length;

    if (candidate.verifiedAccuracy < avgAccuracy) {
      return { promoted: false, reason: "accuracy_regression" };
    }

    const candidateTokens = candidate.inputTokens + candidate.outputTokens;
    if (candidateTokens >= avgTokens || candidate.modelTurns >= avgTurns) {
      return { promoted: false, reason: "no_efficiency_gain" };
    }

    const tokenReductionPct = Number(
      (((avgTokens - candidateTokens) / avgTokens) * 100).toFixed(1),
    );
    const latest = baseline[baseline.length - 1];
    const record: PromotedScriptRecord = {
      workflowKey: candidate.workflowKey,
      steps: latest ? latest.steps : [],
      scriptName: candidate.scriptName,
      baselineAvgTokens: Math.round(avgTokens),
      candidateTokens,
      tokenReductionPct,
      baselineAvgTurns: Number(avgTurns.toFixed(2)),
      candidateTurns: candidate.modelTurns,
      verifiedAccuracy: candidate.verifiedAccuracy,
      promotedAt: new Date().toISOString(),
    };

    const nextPromoted = [
      ...store.promotedScripts.filter((p) => p.workflowKey !== candidate.workflowKey),
      record,
    ];
    await writeMetaStore(spaceId, { ...store, promotedScripts: nextPromoted }, baseDir);
    return { promoted: true, record };
  });
}
