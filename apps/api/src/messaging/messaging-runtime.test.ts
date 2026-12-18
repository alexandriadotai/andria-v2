import { deferred } from "@alexandria/core/test-async";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InboundAttachmentStore } from "./inbound-attachments.js";
import { DOWNLOAD_BUDGET_FILES } from "./intake/limits.js";
import {
  createInboundAttachmentStores,
  startMessagingRuntime,
  workspaceChannelBot,
} from "./messaging-runtime.js";

const directMessages = vi.hoisted(() => ({
  prepareHandOff: vi.fn(async () => undefined),
  handOffPending: vi.fn(async () => undefined),
}));

vi.mock("./messaging-inbound.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createMessagingInboundHandler: () =>
    Object.assign(
      vi.fn(async () => undefined),
      directMessages,
    ),
}));

describe("startMessagingRuntime", () => {
  it("resumes only a pending choice on the originating installed workspace DM", async () => {
    const onInbound = vi.fn();
    const answerRunInput = vi.fn();
    const ask = {
      kind: "ask",
      text: "Create the note?",
      status: "pending",
      approvalEffectId: "effect",
      actions: [
        { id: "allow", label: "Approve once" },
        { id: "deny", label: "Reject" },
      ],
    };
    const prisma = {
      messagingIdentity: {
        findUnique: async () => ({
          id: "identity",
          installationId: "install",
          installation: { workspaceId: "T1" },
          dmThreadId: "slack~install:D1:",
          spaceId: "space",
          userId: "owner",
          botId: "bot",
        }),
      },
      user: { findUnique: async () => ({ deactivatedAt: null }) },
      messagingOutbound: {
        findFirst: async ({ where }: { where: { providerHandle: string } }) =>
          where.providerHandle === "1.2" ? { id: "post" } : null,
      },
      message: {
        findFirst: async () => ({ id: "message", blocks: [ask], runId: "run", threadId: "thread" }),
      },
      run: { findFirst: async () => ({ id: "run" }) },
    };
    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: prisma as never,
      events: { answerRunInput } as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: {
        onInbound,
        platforms: () => [{ provider: "slack", capabilities: { interactiveCards: true } }],
        stopReceiving: vi.fn(),
        shutdown: vi.fn(),
        acknowledge: vi.fn(),
        handleWebhook: vi.fn(),
      } as never,
      messagingInstallations: { isActive: async () => true } as never,
      delivery: {} as never,
      teamChat: {} as never,
    });
    const inbound = onInbound.mock.calls[0]![0];
    const choice = { messageId: "message", postId: "1.2", answer: "allow" };
    const event = {
      type: "message",
      isDirect: true,
      provider: "slack",
      from: "T1:U1",
      workspaceId: "T1",
      installationId: "install",
      installationSpaceId: "space",
      threadId: "slack~install:D1",
      approvalChoice: choice,
    };
    for (const override of [
      { isDirect: false },
      { workspaceId: "T2" },
      { installationSpaceId: "other" },
      { threadId: "slack~install:D2" },
      { approvalChoice: { ...choice, postId: "2.3" } },
      { approvalChoice: { ...choice, answer: "always" } },
    ])
      await inbound({ ...event, ...override });
    expect(answerRunInput).not.toHaveBeenCalled();
    await inbound(event);
    ask.status = "answered";
    await inbound(event);
    expect(answerRunInput).toHaveBeenCalledOnce();
    expect(answerRunInput).toHaveBeenCalledWith({
      threadId: "thread",
      runId: "run",
      messageId: "message",
      spaceId: "space",
      answeredByUserId: "owner",
      answer: "allow",
    });
    await runtime.stop();
  });

  it("makes pending settle jobs due soon once receiving stops, before the rest of the stop", async () => {
    const messaging = {
      onInbound: vi.fn(),
      stopReceiving: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
      platforms: () => [],
      acknowledge: vi.fn(),
      handleWebhook: vi.fn(),
    };
    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: {} as never,
      events: {} as never,
      jobs: {} as never,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: messaging as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: {} as never,
    });

    // The app stops receiving early in its shutdown, then drains connections and runs.
    await runtime.stopReceiving();
    expect(directMessages.prepareHandOff).toHaveBeenCalled();
    expect(directMessages.handOffPending).not.toHaveBeenCalled();

    await runtime.stop();
    expect(directMessages.handOffPending).toHaveBeenCalledOnce();
    expect(directMessages.prepareHandOff.mock.invocationCallOrder[0]).toBeLessThan(
      directMessages.handOffPending.mock.invocationCallOrder[0]!,
    );
  });
});

describe("workspaceChannelBot", () => {
  it("follows the bot a channel moved to, even when read as the workspace's old bot", async () => {
    const channels = new Map([
      ["install-1:C1", "bot-new"],
      ["install-1:C3", "bot-archived"],
    ]);
    const prisma = {
      externalConversation: {
        findUnique: async ({
          where,
        }: {
          where: { provider_workspaceId_externalKey: { externalKey: string } };
        }) => {
          const botId = channels.get(where.provider_workspaceId_externalKey.externalKey);
          if (!botId) return null;
          return { botId, bot: { archivedAt: botId === "bot-archived" ? new Date() : null } };
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { externalKey: string };
          data: { botId: string };
        }) => {
          channels.set(where.externalKey, data.botId);
          return { count: 1 };
        },
      },
    };
    const event = (conversationKey: string) => ({
      workspaceId: "T1",
      installationBotId: "bot-old",
      conversationKey,
    });
    expect(await workspaceChannelBot(prisma as never, event("install-1:C1"))).toBe("bot-new");
    // A channel the workspace has not seen yet answers as the workspace's bot.
    expect(await workspaceChannelBot(prisma as never, event("install-1:C2"))).toBe("bot-old");
    // A channel whose own bot was archived goes back to the workspace's bot.
    expect(await workspaceChannelBot(prisma as never, event("install-1:C3"))).toBe("bot-old");
    expect(channels.get("install-1:C3")).toBe("bot-old");
  });
});

describe("createInboundAttachmentStores", () => {
  it("keeps team-chat files out of the direct-message download budget", async () => {
    const stores = createInboundAttachmentStores({
      prisma: { artifact: { findFirst: vi.fn(async () => null) } } as never,
      // Nothing is kept: the test only watches which downloads start.
      artifacts: {
        put: vi.fn(async () => {
          throw new Error("not kept in this test");
        }),
      } as never,
      maxUploadSizeBytes: 10,
    });
    const store = (to: InboundAttachmentStore, name: string, fetch: () => Promise<Uint8Array>) =>
      to({
        spaceId: "space-1",
        userId: "user-1",
        botId: "bot-1",
        attachment: { name, mimeType: "image/jpeg", fetch },
        clientNonce: name,
        downloadTimeoutMs: 60_000,
      });
    // Direct-message files of unreported size fill the budget.
    const held = deferred<Uint8Array>();
    const direct = Array.from({ length: DOWNLOAD_BUDGET_FILES }, (_, index) =>
      store(stores.direct, `photo-${index}.jpg`, () => held.promise),
    );
    const nextDirect = vi.fn(async () => new Uint8Array([1]));
    const teamChat = vi.fn(async () => new Uint8Array([1]));
    const waiting = [
      store(stores.direct, "photo-next.jpg", nextDirect),
      store(stores.teamChat, "channel.jpg", teamChat),
    ];
    // Each ends in the artifact store this test leaves out.
    const ended = Promise.allSettled([...direct, ...waiting]);

    await vi.waitFor(() => expect(teamChat).toHaveBeenCalledOnce());
    expect(nextDirect).not.toHaveBeenCalled();
    held.resolve(new Uint8Array([1]));
    await ended;
    expect(nextDirect).toHaveBeenCalledOnce();
  });
});
