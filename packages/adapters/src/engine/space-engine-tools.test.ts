import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import {
  SPACE_INBOX_MANAGE_TOOL,
  SPACE_ONTOLOGY_MANAGE_TOOL,
  SPACE_SCOREBOARD_READ_TOOL,
} from "./space-engine.tool-definition.js";
import { spaceEngineToolHandlers } from "./space-engine-tools.js";

async function invokeTool(
  toolName: string,
  args: Record<string, unknown>,
  spaceId: string,
): Promise<Record<string, unknown>> {
  const handler = spaceEngineToolHandlers[toolName];
  if (!handler) throw new Error(`Missing handler for ${toolName}`);
  let output: unknown;
  const ctx = {
    run: { spaceId, userId: "user-owner", threadId: "thread-slack-1" },
  } as unknown as RunContext;
  await handler(ctx, {
    args,
    finish(result: unknown) {
      output = result;
      return { output: result };
    },
  } as never);
  return output as Record<string, unknown>;
}

describe("spaceEngineToolHandlers runtime wiring", () => {
  it("executes ontology correction, inbox approval, and scoreboard read within isolated spaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-engine-tools-"));
    vi.stubEnv("BRAND_WAREHOUSE_DIR", dir);
    try {
      const correction = await invokeTool(
        SPACE_ONTOLOGY_MANAGE_TOOL,
        {
          action: "record_correction",
          id: "offer:annual",
          kind: "offer",
          name: "Annual Membership",
          aliases: ["yearly"],
          owner: "owner-growth",
          source_of_truth: "stripe",
          attributes: { priceUsd: 199 },
          prompt: "What is our yearly membership price?",
        },
        "space-alpha",
      );
      expect(correction.ok).toBe(true);

      // Partial update preserves existing aliases, owner, sourceOfTruth, and unchanged attributes
      await invokeTool(
        SPACE_ONTOLOGY_MANAGE_TOOL,
        {
          action: "upsert",
          id: "offer:annual",
          kind: "offer",
          name: "Annual Membership",
          attributes: { discountPct: 20 },
        },
        "space-alpha",
      );

      const resolved = await invokeTool(
        SPACE_ONTOLOGY_MANAGE_TOOL,
        { action: "resolve", query: "yearly", kind: "offer" },
        "space-alpha",
      );
      const resolvedEntity = resolved.entity as {
        id: string;
        owner: string | null;
        sourceOfTruth: string | null;
        attributes: Record<string, unknown>;
      } | null;
      expect(resolvedEntity?.id).toBe("offer:annual");
      expect(resolvedEntity?.owner).toBe("owner-growth");
      expect(resolvedEntity?.sourceOfTruth).toBe("stripe");
      expect(resolvedEntity?.attributes).toEqual({ priceUsd: 199, discountPct: 20 });

      const enqueued = await invokeTool(
        SPACE_INBOX_MANAGE_TOOL,
        {
          action: "enqueue",
          kind: "approval",
          owner_id: "owner-growth",
          title: "Publish Q4 ad",
          summary: "Launch paused Meta ad draft",
          payload: { budgetCents: 50000 },
        },
        "space-alpha",
      );
      expect(enqueued.ok).toBe(true);
      const item = enqueued.item as { id: string; revisionHash: string };

      const decided = await invokeTool(
        SPACE_INBOX_MANAGE_TOOL,
        {
          action: "decide",
          item_id: item.id,
          decision: "approved",
          idempotency_key: "slack-btn-1",
          expected_revision_hash: item.revisionHash,
        },
        "space-alpha",
      );
      expect(decided.ok).toBe(true);
      expect(decided.alreadyApplied).toBe(false);

      const boardAlpha = await invokeTool(SPACE_SCOREBOARD_READ_TOOL, {}, "space-alpha");
      expect(boardAlpha.goldCaseCount).toBe(1);
      expect(boardAlpha.pendingApprovals).toBe(0);

      // Cross-space isolation check
      const boardBeta = await invokeTool(SPACE_SCOREBOARD_READ_TOOL, {}, "space-beta");
      expect(boardBeta.goldCaseCount).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
