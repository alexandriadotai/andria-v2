import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SPACE_ONTOLOGY_MANAGE_TOOL = "space_ontology_manage";
export const SPACE_INBOX_MANAGE_TOOL = "space_inbox_manage";
export const SPACE_SCOREBOARD_READ_TOOL = "space_scoreboard_read";

export const spaceEngineTools: ConnectorTool[] = [
  {
    name: SPACE_ONTOLOGY_MANAGE_TOOL,
    description:
      "Read, resolve, update, or record an SME correction in this space's entity ontology (products, creators, offers, pages, funnels, owners, compliance rules, sources of truth). Corrections also append gold eval cases.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["read", "resolve", "upsert", "record_correction"],
        },
        query: { type: "string", description: "Name or alias to resolve (for action=resolve)." },
        kind: {
          type: "string",
          enum: [
            "product",
            "creator",
            "offer",
            "page",
            "funnel",
            "owner",
            "rule",
            "source_of_truth",
          ],
        },
        id: { type: "string", description: "Stable entity ID (for upsert/record_correction)." },
        name: { type: "string", description: "Canonical entity name." },
        aliases: { type: "array", items: { type: "string" } },
        owner: { type: "string" },
        source_of_truth: { type: "string" },
        freshness_hours: { type: "number" },
        attributes: { type: "object", additionalProperties: true },
        prompt: {
          type: "string",
          description:
            "Natural-language question that triggered the correction (for record_correction).",
        },
        expected_fields: { type: "object", additionalProperties: true },
      },
    },
    readOnly: false,
  },
  {
    name: SPACE_INBOX_MANAGE_TOOL,
    description:
      "List, enqueue, or record an idempotent revision-bound decision on this space's owner-routed Inbox (approvals, blockers, questions, drafts, OAuth reconnects).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "enqueue", "decide"] },
        kind: {
          type: "string",
          enum: ["approval", "blocker", "question", "draft", "reconnect"],
        },
        status: {
          type: "string",
          enum: ["pending", "approved", "rejected", "resolved", "stale"],
        },
        owner_id: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        payload: { type: "object", additionalProperties: true },
        item_id: { type: "string" },
        decision: { type: "string", enum: ["approved", "rejected", "resolved"] },
        idempotency_key: { type: "string" },
        expected_revision_hash: { type: "string" },
        note: { type: "string" },
      },
    },
    readOnly: false,
  },
  {
    name: SPACE_SCOREBOARD_READ_TOOL,
    description:
      "Read this space's responsibility Outcome Scoreboard: completed/blocked tasks, autonomous resolution rate, pending approvals/reconnects, known unknowns, gold-case learnings, and token/cost totals.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    readOnly: true,
  },
];
