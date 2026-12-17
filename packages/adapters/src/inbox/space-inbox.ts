import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveBrandWarehouseDir } from "../warehouse/brand-warehouse.js";

type InboxItemKind = "approval" | "blocker" | "question" | "draft" | "reconnect";
type InboxItemStatus = "pending" | "approved" | "rejected" | "resolved" | "stale";

interface SpaceInboxItem {
  id: string;
  spaceId: string;
  threadId: string;
  kind: InboxItemKind;
  ownerId: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  revisionHash: string;
  status: InboxItemStatus;
  createdAt: string;
  updatedAt: string;
  decidedBy: string | null;
  decisionNote: string | null;
  executedAt: string | null;
  appliedKeys: string[];
}

interface SpaceInboxStore {
  version: 1;
  spaceId: string;
  updatedAt: string;
  items: SpaceInboxItem[];
}

interface EnqueueInboxItemInput {
  id?: string;
  threadId: string;
  kind: InboxItemKind;
  ownerId: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
}

interface DecideInboxItemInput {
  itemId: string;
  decision: "approved" | "rejected" | "resolved";
  actorId: string;
  idempotencyKey: string;
  expectedRevisionHash?: string;
  note?: string;
}

interface ExecuteApprovedInboxItemInput {
  itemId: string;
  currentPayload: Record<string, unknown>;
  executionKey: string;
}

const INBOX_FILENAME = "space_inbox.json";
const writeLocks = new Map<string, Promise<void>>();

function inboxPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), INBOX_FILENAME);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function computeRevisionHash(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return createHash("sha256").update(canonical).digest("hex");
}

async function withInboxLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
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

async function readInboxStore(spaceId: string, baseDir?: string): Promise<SpaceInboxStore> {
  const filePath = inboxPath(spaceId, baseDir);
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<SpaceInboxStore>;
    if (parsed.version === 1 && Array.isArray(parsed.items)) {
      return {
        version: 1,
        spaceId,
        updatedAt:
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
        items: parsed.items,
      };
    }
  } catch {
    // No inbox persisted yet for this space.
  }
  return {
    version: 1,
    spaceId,
    updatedAt: new Date(0).toISOString(),
    items: [],
  };
}

async function writeInboxStore(
  spaceId: string,
  store: SpaceInboxStore,
  baseDir?: string,
): Promise<void> {
  const filePath = inboxPath(spaceId, baseDir);
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
  await rename(tempPath, filePath);
}

export async function enqueueInboxItem(
  spaceId: string,
  input: EnqueueInboxItemInput,
  baseDir?: string,
): Promise<SpaceInboxItem> {
  const filePath = inboxPath(spaceId, baseDir);
  return withInboxLock(filePath, async () => {
    const store = await readInboxStore(spaceId, baseDir);
    const now = new Date().toISOString();
    const item: SpaceInboxItem = {
      id: input.id ?? `inbox_${randomUUID()}`,
      spaceId,
      threadId: input.threadId,
      kind: input.kind,
      ownerId: input.ownerId,
      title: input.title,
      summary: input.summary,
      payload: input.payload,
      revisionHash: computeRevisionHash(input.payload),
      status: "pending",
      createdAt: now,
      updatedAt: now,
      decidedBy: null,
      decisionNote: null,
      executedAt: null,
      appliedKeys: [],
    };
    const next: SpaceInboxStore = {
      ...store,
      updatedAt: now,
      items: [...store.items, item],
    };
    await writeInboxStore(spaceId, next, baseDir);
    return item;
  });
}

export async function listSpaceInbox(
  spaceId: string,
  filter?: {
    ownerId?: string;
    kind?: InboxItemKind;
    status?: InboxItemStatus;
    threadId?: string;
  },
  baseDir?: string,
): Promise<SpaceInboxItem[]> {
  const store = await readInboxStore(spaceId, baseDir);
  return store.items.filter((item) => {
    if (filter?.ownerId && item.ownerId !== filter.ownerId) return false;
    if (filter?.kind && item.kind !== filter.kind) return false;
    if (filter?.status && item.status !== filter.status) return false;
    if (filter?.threadId && item.threadId !== filter.threadId) return false;
    return true;
  });
}

export async function decideInboxItem(
  spaceId: string,
  input: DecideInboxItemInput,
  baseDir?: string,
): Promise<{
  ok: boolean;
  alreadyApplied: boolean;
  reason?: "not_found" | "revision_mismatch" | "already_decided";
  item: SpaceInboxItem | null;
}> {
  const filePath = inboxPath(spaceId, baseDir);
  return withInboxLock(filePath, async () => {
    const store = await readInboxStore(spaceId, baseDir);
    const index = store.items.findIndex((candidate) => candidate.id === input.itemId);
    const existing = index === -1 ? undefined : store.items[index];
    if (!existing) {
      return { ok: false, alreadyApplied: false, reason: "not_found", item: null };
    }
    if (existing.appliedKeys.includes(input.idempotencyKey)) {
      return { ok: true, alreadyApplied: true, item: existing };
    }
    if (input.expectedRevisionHash && input.expectedRevisionHash !== existing.revisionHash) {
      return { ok: false, alreadyApplied: false, reason: "revision_mismatch", item: existing };
    }
    if (existing.status !== "pending") {
      return { ok: false, alreadyApplied: false, reason: "already_decided", item: existing };
    }
    const now = new Date().toISOString();
    const updated: SpaceInboxItem = {
      ...existing,
      status: input.decision,
      updatedAt: now,
      decidedBy: input.actorId,
      decisionNote: input.note ?? null,
      appliedKeys: [...existing.appliedKeys, input.idempotencyKey],
    };
    const items = [...store.items];
    items[index] = updated;
    await writeInboxStore(spaceId, { ...store, updatedAt: now, items }, baseDir);
    return { ok: true, alreadyApplied: false, item: updated };
  });
}

export async function executeApprovedInboxItem<T>(
  spaceId: string,
  input: ExecuteApprovedInboxItemInput,
  runSideEffect: () => Promise<T>,
  baseDir?: string,
): Promise<{
  ok: boolean;
  alreadyExecuted: boolean;
  reason?: "not_found" | "not_approved" | "revision_mismatch";
  result?: T;
  item: SpaceInboxItem | null;
}> {
  const filePath = inboxPath(spaceId, baseDir);
  return withInboxLock(filePath, async () => {
    const store = await readInboxStore(spaceId, baseDir);
    const index = store.items.findIndex((candidate) => candidate.id === input.itemId);
    const existing = index === -1 ? undefined : store.items[index];
    if (!existing) {
      return { ok: false, alreadyExecuted: false, reason: "not_found", item: null };
    }
    if (existing.executedAt !== null || existing.appliedKeys.includes(input.executionKey)) {
      return { ok: true, alreadyExecuted: true, item: existing };
    }
    if (existing.status !== "approved") {
      return { ok: false, alreadyExecuted: false, reason: "not_approved", item: existing };
    }
    const currentHash = computeRevisionHash(input.currentPayload);
    if (currentHash !== existing.revisionHash) {
      const now = new Date().toISOString();
      const staleItem: SpaceInboxItem = {
        ...existing,
        status: "stale",
        updatedAt: now,
      };
      const items = [...store.items];
      items[index] = staleItem;
      await writeInboxStore(spaceId, { ...store, updatedAt: now, items }, baseDir);
      return { ok: false, alreadyExecuted: false, reason: "revision_mismatch", item: staleItem };
    }

    const result = await runSideEffect();
    const now = new Date().toISOString();
    const executedItem: SpaceInboxItem = {
      ...existing,
      status: "resolved",
      updatedAt: now,
      executedAt: now,
      appliedKeys: [...existing.appliedKeys, input.executionKey],
    };
    const items = [...store.items];
    items[index] = executedItem;
    await writeInboxStore(spaceId, { ...store, updatedAt: now, items }, baseDir);
    return { ok: true, alreadyExecuted: false, result, item: executedItem };
  });
}
