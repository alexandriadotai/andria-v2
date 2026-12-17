import { decideInboxItem, enqueueInboxItem, listSpaceInbox } from "../inbox/space-inbox.js";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import {
  computeKnownUnknowns,
  readSpaceOntology,
  recordSpaceCorrection,
  resolveSpaceEntity,
  upsertSpaceEntity,
} from "../warehouse/space-ontology.js";
import { computeOutcomeScoreboard } from "./outcome-scoreboard.js";
import {
  SPACE_INBOX_MANAGE_TOOL,
  SPACE_ONTOLOGY_MANAGE_TOOL,
  SPACE_SCOREBOARD_READ_TOOL,
} from "./space-engine.tool-definition.js";

const VALID_KINDS = new Set([
  "product",
  "creator",
  "offer",
  "page",
  "owner",
  "rule",
  "source_of_truth",
] as const);

type EntityKind = "product" | "creator" | "offer" | "page" | "owner" | "rule" | "source_of_truth";

const VALID_INBOX_KINDS = new Set([
  "approval",
  "blocker",
  "question",
  "draft",
  "reconnect",
] as const);

type InboxKind = "approval" | "blocker" | "question" | "draft" | "reconnect";

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value));
}

function asPrimitives(input: unknown): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(asRecord(input))) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return out;
}

export const spaceEngineToolHandlers: ToolHandlers = {
  async [SPACE_ONTOLOGY_MANAGE_TOOL](ctx, call) {
    const args = asRecord(call.args);
    const action = typeof args.action === "string" ? args.action : "";
    const spaceId = ctx.run.spaceId;

    if (action === "read") {
      const [ontology, knownUnknowns] = await Promise.all([
        readSpaceOntology(spaceId),
        computeKnownUnknowns(spaceId),
      ]);
      return call.finish({ ontology, knownUnknowns });
    }

    if (action === "resolve") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return call.finish({ error: "query is required for resolve" });
      const kind =
        typeof args.kind === "string" && VALID_KINDS.has(args.kind as EntityKind)
          ? (args.kind as EntityKind)
          : undefined;
      const entity = await resolveSpaceEntity(spaceId, query, kind);
      return call.finish({ entity });
    }

    if (action === "upsert" || action === "record_correction") {
      const id = typeof args.id === "string" ? args.id.trim() : "";
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const kind =
        typeof args.kind === "string" && VALID_KINDS.has(args.kind as EntityKind)
          ? (args.kind as EntityKind)
          : null;
      if (!id || !name || !kind) {
        return call.finish({ error: "id, name, and valid kind are required" });
      }
      const current = await readSpaceOntology(spaceId);
      const existing = current.entities.find((entry) => entry.id === id);
      const incomingAliases = Array.isArray(args.aliases)
        ? args.aliases.filter((a): a is string => typeof a === "string")
        : undefined;
      const mergedAliases = incomingAliases
        ? Array.from(new Set([...(existing?.aliases ?? []), ...incomingAliases]))
        : existing?.aliases;
      const entityInput = {
        id,
        kind,
        name,
        aliases: mergedAliases,
        owner: typeof args.owner === "string" ? args.owner : (existing?.owner ?? undefined),
        sourceOfTruth:
          typeof args.source_of_truth === "string"
            ? args.source_of_truth
            : (existing?.sourceOfTruth ?? undefined),
        freshnessHours:
          typeof args.freshness_hours === "number"
            ? args.freshness_hours
            : (existing?.freshnessHours ?? undefined),
        attributes: {
          ...(existing?.attributes ?? {}),
          ...asPrimitives(args.attributes),
        },
        updatedBy: ctx.run.userId,
      };

      if (action === "upsert") {
        const ontology = await upsertSpaceEntity(spaceId, entityInput);
        return call.finish({ ok: true, entityCount: ontology.entities.length });
      }

      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return call.finish({ error: "prompt is required for record_correction" });
      const res = await recordSpaceCorrection(spaceId, {
        entity: entityInput,
        prompt,
        expectedFields: asPrimitives(args.expected_fields ?? args.attributes),
      });
      return call.finish({ ok: true, goldCase: res.goldCase });
    }

    return call.finish({ error: `Unknown ontology action: ${action}` });
  },

  async [SPACE_INBOX_MANAGE_TOOL](ctx, call) {
    const args = asRecord(call.args);
    const action = typeof args.action === "string" ? args.action : "";
    const spaceId = ctx.run.spaceId;

    if (action === "list") {
      const items = await listSpaceInbox(spaceId, {
        ownerId: typeof args.owner_id === "string" ? args.owner_id : undefined,
        kind:
          typeof args.kind === "string" && VALID_INBOX_KINDS.has(args.kind as InboxKind)
            ? (args.kind as InboxKind)
            : undefined,
        status:
          typeof args.status === "string" &&
          ["pending", "approved", "rejected", "resolved", "stale"].includes(args.status)
            ? (args.status as "pending" | "approved" | "rejected" | "resolved" | "stale")
            : undefined,
      });
      return call.finish({ items });
    }

    if (action === "enqueue") {
      const kind =
        typeof args.kind === "string" && VALID_INBOX_KINDS.has(args.kind as InboxKind)
          ? (args.kind as InboxKind)
          : null;
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      const ownerId = typeof args.owner_id === "string" ? args.owner_id.trim() : ctx.run.userId;
      if (!kind || !title || !summary) {
        return call.finish({ error: "kind, title, and summary are required for enqueue" });
      }
      const payload = asRecord(args.payload);
      const item = await enqueueInboxItem(spaceId, {
        threadId: ctx.run.threadId,
        kind,
        ownerId,
        title,
        summary,
        payload,
      });
      return call.finish({ ok: true, item });
    }

    if (action === "decide") {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const decision =
        typeof args.decision === "string" &&
        ["approved", "rejected", "resolved"].includes(args.decision)
          ? (args.decision as "approved" | "rejected" | "resolved")
          : null;
      const idempotencyKey =
        typeof args.idempotency_key === "string" ? args.idempotency_key.trim() : "";
      if (!itemId || !decision || !idempotencyKey) {
        return call.finish({ error: "item_id, decision, and idempotency_key are required" });
      }
      const result = await decideInboxItem(spaceId, {
        itemId,
        decision,
        actorId: ctx.run.userId,
        idempotencyKey,
        expectedRevisionHash:
          typeof args.expected_revision_hash === "string" ? args.expected_revision_hash : undefined,
        note: typeof args.note === "string" ? args.note : undefined,
      });
      return call.finish(result);
    }

    return call.finish({ error: `Unknown inbox action: ${action}` });
  },

  async [SPACE_SCOREBOARD_READ_TOOL](ctx, call) {
    const scoreboard = await computeOutcomeScoreboard(ctx.run.spaceId);
    return call.finish(scoreboard);
  },
};
