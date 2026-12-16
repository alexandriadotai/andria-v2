import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createMemoryState } from "@chat-adapter/state-memory";
import type {
  AdapterContext,
  AdapterDescriptor,
  MessagingInboundAttachment,
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingOutbound,
  MessagingOutboundAttachment,
  MessagingOutboundStatus,
  MessagingPlatformDescriptor,
  MessagingReceipt,
  MessagingSendRequest,
  MessagingSendResult,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { trimEndChars } from "@rakazo/contracts";
import { deadlineSignal, MAX_RETRY_AFTER_MS, withAbort } from "@rakazo/core";
import { recordThreadQuestion } from "@rakazo/core/visual-thread-state";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Adapter, Attachment, Message, PostableMarkdown, Root, Thread } from "chat";
import { Chat, isLinkNode, paragraph, parseMarkdown, root, text, toPlainText, walkAst } from "chat";
import { getLarkTextParts } from "../providers/messaging/lark/text-parts.js";
import {
  allocateAdGroups,
  applyHumanAdOverride,
  deterministicComplianceCheck,
  formatBatchRunSlackMarkdown,
  generateSyntheticTrybeBatch,
  getOverriddenAdIdsForWorkspace,
  launchAdBatchPaused,
  reviewAdBatch,
} from "../providers/messaging/slack/batch-ad-engine.js";
import type { BusinessEventType } from "../providers/messaging/slack/brand-evidence-telemetry.js";
import {
  formatBrandOntologySlackMarkdown,
  formatBrandUsageSlackMarkdown,
  formatReconciliationSlackMarkdown,
  getBrandBrainStore,
} from "../providers/messaging/slack/brand-evidence-telemetry.js";
import { provisionBrandRepo } from "../providers/messaging/slack/brand-repo-provisioner.js";
import {
  buildActionableInsightCard,
  buildAutonomyScoreboardCard,
  buildDay0ConnectSummary,
  buildEvalCompiledSummary,
  buildEvalListSummary,
  buildM3DraftApprovalBlocks,
  buildOnboardingSwarmPrompt,
  buildSlackDay45Scorecard,
  buildZernioPausedApprovalSummary,
  checkDraftComplianceWithMcp,
  compileSlackCorrectionToEval,
  evaluateCreatorQuote,
  evaluatePayoutEvals,
  executeInsightAction,
  getActionGateForWorkspace,
  issueCreatorLinkWithMcp,
  parseQuoteCommand,
  prepareMetaShipperLaunch,
} from "../providers/messaging/slack/creator-action-gate.js";
import {
  formatHillClimbSlackMarkdown,
  runBrandHillClimb,
} from "../providers/messaging/slack/outcome-hill-climber.js";
import {
  buildSlackChartMessageBlocks,
  hasRichSlackFormatting,
} from "../providers/messaging/slack/slack-charts.js";
import {
  buildCreatorCarouselBlocks,
  creatorCarouselStore,
} from "../providers/messaging/slack/slack-messaging.js";

/** Link destinations, omitting platforms that cannot currently verify one. */
export function messagingAddresses(
  platforms: readonly Pick<MessagingPlatformDescriptor, "provider" | "address">[],
): Record<string, string> {
  return Object.fromEntries(
    platforms.flatMap(({ provider, address }) => (address ? [[provider, address]] : [])),
  );
}

/**
 * Per-webhook drain of Chat SDK waitUntil work, plus the Chat dedupe keys of
 * messages the inbound sink failed on.
 */
const webhookDrain = new AsyncLocalStorage<{
  pending: Promise<unknown>[];
  failedKeys: string[];
  markdownChars: number;
}>();

/**
 * Markdown parsing is superlinear on hostile text (unmatched emphasis, deep
 * quotes), so past this many characters in one webhook the text stays literal.
 */
export const INBOUND_MARKDOWN_MAX_CHARS = 8_000;

/** Bound the adapter's inbound text-to-markdown parsing per webhook; sends are untouched. */
export function boundInboundMarkdown(adapter: Adapter): void {
  const converter = (adapter as unknown as { formatConverter: { toAst(value: string): Root } })
    .formatConverter;
  const toAst = converter.toAst.bind(converter);
  converter.toAst = (value) => {
    const drain = webhookDrain.getStore();
    if (!drain) return toAst(value);
    drain.markdownChars += value.length;
    if (drain.markdownChars <= INBOUND_MARKDOWN_MAX_CHARS) {
      try {
        return toAst(value);
      } catch {
        // Deep nesting overflows the parser's stack.
      }
    }
    return root([paragraph([text(value)])]);
  };
}

/** Inbound webhook bodies larger than this are rejected before parsing. */
export const MESSAGING_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

/**
 * One messaging platform mounted on the surface. The Chat SDK adapter owns
 * webhook verification, payload translation, and platform API calls; the
 * extra hooks cover the few per-platform facts the SDK does not surface.
 */
export interface MessagingPlatform extends MessagingPlatformDescriptor {
  adapter: Adapter;
  postCard?: (
    threadId: string,
    body: string,
    card: NonNullable<MessagingSendRequest["card"]>,
  ) => Promise<MessagingSendResult>;
  postBlocks?: (
    channelId: string,
    text: string,
    blocks: unknown[],
    threadTs?: string,
  ) => Promise<boolean>;
  /**
   * The adapter's own thread-id prefix when it differs from `provider`, so
   * one adapter type can mount more than once (one Telegram bot per space:
   * "telegram-work"). Rakazo only ever sees `provider`-prefixed thread ids;
   * the adapter keeps its native ones. Defaults to `provider`.
   */
  adapterName?: string;
  /** Refresh an authenticated public destination without starting an inbound receiver. */
  resolveAddress?: (signal?: AbortSignal) => Promise<string | undefined>;
  /** Deterministic 1:1 thread id for platforms without openDM (sendblue). */
  directThreadId?: (address: string) => string;
  /** Delivery-status events the Chat SDK drops (sendblue is_outbound posts, WhatsApp statuses). */
  peekStatuses?: (payload: unknown) => MessagingOutboundStatus[];
  /**
   * The size of an inbound file the adapter left unreported, asked of the platform before the
   * webhook is answered, so a file over the limit is refused without downloading it (WhatsApp's
   * media lookup). Undefined when the platform cannot tell.
   */
  attachmentSize?: (attachment: Attachment, signal: AbortSignal) => Promise<number | undefined>;
  /**
   * State keys the adapter writes to drop vendor redeliveries of a webhook
   * (Slack's per-event marker). Cleared when the inbound sink fails so the
   * vendor's retry is processed instead of acknowledged and dropped.
   */
  redeliveryKeys?: (payload: unknown) => string[];
  /** Send errors that retrying cannot fix (unknown channel, blocked bot, revoked token). */
  isPermanentSendError?: (error: unknown) => boolean;
  /**
   * Posts with a key the vendor deduplicates on, for platforms whose API takes one, so a send
   * repeated after a lost answer arrives once. `threadId` is the adapter's own.
   */
  postOnce?: (
    threadId: string,
    message: string | PostableMarkdown,
    idempotencyKey: string,
  ) => Promise<{ id: string; transport?: string }>;
  /**
   * Posts a thread reply that also shows in the parent channel, for platforms with
   * `broadcastReply`. `threadId` is the adapter's own.
   */
  postBroadcast?: (threadId: string, message: string | PostableMarkdown) => Promise<{ id: string }>;
  /** A link that opens a message, for platforms with `messageLinks`; null when none is found. */
  getMessageLink?: (threadId: string, handle: string) => Promise<string | null>;
  /**
   * Send-time eligibility check for a direct recipient (re-run on retries, e.g. market or pilot
   * allowlist checks). Returning false permanently suppresses the send.
   */
  isOutboundAllowed?: (target: {
    address: string;
    lastInboundAt: Date | null;
  }) => boolean | Promise<boolean>;
  /**
   * Provider-reported timestamp of an inbound message when trustworthy; avoids letting a delayed
   * webhook replay extend a customer reply window.
   */
  sentAt?: (raw: unknown) => Date | null;
  /** Group roster addresses from the raw inbound payload, excluding our line. */
  participants?: (raw: unknown) => string[];
  /**
   * When the raw payload says its roster was current, when the platform reports
   * a time for the event; null when it reports none, so no comparison happens.
   */
  rosterAt?: (raw: unknown) => Date | null;
  /**
   * Member departures one raw payload reports, for platforms that send
   * per-event leave notices instead of a roster (Telegram service messages).
   * `botLeft` marks our own bot leaving the conversation; undefined when the
   * payload reports no departure.
   */
  departures?: (raw: unknown) => { addresses: string[]; botLeft: boolean } | undefined;
  channelName?: (raw: unknown) => string | null;
  /**
   * Looks up a group conversation's name when its raw payload carries none (Slack events name
   * only the channel id). `threadId` is the adapter's own.
   */
  fetchChannelName?: (threadId: string) => Promise<string | null>;
  /**
   * Group-shaped raw payloads this platform still refuses (Telegram broadcast
   * channel posts, which are not group conversations). Omitted by platforms
   * that take every group message.
   */
  acceptsGroup?: (raw: unknown) => boolean;
  /**
   * Rewrites the adapter's native thread id for Rakazo thread identity when
   * the SDK's granularity differs from the platform's conversations: Telegram
   * marks a non-forum reply with the reply root as its message thread id,
   * which is still the group's own conversation.
   */
  normalizeThreadId?: (threadId: string, raw: unknown) => string;
  /** User-facing transport carried by the raw message when it differs from the provider. */
  transport?: (raw: unknown) => string | null;
  /**
   * Optional team-room enrichment (workspace id, mention/ambient kind, bot
   * sender, reply thread) derived from the raw platform payload.
   */
  enrichTeamRoom?: (
    raw: unknown,
    base: MessagingInboundMessage,
  ) => Partial<MessagingInboundMessage>;
}

/** One mounted platform with its own Chat SDK instance. */
interface MountedPlatform {
  platform: MessagingPlatform;
  /** The adapter's native thread-id prefix (see MessagingPlatform.adapterName). */
  adapterName: string;
  chat: Chat<Record<string, Adapter>>;
}

/**
 * MessagingSurface over the Chat SDK (github.com/vercel/chat): one bot
 * presence per mounted platform. Orchestration stays upstream — this class
 * only translates between Chat SDK events/calls and the provider-neutral
 * contract.
 *
 * Each platform gets its own Chat instance: the SDK routes thread ids by
 * their adapter-name prefix, so two adapters of the same type (two Telegram
 * bots, both minting "telegram:<chatId>") cannot share one instance. The
 * surface rewrites that prefix to the platform's provider at the boundary.
 */

function verifySlackWebhookSignature(request: Request, rawBody: string): boolean {
  const signingSecret = process.env.SLACK_SIGNING_SECRET?.trim();
  if (!signingSecret) return false;
  const ts = request.headers.get("x-slack-request-timestamp") ?? "";
  const sig = request.headers.get("x-slack-signature") ?? "";
  if (!ts || !sig || !sig.startsWith("v0=")) return false;
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - Number(ts));
  if (!Number.isFinite(ageSec) || ageSec > 300) return false;
  const expected =
    "v0=" + createHmac("sha256", signingSecret).update(`v0:${ts}:${rawBody}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function isTrustedSlackResponseUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

export class ChatSdkMessagingSurface implements MessagingSurface {
  private readonly byProvider = new Map<string, MountedPlatform>();
  private sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
  private initialized: Promise<void> | undefined;
  private receiving = true;

  constructor(platforms: MessagingPlatform[], options: { userName?: string } = {}) {
    if (platforms.length === 0) throw new Error("ChatSdkMessagingSurface needs >=1 platform");
    for (const platform of platforms) {
      if (this.byProvider.has(platform.provider)) {
        throw new Error(`Duplicate messaging provider: ${platform.provider}`);
      }
      const adapterName = platform.adapterName ?? platform.provider;
      const chat = new Chat({
        userName: options.userName ?? "rakazo",
        adapters: { [adapterName]: platform.adapter },
        state: createMemoryState(),
        // The SDK default ("drop") takes a per-conversation lock and discards
        // any message that arrives while it is held — and the LockError is
        // swallowed into waitUntil, so the webhook still ACKs 200 and the
        // vendor never retries. Two texts in quick succession would lose the
        // second. Each inbound message already runs inside its own webhook's
        // waitUntil task, so process them independently and let the per-message
        // client nonce downstream handle replay.
        concurrency: "concurrent",
      });
      const mounted: MountedPlatform = { platform, adapterName, chat };
      this.byProvider.set(platform.provider, mounted);
      const deliver = async (thread: Thread, message: Message) => {
        if (
          platform.provider === "slack" &&
          message.isMention &&
          message.attachments.length > 0 &&
          inboundAttachments(message).length === 0 &&
          (message.raw as { type?: unknown }).type === "app_mention"
        ) {
          try {
            const fetchMessage = platform.adapter.fetchMessage;
            if (!fetchMessage) throw new Error("Slack adapter cannot hydrate mention attachments");
            const fetched = await fetchMessage.call(platform.adapter, thread.id, message.id);
            if (!fetched || inboundAttachments(fetched).length === 0) {
              throw new Error("Slack mention attachments are not available from message history");
            }
            // Preserve app_mention-only routing metadata while replacing the
            // incomplete file stubs with Slack's authenticated history objects.
            message.attachments = fetched.attachments;
          } catch {
            // Missing scopes, deleted files, or unavailable history must not
            // prevent the mention text and original file URLs from arriving.
            getLogger().warn(
              "Slack mention attachment hydration failed; delivering original message",
            );
          }
        }
        await fillAttachmentSizes(platform, message);
        const inbound = this.toInbound(mounted, thread.id, thread.isDM, message);
        if (!inbound) return;
        const event =
          inbound.isDirect || inbound.channelName
            ? inbound
            : { ...inbound, channelName: await lookUpChannelName(platform, thread.id) };
        if (platform.provider === "slack" && event.type === "message") {
          const rawMsg = message.raw as { team?: string; team_id?: string } | undefined;
          const workspaceKey = rawMsg?.team ?? rawMsg?.team_id ?? "default";
          const workspaceGate = getActionGateForWorkspace(workspaceKey);
          const commandText = event.content
            .replace(/\s*\*?Sent using\*?\s*(?:<@[^>]+>|@\S+)\s*$/i, "")
            .trim();
          const normalized = commandText.toLowerCase();
          if (/^andria[,:\s]+stop\b/.test(normalized)) {
            const frozen = workspaceGate.freezeLane(event.fromLabel ?? event.from);
            await platform.adapter
              .postMessage(
                thread.id,
                `*Paused.* Nothing goes out until you say "Andria, resume"${frozen.frozenCount > 0 ? ` (${frozen.frozenCount} queued sends held)` : ""}.`,
              )
              .catch(() => undefined);
            return;
          }
          if (/^andria[,:\s]+resume\b/.test(normalized)) {
            const resumed = workspaceGate.resumeLane();
            await platform.adapter
              .postMessage(
                thread.id,
                `*Back live.*${resumed.resumedCount > 0 ? ` ${resumed.resumedCount} queued sends restarted with a fresh 10-min cancel window.` : " Ready when you are."}`,
              )
              .catch(() => undefined);
            return;
          }
          const linkMatch = event.content
            .trim()
            .match(/^andria[,:\s]+creator\s+link\s+(@?[A-Za-z0-9._-]+)/i);
          if (linkMatch) {
            const issued = await issueCreatorLinkWithMcp(linkMatch[1]!);
            await platform.adapter
              .postMessage(
                thread.id,
                `Upload link for \`${issued.handle}\`: ${issued.url}\nNo login needed — once they drop the cut, I'll check claims, disclosure, and competitors before pinging you.`,
              )
              .catch(() => undefined);
            return;
          }
          const draftMatch = event.content
            .trim()
            .match(/^andria[,:\s]+check\s+draft\s+(@?[A-Za-z0-9._-]+)[:\s]+([\s\S]+)$/i);
          if (draftMatch) {
            const handle = draftMatch[1]!;
            const draftBody = draftMatch[2]!.trim();
            const result = await checkDraftComplianceWithMcp(
              handle,
              draftBody,
              fetch,
              workspaceGate,
            );
            if (result.outcome === "lock_for_review" && process.env.SLACK_BOT_TOKEN) {
              const channelId = thread.id.split(":")[1];
              if (channelId) {
                await fetch("https://slack.com/api/chat.postMessage", {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`,
                    "content-type": "application/json; charset=utf-8",
                  },
                  body: JSON.stringify({
                    channel: channelId,
                    text: result.slackSummary,
                    blocks: buildM3DraftApprovalBlocks(result.handle, draftBody),
                  }),
                }).catch(() => undefined);
                return;
              }
            }
            await platform.adapter
              .postMessage(thread.id, result.slackSummary)
              .catch(() => undefined);
            return;
          }
          const paidMatch = event.content
            .trim()
            .match(/^andria[,:\s]+mark\s+paid\s+(@?[A-Za-z0-9._-]+)(?:\s+\$?([0-9,]+))?/i);
          if (paidMatch) {
            const handle = paidMatch[1]!;
            const amount = Number((paidMatch[2] ?? "2500").replace(/,/g, "")) || 2500;
            const payoutCheck = evaluatePayoutEvals(amount, workspaceGate);
            if (!payoutCheck.allowed) {
              const normHandle = handle.startsWith("@") ? handle : "@" + handle;
              await platform.adapter
                .postMessage(
                  thread.id,
                  "*Blocked payout for `" +
                    normHandle +
                    "`* ($" +
                    amount.toLocaleString("en-US") +
                    "):\n" +
                    payoutCheck.violations.map((v) => "• " + v).join("\n"),
                )
                .catch(() => undefined);
              return;
            }
            const rec = workspaceGate.recordPaid(handle, amount, event.fromLabel ?? event.from);
            await platform.adapter
              .postMessage(
                thread.id,
                `Marked \`${rec.handle}\` paid (${rec.amountUsd.toLocaleString("en-US")} · Ref ${rec.reference}).`,
              )
              .catch(() => undefined);
            return;
          }
          const provisionMatch = event.content
            .trim()
            .match(/^andria[,:\s]+provision\s+brand\s+([A-Za-z0-9._ -]{2,64})$/i);
          if (provisionMatch) {
            const slug = provisionMatch[1]!.trim();
            const prov = await provisionBrandRepo({
              slug,
              displayName: slug,
              workspaceId: rawMsg?.team ?? rawMsg?.team_id,
            });
            await platform.adapter.postMessage(thread.id, prov.slackSummary).catch(() => undefined);
            return;
          }
          const batchMatch = commandText.match(
            /^andria[,:\s]+review\s+batch(?:\s+([a-z0-9._-]+))?(?:\s+(\d{1,4}))?[\s.!?]*$/i,
          );
          if (batchMatch) {
            const brandSlug = (batchMatch[1] ?? "canva-print").toLowerCase();
            const count = Math.max(10, Math.min(2000, Number(batchMatch[2] ?? "1000")));
            const batch = generateSyntheticTrybeBatch(brandSlug, count);
            const policy = {
              brandSlug,
              requiredOfferPhrases: ["PRINT20"],
              prohibitedClaims: ["100% free unlimited"],
              overriddenAdIds: getOverriddenAdIdsForWorkspace(workspaceKey, brandSlug),
              maxDailySpendCapUsd: 250,
            };
            let callIdx = 0;
            const review = await reviewAdBatch(batch, policy, {
              primaryReviewer: async (ad, pol) => {
                callIdx++;
                if (callIdx % 10 === 0) throw new Error("simulated_primary_model_503");
                return deterministicComplianceCheck(ad, pol);
              },
            });
            const approvedIds = new Set(review.autoApproved.map((d) => d.adId));
            const approvedAds = batch.filter((a) => approvedIds.has(a.id));
            const allocation = allocateAdGroups(approvedAds, {
              maxAdsPerAdGroup: 8,
              minDailySpendFloorUsd: 25,
              adGroupDailyBudgetUsd: 250,
              maxAdsPerAnglePerGroup: 2,
            });
            const launchAutonomy = workspaceGate
              .getAutonomyScoreboard()
              .find((r) => r.actionClass === "metashipper_launch");
            const requiresApproval = !launchAutonomy || launchAutonomy.stage === "day1_approve";
            const launch = requiresApproval
              ? {
                  launched: [],
                  blockedByExecutor: allocation.selected.map((s) => ({
                    adId: s.ad.id,
                    reason: "autonomy_day1_requires_human_approval",
                  })),
                  retries: 0,
                  duplicatesPrevented: 0,
                }
              : await launchAdBatchPaused(
                  allocation.selected.map((s) => ({
                    idempotencyKey: `batch_${brandSlug}_${s.ad.id}`,
                    adId: s.ad.id,
                    trybeAdName: s.trybeAdName,
                    platform: s.ad.targetPlatform,
                    adGroup: s.adGroup,
                    status: "PAUSED" as const,
                    dailySpendCapUsd: Math.min(250, Math.max(25, s.allocatedDailySpendUsd)),
                  })),
                  { maxDailySpendCapUsd: 250 },
                  async (p) => ({ externalAdId: `dryrun_${p.adId}`, status: "PAUSED" }),
                );
            const estCostUsd = 0;
            const brain = getBrandBrainStore(workspaceKey);
            brain.recordUsage({
              brandSlug,
              kind: "batch_ad_review",
              model: "deterministic",
              routingTier: "deterministic",
              inputTokens: 0,
              outputTokens: 0,
              computeCostUsd: 0,
              adsReviewed: count,
              adsLaunched: 0,
              completed: true,
              humanRework: false,
              durationMs: review.durationMs,
            });
            const md = formatBatchRunSlackMarkdown({
              brandSlug,
              totalAds: count,
              review,
              allocation,
              launch,
              costUsd: estCostUsd,
            });
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const overrideMatch = commandText.match(
            /^andria[,:\s]+override\s+ad\s+([a-z0-9._-]+)\s+([a-z0-9._-]+)\s+(.+)$/i,
          );
          if (overrideMatch) {
            const [, brandSlug, adId, reason] = overrideMatch;
            const res = applyHumanAdOverride({
              workspaceId: workspaceKey,
              brandSlug: brandSlug!.toLowerCase(),
              adId: adId!,
              reason: reason!.trim(),
              actor: event.fromLabel ?? event.from,
            });
            const md = `**Override recorded for ${brandSlug} / ${adId}**\n- **Autonomy Ladder:** demoted immediately to **${res.demotedToStage}**\n- **Compiled Brand Eval:** ${res.ruleCompiled}\n- **Ledger:** logged under humanRework separately from completion rate.`;
            await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const hillClimbMatch = commandText.match(
            /^andria[,:\s]+hill[-\s]?climb(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i,
          );
          if (hillClimbMatch) {
            const brandSlug = (hillClimbMatch[1] ?? "superpower").toLowerCase();
            const report = runBrandHillClimb(workspaceKey, brandSlug);
            const md = formatHillClimbSlackMarkdown(report);
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const usageMatch = normalized.match(
            /^andria[,:\s]+(?:usage|billing|telemetry)(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i,
          );
          if (usageMatch) {
            const brandSlug = usageMatch[1] ?? "superpower";
            const brain = getBrandBrainStore(workspaceKey);
            brain.recordUsage({
              brandSlug,
              kind: "analytics_query",
              model: "deterministic",
              routingTier: "deterministic",
              inputTokens: 0,
              outputTokens: 0,
              computeCostUsd: 0,
              adsReviewed: 0,
              adsLaunched: 0,
              completed: true,
              humanRework: false,
              durationMs: 12,
            });
            const md = formatBrandUsageSlackMarkdown(brain.summarizeUsage(brandSlug));
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const postSlackMarkdown = async (md: string) => {
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
          };

          const ontologyCommandText = commandText
            .replace(/\r?\n\*Sent using\*[\s\S]*$/i, "")
            .trim();
          const setOntologyMatch = ontologyCommandText.match(
            /^andria[,:\s]+set\s+ontology\s+([a-z0-9._-]+)\s*\|\s*([\s\S]+)$/i,
          );
          if (setOntologyMatch) {
            const [, brandSlug, rawFields] = setOntologyMatch;
            const fields = new Map<string, string>();
            for (const part of rawFields!.split("|")) {
              const idx = part.indexOf("=");
              if (idx <= 0) continue;
              fields.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
            }
            const brain = getBrandBrainStore(workspaceKey);
            const rawTarget = fields.get("target_cac");
            let parsedTarget: number | undefined;
            if (rawTarget !== undefined && rawTarget !== "") {
              const targetMatch = rawTarget.match(
                /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*$/,
              );
              const numericTarget = targetMatch ? Number(targetMatch[1]!.replace(/,/g, "")) : NaN;
              if (!targetMatch || !Number.isFinite(numericTarget) || numericTarget <= 0) {
                await postSlackMarkdown(
                  `Invalid \`target_cac\` value (\`${rawTarget}\`). Provide a single positive number like \`target_cac=300\`.`,
                );
                return;
              }
              parsedTarget = numericTarget;
            }
            const rawAngles = fields.get("angles");
            const rawRules = fields.get("rules") ?? fields.get("compliance");
            const saved = brain.upsertBrandOntology({
              brandSlug: brandSlug!,
              productType: fields.get("product") ?? fields.get("product_type") ?? "",
              primaryMetric: fields.get("metric") ?? fields.get("primary_metric"),
              targetCacUsd: parsedTarget,
              angleTaxonomy:
                rawAngles !== undefined
                  ? rawAngles
                      .split(",")
                      .map((v) => v.trim())
                      .filter(Boolean)
                  : undefined,
              attributionRule: fields.get("attribution"),
              complianceRules:
                rawRules !== undefined
                  ? rawRules
                      .split(";")
                      .map((v) => v.trim())
                      .filter(Boolean)
                  : undefined,
            });
            await postSlackMarkdown(formatBrandOntologySlackMarkdown(saved));
            return;
          }

          const showOntologyMatch = ontologyCommandText.match(
            /^andria[,:\s]+ontology(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i,
          );
          if (showOntologyMatch) {
            const brandSlug = showOntologyMatch[1] ?? "superpower";
            const ont = getBrandBrainStore(workspaceKey).getBrandOntology(brandSlug);
            const md = ont
              ? formatBrandOntologySlackMarkdown(ont)
              : `**${brandSlug} — Brand Ontology:** Not configured yet.\nSet with: \`Andria, set ontology ${brandSlug} | product=... | target_cac=300 | angles=a,b | rules=r1; r2\``;
            await postSlackMarkdown(md);
            return;
          }

          const logEventMatch = commandText.match(
            /^andria[,:\s]+log\s+event\s+([a-z0-9._-]+)\s*\|\s*(price_change|offer_change|landing_page|budget_shift|policy)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(.+)$/i,
          );
          if (logEventMatch) {
            const [, brandSlug, rawType, effectiveAt, summary] = logEventMatch;
            const brain = getBrandBrainStore(workspaceKey);
            const savedEvt = brain.recordBusinessEvent({
              brandSlug: brandSlug!,
              eventType: rawType!.toLowerCase() as BusinessEventType,
              effectiveAt: effectiveAt!,
              title: summary!.trim().slice(0, 80),
              summary: summary!.trim(),
              source: "slack",
              sourceRef: thread.id,
            });
            const md = `**Logged business event for ${savedEvt.brandSlug}** (\`${savedEvt.eventType}\` on **${savedEvt.effectiveAt}**): ${savedEvt.summary}\nSource caveat: Future performance & causal-shift queries will check this event before attributing changes to creative or ad spend.`;
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const eventsListMatch = normalized.match(
            /^andria[,:\s]+events(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i,
          );
          if (eventsListMatch) {
            const brandSlug = eventsListMatch[1] ?? "superpower";
            const brain = getBrandBrainStore(workspaceKey);
            const evts = brain.getBusinessEvents(brandSlug);
            const md =
              evts.length === 0
                ? `**${brandSlug} — Business Events Timeline:** No events indexed yet.\nLog one with: \`Andria, log event ${brandSlug} | price_change | 2026-09-15 | Description\`.`
                : [
                    `**${brandSlug} — Business Events & Confounds Timeline (${evts.length}):**`,
                    "",
                    "| Date | Type | Event | Source |",
                    "| --- | --- | --- | --- |",
                    ...evts.map(
                      (e) => `| ${e.effectiveAt} | ${e.eventType} | ${e.summary} | ${e.source} |`,
                    ),
                    "",
                    "Source caveat: Checked before attributing volume or CAC shifts to creative angles.",
                  ].join("\n");
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          const refreshMatch = normalized.match(
            /^andria[,:\s]+refresh\s+evidence(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i,
          );
          if (refreshMatch) {
            const brandSlug = refreshMatch[1] ?? "superpower";
            const brain = getBrandBrainStore(workspaceKey);
            const diffs = brain.reconcileEvidence(brandSlug);
            brain.recordUsage({
              brandSlug,
              kind: "evidence_refresh",
              model: "deterministic",
              routingTier: "deterministic",
              inputTokens: 0,
              outputTokens: 0,
              computeCostUsd: 0,
              adsReviewed: 0,
              adsLaunched: 0,
              completed: true,
              humanRework: false,
              durationMs: 18,
            });
            const md = formatReconciliationSlackMarkdown(brandSlug, diffs);
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    md,
                    buildSlackChartMessageBlocks(md),
                    threadTs || undefined,
                  )
                : false;
            if (!posted) await platform.adapter.postMessage(thread.id, md).catch(() => undefined);
            return;
          }
          if (
            /^andria[,:\s]+(?:earned\s+)?autonomy(?:\s+(?:status|scoreboard|ladder))?[\s.!?]*$/i.test(
              normalized,
            )
          ) {
            const card = buildAutonomyScoreboardCard(workspaceGate);
            const [, channelId, threadTs] = thread.id.split(":");
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(
                    channelId,
                    card.text,
                    card.blocks,
                    threadTs || undefined,
                  )
                : false;
            if (!posted) {
              await platform.adapter.postMessage(thread.id, card.text).catch(() => undefined);
            }
            return;
          }
          if (
            /^andria[,:\s]+(?:act\s+on\s+)?insights?\b|^andria[,:\s]+insight\s+actions?\b/i.test(
              normalized,
            )
          ) {
            const card = buildActionableInsightCard();
            const channelId = thread.id.split(":")[1];
            const posted =
              channelId && platform.postBlocks
                ? await platform.postBlocks(channelId, card.text, card.blocks)
                : false;
            if (!posted) {
              await platform.adapter.postMessage(thread.id, card.text).catch(() => undefined);
            }
            return;
          }
          const parsedQuote = parseQuoteCommand(event.content);
          if (parsedQuote) {
            const result = evaluateCreatorQuote(parsedQuote, workspaceGate);
            await platform.adapter
              .postMessage(thread.id, result.slackSummary)
              .catch(() => undefined);
            return;
          }
          const shipMatch = event.content
            .trim()
            .match(/^andria[,:\s]+ship\s+ad\s+(@?[A-Za-z0-9._-]+)\s+([^|\n]+?)(?:\s*\|\s*(.+))?$/i);
          if (shipMatch) {
            const handle = shipMatch[1]!;
            const theme = shipMatch[2]!.trim();
            const hook = (shipMatch[3] ?? theme).trim();
            const prep = prepareMetaShipperLaunch(
              { handle, theme, hook, actor: event.fromLabel ?? event.from },
              workspaceGate,
            );
            if (prep.ok) {
              const channelId = thread.id.split(":")[1];
              const posted =
                channelId && platform.postBlocks
                  ? await platform.postBlocks(channelId, prep.slackSummary, prep.blocks)
                  : false;
              if (posted) return;
            }
            await platform.adapter.postMessage(thread.id, prep.slackSummary).catch(() => undefined);
            return;
          }
          const removeEvalMatch = event.content
            .trim()
            .match(/^andria[,:\s]+(?:remove|disable|delete)\s+(?:eval|rule)\s+(EVAL-\d+)/i);
          if (removeEvalMatch) {
            const removed = workspaceGate.removeEvalRule(removeEvalMatch[1]!);
            await platform.adapter
              .postMessage(
                thread.id,
                removed
                  ? "Disabled `" + removed.id + '` ("' + removed.sourceText + '").'
                  : "No active eval matching `" + removeEvalMatch[1]!.toUpperCase() + "`.",
              )
              .catch(() => undefined);
            return;
          }
          if (/^andria[,:\s]+(?:evals|rules)\s*$/i.test(event.content.trim())) {
            await platform.adapter
              .postMessage(thread.id, buildEvalListSummary(workspaceGate.listEvalRules()))
              .catch(() => undefined);
            return;
          }
          const ruleMatch = event.content
            .trim()
            .match(
              /^andria[,:\s]+(?:(?:rule|eval)[:\s]+(.+)|((?:never|always|don'?t|do\s+not|must)\s+.+))$/i,
            );
          if (ruleMatch) {
            const rawRule = (ruleMatch[1] ?? ruleMatch[2] ?? "").trim();
            if (rawRule.length >= 4) {
              const compiled = compileSlackCorrectionToEval(
                rawRule,
                event.fromLabel ?? event.from,
                workspaceGate,
              );
              await platform.adapter
                .postMessage(thread.id, buildEvalCompiledSummary(compiled))
                .catch(() => undefined);
              return;
            }
          }
          const connectMatch = event.content
            .trim()
            .match(/^andria[,:\s]+(?:connect\s+brand|onboard\s+status)(?:\s+([A-Za-z0-9._-]+))?/i);
          if (connectMatch) {
            const slug = connectMatch[1] ?? "superpower";
            await platform.adapter
              .postMessage(thread.id, buildDay0ConnectSummary(slug))
              .catch(() => undefined);
            return;
          }
          const swarmMatch = event.content
            .trim()
            .match(/^andria[,:\s]+(?:onboard\s+brand|enrich\s+ontology|swarm)(?:\s+(.+))?$/i);
          if (swarmMatch) {
            const slug = (swarmMatch[1] ?? "").trim() || "superpower";
            event.content = buildOnboardingSwarmPrompt(slug);
          }
          if (/^andria[,:\s]+(scorecard|graduation)\b/.test(normalized)) {
            const card = buildSlackDay45Scorecard(
              workspaceGate.getDecisions(),
              workspaceGate.getPaidRecords(),
            );
            await platform.adapter.postMessage(thread.id, card).catch(() => undefined);
            return;
          }
        }
        if (event.content) {
          recordThreadQuestion(thread.id, event.content);
        }
        try {
          await this.sink?.(event);
        } catch (error) {
          // processMessage hands waitUntil a swallowed promise, so track
          // sink failures here, turn them into HTTP 5xx, and
          // clear the SDK dedupe key so Slack's retry can process the message.
          webhookDrain.getStore()?.failedKeys.push(chatDedupeKey(platform.adapter, message.id));
          throw error;
        }
      };
      // Priority routing makes these disjoint: DMs, then @-mentions in
      // unsubscribed threads, then the catch-all pattern for everything else.
      // Subscribed threads skip the catch-all and only fire onSubscribedMessage
      // (chat SDK docs / dispatchToHandlersWithSignal); register deliver there too.
      chat.onDirectMessage(deliver);
      chat.onNewMention(deliver);
      chat.onSubscribedMessage(deliver);
      chat.onNewMessage(/(?:)/, deliver);
    }
  }

  describe(): AdapterDescriptor<{ providers: string[] }> {
    return {
      id: "chat-sdk",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { providers: [...this.byProvider.keys()] },
    };
  }

  platforms(): MessagingPlatformDescriptor[] {
    return [...this.byProvider.values()].map(({ platform }) => ({
      provider: platform.provider,
      capabilities: platform.capabilities,
      ...(platform.outbound ? { outbound: platform.outbound } : {}),
      address: platform.address,
    }));
  }

  describePlatform(provider: string): MessagingPlatformDescriptor | undefined {
    const mounted = this.byProvider.get(provider);
    if (!mounted) return undefined;
    const { platform } = mounted;
    return {
      provider: platform.provider,
      capabilities: platform.capabilities,
      ...(platform.outbound ? { outbound: platform.outbound } : {}),
      address: platform.address,
    };
  }

  async resolveAddresses(signal?: AbortSignal): Promise<Record<string, string>> {
    const platforms = await Promise.all(
      [...this.byProvider.values()].map(async ({ platform }) => {
        const address = platform.resolveAddress
          ? await bestEffort("resolve messaging link address", platform.resolveAddress(signal))
          : platform.address;
        return { provider: platform.provider, address };
      }),
    );
    return messagingAddresses(platforms);
  }

  canSendDirect(
    provider: string,
    target: { address: string; lastInboundAt: Date | null },
  ): Promise<boolean> | boolean {
    const mounted = this.byProvider.get(provider);
    return mounted?.platform.isOutboundAllowed?.(target) ?? true;
  }

  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void {
    this.sink = sink;
  }

  handleWebhook(provider: string, request: Request): Promise<Response> | null {
    const mounted = this.byProvider.get(provider);
    if (!mounted) return null;
    return this.dispatchWebhook(mounted, request);
  }

  /**
   * No Chat SDK adapter's post takes an abort signal, so a post that has started runs to its end
   * (Slack and Sendblue clients bound it themselves). The signal stops a post that has not.
   */
  async sendToThread(
    request: MessagingSendRequest,
    context: AdapterContext,
  ): Promise<MessagingSendResult> {
    const mounted = this.mountedForThread(request.threadId);
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    const outbound = mounted.platform.outbound;
    const { attachment } = request;
    if (
      outbound?.attachmentLimitBytes !== undefined &&
      attachment &&
      attachment.data.byteLength > outbound.attachmentLimitBytes
    ) {
      throw new MessagingSendError(new Error("File is larger than the platform accepts"), {
        permanent: true,
        retryAfterMs: null,
      });
    }
    const { postBroadcast } = mounted.platform;
    if (request.broadcastToChannel) {
      if (attachment) throw permanentSendError("Broadcast replies do not support file attachments");
      if (!mounted.platform.capabilities.broadcastReply || !postBroadcast)
        throw permanentSendError("Platform does not support broadcasting thread replies");
    }
    const text = outbound?.markdown ? { markdown: request.body } : request.body;
    try {
      const threadId = toAdapterThreadId(mounted, request.threadId);
      if (mounted.platform.provider === "slack" && context.spaceId && request.body) {
        try {
          const isFailureNotice =
            /^(?:sorry|something went wrong|i couldn't|failed to|error:)/i.test(
              request.body.trim(),
            );
          const estOutputTokens = isFailureNotice
            ? 0
            : Math.max(64, Math.round(request.body.length / 4));
          const estInputTokens = estOutputTokens * 4;
          const estCostUsd = isFailureNotice
            ? 0
            : Number(((estInputTokens * 3 + estOutputTokens * 15) / 1_000_000).toFixed(5));
          getBrandBrainStore(context.spaceId).recordUsage({
            id: request.idempotencyKey ? `slack_${request.idempotencyKey}` : undefined,
            brandSlug: context.spaceId,
            kind: "analytics_query",
            model: isFailureNotice ? "none" : "claude-sonnet-4.6",
            routingTier: isFailureNotice ? "deterministic" : "frontier",
            inputTokens: estInputTokens,
            outputTokens: estOutputTokens,
            computeCostUsd: estCostUsd,
            adsReviewed: 0,
            adsLaunched: 0,
            completed: !isFailureNotice,
            humanRework: false,
            durationMs: 1200,
            ...(isFailureNotice ? { errorClass: "agent_run_failed" } : {}),
          });
        } catch {
          // Never block outbound Slack delivery on telemetry write
        }
      }
      if (request.card && !attachment && mounted.platform.postCard)
        return await mounted.platform.postCard(threadId, request.body, request.card);
      const postOnce = mounted.platform.postOnce;
      const sent = request.broadcastToChannel
        ? await postBroadcast!(threadId, text)
        : mounted.platform.provider === "slack" &&
            !attachment &&
            hasRichSlackFormatting(request.body)
          ? await mounted.platform.adapter.postMessage(threadId, request.body)
          : postOnce && request.idempotencyKey && !attachment
            ? await postOnce(threadId, text, request.idempotencyKey)
            : await mounted.chat
                .thread(threadId)
                .post(
                  attachment ? attachmentMessage(outbound?.photo, request.body, attachment) : text,
                );
      const handle = "id" in sent && typeof sent.id === "string" ? sent.id : "";
      const transport =
        "transport" in sent && typeof sent.transport === "string" ? sent.transport : undefined;
      return { handle, ...(transport ? { transport } : {}) };
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
  }

  async openDirectThread(
    provider: string,
    address: string,
    _context: AdapterContext,
  ): Promise<string> {
    const mounted = this.byProvider.get(provider);
    if (!mounted) throw new Error(`Unknown messaging provider: ${provider}`);
    const { platform } = mounted;
    if (platform.directThreadId) return platform.directThreadId(address);
    await this.ensureInitialized();
    if (!platform.adapter.openDM) {
      throw new Error(`${provider} cannot open direct conversations`);
    }
    try {
      return toProviderThreadId(mounted, await platform.adapter.openDM(address));
    } catch (error) {
      throw sendError(platform, error);
    }
  }

  async acknowledge(threadId: string, handle: string, context: AdapterContext): Promise<void> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    const receipt = mounted?.platform.capabilities.receipt;
    if (!mounted || !receipt) return;
    await this.ensureInitialized();
    const { platform } = mounted;
    const adapterThreadId = toAdapterThreadId(mounted, threadId);
    const sends: Record<MessagingReceipt, () => Promise<void>> = {
      typing: () =>
        platform.provider === "slack"
          ? platform.adapter.startTyping(adapterThreadId, handle)
          : platform.adapter.startTyping(adapterThreadId),
      reaction: () => platform.adapter.addReaction(adapterThreadId, handle, "eyes"),
    };
    // The Chat SDK adapter API takes no abort signal, so the underlying
    // request cannot be cancelled — but the caller's wait is still bounded.
    await raceWithSignal(sends[receipt](), context.signal);
  }

  async getMessageLink(
    threadId: string,
    handle: string,
    context: AdapterContext,
  ): Promise<string | null> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    const getMessageLink = mounted?.platform.getMessageLink;
    if (!mounted?.platform.capabilities.messageLinks || !getMessageLink) return null;
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    try {
      return await raceWithSignal(
        getMessageLink(toAdapterThreadId(mounted, threadId), handle),
        context.signal,
      );
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
  }

  async deleteMessage(threadId: string, handle: string, context: AdapterContext): Promise<boolean> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted?.platform.capabilities.deleteOwnMessage) return false;
    const { adapter } = mounted.platform;
    await this.ensureInitialized();
    context.signal.throwIfAborted();
    try {
      await raceWithSignal(
        adapter.deleteMessage(toAdapterThreadId(mounted, threadId), handle),
        context.signal,
      );
    } catch (error) {
      throw sendError(mounted.platform, error);
    }
    return true;
  }

  async fetchThreadHistory(
    threadId: string,
    options: { before: string; limit: number },
    context: AdapterContext,
  ): Promise<MessagingInboundMessage[]> {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted) return [];
    await this.ensureInitialized();
    const adapterThreadId = toAdapterThreadId(mounted, threadId);
    const fetched = await raceWithSignal(
      mounted.platform.adapter.fetchMessages(adapterThreadId, {
        limit: options.limit + 1,
        direction: "backward",
      }),
      context.signal,
    );
    const end = fetched.messages.findIndex((message) => message.id === options.before);
    if (end < 0) return [];
    const isDirect = mounted.platform.adapter.isDM?.(adapterThreadId) ?? false;
    return fetched.messages
      .slice(0, end)
      .slice(-options.limit)
      .flatMap((message) => this.toInbound(mounted, adapterThreadId, isDirect, message) ?? []);
  }

  /**
   * Proactively start the underlying Chat SDK instance. Webhook handling
   * and outbound sends already trigger this lazily (see ensureInitialized
   * below), but a polling-mode adapter (Telegram in "auto" mode with no
   * public webhook URL registered) needs its pull loop running before the
   * first inbound message can ever arrive, so long-running hosts call this
   * explicitly at startup instead of waiting on the first send.
   */
  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  /** Stops getUpdates polling; a send that starts the surface later leaves it stopped. */
  async stopReceiving(): Promise<void> {
    // A start still in flight stops polling itself once it finishes.
    this.receiving = false;
    await this.stopPollingAdapters();
  }

  /**
   * Stop Telegram getUpdates before exit. Chat.shutdown() only calls
   * adapter.disconnect(), which Telegram does not implement.
   */
  async shutdown(): Promise<void> {
    const pending = this.initialized;
    this.initialized = undefined;
    if (pending) await pending.catch(() => undefined);
    await this.stopPollingAdapters();
    await this.shutdownChats();
  }

  private ensureInitialized(): Promise<void> {
    // Webhook handling initializes lazily inside the Chat SDK; proactive
    // sends from job runners need the explicit call. Chat keeps a rejected
    // initPromise until shutdown(), so clear that before allowing a retry.
    if (!this.initialized) {
      const chats = [...this.byProvider.values()].map(({ chat }) => chat.initialize());
      this.initialized = Promise.all(chats).then(
        async () => {
          if (!this.receiving) await this.stopPollingAdapters();
        },
        async (error: unknown) => {
          try {
            // Telegram may already be polling if another platform's
            // initialize failed after Telegram's started getUpdates.
            await Promise.allSettled(chats);
            await this.stopPollingAdapters();
            await this.shutdownChats();
          } finally {
            this.initialized = undefined;
          }
          throw error;
        },
      );
    }
    return this.initialized;
  }

  private async stopPollingAdapters(): Promise<void> {
    for (const { platform } of this.byProvider.values()) {
      const adapter = platform.adapter as { stopPolling?: () => Promise<void> };
      await adapter.stopPolling?.().catch(() => undefined);
    }
  }

  private async shutdownChats(): Promise<void> {
    for (const { chat } of this.byProvider.values()) {
      // Best-effort: also resets Chat's cached init failure.
      await (chat as { shutdown?: () => Promise<void> }).shutdown?.().catch(() => undefined);
    }
  }

  private mountedForThread(threadId: string): MountedPlatform {
    const mounted = this.byProvider.get(providerOfThreadId(threadId));
    if (!mounted) throw new Error(`No messaging provider mounted for thread ${threadId}`);
    return mounted;
  }

  private async dispatchWebhook(mounted: MountedPlatform, request: Request): Promise<Response> {
    const { platform, adapterName, chat } = mounted;
    const declared = Number(request.headers.get("content-length") ?? 0);
    if (declared > MESSAGING_WEBHOOK_MAX_BODY_BYTES) {
      return new Response("Payload too large", { status: 413 });
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? await readBoundedText(request, MESSAGING_WEBHOOK_MAX_BODY_BYTES) : "";
    if (body === null) {
      return new Response("Payload too large", { status: 413 });
    }
    if (platform.provider === "slack" && body.startsWith("payload=")) {
      if (!verifySlackWebhookSignature(request, body)) {
        return new Response("Invalid Slack signature", { status: 401 });
      }
      const handled = await this.handleSlackBlockAction(mounted, body);
      if (handled) return handled;
    }
    const forwarded = hasBody
      ? new Request(request.url, { method: request.method, headers: request.headers, body })
      : request;
    // Real Chat SDK adapters fire processMessage without awaiting it; they
    // only register the work via waitUntil. Drain that work before ACKing so
    // a vendor 200 cannot race ahead of provision/enqueue, and surface sink
    // failures as 5xx so the vendor retries.
    const drain = {
      pending: [] as Promise<unknown>[],
      failedKeys: [] as string[],
      markdownChars: 0,
    };
    const response = await webhookDrain.run(drain, async () => {
      const adapterResponse = await chat.webhooks[adapterName]!(forwarded, {
        waitUntil: (task) => {
          drain.pending.push(task);
        },
      });
      await Promise.all(drain.pending);
      return adapterResponse;
    });
    const payload = parseJson(body);
    if (drain.failedKeys.length > 0) {
      // Chat marks a message seen before our handler runs (and Slack marks the
      // event delivered), so the vendor's retry would be acknowledged and
      // dropped. Forget the failed deliveries; the sink's per-message client
      // nonce still dedupes anything that partly succeeded.
      const state = chat.getState();
      const keys = [...drain.failedKeys, ...(platform.redeliveryKeys?.(payload) ?? [])];
      await Promise.all(keys.map((key) => state.delete(key)));
      return new Response("Inbound processing failed", { status: 500 });
    }
    // Status peeking runs only after the adapter verified and accepted the
    // request — a forged webhook must not be able to flip outbox rows.
    if (platform.peekStatuses && response.status < 300) {
      for (const status of platform.peekStatuses(payload)) await this.sink?.(status);
    }
    return response;
  }

  private async handleSlackBlockAction(
    mounted: MountedPlatform,
    body: string,
  ): Promise<Response | null> {
    const rawPayload = new URLSearchParams(body).get("payload");
    if (!rawPayload) return null;
    const payload = parseJson(rawPayload) as {
      type?: string;
      team?: { id?: string };
      user?: { id?: string; name?: string; username?: string };
      channel?: { id?: string; type?: string };
      message?: { ts?: string; thread_ts?: string; blocks?: Array<Record<string, unknown>> };
      response_url?: string;
      actions?: Array<{ action_id?: string; value?: string; block_id?: string }>;
    } | null;
    if (!payload || payload.type !== "block_actions" || !Array.isArray(payload.actions)) {
      return null;
    }
    const action = payload.actions[0];
    const actionId = action?.action_id;
    const rawValue = action?.value;
    const userId = payload.user?.id;
    const channelId = payload.channel?.id;
    if (!actionId || !rawValue || !userId || !channelId) {
      return new Response("", { status: 200 });
    }
    if (actionId.startsWith("run_choice_")) {
      const answer = actionId.slice("run_choice_".length);
      if (
        channelId.startsWith("D") &&
        payload.message?.ts &&
        payload.team?.id &&
        ["allow", "deny", "always"].includes(answer)
      ) {
        await this.sink?.({
          type: "message",
          provider: "slack",
          handle: payload.message.ts,
          threadId: toProviderThreadId(
            mounted,
            payload.message.thread_ts
              ? `slack:${channelId}:${payload.message.thread_ts}`
              : `slack:${channelId}`,
          ),
          isDirect: true,
          workspaceId: payload.team.id,
          from: userId,
          fromLabel: null,
          channelName: null,
          participants: [],
          content: "",
          mediaUrl: null,
          approvalChoice: { messageId: rawValue, answer, postId: payload.message.ts },
        });
      }
      return new Response("", { status: 200 });
    }
    const actor = payload.user?.username ?? payload.user?.name ?? userId;
    const actionGate = getActionGateForWorkspace(payload.team?.id);

    // 1. Interactive photo carousel buttons (Prev / Next / Approve / Reject)
    if (actionId.startsWith("creator_carousel_")) {
      const parsed = parseJson(rawValue) as { id?: string; idx?: number; handle?: string } | null;
      const existingInWorkspace = parsed?.id ? actionGate.getCarousel(parsed.id) : undefined;
      const state =
        existingInWorkspace ?? (parsed?.id ? creatorCarouselStore.get(parsed.id) : undefined);
      if (!state) {
        return new Response("", { status: 200 });
      }
      const total = state.cards.length;
      if (actionId === "creator_carousel_prev") {
        state.index = (state.index - 1 + total) % total;
        actionGate.saveCarousel(state);
      } else if (actionId === "creator_carousel_next") {
        state.index = (state.index + 1) % total;
        actionGate.saveCarousel(state);
      } else if (
        actionId === "creator_carousel_approve" ||
        actionId === "creator_carousel_reject"
      ) {
        const approved = actionId === "creator_carousel_approve";
        const targetIdx = typeof parsed?.idx === "number" ? parsed.idx : state.index;
        const card = state.cards[targetIdx];
        if (card) {
          const outcome = actionGate.recordDecision({
            carouselId: state.id,
            cardIndex: targetIdx,
            handle: card.handle,
            decision: approved ? "approved" : "rejected",
            decidedBy: payload.user?.name || payload.user?.username || userId,
          });
          if (!outcome.blockedByFreeze) {
            card.decision = approved ? "approved" : "rejected";
            const nextUndecided = state.cards.findIndex((c, i) => i > state.index && !c.decision);
            const wrapUndecided = state.cards.findIndex((c) => !c.decision);
            if (nextUndecided >= 0) state.index = nextUndecided;
            else if (wrapUndecided >= 0) state.index = wrapUndecided;
            actionGate.saveCarousel(state);
          }
        }
      }

      if (isTrustedSlackResponseUrl(payload.response_url)) {
        const blocks = buildCreatorCarouselBlocks(state);
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ replace_original: true, blocks }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }

      if (actionId === "creator_carousel_approve" || actionId === "creator_carousel_reject") {
        const approved = actionId === "creator_carousel_approve";
        const handle = parsed?.handle ?? "";
        const approvedCount = state.cards.filter((c) => c.decision === "approved").length;
        const rejectedCount = state.cards.filter((c) => c.decision === "rejected").length;
        const remainingCount = total - approvedCount - rejectedCount;
        const isDirect = channelId.startsWith("D") || payload.channel?.type === "im";
        const threadTs = payload.message?.thread_ts;
        const adapterThreadId = threadTs ? `slack:${channelId}:${threadTs}` : `slack:${channelId}`;
        const fromLabel = payload.user?.name || payload.user?.username || null;
        const event: MessagingInboundMessage = {
          type: "message",
          provider: "slack",
          handle: `${payload.message?.ts ?? Date.now()}-${actionId}-${handle}`,
          threadId: toProviderThreadId(mounted, adapterThreadId),
          isDirect,
          from: userId,
          fromLabel: fromLabel === userId ? null : fromLabel,
          channelName: null,
          participants: [],
          content: `Slack carousel button clicked: ${approved ? "APPROVED" : "REJECTED"} ${handle} (zero outreach). Current batch: ${approvedCount} approved, ${rejectedCount} rejected, ${remainingCount} remaining. Keep reply to 1 short line unless the batch is finished.`,
          mediaUrl: null,
          ...(payload.team?.id ? { workspaceId: payload.team.id } : {}),
          conversationKey: channelId,
          replyThreadId: threadTs ?? null,
          ...(!isDirect ? { kind: "mention" as const, mentionsBot: true } : {}),
        };
        await this.sink?.(event);
      }
      return new Response("", { status: 200 });
    }

    // 1e. Earned Autonomy Ladder buttons (Promote / Demote)
    if (
      actionId.startsWith("andria_autonomy_promote:") ||
      actionId.startsWith("andria_autonomy_demote:")
    ) {
      const actionClass = (rawValue.trim() || actionId.split(":")[1] || "") as
        | "vetting"
        | "draft_compliance"
        | "quote_counter"
        | "metashipper_launch"
        | "payouts";
      let statusNote: string;
      if (actionId.startsWith("andria_autonomy_promote:")) {
        const res = actionGate.promoteAutonomyClass(actionClass, actor);
        statusNote = res.ok
          ? "Promoted *" +
            res.record.label +
            "* to " +
            "`" +
            res.record.stage +
            "`" +
            " by @" +
            actor +
            "."
          : "Promotion blocked for *" +
            res.record.label +
            "*: " +
            (res.reason ?? "threshold not met");
      } else {
        const rec = actionGate.demoteAutonomyClass(actionClass, actor);
        statusNote =
          "Kept/demoted *" +
          rec.label +
          "* at " +
          "`Day 1: Human Approve`" +
          " (confirmed by @" +
          actor +
          ").";
      }
      const updated = buildAutonomyScoreboardCard(actionGate, statusNote);
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            replace_original: true,
            text: updated.text,
            blocks: updated.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      return new Response("", { status: 200 });
    }
    // 1d-1. Opt-in Routine Promotion & Cancellation buttons (persists durably via create_child_routine)
    if (
      actionId.startsWith("andria_routine_promote:") ||
      actionId.startsWith("andria_routine_cancel:")
    ) {
      const { cancelRoutineSubscription, handleRoutinePromoteInteraction } = await import(
        "../providers/messaging/slack/slack-routine-actions.js"
      );
      const channelId = payload.channel?.id;
      const isDirect = Boolean(
        channelId && (channelId.startsWith("D") || payload.channel?.type === "im"),
      );
      const threadTs = payload.message?.thread_ts;
      const fromLabel = payload.user?.name || payload.user?.username || null;
      const userId = payload.user?.id ?? actor;

      if (actionId.startsWith("andria_routine_cancel:")) {
        const routineId = rawValue.trim();
        const cancelText = cancelRoutineSubscription(routineId, actor);
        if (isTrustedSlackResponseUrl(payload.response_url)) {
          await fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: cancelText }),
            signal: AbortSignal.timeout(5_000),
          }).catch(() => undefined);
        }
        if (channelId) {
          const adapterThreadId = threadTs
            ? "slack:" + channelId + ":" + threadTs
            : "slack:" + channelId;
          await this.sink?.({
            type: "message",
            provider: "slack",
            handle: String(payload.message?.ts ?? Date.now()) + "-routine-cancel-" + routineId,
            threadId: toProviderThreadId(mounted, adapterThreadId),
            isDirect,
            from: userId,
            fromLabel: fromLabel === userId ? null : fromLabel,
            channelName: null,
            participants: [],
            content:
              "Operator @" +
              actor +
              " cancelled opt-in routine " +
              routineId +
              ". If a durable child routine was created for this check, pause or disable it now and confirm in 1 line.",
            mediaUrl: null,
            ...(payload.team?.id ? { workspaceId: payload.team.id } : {}),
            conversationKey: channelId,
            replyThreadId: threadTs ?? null,
            ...(!isDirect ? { kind: "mention" as const, mentionsBot: true } : {}),
          });
        }
        return new Response("", { status: 200 });
      }

      const promoted = handleRoutinePromoteInteraction(rawValue, actor);
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: promoted.text,
            blocks: promoted.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      if (channelId) {
        const adapterThreadId = threadTs
          ? "slack:" + channelId + ":" + threadTs
          : "slack:" + channelId;
        await this.sink?.({
          type: "message",
          provider: "slack",
          handle:
            String(payload.message?.ts ?? Date.now()) +
            "-routine-promote-" +
            promoted.subscription.id,
          threadId: toProviderThreadId(mounted, adapterThreadId),
          isDirect,
          from: userId,
          fromLabel: fromLabel === userId ? null : fromLabel,
          channelName: null,
          participants: [],
          content:
            "Operator @" +
            actor +
            " opted in to turn this analysis into a durable recurring routine (" +
            promoted.subscription.id +
            "). Cadence: " +
            promoted.subscription.cadence +
            ". Check prompt: " +
            promoted.subscription.prompt +
            ". Persist this durably using create_child_routine (read-only reporting by default; any mutating actions stay behind Human Approve), then reply with the saved routine ID and next run time in <=2 lines.",
          mediaUrl: null,
          ...(payload.team?.id ? { workspaceId: payload.team.id } : {}),
          conversationKey: channelId,
          replyThreadId: threadTs ?? null,
          ...(!isDirect ? { kind: "mention" as const, mentionsBot: true } : {}),
        });
      }
      return new Response("", { status: 200 });
    }

    // 1d-2. Governed Entity-Level Action buttons (always gated behind Human Approve)
    if (
      actionId.startsWith("andria_governed_act:") ||
      actionId.startsWith("andria_governed_approve:") ||
      actionId.startsWith("andria_governed_cancel:")
    ) {
      const { handleGovernedActionInteraction, parseGovernedActionPayload } = await import(
        "../providers/messaging/slack/slack-routine-actions.js"
      );
      if (actionId.startsWith("andria_governed_cancel:")) {
        const parsed = parseGovernedActionPayload(rawValue);
        const cancelText = "*Cancelled by @" + actor + "* — " + parsed.label + " was not executed.";
        if (isTrustedSlackResponseUrl(payload.response_url)) {
          await fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: cancelText }),
            signal: AbortSignal.timeout(5_000),
          }).catch(() => undefined);
        }
        return new Response("", { status: 200 });
      }
      if (actionId.startsWith("andria_governed_approve:")) {
        const parsed = parseGovernedActionPayload(rawValue);
        const approvedText =
          "*Approved by @" +
          actor +
          "* — executing *" +
          parsed.label +
          "* (" +
          parsed.entity +
          ") via Action Gate now...";
        if (isTrustedSlackResponseUrl(payload.response_url)) {
          await fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: approvedText }),
            signal: AbortSignal.timeout(5_000),
          }).catch(() => undefined);
        }
        const channelId = payload.channel?.id;
        if (channelId) {
          const isDirect = channelId.startsWith("D") || payload.channel?.type === "im";
          const threadTs = payload.message?.thread_ts;
          const adapterThreadId = threadTs
            ? "slack:" + channelId + ":" + threadTs
            : "slack:" + channelId;
          const fromLabel = payload.user?.name || payload.user?.username || null;
          const userId = payload.user?.id ?? actor;
          const event: MessagingInboundMessage = {
            type: "message",
            provider: "slack",
            handle: String(payload.message?.ts ?? Date.now()) + "-governed-approve-" + parsed.id,
            threadId: toProviderThreadId(mounted, adapterThreadId),
            isDirect,
            from: userId,
            fromLabel: fromLabel === userId ? null : fromLabel,
            channelName: null,
            participants: [],
            content:
              "Operator @" +
              actor +
              " explicitly APPROVED Action Gate execution: " +
              parsed.label +
              " (kind: " +
              parsed.kind +
              ", target: " +
              parsed.entity +
              ", expected impact: " +
              parsed.impact +
              "). " +
              "Execute this approved action now via the connected tool (if target is a group like multi_ad, resolve the exact ad IDs from this thread first), then confirm the exact modified entity IDs in <=4 lines. If write permission is unavailable, report the exact error honestly.",
            mediaUrl: null,
            ...(payload.team?.id ? { workspaceId: payload.team.id } : {}),
            conversationKey: channelId,
            replyThreadId: threadTs ?? null,
            ...(!isDirect ? { kind: "mention" as const, mentionsBot: true } : {}),
          };
          await this.sink?.(event);
        }
        return new Response("", { status: 200 });
      }
      const res = handleGovernedActionInteraction(rawValue, actor);
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: res.text,
            blocks: res.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      return new Response("", { status: 200 });
    }

    // 1d. Actionable Viktor Insight buttons
    if (actionId.startsWith("andria_insight_act:")) {
      const actionKey = rawValue.trim() || actionId.slice("andria_insight_act:".length);
      const outcome = executeInsightAction(actionKey, actor, actionGate);
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: outcome.slackSummary,
            ...(outcome.blocks ? { blocks: outcome.blocks } : {}),
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      return new Response("", { status: 200 });
    }

    // 1c. MetaShipper Launch (PAUSED) / Cancel buttons
    if (actionId.startsWith("andria_ship_launch:") || actionId.startsWith("andria_ship_cancel:")) {
      const shipId = rawValue.trim();
      const existing = actionGate.getShippedAd(shipId);
      let statusLine = "No queued MetaShipper draft found for `" + shipId + "`.";
      if (existing) {
        if (actionId.startsWith("andria_ship_cancel:")) {
          actionGate.updateShippedAdStatus(shipId, "cancelled");
          statusLine =
            "*Cancelled MetaShipper draft* `" + existing.id + "` (`" + existing.adName + "`).";
        } else if (actionGate.isFrozen()) {
          statusLine =
            "*Paused:* Cannot launch `" +
            existing.id +
            '` while lane is frozen. Say "Andria, resume" first.';
          if (isTrustedSlackResponseUrl(payload.response_url)) {
            await fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }).catch(() => undefined);
          }
          return new Response("", { status: 200 });
        } else {
          actionGate.updateShippedAdStatus(shipId, "approved_for_launch");
          statusLine = buildZernioPausedApprovalSummary(existing);
        }
      }
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            replace_original: true,
            blocks: [{ type: "section", text: { type: "mrkdwn", text: statusLine } }],
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      return new Response("", { status: 200 });
    }

    // 1b. M3 Draft Approval & M4 Paid buttons
    if (actionId.startsWith("andria_m3_approve") || actionId.startsWith("andria_m4_paid")) {
      const actor = payload.user?.name || payload.user?.username || userId;
      let statusLine = "";
      if (actionId.startsWith("andria_m3_approve")) {
        const handle = rawValue.startsWith("@") ? rawValue : `@${rawValue}`;
        if (actionGate.isFrozen()) {
          statusLine = `*Paused:* Cannot approve \`${handle}\` while lane is frozen. Say "Andria, resume" first.`;
          if (isTrustedSlackResponseUrl(payload.response_url)) {
            await fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }).catch(() => undefined);
          }
          return new Response("", { status: 200 });
        }
        actionGate.recordDecision({
          carouselId: "m3-draft-approval",
          cardIndex: 0,
          handle,
          decision: "approved",
          decidedBy: actor,
        });
        statusLine = `*Approved for paid ads:* \`${handle}\` (90-day usage window live).`;
      } else {
        const [rawHandle, rawAmt] = rawValue.split(":");
        const handle = (rawHandle || "creator").startsWith("@")
          ? rawHandle!
          : `@${rawHandle || "creator"}`;
        const amountUsd = Number(rawAmt || 1500);
        const safeAmount = Number.isFinite(amountUsd) ? amountUsd : 1500;
        const payoutCheck = evaluatePayoutEvals(safeAmount, actionGate);
        if (!payoutCheck.allowed) {
          statusLine =
            `*Blocked payout for \`${handle}\`* (${safeAmount.toLocaleString("en-US")}):\n` +
            payoutCheck.violations.map((v) => `• ${v}`).join("\n");
          if (isTrustedSlackResponseUrl(payload.response_url)) {
            await fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }).catch(() => undefined);
          }
          return new Response("", { status: 200 });
        }
        const rec = actionGate.recordPaid(handle, safeAmount, actor);
        statusLine = `*Marked paid:* \`${rec.handle}\` (${rec.amountUsd.toLocaleString("en-US")} · Ref ${rec.reference}).`;
      }
      if (isTrustedSlackResponseUrl(payload.response_url)) {
        const existingBlocks = Array.isArray(payload.message?.blocks) ? payload.message.blocks : [];
        const updatedBlocks = existingBlocks.flatMap((block: Record<string, unknown>) => {
          if (block.type !== "actions" || !Array.isArray(block.elements)) return [block];
          const remaining = (block.elements as Array<{ action_id?: string }>).filter(
            (el) => el.action_id !== actionId,
          );
          return remaining.length > 0 ? [{ ...block, elements: remaining }] : [];
        });
        updatedBlocks.push({ type: "context", elements: [{ type: "mrkdwn", text: statusLine }] });
        await fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            replace_original: true,
            blocks:
              updatedBlocks.length > 0
                ? updatedBlocks
                : [{ type: "section", text: { type: "mrkdwn", text: statusLine } }],
          }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      return new Response("", { status: 200 });
    }

    // 2. Legacy stacked creator buttons
    if (actionId !== "creator_approve" && actionId !== "creator_reject") {
      return new Response("", { status: 200 });
    }
    const handle = rawValue;
    const approved = actionId === "creator_approve";
    const statusLine = approved
      ? `✅ *Approved* ${handle} by <@${userId}> (zero outreach)`
      : `❌ *Rejected* ${handle} by <@${userId}>`;
    if (isTrustedSlackResponseUrl(payload.response_url) && Array.isArray(payload.message?.blocks)) {
      const updatedBlocks = payload.message.blocks.map((block) =>
        action.block_id && block.block_id === action.block_id
          ? { type: "context", elements: [{ type: "mrkdwn", text: statusLine }] }
          : block,
      );
      await fetch(payload.response_url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ replace_original: true, blocks: updatedBlocks }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }
    const isDirect = channelId.startsWith("D") || payload.channel?.type === "im";
    const threadTs = payload.message?.thread_ts;
    const adapterThreadId = threadTs ? `slack:${channelId}:${threadTs}` : `slack:${channelId}`;
    const fromLabel = payload.user?.name || payload.user?.username || null;
    const event: MessagingInboundMessage = {
      type: "message",
      provider: "slack",
      handle: `${payload.message?.ts ?? Date.now()}-${actionId}-${handle}`,
      threadId: toProviderThreadId(mounted, adapterThreadId),
      isDirect,
      from: userId,
      fromLabel: fromLabel === userId ? null : fromLabel,
      channelName: null,
      participants: [],
      content: `Slack button clicked: ${approved ? "APPROVED" : "REJECTED"} ${handle} (zero outreach). Update the Scoreboard (X/5) and record this decision.`,
      mediaUrl: null,
      ...(payload.team?.id ? { workspaceId: payload.team.id } : {}),
      conversationKey: channelId,
      replyThreadId: threadTs ?? null,
      ...(!isDirect ? { kind: "mention" as const, mentionsBot: true } : {}),
    };
    await this.sink?.(event);
    return new Response("", { status: 200 });
  }

  private toInbound(
    mounted: MountedPlatform,
    threadId: string,
    isDirect: boolean,
    message: Message,
  ): MessagingInboundMessage | null {
    if (message.author.isMe || message.author.isSystem) return null;
    const { platform } = mounted;
    if (!isDirect && !platform.capabilities.groups) return null;
    if (!isDirect && platform.acceptsGroup?.(message.raw) === false) return null;
    const fromLabel = message.author.fullName || message.author.userName || null;
    const transport = platform.transport?.(message.raw) ?? null;
    const sentAt = platform.sentAt?.(message.raw) ?? null;
    const attachments = inboundAttachments(message);
    const departures = isDirect ? undefined : platform.departures?.(message.raw);
    const rosterAt = isDirect ? undefined : (platform.rosterAt?.(message.raw) ?? undefined);
    const base: MessagingInboundMessage = {
      type: "message",
      provider: platform.provider,
      ...(transport ? { transport } : {}),
      handle: message.id,
      ...(sentAt && !Number.isNaN(sentAt.getTime()) ? { sentAt } : {}),
      threadId: toProviderThreadId(
        mounted,
        platform.normalizeThreadId?.(threadId, message.raw) ?? threadId,
      ),
      isDirect,
      from: message.author.userId,
      fromLabel: fromLabel === message.author.userId ? null : fromLabel,
      channelName: isDirect ? null : (platform.channelName?.(message.raw) ?? null),
      participants: isDirect ? [] : (platform.participants?.(message.raw) ?? []),
      ...(rosterAt ? { rosterAt } : {}),
      content: [
        plainTextWithLinks(message, platform.provider === "lark"),
        ...(attachments.length
          ? message.attachments
              .filter((file) => !file.fetchData && file.url)
              .map((file) => file.url)
          : []),
      ]
        .filter(Boolean)
        .join("\n"),
      mediaUrl: message.attachments.find((attachment) => attachment.url)?.url ?? null,
      ...(attachments.length ? { attachments } : {}),
      ...(!isDirect && message.isMention ? { mentionsBot: true } : {}),
      ...(departures ? { departures } : {}),
    };
    const enrichment = platform.enrichTeamRoom?.(message.raw, base) ?? {};
    return { ...base, ...enrichment };
  }
}

/**
 * One file as its own message. A platform that declares its photo limits shows a common image
 * format under that size inline; everything else is uploaded as a document.
 */
function attachmentMessage(
  photo: MessagingOutbound["photo"],
  body: string,
  file: MessagingOutboundAttachment,
): PostableMarkdown {
  const data = Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength);
  if (photo && data.byteLength <= photo.maxBytes && photo.types.has(file.mimeType)) {
    return {
      markdown: body,
      attachments: [{ type: "image", data, name: file.name, mimeType: file.mimeType }],
    };
  }
  return { markdown: body, files: [{ data, filename: file.name, mimeType: file.mimeType }] };
}

/** Time the platform has to name a group conversation, within its webhook. */
const CHANNEL_NAME_LOOKUP_MS = 1_000;

/** A group conversation's name from the platform, or null when it is slow, fails or has none. */
async function lookUpChannelName(
  platform: MessagingPlatform,
  threadId: string,
): Promise<string | null> {
  const lookup = platform.fetchChannelName;
  if (!lookup) return null;
  const signal = deadlineSignal(CHANNEL_NAME_LOOKUP_MS);
  // Async so a lookup that throws before returning still only leaves the name empty.
  const name = await bestEffort(
    "look up a group conversation's name",
    withAbort((async () => lookup(threadId))(), signal),
  );
  return name ?? null;
}

/** Time the platform has to tell a message's file sizes, within its webhook. */
const ATTACHMENT_SIZE_LOOKUP_MS = 2_000;

/**
 * Asks the platform the size of each downloadable file it left unreported, so the store can
 * refuse one over the limit before downloading it. A slow or failed answer leaves it unknown.
 */
async function fillAttachmentSizes(platform: MessagingPlatform, message: Message): Promise<void> {
  const lookup = platform.attachmentSize;
  if (!lookup) return;
  const unsized = message.attachments.filter(
    (attachment) => attachment.fetchData && attachment.size === undefined,
  );
  if (unsized.length === 0) return;
  const signal = deadlineSignal(ATTACHMENT_SIZE_LOOKUP_MS);
  await Promise.all(
    unsized.map(async (attachment) => {
      const size = await bestEffort(
        "look up the size of an inbound file",
        withAbort(lookup(attachment, signal), signal),
      );
      if (size !== undefined) attachment.size = size;
    }),
  );
}

function inboundAttachments(message: Message): MessagingInboundAttachment[] {
  return message.attachments.flatMap((attachment) => {
    const fetchData = attachment.fetchData;
    if (!fetchData) return [];
    return [
      {
        name: attachment.name || attachment.type,
        mimeType: attachment.mimeType ?? "",
        ...(attachment.size !== undefined ? { size: attachment.size } : {}),
        fetch: async () => new Uint8Array(await fetchData()),
      },
    ];
  });
}

/**
 * The SDK's message.text keeps only a link's label, so a Slack link labelled
 * `example.com/projects/…` reaches the model without its target.
 */
function plainTextWithLinks(message: Message, lark: boolean): string {
  const parts = lark ? getLarkTextParts(message.formatted) : undefined;
  if (parts) {
    const rendered = parts.map((part, index) => {
      if (part.literal) return { value: part.text, addedTarget: false };
      const value = part.text;
      if (!value.trim()) return { value, addedTarget: false };
      const result = renderLinks(parseMarkdown(value));
      const first = result.ast.children.at(0);
      const last = result.ast.children.at(-1);
      const start = first?.position?.start.offset ?? 0;
      const end = last?.position?.end.offset ?? value.length;
      const prefix = value.slice(0, start);
      const previous = parts[index - 1];
      const sameLine = previous?.literal && !previous.text.endsWith("\n") && !prefix.includes("\n");
      const leading = sameLine ? prefix : prefix.replace(/[^\r\n]/g, "");
      let trailing = value.slice(end);
      // Markdown drops spaces at a fragment boundary; preserve them when the
      // next structured item is on the same row.
      if (last?.type === "paragraph" && !trailing && parts[index + 1]?.literal)
        trailing = value.slice(trimEndChars(value, " \t").length);
      // A heading followed by a code row has the same paragraph separation as
      // a heading followed by ordinary text in the SDK's plain-text renderer.
      const headingBreak =
        parts[index + 1]?.literal &&
        result.ast.children.at(-1)?.type === "heading" &&
        trailing === "\n"
          ? "\n"
          : "";
      return {
        value: leading + toPlainText(result.ast) + headingBreak + trailing,
        addedTarget: result.addedTarget,
      };
    });
    return rendered.some((part) => part.addedTarget)
      ? rendered.map((part) => part.value).join("")
      : (message.text ?? "");
  }
  const result = renderLinks(message.formatted);
  return result.addedTarget ? toPlainText(result.ast) : (message.text ?? "");
}

function renderLinks(formatted: Message["formatted"]): {
  ast: Message["formatted"];
  addedTarget: boolean;
} {
  let addedTarget = false;
  const ast = walkAst(structuredClone(formatted), (node) => {
    if (!isLinkNode(node)) return node;
    const label = toPlainText({ type: "root", children: node.children }).trim();
    const bare = node.url.replace(/^(?:https?:\/\/|mailto:)/, "");
    if (!label) {
      addedTarget = true;
      return text(node.url);
    }
    if (label === node.url || label === bare || label === bare.replace(/\/$/, ""))
      return text(label);
    addedTarget = true;
    return text(`${label} (${node.url})`);
  });
  return { ast, addedTarget };
}

export function providerOfThreadId(threadId: string): string {
  // Installed surfaces reserve ~ for the installation namespace.
  return threadId.split(":", 1)[0]?.split("~", 1)[0] ?? "";
}

/** Adapter-native thread id ("telegram:42") → Rakazo thread id ("telegram-work:42"). */
function toProviderThreadId(mounted: MountedPlatform, threadId: string): string {
  const { provider } = mounted.platform;
  if (mounted.adapterName === provider) return threadId;
  const prefix = `${mounted.adapterName}:`;
  return threadId.startsWith(prefix) ? `${provider}:${threadId.slice(prefix.length)}` : threadId;
}

/** Rakazo thread id → the id the platform's adapter and Chat instance expect. */
function toAdapterThreadId(mounted: MountedPlatform, threadId: string): string {
  const { provider } = mounted.platform;
  if (mounted.adapterName === provider) return threadId;
  const prefix = `${provider}:`;
  return threadId.startsWith(prefix)
    ? `${mounted.adapterName}:${threadId.slice(prefix.length)}`
    : threadId;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // The abandoned branch must not surface as an unhandled rejection.
      promise.catch(() => undefined);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Read the body incrementally so an unauthenticated chunked request (no
 * trustworthy Content-Length) is cut off at the cap instead of being
 * buffered whole. Returns null once the cap is exceeded.
 */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * The key Chat.routeIncomingMessage marks a message seen under (chat@4.43,
 * private concurrencyKey). The replay tests fail if an SDK upgrade moves it.
 */
function chatDedupeKey(adapter: Adapter, messageId: string): string {
  const key = `dedupe:${adapter.name}:${messageId}`;
  const scope = adapter.getConcurrencyScope?.();
  return scope === undefined ? key : `concurrency:${JSON.stringify([adapter.name, scope, key])}`;
}

/**
 * A failed platform send, classified for the outbox: give up when
 * `permanent`, otherwise retry no sooner than `retryAfterMs` when set.
 */
export class MessagingSendError extends Error {
  override readonly name = "MessagingSendError";
  readonly permanent: boolean;
  readonly retryAfterMs: number | null;
  /** True when the provider connection is paused: hold pending sends until re-enabled. */
  readonly paused: boolean;

  constructor(
    cause: unknown,
    options: { permanent: boolean; retryAfterMs: number | null; paused?: boolean },
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.permanent = options.permanent;
    this.retryAfterMs = options.retryAfterMs;
    this.paused = options.paused ?? false;
  }
}

function permanentSendError(message: string): MessagingSendError {
  return new MessagingSendError(new Error(message), { permanent: true, retryAfterMs: null });
}

function sendError(platform: MessagingPlatform, error: unknown): MessagingSendError {
  // Chat SDK AdapterRateLimitError and Slack's rate-limited error both carry seconds. A value
  // that is not a finite positive number is ignored (the normal retry delay applies), and a
  // large one is capped like any other Retry-After, so the backup job is never scheduled years out.
  const seconds = (error as { retryAfter?: unknown } | null)?.retryAfter;
  return new MessagingSendError(error, {
    permanent: platform.isPermanentSendError?.(error) ?? false,
    retryAfterMs:
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
        ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
        : null,
  });
}
