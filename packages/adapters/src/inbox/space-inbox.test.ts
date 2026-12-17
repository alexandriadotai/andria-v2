import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeRevisionHash,
  decideInboxItem,
  enqueueInboxItem,
  executeApprovedInboxItem,
  listSpaceInbox,
} from "./space-inbox.js";

describe("space-inbox revision binding, idempotency, and durable resume", () => {
  it("routes multi-action approvals, rejects post-approval edits, deduplicates callbacks, and resumes reconnects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-inbox-"));
    try {
      const adPayload = { campaign: "Q4_Launch", budgetCents: 50000, status: "PAUSED" };
      const emailPayload = { audience: "new-signups", subject: "Welcome aboard" };

      const adApproval = await enqueueInboxItem(
        "brand-alpha",
        {
          threadId: "thread-1",
          kind: "approval",
          ownerId: "owner-media",
          title: "Publish paused Meta ad",
          summary: "Create PAUSED ad set with $500 daily budget",
          payload: adPayload,
        },
        dir,
      );
      const emailApproval = await enqueueInboxItem(
        "brand-alpha",
        {
          threadId: "thread-1",
          kind: "approval",
          ownerId: "owner-lifecycle",
          title: "Send welcome email",
          summary: "Schedule welcome sequence for new signups",
          payload: emailPayload,
        },
        dir,
      );
      const reconnect = await enqueueInboxItem(
        "brand-alpha",
        {
          threadId: "thread-2",
          kind: "reconnect",
          ownerId: "owner-analytics",
          title: "Reconnect PostHog MCP",
          summary: "OAuth token expired during cohort read",
          payload: { connector: "posthog", reason: "auth_expired" },
        },
        dir,
      );

      // Owner-scoped Inbox routing + strict space isolation
      const mediaQueue = await listSpaceInbox("brand-alpha", { ownerId: "owner-media" }, dir);
      expect(mediaQueue.map((item) => item.id)).toEqual([adApproval.id]);
      expect(await listSpaceInbox("brand-beta", undefined, dir)).toEqual([]);

      // Approve ad action with exact revision hash; duplicate callback is idempotent
      const firstDecision = await decideInboxItem(
        "brand-alpha",
        {
          itemId: adApproval.id,
          decision: "approved",
          actorId: "owner-media",
          idempotencyKey: "slack-click-1",
          expectedRevisionHash: computeRevisionHash(adPayload),
        },
        dir,
      );
      expect(firstDecision.ok).toBe(true);
      expect(firstDecision.alreadyApplied).toBe(false);

      const duplicateDecision = await decideInboxItem(
        "brand-alpha",
        {
          itemId: adApproval.id,
          decision: "approved",
          actorId: "owner-media",
          idempotencyKey: "slack-click-1",
          expectedRevisionHash: computeRevisionHash(adPayload),
        },
        dir,
      );
      expect(duplicateDecision.ok).toBe(true);
      expect(duplicateDecision.alreadyApplied).toBe(true);

      // Execute approved item once; duplicate execution after worker restart does not re-run side effect
      let sideEffects = 0;
      const exec1 = await executeApprovedInboxItem(
        "brand-alpha",
        { itemId: adApproval.id, currentPayload: adPayload, executionKey: "exec-1" },
        async () => {
          sideEffects += 1;
          return "ad_123";
        },
        dir,
      );
      expect(exec1.ok).toBe(true);
      expect(exec1.alreadyExecuted).toBe(false);
      expect(exec1.result).toBe("ad_123");

      const execReplay = await executeApprovedInboxItem(
        "brand-alpha",
        { itemId: adApproval.id, currentPayload: adPayload, executionKey: "exec-1" },
        async () => {
          sideEffects += 1;
          return "ad_duplicate";
        },
        dir,
      );
      expect(execReplay.ok).toBe(true);
      expect(execReplay.alreadyExecuted).toBe(true);
      expect(sideEffects).toBe(1);

      // Approve email, then mutate payload before execution -> must reject & mark stale
      const emailDecision = await decideInboxItem(
        "brand-alpha",
        {
          itemId: emailApproval.id,
          decision: "approved",
          actorId: "owner-lifecycle",
          idempotencyKey: "slack-click-2",
          expectedRevisionHash: emailApproval.revisionHash,
        },
        dir,
      );
      expect(emailDecision.ok).toBe(true);

      const tamperedExec = await executeApprovedInboxItem(
        "brand-alpha",
        {
          itemId: emailApproval.id,
          currentPayload: { ...emailPayload, audience: "all-customers" },
          executionKey: "exec-email-1",
        },
        async () => {
          sideEffects += 1;
          return "should-never-run";
        },
        dir,
      );
      expect(tamperedExec.ok).toBe(false);
      expect(tamperedExec.reason).toBe("revision_mismatch");
      expect(tamperedExec.item?.status).toBe("stale");
      expect(sideEffects).toBe(1);

      // OAuth reconnect item persists on disk and resolves idempotently on callback
      const pendingReconnects = await listSpaceInbox(
        "brand-alpha",
        { kind: "reconnect", status: "pending" },
        dir,
      );
      expect(pendingReconnects.map((item) => item.id)).toEqual([reconnect.id]);

      const resolvedReconnect = await decideInboxItem(
        "brand-alpha",
        {
          itemId: reconnect.id,
          decision: "resolved",
          actorId: "owner-analytics",
          idempotencyKey: "oauth-callback-1",
        },
        dir,
      );
      expect(resolvedReconnect.ok).toBe(true);
      expect(resolvedReconnect.item?.status).toBe("resolved");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
