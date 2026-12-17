import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { enqueueInboxItem } from "../inbox/space-inbox.js";
import { resolveBrandWarehouseDir } from "../warehouse/brand-warehouse.js";

type SpaceEventSource = "webhook" | "slack" | "mcp" | "schedule";

interface SpaceEvent {
  eventId: string;
  spaceId: string;
  source: SpaceEventSource;
  eventType: string;
  threadId?: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

interface EventReducerRule {
  id: string;
  source: SpaceEventSource;
  eventType: string;
  predicate?: (event: SpaceEvent) => boolean;
  action: "ignore" | "enqueue_inbox" | "trigger_routine";
  ownerId?: string;
  routineId?: string;
  inboxKind?: "approval" | "blocker" | "question" | "draft" | "reconnect";
  title?: (event: SpaceEvent) => string;
  summary?: (event: SpaceEvent) => string;
}

interface EventDedupeStore {
  version: 1;
  spaceId: string;
  processedEventIds: string[];
}

const EVENT_DEDUPE_FILENAME = "processed_events.json";
const writeLocks = new Map<string, Promise<void>>();

function dedupePath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), EVENT_DEDUPE_FILENAME);
}

async function withDedupeLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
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

async function readDedupe(spaceId: string, baseDir?: string): Promise<EventDedupeStore> {
  const filePath = dedupePath(spaceId, baseDir);
  try {
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<EventDedupeStore>;
    if (parsed.version === 1 && Array.isArray(parsed.processedEventIds)) {
      return {
        version: 1,
        spaceId,
        processedEventIds: parsed.processedEventIds,
      };
    }
  } catch {
    // No processed events yet.
  }
  return { version: 1, spaceId, processedEventIds: [] };
}

async function writeDedupe(
  spaceId: string,
  store: EventDedupeStore,
  baseDir?: string,
): Promise<void> {
  const filePath = dedupePath(spaceId, baseDir);
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
  await rename(tempPath, filePath);
}

export async function processSpaceEvent(
  event: SpaceEvent,
  rules: readonly EventReducerRule[],
  callbacks?: {
    onTriggerRoutine?: (routineId: string, event: SpaceEvent) => Promise<void>;
  },
  baseDir?: string,
): Promise<{
  duplicate: boolean;
  matchedRuleId: string | null;
  action: "ignore" | "enqueue_inbox" | "trigger_routine";
  inboxItemId?: string;
  routineId?: string;
}> {
  const filePath = dedupePath(event.spaceId, baseDir);
  return withDedupeLock(filePath, async () => {
    const dedupe = await readDedupe(event.spaceId, baseDir);
    if (dedupe.processedEventIds.includes(event.eventId)) {
      return { duplicate: true, matchedRuleId: null, action: "ignore" };
    }

    const matched = rules.find(
      (rule) =>
        rule.source === event.source &&
        rule.eventType === event.eventType &&
        (rule.predicate ? rule.predicate(event) : true),
    );

    const nextIds = [...dedupe.processedEventIds, event.eventId];

    if (!matched || matched.action === "ignore") {
      await writeDedupe(event.spaceId, { ...dedupe, processedEventIds: nextIds }, baseDir);
      return { duplicate: false, matchedRuleId: matched?.id ?? null, action: "ignore" };
    }

    if (matched.action === "enqueue_inbox") {
      const item = await enqueueInboxItem(
        event.spaceId,
        {
          threadId: event.threadId ?? `event-${event.eventId}`,
          kind: matched.inboxKind ?? "blocker",
          ownerId: matched.ownerId ?? "unassigned",
          title: matched.title ? matched.title(event) : `Event: ${event.eventType}`,
          summary: matched.summary ? matched.summary(event) : `Triggered by ${event.source}`,
          payload: event.payload,
        },
        baseDir,
      );
      await writeDedupe(event.spaceId, { ...dedupe, processedEventIds: nextIds }, baseDir);
      return {
        duplicate: false,
        matchedRuleId: matched.id,
        action: "enqueue_inbox",
        inboxItemId: item.id,
      };
    }

    const routineId = matched.routineId ?? matched.id;
    if (callbacks?.onTriggerRoutine) {
      await callbacks.onTriggerRoutine(routineId, event);
    }
    await writeDedupe(event.spaceId, { ...dedupe, processedEventIds: nextIds }, baseDir);
    return {
      duplicate: false,
      matchedRuleId: matched.id,
      action: "trigger_routine",
      routineId,
    };
  });
}
