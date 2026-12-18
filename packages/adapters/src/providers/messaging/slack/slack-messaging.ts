import { AsyncLocalStorage } from "node:async_hooks";
import { replaceBareMentions } from "@chat-adapter/shared";
import type { SlackAdapter } from "@chat-adapter/slack";
import type {
  MessagingCapabilities,
  MessagingInboundMessage,
  MessagingOutbound,
} from "@rakazo/adapter-kit";
import type { ReplyPresentation } from "@rakazo/contracts";
import { getLastThreadQuestion } from "@rakazo/core/visual-thread-state";
import { bestEffort } from "@rakazo/logging";
import type { Adapter } from "chat";
import { convertEmojiPlaceholders } from "chat";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  MESSAGING_SEND_TIMEOUT_MS,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { boundInboundMarkdown } from "../../../messaging/webhook-drain.js";
import type { PersistedCarouselState, PersistedCreatorCard } from "./creator-action-gate.js";
import { andriaActionGate, evaluateCreatorDueDiligence } from "./creator-action-gate.js";
import { slackCardBlocks } from "./slack-card.js";
import {
  buildSlackChartMessageBlocks,
  hasRichSlackFormatting,
  stripChartTags,
} from "./slack-charts.js";
import {
  executiveChartSources,
  extractExecutiveVisualSpecFromBody,
  renderExecutiveChartPng,
  uploadExecutiveChartToSlack,
} from "./slack-executive-chart.js";
import { buildSlackQuestionAck, buildSlackThinkingStatus } from "./slack-thinking-status.js";

/** What Slack supports, for both the deployment's own bot and workspace installs. */
export const SLACK_MESSAGING_CAPABILITIES: MessagingCapabilities = {
  direct: true,
  groups: true,
  receipt: "typing",
  broadcastReply: true,
  messageLinks: true,
  deleteOwnMessage: true,
  files: true,
  interactiveCards: true,
};

/**
 * A Slack message timestamp. Anything else is refused before the adapter sees it: its
 * `ephemeral:` ids would make a delete post to the URL they carry.
 */
const SLACK_MESSAGE_TS_RE = /^\d+\.\d+$/;

/** A request Slack would refuse every time, caught before it is sent. */
class SlackRequestError extends Error {
  override readonly name = "SlackRequestError";
}

export const slackMessaging = defineMessagingPlatform({
  env: {
    slackBotToken: { name: "SLACK_BOT_TOKEN", required: true },
    slackSigningSecret: { name: "SLACK_SIGNING_SECRET", required: true },
  },
  mount(env) {
    const config = {
      botToken: env.slackBotToken,
      signingSecret: env.slackSigningSecret,
      // WebClient defaults to ten retries over ~30 minutes with no timeout,
      // sleeping through rate limits; that duplicates posts and stalls the
      // outbox. Fail fast and let the outbox back off (honouring retryAfter).
      webClientOptions: {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        timeout: MESSAGING_SEND_TIMEOUT_MS,
      },
    };
    let loaded: SlackAdapter | undefined;
    // Set while a post should also show in the channel; the adapter has no option for it.
    const richReply = new AsyncLocalStorage<ReplyPresentation>();
    const broadcastReply = new AsyncLocalStorage<boolean>();
    const adapter = lazyChatAdapter("slack", async () => {
      const { createSlackAdapter } = await import("@chat-adapter/slack");
      const slack = createSlackAdapter(config);
      // The adapter posts through this client, whichever workspace token it resolves.
      const { chat } = (slack as unknown as { _client: Pick<SlackAdapter["client"], "chat"> })
        ._client;
      const postMessage = chat.postMessage.bind(chat);
      chat.postMessage = ((args: Parameters<typeof postMessage>[0]) =>
        postMessage(
          broadcastReply.getStore() ? ({ ...args, reply_broadcast: true } as typeof args) : args,
        )) as typeof chat.postMessage;
      boundInboundMarkdown(slack);
      // Slack's reactions.add fails with already_reacted when a replayed inbound reacts twice.
      const addReaction = slack.addReaction.bind(slack);
      const origPostMessage = slack.postMessage.bind(slack);
      const activeStatusTs = new Map<string, string>();
      const ackedMessages = new Set<string>();
      const markAcked = (key: string): boolean => {
        if (ackedMessages.has(key)) return false;
        ackedMessages.add(key);
        if (ackedMessages.size > 200) {
          const first = ackedMessages.values().next().value;
          if (first) ackedMessages.delete(first);
        }
        return true;
      };
      // Dynamic per-question status copy is computed in startTyping via buildSlackThinkingStatus.
      const setAssistantStatus = async (
        channelId: string,
        threadTs: string,
        status: string,
        loadingMessages?: string[],
      ) => {
        await bestEffort(
          "Slack delivery",
          fetch("https://slack.com/api/assistant.threads.setStatus", {
            method: "POST",
            headers: {
              authorization: `Bearer ${env.slackBotToken}`,
              "content-type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({
              channel_id: channelId,
              thread_ts: threadTs,
              status,
              ...(loadingMessages && loadingMessages.length > 0
                ? { loading_messages: loadingMessages }
                : {}),
            }),
            signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
          }),
        );
      };
      const clearStatusForThread = async (threadId: string) => {
        const parts = threadId.split(":");
        const channelId = parts[1];
        if (!channelId) return;
        const ts = parts[2] || activeStatusTs.get(channelId);
        if (!ts) return;
        activeStatusTs.delete(channelId);
        await setAssistantStatus(channelId, ts, "");
      };
      const deleteMessage = slack.deleteMessage.bind(slack);
      Object.assign(slack, {
        addReaction: (threadId, messageId, emoji) =>
          addReaction(threadId, messageId, emoji).catch((error: unknown) => {
            if (slackPlatformError(error) !== "already_reacted") throw error;
          }),
        startTyping: async (threadId: string, status?: string) => {
          const parts = threadId.split(":");
          const channelId = parts[1];
          const threadTs = parts[2] || status;
          if (!channelId || !threadTs) return;
          activeStatusTs.set(channelId, threadTs);
          const question = getLastThreadQuestion(threadId);
          const thinking = buildSlackThinkingStatus(question);
          const messageTs = status && SLACK_MESSAGE_TS_RE.test(status) ? status : threadTs;
          const isFirstAck = markAcked(`${channelId}:${messageTs}`);
          if (isFirstAck) {
            const ackText = buildSlackQuestionAck(question);
            const reaction = slack.addReaction(threadId, messageTs, "eyes");
            // Post the acknowledgement before setting assistant status because Slack clears
            // thread status whenever the app posts a message into the same thread.
            const ackPost = ackText
              ? bestEffort(
                  "Slack delivery",
                  fetch("https://slack.com/api/chat.postMessage", {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${env.slackBotToken}`,
                      "content-type": "application/json; charset=utf-8",
                    },
                    body: JSON.stringify({
                      channel: channelId,
                      ...(parts[2] ? { thread_ts: parts[2] } : {}),
                      text: ackText,
                    }),
                    signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
                  }),
                )
              : Promise.resolve();
            const [reactionResult] = await Promise.allSettled([reaction, ackPost]);
            await setAssistantStatus(
              channelId,
              threadTs,
              thinking.status,
              thinking.loadingMessages,
            );
            if (reactionResult.status === "rejected") throw reactionResult.reason;
            return;
          }
          await setAssistantStatus(channelId, threadTs, thinking.status, thinking.loadingMessages);
        },
        postMessage: async (threadId: string, message: Parameters<Adapter["postMessage"]>[1]) => {
          try {
            const msgObj = typeof message === "string" ? null : asRecord(message);
            if (Array.isArray(msgObj?.files) && msgObj.files.length)
              return origPostMessage(threadId, message);
            const bodyText =
              typeof message === "string"
                ? message
                : (stringField(msgObj ?? {}, "markdown") ?? stringField(msgObj ?? {}, "raw") ?? "");
            const hasCarousel = bodyText.includes("[CREATOR_ACTION:");
            const presentation = richReply.getStore();
            const hasRich = !!presentation || hasRichSlackFormatting(bodyText);
            if (!hasCarousel && !hasRich) {
              return await origPostMessage(threadId, message);
            }
            const parts = threadId.split(":");
            const channelId = parts[1];
            const threadTs = parts[2];
            if (!channelId) return await origPostMessage(threadId, message);
            const chartCtx = { presentation, threadId, question: getLastThreadQuestion(threadId) };
            const blocks =
              hasCarousel && hasRich
                ? [
                    ...buildCreatorActionBlocks(stripChartTags(bodyText)),
                    ...buildSlackChartMessageBlocks(bodyText, chartCtx).filter(
                      (b) =>
                        asRecord(b)?.type === "image" &&
                        typeof (b as { image_url?: unknown }).image_url === "string" &&
                        (b as { image_url: string }).image_url.length <= 3000,
                    ),
                  ]
                : hasCarousel
                  ? buildCreatorActionBlocks(bodyText)
                  : buildSlackChartMessageBlocks(bodyText, chartCtx);
            const fallbackText = stripChartTags(bodyText).replace(
              /\[CREATOR_ACTION:([^|\]]+)\|([^|\]]*)\|?([^\]]*)\]/g,
              "$1 — $2",
            );
            const sources = executiveChartSources(bodyText);
            const images = blocks.filter((b) => asRecord(b)?.type === "image");
            const uploaded = new Set<unknown>();
            // Preserve the existing renderer for complex series or a partial parse.
            if (
              env.slackBotToken &&
              !broadcastReply.getStore() &&
              (sources.length === 1 || sources.length === images.length)
            ) {
              for (const [index, source] of sources.entries()) {
                const spec = extractExecutiveVisualSpecFromBody(
                  source,
                  sources.length === 1 ? presentation?.chart : undefined,
                );
                if (!spec) continue;
                try {
                  const pngBuffer = await renderExecutiveChartPng(spec);
                  const result = await uploadExecutiveChartToSlack({
                    token: env.slackBotToken,
                    channel: channelId,
                    threadTs,
                    pngBuffer,
                    title: spec.actionTitle,
                  });
                  if (result.ok) uploaded.add(images[index]);
                } catch {
                  // Keep only this image's fallback when a native upload fails.
                }
              }
            }
            const finalBlocks = blocks.filter((b) => !uploaded.has(b));
            const res = await fetch("https://slack.com/api/chat.postMessage", {
              method: "POST",
              headers: {
                authorization: `Bearer ${env.slackBotToken}`,
                "content-type": "application/json; charset=utf-8",
              },
              body: JSON.stringify({
                channel: channelId,
                ...(threadTs ? { thread_ts: threadTs } : {}),
                ...(broadcastReply.getStore() ? { reply_broadcast: true } : {}),
                text: fallbackText || "Chart update",
                blocks: finalBlocks,
              }),
              signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
            });
            const data = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string };
            if (!res.ok || !data.ok)
              return await origPostMessage(threadId, fallbackText || "Chart update");
            return { id: data.ts ?? "", threadId, raw: data };
          } finally {
            await clearStatusForThread(threadId);
          }
        },
        deleteMessage: async (threadId, messageId) => {
          if (!SLACK_MESSAGE_TS_RE.test(messageId))
            throw new SlackRequestError("Invalid Slack message timestamp");
          // A message already gone is what the delete asked for.
          await deleteMessage(threadId, messageId).catch((error: unknown) => {
            if (slackPlatformError(error) !== "message_not_found") throw error;
          });
        },
      } satisfies Pick<Adapter, "addReaction" | "startTyping" | "postMessage" | "deleteMessage">);
      loaded = slack;
      return slack;
    });
    // The surface initializes the adapter before calling these.
    const slackClient = () => {
      if (!loaded) throw new Error("Slack adapter is not initialized");
      return loaded;
    };
    return {
      provider: "slack",
      outbound: slackOutbound,
      capabilities: SLACK_MESSAGING_CAPABILITIES,
      adapter,
      postCard: async (threadId, body, card) => {
        const [, channel, thread_ts] = threadId.split(":");
        const result = await fetch("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: {
            authorization: "Bearer " + env.slackBotToken,
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            channel,
            thread_ts: thread_ts || undefined,
            text: body,
            blocks: slackCardBlocks(body, card),
            unfurl_links: false,
          }),
          signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
        });
        const data = (await result.json()) as { ok?: boolean; ts?: string };
        if (!result.ok || !data.ok || !data.ts) throw new Error("Slack card delivery failed");
        return { handle: data.ts };
      },
      postBlocks: async (channelId, text, blocks, threadTs) => {
        const res = await bestEffort(
          "Slack delivery",
          fetch("https://slack.com/api/chat.postMessage", {
            method: "POST",
            headers: {
              authorization: "Bearer " + env.slackBotToken,
              "content-type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({
              channel: channelId,
              ...(threadTs ? { thread_ts: threadTs } : {}),
              text,
              blocks,
            }),
            signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
          }),
        );
        if (!res || !res.ok) return false;
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
        return data.ok === true;
      },
      fetchChannelName: slackChannelNames(adapter),
      enrichTeamRoom: enrichSlackTeamRoom,
      redeliveryKeys: slackRedeliveryKeys,
      isPermanentSendError: (error) =>
        error instanceof SlackRequestError ||
        SLACK_PERMANENT_ERRORS.has(slackPlatformError(error) ?? ""),
      postPresentation: async (threadId, body, presentation) => {
        const sent = await richReply.run(presentation, () =>
          slackClient().postMessage(threadId, body),
        );
        return { id: sent.id };
      },
      postBroadcast: async (threadId, message, presentation) => {
        const slack = slackClient();
        if (!slack.decodeThreadId(threadId).threadTs)
          throw new SlackRequestError("Only a thread reply can be broadcast");
        // The adapter's own post resolves mentions and formats the message as any reply.
        const sent = await broadcastReply.run(true, () =>
          presentation
            ? richReply.run(presentation, () => slack.postMessage(threadId, message))
            : slack.postMessage(threadId, message),
        );
        return { id: typeof sent.id === "string" ? sent.id : "" };
      },
      getMessageLink: async (threadId, handle) => {
        if (!SLACK_MESSAGE_TS_RE.test(handle)) return null;
        const slack = slackClient();
        const { channel } = slack.decodeThreadId(threadId);
        const result = await slack.client.chat
          .getPermalink({ token: env.slackBotToken, channel, message_ts: handle })
          .catch((error: unknown) => {
            if (SLACK_MISSING_MESSAGE_ERRORS.has(slackPlatformError(error) ?? "")) return null;
            throw error;
          });
        return httpsUrl(result?.permalink);
      },
    };
  },
});

/** How long a looked-up channel name is reused, so a rename shows within the hour. */
const SLACK_CHANNEL_NAME_TTL_MS = 60 * 60_000;

/**
 * Slack events carry only a channel id, so its name comes from `conversations.info`, once per
 * channel and hour. A lookup still running is shared; a failed one is tried again next message.
 */
export function slackChannelNames(
  adapter: Pick<Adapter, "channelIdFromThreadId" | "fetchChannelInfo">,
  now = Date.now,
): (threadId: string) => Promise<string | null> {
  const names = new Map<string, { name: Promise<string | null>; expiresAt: number }>();
  return (threadId) => {
    const channelId = adapter.channelIdFromThreadId(threadId);
    const cached = names.get(channelId);
    if (cached && cached.expiresAt > now()) return cached.name;
    if (!adapter.fetchChannelInfo) return Promise.resolve(null);
    // A group DM has a generated name, not one anyone chose.
    const name = adapter
      .fetchChannelInfo(channelId)
      .then((info) => (info.isDM ? null : (info.name ?? null)));
    const entry = { name, expiresAt: now() + SLACK_CHANNEL_NAME_TTL_MS };
    names.set(channelId, entry);
    name.catch(() => {
      if (names.get(channelId) === entry) names.delete(channelId);
    });
    return name;
  };
}

/** Slack's `markdown_text` holds at most 12,000 characters; `text` would allow more but shows Markdown as typed. */
export const SLACK_MARKDOWN_LIMIT = 12_000;

/** A Slack user id is at most this long; the adapter rewrites `@name` to `<@name>` or `<@id>`. */
const SLACK_USER_ID_LENGTH = 12;

/** The text the adapter sends for a Markdown part: emoji placeholders resolved and each bare
 * `@name` mention written as long as its `<@id>` form can be, so a part never grows past the limit. */
export function slackPayloads(markdown: string): string[] {
  return [
    replaceBareMentions(
      convertEmojiPlaceholders(markdown, "slack"),
      (_mention, name) => `<@${name.padEnd(SLACK_USER_ID_LENGTH, "U")}>`,
    ),
  ];
}

/** Slack posts a Markdown part as `markdown_text`, split to stay under its own limit. */
export const slackOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: SLACK_MARKDOWN_LIMIT, sent: slackPayloads }),
};

/**
 * Slack errors a retry cannot fix: the bot cannot reach the channel, its token is dead, or the
 * message is not one it may delete.
 */
const SLACK_PERMANENT_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "cant_delete_message",
]);

/** Slack's answers for a message it has no link for. */
const SLACK_MISSING_MESSAGE_ERRORS = new Set([
  "message_not_found",
  "channel_not_found",
  "thread_not_found",
]);

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Slack's marker for a dispatched event; it turns Slack's retries into no-ops. */
function slackRedeliveryKeys(payload: unknown): string[] {
  const eventId = stringField(asRecord(payload) ?? {}, "event_id");
  return eventId ? [`slack:event-delivered:${eventId}`] : [];
}

/** Pull Slack team-room fields the Chat SDK does not expose on Message. */
export function enrichSlackTeamRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const root = asRecord(raw);
  if (!root) return {};
  const event = asRecord(root.event) ?? root;
  const teamId =
    stringField(root, "team_id") ?? stringField(event, "team") ?? stringField(event, "team_id");
  const eventType = stringField(event, "type");
  const botProfile = asRecord(event.bot_profile) ?? {};
  const botId = stringField(event, "bot_id") ?? stringField(botProfile, "id");
  const threadTs = stringField(event, "thread_ts");
  const channel = stringField(event, "channel");
  const enrichment: Partial<MessagingInboundMessage> = {};
  if (teamId) enrichment.workspaceId = teamId;
  if (channel) enrichment.conversationKey = channel;
  if (botId) enrichment.senderIsBot = true;
  else if (typeof event.bot_id === "string" || event.subtype === "bot_message") {
    enrichment.senderIsBot = true;
  }
  // A channel reply goes in the thread under the message it answers, which a top-level message
  // starts; the room's stored thread id is only the latest message's.
  enrichment.replyThreadId =
    threadTs ?? (base.isDirect ? null : (stringField(event, "ts") ?? null));
  if (!base.isDirect) {
    // Slack sends both app_mention and message.* for one channel mention and
    // the SDK keeps whichever arrives first, so the plain event relies on the
    // SDK's own mention check. A mention of someone else stays ambient so
    // listen policy still applies.
    enrichment.kind = eventType === "app_mention" || base.mentionsBot ? "mention" : "ambient";
  }
  return enrichment;
}

function slackPlatformError(error: unknown): string | undefined {
  const record = asRecord(error);
  if (record?.code !== "slack_webapi_platform_error") return undefined;
  return stringField(asRecord(record.data) ?? {}, "error");
}

const CREATOR_ACTION_RE = /^\[CREATOR_ACTION:([^|\]]+)\|([^|\]]*)\|?([^|\]]*)\|?([^\]]*)\]$/;

type CreatorCarouselCard = PersistedCreatorCard;
type CreatorCarouselState = PersistedCarouselState;

export const creatorCarouselStore = {
  get: (id: string) => andriaActionGate.getCarousel(id),
  set: (_id: string, state: CreatorCarouselState) => andriaActionGate.saveCarousel(state),
};

const DEFAULT_THUMB_BASE =
  process.env.CREATOR_THUMB_BASE_URL?.trim() ||
  (process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/creator-thumbs`
    : "");

function defaultThumbForHandle(handle: string): string {
  const clean = handle.replace(/^@/, "").trim().toLowerCase();
  return DEFAULT_THUMB_BASE ? `${DEFAULT_THUMB_BASE}/${clean}.jpg` : "";
}

export function buildCreatorCarouselBlocks(state: CreatorCarouselState): unknown[] {
  const total = state.cards.length;
  const approvedCount = state.cards.filter((c) => c.decision === "approved").length;
  const rejectedCount = state.cards.filter((c) => c.decision === "rejected").length;
  const remainingCount = total - approvedCount - rejectedCount;

  const elements = state.cards.slice(0, 10).map((card, idx) => {
    const imgUrl = card.imageUrl || defaultThumbForHandle(card.handle);
    const titleLink = card.url ? `<${card.url}|${card.handle}>` : card.handle;
    const parts = card.summary.split(" · ");
    const subtitleText = parts.slice(0, 3).join(" · ").slice(0, 150) || "GLP-1 Candidate";
    const detailText = (parts.slice(3).join(" · ") || card.summary).slice(0, 150);
    const decisionLine =
      card.decision === "approved"
        ? "\n✅ Approved (zero outreach)"
        : card.decision === "rejected"
          ? "\n❌ Rejected"
          : "";
    const val = JSON.stringify({ id: state.id, idx, handle: card.handle });
    const actions = card.decision
      ? [
          {
            type: "button",
            text: {
              type: "plain_text",
              text: card.decision === "approved" ? "Approved ✓" : "Rejected ✗",
              emoji: false,
            },
            ...(card.decision === "approved" ? { style: "primary" } : { style: "danger" }),
            action_id:
              card.decision === "approved" ? "creator_carousel_reject" : "creator_carousel_approve",
            value: val,
          },
        ]
      : [
          {
            type: "button",
            text: { type: "plain_text", text: "Reject", emoji: false },
            style: "danger",
            action_id: "creator_carousel_reject",
            value: val,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Approve", emoji: false },
            style: "primary",
            action_id: "creator_carousel_approve",
            value: val,
          },
        ];

    return {
      type: "card",
      block_id: `carousel-${state.id}-${idx}`,
      hero_image: {
        type: "image",
        image_url: imgUrl,
        alt_text: `${card.handle} preview`,
      },
      title: {
        type: "mrkdwn",
        text: titleLink.slice(0, 150),
        verbatim: false,
      },
      subtitle: {
        type: "mrkdwn",
        text: subtitleText,
        verbatim: false,
      },
      body: {
        type: "mrkdwn",
        text: `${detailText}${decisionLine}`.slice(0, 200),
        verbatim: false,
      },
      actions,
    };
  });

  return [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: state.title.slice(0, 150),
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Scoreboard:* Approved *${approvedCount}/5* · Rejected ${rejectedCount} · Remaining ${remainingCount} · ${state.frozen ? "🛑 LANE FROZEN (Andria, stop)" : "10-min hold · Zero outreach"}`,
        },
      ],
    },
    {
      type: "carousel",
      block_id: `creator_carousel_${state.id}`,
      elements,
    },
  ];
}

function buildCreatorActionBlocks(body: string): unknown[] {
  const cards: CreatorCarouselCard[] = [];
  let title = "GLP-1 Creator Review";
  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    const match = CREATOR_ACTION_RE.exec(trimmed);
    if (match) {
      const handle = match[1]!.trim();
      const summary = match[2]!.trim();
      const url = match[3]!.trim();
      const imageUrl = match[4]?.trim() || defaultThumbForHandle(handle);
      const dd = evaluateCreatorDueDiligence({ handle, text: `${handle} ${summary} ${url}` });
      if (dd.verdict !== "block") {
        cards.push({ handle, summary, url, imageUrl, dueDiligence: dd.verdict });
      }
    } else if (trimmed && title === "GLP-1 Creator Review" && !trimmed.startsWith("Scoreboard")) {
      title = trimmed
        .replace(/^#+\s*/, "")
        .replace(/\*/g, "")
        .slice(0, 90);
    }
  }
  if (cards.length === 0) {
    return [{ type: "section", text: { type: "mrkdwn", text: body } }];
  }
  const id = Math.random().toString(36).slice(2, 10);
  const state: CreatorCarouselState = { id, title, cards, index: 0 };
  creatorCarouselStore.set(id, state);
  return buildCreatorCarouselBlocks(state);
}
