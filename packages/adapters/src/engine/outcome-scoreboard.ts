import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { listSpaceInbox } from "../inbox/space-inbox.js";
import { resolveBrandWarehouseDir } from "../warehouse/brand-warehouse.js";
import { computeKnownUnknowns, readSpaceOntology } from "../warehouse/space-ontology.js";

type OutcomeStatus = "completed" | "failed" | "blocked";

interface OutcomeEventRecord {
  id: string;
  spaceId: string;
  responsibility: string;
  status: OutcomeStatus;
  autonomous: boolean;
  summary: string;
  inputTokens: number;
  outputTokens: number;
  modelTurns: number;
  costUsd: number;
  recordedAt: string;
}

interface OutcomeLedgerStore {
  version: 1;
  spaceId: string;
  updatedAt: string;
  events: OutcomeEventRecord[];
}

interface RecordOutcomeEventInput {
  id?: string;
  responsibility: string;
  status: OutcomeStatus;
  autonomous: boolean;
  summary: string;
  inputTokens: number;
  outputTokens: number;
  modelTurns: number;
  costUsd: number;
}

interface SpaceOutcomeScoreboard {
  spaceId: string;
  completedTasks: number;
  failedTasks: number;
  blockedTasks: number;
  autonomousResolutionRate: number;
  pendingApprovals: number;
  pendingBlockers: number;
  pendingReconnects: number;
  staleApprovals: number;
  knownUnknownCount: number;
  goldCaseCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  avgCostPerCompletedTask: number;
  avgTurnsPerTask: number;
  recentOutcomes: Array<{
    responsibility: string;
    status: OutcomeStatus;
    summary: string;
    recordedAt: string;
  }>;
  recentLearnings: Array<{
    prompt: string;
    expectedEntityId: string;
    recordedAt: string;
  }>;
}

const OUTCOME_LEDGER_FILENAME = "outcome_ledger.json";
const writeLocks = new Map<string, Promise<void>>();

function ledgerPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), OUTCOME_LEDGER_FILENAME);
}

async function withLedgerLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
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

async function readLedger(spaceId: string, baseDir?: string): Promise<OutcomeLedgerStore> {
  const filePath = ledgerPath(spaceId, baseDir);
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<OutcomeLedgerStore>;
    if (parsed.version === 1 && Array.isArray(parsed.events)) {
      return {
        version: 1,
        spaceId,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
        events: parsed.events,
      };
    }
  } catch {
    // No ledger persisted yet.
  }
  return {
    version: 1,
    spaceId,
    updatedAt: new Date(0).toISOString(),
    events: [],
  };
}

async function writeLedger(
  spaceId: string,
  store: OutcomeLedgerStore,
  baseDir?: string,
): Promise<void> {
  const filePath = ledgerPath(spaceId, baseDir);
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
  await rename(tempPath, filePath);
}

export async function recordOutcomeEvent(
  spaceId: string,
  input: RecordOutcomeEventInput,
  baseDir?: string,
): Promise<OutcomeEventRecord> {
  const filePath = ledgerPath(spaceId, baseDir);
  return withLedgerLock(filePath, async () => {
    const ledger = await readLedger(spaceId, baseDir);
    const recordId = input.id?.trim() || `outcome_${randomUUID()}`;
    const existing = ledger.events.find((entry) => entry.id === recordId);
    if (existing) return existing;
    const now = new Date().toISOString();
    const record: OutcomeEventRecord = {
      id: recordId,
      spaceId,
      responsibility: input.responsibility,
      status: input.status,
      autonomous: input.autonomous,
      summary: input.summary,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      modelTurns: input.modelTurns,
      costUsd: input.costUsd,
      recordedAt: now,
    };
    await writeLedger(
      spaceId,
      { ...ledger, updatedAt: now, events: [...ledger.events, record] },
      baseDir,
    );
    return record;
  });
}

export async function computeOutcomeScoreboard(
  spaceId: string,
  baseDir?: string,
): Promise<SpaceOutcomeScoreboard> {
  const [ledger, inboxItems, ontology, knownUnknowns] = await Promise.all([
    readLedger(spaceId, baseDir),
    listSpaceInbox(spaceId, undefined, baseDir),
    readSpaceOntology(spaceId, baseDir),
    computeKnownUnknowns(spaceId, baseDir),
  ]);

  let completedTasks = 0;
  let failedTasks = 0;
  let blockedTasks = 0;
  let autonomousCompleted = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTurns = 0;
  let totalCostUsd = 0;

  for (const event of ledger.events) {
    if (event.status === "completed") {
      completedTasks += 1;
      if (event.autonomous) autonomousCompleted += 1;
    } else if (event.status === "failed") {
      failedTasks += 1;
    } else {
      blockedTasks += 1;
    }
    totalInputTokens += event.inputTokens;
    totalOutputTokens += event.outputTokens;
    totalTurns += event.modelTurns;
    totalCostUsd += event.costUsd;
  }

  const totalTasks = ledger.events.length;
  const autonomousResolutionRate =
    totalTasks === 0 ? 0 : Number((autonomousCompleted / totalTasks).toFixed(4));
  const avgCostPerCompletedTask =
    completedTasks === 0 ? 0 : Number((totalCostUsd / completedTasks).toFixed(6));
  const avgTurnsPerTask = totalTasks === 0 ? 0 : Number((totalTurns / totalTasks).toFixed(2));

  return {
    spaceId,
    completedTasks,
    failedTasks,
    blockedTasks,
    autonomousResolutionRate,
    pendingApprovals: inboxItems.filter((i) => i.kind === "approval" && i.status === "pending")
      .length,
    pendingBlockers: inboxItems.filter((i) => i.kind === "blocker" && i.status === "pending")
      .length,
    pendingReconnects: inboxItems.filter((i) => i.kind === "reconnect" && i.status === "pending")
      .length,
    staleApprovals: inboxItems.filter((i) => i.status === "stale").length,
    knownUnknownCount: knownUnknowns.length,
    goldCaseCount: ontology.goldCases.length,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    avgCostPerCompletedTask,
    avgTurnsPerTask,
    recentOutcomes: ledger.events.slice(-5).map((e) => ({
      responsibility: e.responsibility,
      status: e.status,
      summary: e.summary,
      recordedAt: e.recordedAt,
    })),
    recentLearnings: ontology.goldCases.slice(-5).map((g) => ({
      prompt: g.prompt,
      expectedEntityId: g.expectedEntityId,
      recordedAt: g.recordedAt,
    })),
  };
}
