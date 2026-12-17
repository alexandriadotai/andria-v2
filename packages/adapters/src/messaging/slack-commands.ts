import type { MessagingInboundMessage } from "@alexandria/adapter-kit";
import { bestEffort } from "@alexandria/logging";
import type { Message, Thread } from "chat";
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
  checkDraftComplianceWithMcp,
  compileSlackCorrectionToEval,
  evaluateCreatorQuote,
  evaluatePayoutEvals,
  getActionGateForWorkspace,
  issueCreatorLinkWithMcp,
  parseQuoteCommand,
  prepareMetaShipperLaunch,
} from "../providers/messaging/slack/creator-action-gate.js";
import {
  formatHillClimbSlackMarkdown,
  runBrandHillClimb,
} from "../providers/messaging/slack/outcome-hill-climber.js";
import { buildSlackChartMessageBlocks } from "../providers/messaging/slack/slack-charts.js";
import type { MessagingPlatform } from "./chat-sdk-surface.js";
export async function handleSlackCommand(
  platform: MessagingPlatform,
  thread: Thread,
  message: Message,
  event: MessagingInboundMessage,
): Promise<boolean> {
  const rawMsg = message.raw as { team?: string; team_id?: string } | undefined;
  const workspaceKey = rawMsg?.team ?? rawMsg?.team_id ?? "default";
  const workspaceGate = getActionGateForWorkspace(workspaceKey);
  const commandText = event.content
    .replace(/\s*\*?Sent using\*?\s*(?:<@[^>]+>|@\S+)\s*$/i, "")
    .trim();
  const normalized = commandText.toLowerCase();
  if (/^andria[,:\s]+stop\b/.test(normalized)) {
    const frozen = workspaceGate.freezeLane(event.fromLabel ?? event.from);
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(
        thread.id,
        `*Paused.* Nothing goes out until you say "Andria, resume"${frozen.frozenCount > 0 ? ` (${frozen.frozenCount} queued sends held)` : ""}.`,
      ),
    );
    return true;
  }
  if (/^andria[,:\s]+resume\b/.test(normalized)) {
    const resumed = workspaceGate.resumeLane();
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(
        thread.id,
        `*Back live.*${resumed.resumedCount > 0 ? ` ${resumed.resumedCount} queued sends restarted with a fresh 10-min cancel window.` : " Ready when you are."}`,
      ),
    );
    return true;
  }
  const linkMatch = event.content
    .trim()
    .match(/^andria[,:\s]+creator\s+link\s+(@?[A-Za-z0-9._-]+)/i);
  if (linkMatch) {
    const issued = await issueCreatorLinkWithMcp(linkMatch[1]!);
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(
        thread.id,
        `Upload link for \`${issued.handle}\`: ${issued.url}\nNo login needed — once they drop the cut, I'll check claims, disclosure, and competitors before pinging you.`,
      ),
    );
    return true;
  }
  const draftMatch = event.content
    .trim()
    .match(/^andria[,:\s]+check\s+draft\s+(@?[A-Za-z0-9._-]+)[:\s]+([\s\S]+)$/i);
  if (draftMatch) {
    const handle = draftMatch[1]!;
    const draftBody = draftMatch[2]!.trim();
    const result = await checkDraftComplianceWithMcp(handle, draftBody, fetch, workspaceGate);
    if (result.outcome === "lock_for_review" && process.env.SLACK_BOT_TOKEN) {
      const channelId = thread.id.split(":")[1];
      if (channelId) {
        await bestEffort(
          "Slack delivery",
          fetch("https://slack.com/api/chat.postMessage", {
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
          }),
        );
        return true;
      }
    }
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, result.slackSummary));
    return true;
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
      await bestEffort(
        "postMessage",
        platform.adapter.postMessage(
          thread.id,
          "*Blocked payout for `" +
            normHandle +
            "`* ($" +
            amount.toLocaleString("en-US") +
            "):\n" +
            payoutCheck.violations.map((v) => "• " + v).join("\n"),
        ),
      );
      return true;
    }
    const rec = workspaceGate.recordPaid(handle, amount, event.fromLabel ?? event.from);
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(
        thread.id,
        `Marked \`${rec.handle}\` paid (${rec.amountUsd.toLocaleString("en-US")} · Ref ${rec.reference}).`,
      ),
    );
    return true;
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
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, prov.slackSummary));
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
  };

  const ontologyCommandText = commandText.replace(/\r?\n\*Sent using\*[\s\S]*$/i, "").trim();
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
      const targetMatch = rawTarget.match(/^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*$/);
      const numericTarget = targetMatch ? Number(targetMatch[1]!.replace(/,/g, "")) : NaN;
      if (!targetMatch || !Number.isFinite(numericTarget) || numericTarget <= 0) {
        await postSlackMarkdown(
          `Invalid \`target_cac\` value (\`${rawTarget}\`). Provide a single positive number like \`target_cac=300\`.`,
        );
        return true;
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
    return true;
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
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
  }
  const eventsListMatch = normalized.match(/^andria[,:\s]+events(?:\s+([a-z0-9._-]+))?[\s.!?]*$/i);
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
    if (!posted) await bestEffort("postMessage", platform.adapter.postMessage(thread.id, md));
    return true;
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
        ? await platform.postBlocks(channelId, card.text, card.blocks, threadTs || undefined)
        : false;
    if (!posted) {
      await bestEffort("postMessage", platform.adapter.postMessage(thread.id, card.text));
    }
    return true;
  }
  if (
    /^andria[,:\s]+(?:act\s+on\s+)?insights?\b|^andria[,:\s]+insight\s+actions?\b/i.test(normalized)
  ) {
    const card = buildActionableInsightCard();
    const channelId = thread.id.split(":")[1];
    const posted =
      channelId && platform.postBlocks
        ? await platform.postBlocks(channelId, card.text, card.blocks)
        : false;
    if (!posted) {
      await bestEffort("postMessage", platform.adapter.postMessage(thread.id, card.text));
    }
    return true;
  }
  const parsedQuote = parseQuoteCommand(event.content);
  if (parsedQuote) {
    const result = evaluateCreatorQuote(parsedQuote, workspaceGate);
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, result.slackSummary));
    return true;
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
      if (posted) return true;
    }
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, prep.slackSummary));
    return true;
  }
  const removeEvalMatch = event.content
    .trim()
    .match(/^andria[,:\s]+(?:remove|disable|delete)\s+(?:eval|rule)\s+(EVAL-\d+)/i);
  if (removeEvalMatch) {
    const removed = workspaceGate.removeEvalRule(removeEvalMatch[1]!);
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(
        thread.id,
        removed
          ? "Disabled `" + removed.id + '` ("' + removed.sourceText + '").'
          : "No active eval matching `" + removeEvalMatch[1]!.toUpperCase() + "`.",
      ),
    );
    return true;
  }
  if (/^andria[,:\s]+(?:evals|rules)\s*$/i.test(event.content.trim())) {
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(thread.id, buildEvalListSummary(workspaceGate.listEvalRules())),
    );
    return true;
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
      await bestEffort(
        "postMessage",
        platform.adapter.postMessage(thread.id, buildEvalCompiledSummary(compiled)),
      );
      return true;
    }
  }
  const connectMatch = event.content
    .trim()
    .match(/^andria[,:\s]+(?:connect\s+brand|onboard\s+status)(?:\s+([A-Za-z0-9._-]+))?/i);
  if (connectMatch) {
    const slug = connectMatch[1] ?? "superpower";
    await bestEffort(
      "postMessage",
      platform.adapter.postMessage(thread.id, buildDay0ConnectSummary(slug)),
    );
    return true;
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
    await bestEffort("postMessage", platform.adapter.postMessage(thread.id, card));
    return true;
  }
  return false;
}
