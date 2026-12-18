import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bestEffort } from "@alexandria/logging";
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
const INBOX_ITEMS_DIR = "space_inbox_items";
const writeLocks = new Map<string, Promise<void>>();

function inboxPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), INBOX_FILENAME);
}

function inboxItemsDirPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), INBOX_ITEMS_DIR);
}

function inboxItemPath(spaceId: string, itemId: string, baseDir?: string): string {
  const digest = createHash("sha256").update(itemId).digest("hex");
  return join(inboxItemsDirPath(spaceId, baseDir), `${digest}.json`);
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

async function readInboxItemFile(filePath: string): Promise<SpaceInboxItem | null> {
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<SpaceInboxItem>;
    return typeof parsed.id === "string" ? (parsed as SpaceInboxItem) : null;
  } catch {
    return null;
  }
}

async function writeInboxItemFile(
  spaceId: string,
  item: SpaceInboxItem,
  baseDir?: string,
): Promise<void> {
  const dir = inboxItemsDirPath(spaceId, baseDir);
  await mkdir(dir, { recursive: true });
  const target = inboxItemPath(spaceId, item.id, baseDir);
  const tempPath = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(item, null, 2)}\n`, "utf-8");
  await rename(tempPath, target);
}

async function readInboxStore(spaceId: string, baseDir?: string): Promise<SpaceInboxStore> {
  const byId = new Map<string, SpaceInboxItem>();
  let latestUpdatedAt = new Date(0).toISOString();
  try {
    const raw = await readFile(inboxPath(spaceId, baseDir), "utf-8");
    const parsed = JSON.parse(raw) as Partial<SpaceInboxStore>;
    if (parsed.version === 1 && Array.isArray(parsed.items)) {
      if (typeof parsed.updatedAt === "string") latestUpdatedAt = parsed.updatedAt;
      for (const item of parsed.items) {
        if (typeof item?.id === "string") byId.set(item.id, item);
      }
    }
  } catch {
    // No legacy inbox file persisted for this space.
  }

  try {
    const dir = inboxItemsDirPath(spaceId, baseDir);
    const entries = await readdir(dir);
    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const item = await readInboxItemFile(join(dir, entry));
      if (item) {
        byId.set(item.id, item);
        if (item.updatedAt > latestUpdatedAt) latestUpdatedAt = item.updatedAt;
      }
    }
  } catch {
    // No per-item inbox directory yet.
  }

  const items = Array.from(byId.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return {
    version: 1,
    spaceId,
    updatedAt: latestUpdatedAt,
    items,
  };
}

export async function enqueueInboxItem(
  spaceId: string,
  input: EnqueueInboxItemInput,
  baseDir?: string,
): Promise<SpaceInboxItem> {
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
  if (input.id) {
    const dir = inboxItemsDirPath(spaceId, baseDir);
    await mkdir(dir, { recursive: true });
    const target = inboxItemPath(spaceId, item.id, baseDir);
    const tempPath = join(dir, `.${randomUUID()}.tmp`);
    await writeFile(tempPath, `${JSON.stringify(item, null, 2)}\n`, "utf-8");
    try {
      await link(tempPath, target);
      return item;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const existing = await readInboxItemFile(target);
        if (existing) return existing;
      }
      throw error;
    } finally {
      await bestEffort("remove temp inbox item file", unlink(tempPath));
    }
  }
  await writeInboxItemFile(spaceId, item, baseDir);
  return item;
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
  const itemFile = inboxItemPath(spaceId, input.itemId, baseDir);
  return withInboxLock(itemFile, async () => {
    const existing =
      (await readInboxItemFile(itemFile)) ??
      (await readInboxStore(spaceId, baseDir)).items.find(
        (candidate) => candidate.id === input.itemId,
      );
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
    await writeInboxItemFile(spaceId, updated, baseDir);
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
  const itemFile = inboxItemPath(spaceId, input.itemId, baseDir);
  return withInboxLock(itemFile, async () => {
    const existing =
      (await readInboxItemFile(itemFile)) ??
      (await readInboxStore(spaceId, baseDir)).items.find(
        (candidate) => candidate.id === input.itemId,
      );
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
      await writeInboxItemFile(spaceId, staleItem, baseDir);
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
    await writeInboxItemFile(spaceId, executedItem, baseDir);
    return { ok: true, alreadyExecuted: false, result, item: executedItem };
  });
}
