import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { enqueueInboxItem } from "../inbox/space-inbox.js";
import { recordSpaceCorrection, upsertSpaceEntity } from "../warehouse/space-ontology.js";
import { DEFAULT_SPACE_EVENT_RULES, processSpaceEvent } from "./event-reducer.js";
import { evaluateScriptPromotion, recordWorkflowTrace } from "./meta-loop.js";
import { computeOutcomeScoreboard, recordOutcomeEvent } from "./outcome-scoreboard.js";

describe("P5 engine primitives: outcome scoreboard, event reducers, and meta-loop compression", () => {
  it("reconciles scoreboard metrics, deduplicates proactive events, and gates script promotion on accuracy + token reduction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-primitives-"));
    try {
      // 1. Seed ontology + SME learning + Inbox + Outcome Ledger -> verify Outcome Scoreboard
      await upsertSpaceEntity(
        "brand-alpha",
        {
          id: "offer:annual",
          kind: "offer",
          name: "Annual Plan",
          owner: "owner-growth",
          sourceOfTruth: "stripe",
          updatedBy: "seed",
        },
        dir,
      );
      await recordSpaceCorrection(
        "brand-alpha",
        {
          entity: {
            id: "offer:annual",
            kind: "offer",
            name: "Annual Plan",
            owner: "owner-growth",
            sourceOfTruth: "stripe",
            attributes: { priceUsd: 199 },
            updatedBy: "sme-david",
          },
          prompt: "What is our annual membership price?",
          expectedFields: { priceUsd: 199 },
        },
        dir,
      );
      await enqueueInboxItem(
        "brand-alpha",
        {
          threadId: "t-1",
          kind: "approval",
          ownerId: "owner-growth",
          title: "Launch Q4 angle",
          summary: "Approve paused Meta ad draft",
          payload: { budgetCents: 25000 },
        },
        dir,
      );
      const firstOutcome = await recordOutcomeEvent(
        "brand-alpha",
        {
          id: "run:weekly-growth-1",
          responsibility: "weekly-growth-report",
          status: "completed",
          autonomous: true,
          summary: "Delivered verified workbook with 6 angles",
          inputTokens: 12000,
          outputTokens: 1500,
          modelTurns: 6,
          costUsd: 0.09,
        },
        dir,
      );
      const duplicateOutcome = await recordOutcomeEvent(
        "brand-alpha",
        {
          id: "run:weekly-growth-1",
          responsibility: "weekly-growth-report",
          status: "completed",
          autonomous: true,
          summary: "Duplicate finalization must not double-count",
          inputTokens: 12000,
          outputTokens: 1500,
          modelTurns: 6,
          costUsd: 0.09,
        },
        dir,
      );
      expect(duplicateOutcome.id).toBe(firstOutcome.id);
      await recordOutcomeEvent(
        "brand-alpha",
        {
          responsibility: "ltv-cohort-check",
          status: "blocked",
          autonomous: false,
          summary: "PostHog currency property unmapped",
          inputTokens: 4000,
          outputTokens: 500,
          modelTurns: 2,
          costUsd: 0.03,
        },
        dir,
      );

      const board = await computeOutcomeScoreboard("brand-alpha", dir);
      expect(board.completedTasks).toBe(1);
      expect(board.blockedTasks).toBe(1);
      expect(board.autonomousResolutionRate).toBe(0.5);
      expect(board.pendingApprovals).toBe(1);
      expect(board.goldCaseCount).toBe(1);
      expect(board.totalInputTokens).toBe(16000);
      expect(board.totalCostUsd).toBe(0.12);
      expect(board.recentLearnings[0]?.expectedEntityId).toBe("offer:annual");

      // 2. Event-Driven Proactivity: real signal triggers routine once; duplicate event is ignored; noise stays silent
      const triggeredRoutines: string[] = [];
      const rules = [
        {
          id: "rule-cac-spike",
          source: "mcp" as const,
          eventType: "metric.threshold.crossed",
          predicate: (e: { payload: Record<string, unknown> }) =>
            Number(e.payload.cacUsd ?? 0) > 120,
          action: "trigger_routine" as const,
          routineId: "routine-investigate-cac",
        },
        {
          id: "rule-oauth-expired",
          source: "webhook" as const,
          eventType: "connector.auth_expired",
          action: "enqueue_inbox" as const,
          inboxKind: "reconnect" as const,
          ownerId: "owner-analytics",
          title: () => "Reconnect expired MCP connector",
        },
      ];

      const noise = await processSpaceEvent(
        {
          eventId: "evt-noise",
          spaceId: "brand-alpha",
          source: "mcp",
          eventType: "metric.threshold.crossed",
          payload: { cacUsd: 45 },
          occurredAt: new Date().toISOString(),
        },
        rules,
        {
          onTriggerRoutine: async (id) => {
            triggeredRoutines.push(id);
          },
        },
        dir,
      );
      expect(noise.action).toBe("ignore");
      expect(triggeredRoutines).toEqual([]);

      const signal = await processSpaceEvent(
        {
          eventId: "evt-spike-1",
          spaceId: "brand-alpha",
          source: "mcp",
          eventType: "metric.threshold.crossed",
          payload: { cacUsd: 165 },
          occurredAt: new Date().toISOString(),
        },
        rules,
        {
          onTriggerRoutine: async (id) => {
            triggeredRoutines.push(id);
          },
        },
        dir,
      );
      expect(signal.action).toBe("trigger_routine");
      expect(triggeredRoutines).toEqual(["routine-investigate-cac"]);

      const replay = await processSpaceEvent(
        {
          eventId: "evt-spike-1",
          spaceId: "brand-alpha",
          source: "mcp",
          eventType: "metric.threshold.crossed",
          payload: { cacUsd: 165 },
          occurredAt: new Date().toISOString(),
        },
        rules,
        {
          onTriggerRoutine: async (id) => {
            triggeredRoutines.push(id);
          },
        },
        dir,
      );
      expect(replay.duplicate).toBe(true);
      expect(triggeredRoutines).toEqual(["routine-investigate-cac"]);

      const reconnectEvent = await processSpaceEvent(
        {
          eventId: "evt-auth-1",
          spaceId: "brand-alpha",
          source: "webhook",
          eventType: "connector.auth_expired",
          payload: { connector: "posthog" },
          occurredAt: new Date().toISOString(),
        },
        rules,
        undefined,
        dir,
      );
      expect(reconnectEvent.action).toBe("enqueue_inbox");
      expect(reconnectEvent.inboxItemId).toBeTruthy();

      const defaultReconnect = await processSpaceEvent(
        {
          eventId: "mcp-reconnect:srv-2:rev-1",
          spaceId: "brand-alpha",
          source: "mcp",
          eventType: "mcp.auth_expired",
          payload: {
            serverId: "srv-2",
            serverSlug: "meta-ads",
            ownerId: "owner-1",
            reason: "Token expired",
          },
          occurredAt: new Date().toISOString(),
        },
        DEFAULT_SPACE_EVENT_RULES,
        undefined,
        dir,
      );
      expect(defaultReconnect.duplicate).toBe(false);
      expect(defaultReconnect.action).toBe("enqueue_inbox");
      const duplicateDefaultReconnect = await processSpaceEvent(
        {
          eventId: "mcp-reconnect:srv-2:rev-1",
          spaceId: "brand-alpha",
          source: "mcp",
          eventType: "mcp.auth_expired",
          payload: {
            serverId: "srv-2",
            serverSlug: "meta-ads",
            ownerId: "owner-1",
            reason: "Token expired",
          },
          occurredAt: new Date().toISOString(),
        },
        DEFAULT_SPACE_EVENT_RULES,
        undefined,
        dir,
      );
      expect(duplicateDefaultReconnect.duplicate).toBe(true);

      const webhookBlocker = await processSpaceEvent(
        {
          eventId: "wh-blocker-1",
          spaceId: "brand-alpha",
          source: "webhook",
          eventType: "space.blocker",
          payload: {
            title: "Meta Ads sync blocked",
            summary: "Ad account token revoked",
            ownerId: "owner-1",
          },
          occurredAt: new Date().toISOString(),
        },
        DEFAULT_SPACE_EVENT_RULES,
        undefined,
        dir,
      );
      expect(webhookBlocker.duplicate).toBe(false);
      expect(webhookBlocker.action).toBe("enqueue_inbox");
      expect(webhookBlocker.inboxItemId).toBeTruthy();

      const scheduleBlocker = await processSpaceEvent(
        {
          eventId: "routine-paused:rt-1:2026-12-17T03:00:00.000Z",
          spaceId: "brand-alpha",
          source: "schedule",
          eventType: "routine.paused_after_failures",
          payload: {
            routineId: "rt-1",
            routineName: "Daily Creative Digest",
            summary: "PostHog MCP token expired",
            ownerId: "owner-1",
          },
          occurredAt: new Date().toISOString(),
        },
        DEFAULT_SPACE_EVENT_RULES,
        undefined,
        dir,
      );
      expect(scheduleBlocker.duplicate).toBe(false);
      expect(scheduleBlocker.action).toBe("enqueue_inbox");
      expect(scheduleBlocker.inboxItemId).toBeTruthy();

      const updatedBoard = await computeOutcomeScoreboard("brand-alpha", dir);
      expect(updatedBoard.pendingReconnects).toBe(2);
      expect(updatedBoard.pendingBlockers).toBe(2);

      // 3. Meta-Loop Compression: 3 repeated multi-step runs -> reject accuracy regression, promote 75% token reduction
      const steps = ["query_brand_warehouse", "posthog_query", "export_workbook"];
      for (let i = 0; i < 3; i += 1) {
        const res = await recordWorkflowTrace(
          "brand-alpha",
          {
            workflowKey: "weekly-angle-ltv-sheet",
            steps,
            inputTokens: 40000,
            outputTokens: 4000,
            modelTurns: 8,
            toolCalls: 11,
            costUsd: 0.24,
            verifiedAccuracy: 0.95,
          },
          dir,
        );
        expect(res.eligibleForCompression).toBe(i >= 2);
      }

      const regressed = await evaluateScriptPromotion(
        "brand-alpha",
        {
          workflowKey: "weekly-angle-ltv-sheet",
          scriptName: "weekly_angle_ltv_fast.ts",
          inputTokens: 5000,
          outputTokens: 500,
          modelTurns: 1,
          costUsd: 0.03,
          verifiedAccuracy: 0.8,
        },
        dir,
      );
      expect(regressed.promoted).toBe(false);
      expect(regressed.reason).toBe("accuracy_regression");

      const promoted = await evaluateScriptPromotion(
        "brand-alpha",
        {
          workflowKey: "weekly-angle-ltv-sheet",
          scriptName: "weekly_angle_ltv_verified.ts",
          inputTokens: 8000,
          outputTokens: 800,
          modelTurns: 2,
          costUsd: 0.05,
          verifiedAccuracy: 0.97,
        },
        dir,
      );
      expect(promoted.promoted).toBe(true);
      expect(promoted.record?.tokenReductionPct).toBe(80);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
