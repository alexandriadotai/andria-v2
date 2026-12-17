import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bestEffort } from "@alexandria/logging";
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
const OUTCOME_EVENTS_DIR = "outcome_events";

function ledgerPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), OUTCOME_LEDGER_FILENAME);
}

function eventsDirPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), OUTCOME_EVENTS_DIR);
}

function eventFilePath(spaceId: string, recordId: string, baseDir?: string): string {
  const digest = createHash("sha256").update(recordId).digest("hex");
  return join(eventsDirPath(spaceId, baseDir), `${digest}.json`);
}

async function readEventFile(filePath: string): Promise<OutcomeEventRecord | null> {
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<OutcomeEventRecord>;
    if (typeof parsed.id === "string" && typeof parsed.spaceId === "string") {
      return parsed as OutcomeEventRecord;
    }
  } catch {
    // Missing or unreadable event file.
  }
  return null;
}

async function readLedger(spaceId: string, baseDir?: string): Promise<OutcomeLedgerStore> {
  const byId = new Map<string, OutcomeEventRecord>();
  let updatedAt = new Date(0).toISOString();

  // Backwards-compatible read of any legacy single-file ledger.
  try {
    const raw = await readFile(ledgerPath(spaceId, baseDir), "utf-8");
    const parsed = JSON.parse(raw) as Partial<OutcomeLedgerStore>;
    if (parsed.version === 1 && Array.isArray(parsed.events)) {
      if (typeof parsed.updatedAt === "string" && parsed.updatedAt > updatedAt) {
        updatedAt = parsed.updatedAt;
      }
      for (const entry of parsed.events) {
        byId.set(entry.id, entry);
      }
    }
  } catch {
    // No legacy ledger persisted.
  }

  // Merge per-event atomic files written concurrently across worker processes.
  try {
    const dir = eventsDirPath(spaceId, baseDir);
    const names = await readdir(dir);
    const records = await Promise.all(
      names.filter((name) => name.endsWith(".json")).map((name) => readEventFile(join(dir, name))),
    );
    for (const record of records) {
      if (!record) continue;
      byId.set(record.id, record);
      if (record.recordedAt > updatedAt) {
        updatedAt = record.recordedAt;
      }
    }
  } catch {
    // No per-event directory yet.
  }

  const events = [...byId.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  return { version: 1, spaceId, updatedAt, events };
}

export async function recordOutcomeEvent(
  spaceId: string,
  input: RecordOutcomeEventInput,
  baseDir?: string,
): Promise<OutcomeEventRecord> {
  const recordId = input.id?.trim() || `outcome_${randomUUID()}`;
  const targetPath = eventFilePath(spaceId, recordId, baseDir);
  const existing = await readEventFile(targetPath);
  if (existing) return existing;

  const dir = eventsDirPath(spaceId, baseDir);
  await mkdir(dir, { recursive: true });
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
  const tempPath = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  try {
    // Atomic hard link fails with EEXIST if another process wrote the same recordId first.
    await link(tempPath, targetPath);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return (await readEventFile(targetPath)) ?? record;
    }
    throw error;
  } finally {
    await bestEffort("remove temp outcome file", unlink(tempPath));
  }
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
