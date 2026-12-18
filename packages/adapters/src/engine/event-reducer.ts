import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bestEffort } from "@alexandria/logging";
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
const EVENT_DEDUPE_DIR = "processed_events";

export const DEFAULT_SPACE_EVENT_RULES: readonly EventReducerRule[] = [
  {
    id: "mcp-auth-expired-reconnect",
    source: "mcp",
    eventType: "mcp.auth_expired",
    action: "enqueue_inbox",
    inboxKind: "reconnect",
    title: (event) =>
      `Reconnect MCP server ${typeof event.payload.serverSlug === "string" ? event.payload.serverSlug : "connector"}`,
    summary: (event) =>
      typeof event.payload.reason === "string"
        ? event.payload.reason
        : "MCP authorization expired. Reconnect this server in MCP settings.",
  },
  {
    id: "webhook-space-blocker",
    source: "webhook",
    eventType: "space.blocker",
    action: "enqueue_inbox",
    inboxKind: "blocker",
    title: (event) =>
      typeof event.payload.title === "string" && event.payload.title.trim()
        ? event.payload.title.trim()
        : "Inbound webhook blocker",
    summary: (event) =>
      typeof event.payload.summary === "string" && event.payload.summary.trim()
        ? event.payload.summary.trim()
        : "Blocker reported by inbound webhook.",
  },
  {
    id: "webhook-space-approval",
    source: "webhook",
    eventType: "space.approval",
    action: "enqueue_inbox",
    inboxKind: "approval",
    title: (event) =>
      typeof event.payload.title === "string" && event.payload.title.trim()
        ? event.payload.title.trim()
        : "Inbound webhook approval request",
    summary: (event) =>
      typeof event.payload.summary === "string" && event.payload.summary.trim()
        ? event.payload.summary.trim()
        : "Approval requested by inbound webhook.",
  },
  {
    id: "schedule-routine-paused-blocker",
    source: "schedule",
    eventType: "routine.paused_after_failures",
    action: "enqueue_inbox",
    inboxKind: "blocker",
    title: (event) =>
      `Paused routine: ${
        typeof event.payload.routineName === "string" && event.payload.routineName.trim()
          ? event.payload.routineName.trim()
          : "scheduled routine"
      }`,
    summary: (event) =>
      typeof event.payload.summary === "string" && event.payload.summary.trim()
        ? event.payload.summary.trim()
        : "Scheduled routine paused after repeated failures.",
  },
];

function legacyDedupePath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), EVENT_DEDUPE_FILENAME);
}

function dedupeDirPath(spaceId: string, baseDir?: string): string {
  return join(resolveBrandWarehouseDir(spaceId, baseDir), EVENT_DEDUPE_DIR);
}

function eventMarkerPath(spaceId: string, eventId: string, baseDir?: string): string {
  const digest = createHash("sha256").update(eventId).digest("hex");
  return join(dedupeDirPath(spaceId, baseDir), `${digest}.json`);
}

async function inLegacyDedupe(
  spaceId: string,
  eventId: string,
  baseDir?: string,
): Promise<boolean> {
  try {
    const raw = await readFile(legacyDedupePath(spaceId, baseDir), "utf-8");
    const parsed = JSON.parse(raw) as Partial<EventDedupeStore>;
    return parsed.version === 1 && Array.isArray(parsed.processedEventIds)
      ? parsed.processedEventIds.includes(eventId)
      : false;
  } catch {
    return false;
  }
}

/** Atomically claim `eventId` across worker processes via hard link. Returns false if already claimed. */
async function claimEventId(spaceId: string, eventId: string, baseDir?: string): Promise<boolean> {
  if (await inLegacyDedupe(spaceId, eventId, baseDir)) return false;
  const dir = dedupeDirPath(spaceId, baseDir);
  await mkdir(dir, { recursive: true });
  const target = eventMarkerPath(spaceId, eventId, baseDir);
  const tempPath = join(dir, `.${randomUUID()}.tmp`);
  await writeFile(
    tempPath,
    `${JSON.stringify({ eventId, claimedAt: new Date().toISOString() })}\n`,
    "utf-8",
  );
  try {
    await link(tempPath, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await bestEffort("remove temp event marker", unlink(tempPath));
  }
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
  const matched = rules.find(
    (rule) =>
      rule.source === event.source &&
      rule.eventType === event.eventType &&
      (rule.predicate ? rule.predicate(event) : true),
  );

  if (matched?.action === "enqueue_inbox") {
    // Check existing claim first; if unclaimed, persist deterministic inbox item BEFORE claiming
    // so a crash mid-delivery never strands an unclaimed item behind a durable dedupe marker.
    const markerFile = eventMarkerPath(event.spaceId, event.eventId, baseDir);
    if (await inLegacyDedupe(event.spaceId, event.eventId, baseDir)) {
      return { duplicate: true, matchedRuleId: null, action: "ignore" };
    }
    try {
      await readFile(markerFile, "utf-8");
      return { duplicate: true, matchedRuleId: null, action: "ignore" };
    } catch {
      // Not yet claimed.
    }
    const payloadOwner =
      typeof event.payload.ownerId === "string" && event.payload.ownerId.trim()
        ? event.payload.ownerId.trim()
        : undefined;
    const deterministicId = `inbox_${createHash("sha256").update(event.eventId).digest("hex").slice(0, 24)}`;
    const item = await enqueueInboxItem(
      event.spaceId,
      {
        id: deterministicId,
        threadId: event.threadId ?? `event-${event.eventId}`,
        kind: matched.inboxKind ?? "blocker",
        ownerId: matched.ownerId ?? payloadOwner ?? "unassigned",
        title: matched.title ? matched.title(event) : `Event: ${event.eventType}`,
        summary: matched.summary ? matched.summary(event) : `Triggered by ${event.source}`,
        payload: event.payload,
      },
      baseDir,
    );
    const claimed = await claimEventId(event.spaceId, event.eventId, baseDir);
    if (!claimed) {
      return { duplicate: true, matchedRuleId: null, action: "ignore" };
    }
    return {
      duplicate: false,
      matchedRuleId: matched.id,
      action: "enqueue_inbox",
      inboxItemId: item.id,
    };
  }

  const claimed = await claimEventId(event.spaceId, event.eventId, baseDir);
  if (!claimed) {
    return { duplicate: true, matchedRuleId: null, action: "ignore" };
  }

  if (!matched || matched.action === "ignore") {
    return { duplicate: false, matchedRuleId: matched?.id ?? null, action: "ignore" };
  }

  try {
    const routineId = matched.routineId ?? matched.id;
    if (callbacks?.onTriggerRoutine) {
      await callbacks.onTriggerRoutine(routineId, event);
    }
    return {
      duplicate: false,
      matchedRuleId: matched.id,
      action: "trigger_routine",
      routineId,
    };
  } catch (error) {
    await bestEffort(
      "release failed event marker",
      unlink(eventMarkerPath(event.spaceId, event.eventId, baseDir)),
    );
    throw error;
  }
}
