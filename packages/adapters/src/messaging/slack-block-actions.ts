import type { MessagingInboundEvent, MessagingInboundMessage } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import {
  buildAutonomyScoreboardCard,
  buildZernioPausedApprovalSummary,
  evaluatePayoutEvals,
  executeInsightAction,
  getActionGateForWorkspace,
} from "../providers/messaging/slack/creator-action-gate.js";
import {
  buildCreatorCarouselBlocks,
  creatorCarouselStore,
} from "../providers/messaging/slack/slack-messaging.js";
import type { MountedPlatform } from "./chat-sdk-context.js";
import { parseJson, toProviderThreadId } from "./chat-sdk-context.js";

function isTrustedSlackResponseUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

export async function handleSlackBlockAction(
  mounted: MountedPlatform,
  body: string,
  sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined,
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
      await sink?.({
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
    } else if (actionId === "creator_carousel_approve" || actionId === "creator_carousel_reject") {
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
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ replace_original: true, blocks }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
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
      await sink?.(event);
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
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            replace_original: true,
            text: updated.text,
            blocks: updated.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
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
        await bestEffort(
          "send action feedback",
          fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: cancelText }),
            signal: AbortSignal.timeout(5_000),
          }),
        );
      }
      if (channelId) {
        const adapterThreadId = threadTs
          ? "slack:" + channelId + ":" + threadTs
          : "slack:" + channelId;
        await sink?.({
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
            ". Cancel or disable the durable routine using schedule_cancel (check schedule_list first if needed) and confirm the cancelled routine name/ID in 1 line.",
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
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: promoted.text,
            blocks: promoted.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
    }
    if (channelId) {
      const adapterThreadId = threadTs
        ? "slack:" + channelId + ":" + threadTs
        : "slack:" + channelId;
      await sink?.({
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
          ". Persist this durably using schedule_create (with inChat: false and a self-contained prompt preserving the exact connected sources, ontology metric definitions, entity grain, rolling time window, and reporting format from this analysis; read-only reporting by default with any mutating actions behind Human Approve), then reply with the saved routine ID, schedule/timezone, and next run time in <=2 lines.",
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
        await bestEffort(
          "send action feedback",
          fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: cancelText }),
            signal: AbortSignal.timeout(5_000),
          }),
        );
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
        await bestEffort(
          "send action feedback",
          fetch(payload.response_url, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ replace_original: true, text: approvedText }),
            signal: AbortSignal.timeout(5_000),
          }),
        );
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
        await sink?.(event);
      }
      return new Response("", { status: 200 });
    }
    const res = handleGovernedActionInteraction(rawValue, actor);
    if (isTrustedSlackResponseUrl(payload.response_url)) {
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: res.text,
            blocks: res.blocks,
          }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
    }
    return new Response("", { status: 200 });
  }

  // 1d. Actionable Viktor Insight buttons
  if (actionId.startsWith("andria_insight_act:")) {
    const actionKey = rawValue.trim() || actionId.slice("andria_insight_act:".length);
    const outcome = executeInsightAction(actionKey, actor, actionGate);
    if (isTrustedSlackResponseUrl(payload.response_url)) {
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            response_type: "in_channel",
            replace_original: false,
            text: outcome.slackSummary,
            ...(outcome.blocks ? { blocks: outcome.blocks } : {}),
          }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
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
          await bestEffort(
            "send action feedback",
            fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }),
          );
        }
        return new Response("", { status: 200 });
      } else {
        actionGate.updateShippedAdStatus(shipId, "approved_for_launch");
        statusLine = buildZernioPausedApprovalSummary(existing);
      }
    }
    if (isTrustedSlackResponseUrl(payload.response_url)) {
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            replace_original: true,
            blocks: [{ type: "section", text: { type: "mrkdwn", text: statusLine } }],
          }),
          signal: AbortSignal.timeout(5_000),
        }),
      );
    }
    return new Response("", { status: 200 });
  }

  // 1b. M3 Draft Approval & M4 Paid buttons
  if (actionId.startsWith("andria_m3_approve") || actionId.startsWith("andria_m4_paid")) {
    let statusLine = "";
    if (actionId.startsWith("andria_m3_approve")) {
      const handle = rawValue.startsWith("@") ? rawValue : `@${rawValue}`;
      if (actionGate.isFrozen()) {
        statusLine = `*Paused:* Cannot approve \`${handle}\` while lane is frozen. Say "Andria, resume" first.`;
        if (isTrustedSlackResponseUrl(payload.response_url)) {
          await bestEffort(
            "send action feedback",
            fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }),
          );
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
      const [rawHandle = "creator", rawAmt] = rawValue.split(":");
      const handle = (rawHandle || "creator").startsWith("@")
        ? rawHandle
        : `@${rawHandle || "creator"}`;
      const amountUsd = Number(rawAmt || 1500);
      const safeAmount = Number.isFinite(amountUsd) ? amountUsd : 1500;
      const payoutCheck = evaluatePayoutEvals(safeAmount, actionGate);
      if (!payoutCheck.allowed) {
        statusLine =
          `*Blocked payout for \`${handle}\`* (${safeAmount.toLocaleString("en-US")}):\n` +
          payoutCheck.violations.map((v) => `• ${v}`).join("\n");
        if (isTrustedSlackResponseUrl(payload.response_url)) {
          await bestEffort(
            "send action feedback",
            fetch(payload.response_url, {
              method: "POST",
              headers: { "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify({
                response_type: "ephemeral",
                replace_original: false,
                text: statusLine,
              }),
              signal: AbortSignal.timeout(5_000),
            }),
          );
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
      await bestEffort(
        "send action feedback",
        fetch(payload.response_url, {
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
        }),
      );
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
    await bestEffort(
      "send action feedback",
      fetch(payload.response_url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ replace_original: true, blocks: updatedBlocks }),
        signal: AbortSignal.timeout(5_000),
      }),
    );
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
  await sink?.(event);
  return new Response("", { status: 200 });
}
