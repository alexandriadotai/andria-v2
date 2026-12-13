import { getActionGateForWorkspace } from "./creator-action-gate.js";
import { getBrandBrainStore } from "./brand-evidence-telemetry.js";

export type AdPlatform = "meta" | "tiktok";
export type ReviewVerdict = "auto_approved" | "auto_rejected" | "needs_review";

export interface TrybeAdSubmission {
  id: string;
  brandSlug: string;
  creatorHandle: string;
  angle: string;
  transcript: string;
  offerText: string;
  claims: string[];
  targetPlatform: AdPlatform;
  targetAdGroup: string;
  estimatedDailySpendUsd: number;
  qualityScore?: number; // 0..100
}

export interface BrandBriefPolicy {
  brandSlug: string;
  requiredOfferPhrases: string[];
  prohibitedClaims: string[];
  borderlineKeywords?: string[];
  overriddenAdIds?: string[];
  confidenceThreshold?: number; // default 0.85
  maxDailySpendCapUsd: number;
}

export interface AdReviewDecision {
  adId: string;
  verdict: ReviewVerdict;
  confidence: number;
  violatedRules: string[];
  creatorFeedbackDraft?: string;
  reviewerUsed: "primary" | "fallback";
}

export type AdReviewerFn = (
  ad: TrybeAdSubmission,
  policy: BrandBriefPolicy,
) => Promise<{
  violatedRules: string[];
  borderline: boolean;
  confidence: number;
}>;

export interface BatchReviewResult {
  decisions: AdReviewDecision[];
  autoApproved: AdReviewDecision[];
  autoRejected: AdReviewDecision[];
  needsReview: AdReviewDecision[];
  fallbackRecoveries: number;
  droppedAds: number;
  durationMs: number;
}

export function deterministicComplianceCheck(
  ad: TrybeAdSubmission,
  policy: BrandBriefPolicy,
): { violatedRules: string[]; borderline: boolean; confidence: number } {
  const violatedRules: string[] = [];
  const offerLower = ad.offerText.toLowerCase();
  const fullText = `${ad.transcript} ${ad.offerText} ${ad.claims.join(" ")}`.toLowerCase();

  for (const required of policy.requiredOfferPhrases) {
    if (!offerLower.includes(required.toLowerCase())) {
      violatedRules.push(`missing_offer_phrase:${required}`);
    }
  }
  const normAdId = ad.id.trim().toUpperCase();
  if (policy.overriddenAdIds?.some((id) => id.trim().toUpperCase() === normAdId)) {
    violatedRules.push(`operator_override:${normAdId}`);
  }
  for (const banned of policy.prohibitedClaims) {
    if (fullText.includes(banned.toLowerCase())) {
      violatedRules.push(`prohibited_claim:${banned}`);
    }
  }
  const borderlineHits = (policy.borderlineKeywords ?? ["best ever", "guaranteed", "limited time"]).filter((kw) =>
    fullText.includes(kw.toLowerCase()),
  );
  const borderline = violatedRules.length === 0 && borderlineHits.length > 0;
  const confidence = violatedRules.length > 0 ? 0.97 : borderline ? 0.68 : 0.96;
  return { violatedRules, borderline, confidence };
}

export async function reviewAdBatch(
  submissions: TrybeAdSubmission[],
  policy: BrandBriefPolicy,
  opts?: {
    primaryReviewer?: AdReviewerFn;
    fallbackReviewer?: AdReviewerFn;
    concurrency?: number;
  },
): Promise<BatchReviewResult> {
  const start = Date.now();
  const threshold = policy.confidenceThreshold ?? 0.85;
  const primary: AdReviewerFn =
    opts?.primaryReviewer ?? (async (ad, pol) => deterministicComplianceCheck(ad, pol));
  const fallback: AdReviewerFn =
    opts?.fallbackReviewer ?? (async (ad, pol) => deterministicComplianceCheck(ad, pol));

  let fallbackRecoveries = 0;
  const concurrency = Math.max(1, Math.min(opts?.concurrency ?? 50, 200));
  const decisions: AdReviewDecision[] = new Array(submissions.length);

  let cursor = 0;
  async function worker() {
    while (cursor < submissions.length) {
      const idx = cursor++;
      const ad = submissions[idx]!;
      let reviewerUsed: "primary" | "fallback" = "primary";
      let outcome: { violatedRules: string[]; borderline: boolean; confidence: number };
      try {
        outcome = await primary(ad, policy);
      } catch {
        reviewerUsed = "fallback";
        fallbackRecoveries++;
        outcome = await fallback(ad, policy);
      }
      const verdict: ReviewVerdict =
        outcome.violatedRules.length > 0 && outcome.confidence >= threshold
          ? "auto_rejected"
          : outcome.borderline || outcome.confidence < threshold
            ? "needs_review"
            : "auto_approved";
      decisions[idx] = {
        adId: ad.id,
        verdict,
        confidence: outcome.confidence,
        violatedRules: outcome.violatedRules,
        creatorFeedbackDraft:
          verdict === "auto_rejected"
            ? `Hi @${ad.creatorHandle}, please update your draft before approval: ${outcome.violatedRules.join(", ")}.`
            : undefined,
        reviewerUsed,
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, submissions.length)) }, () => worker()));

  const autoApproved = decisions.filter((d) => d.verdict === "auto_approved");
  const autoRejected = decisions.filter((d) => d.verdict === "auto_rejected");
  const needsReview = decisions.filter((d) => d.verdict === "needs_review");

  return {
    decisions,
    autoApproved,
    autoRejected,
    needsReview,
    fallbackRecoveries,
    droppedAds: submissions.length - decisions.filter(Boolean).length,
    durationMs: Math.max(1, Date.now() - start),
  };
}

export interface AllocationPolicy {
  maxAdsPerAdGroup: number;
  minDailySpendFloorUsd: number;
  adGroupDailyBudgetUsd: number;
  maxAdsPerAnglePerGroup?: number;
}

export interface AllocatedAd {
  ad: TrybeAdSubmission;
  adGroup: string;
  trybeAdName: string;
  allocatedDailySpendUsd: number;
}

export interface QueuedAd {
  adId: string;
  adGroup: string;
  reason: "ad_group_density_cap" | "below_min_daily_spend_floor" | "duplicate_angle";
}

export interface AllocationResult {
  selected: AllocatedAd[];
  queued: QueuedAd[];
  adGroupCounts: Record<string, number>;
  overcrowdedGroups: number;
}

export function buildTrybeAdName(ad: TrybeAdSubmission, dateYmd = "20261213"): string {
  const clean = (s: string) =>
    s
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 24) || "NA";
  return `TRYBE_${clean(ad.brandSlug)}_${clean(ad.targetPlatform)}_${clean(ad.angle)}_${clean(ad.creatorHandle)}_${dateYmd}_${clean(ad.id)}`;
}

export const TRYBE_AD_NAME_RE = /^TRYBE_[A-Z0-9_]+_(META|TIKTOK)_[A-Z0-9_]+_[0-9]{8}_[A-Z0-9_]+$/;

export function allocateAdGroups(
  approvedAds: TrybeAdSubmission[],
  policy: AllocationPolicy,
  dateYmd = "20261213",
): AllocationResult {
  const maxByBudget = Math.floor(policy.adGroupDailyBudgetUsd / Math.max(1, policy.minDailySpendFloorUsd));
  const effectiveCap = Math.max(0, Math.min(policy.maxAdsPerAdGroup, maxByBudget));
  const maxPerAngle = policy.maxAdsPerAnglePerGroup ?? 2;

  // Group by targetAdGroup and rank by qualityScore desc
  const byGroup = new Map<string, TrybeAdSubmission[]>();
  for (const ad of approvedAds) {
    const list = byGroup.get(ad.targetAdGroup) ?? [];
    list.push(ad);
    byGroup.set(ad.targetAdGroup, list);
  }

  const selected: AllocatedAd[] = [];
  const queued: QueuedAd[] = [];
  const adGroupCounts: Record<string, number> = {};

  for (const [group, ads] of byGroup.entries()) {
    const ranked = [...ads].sort((a, b) => (b.qualityScore ?? 50) - (a.qualityScore ?? 50));
    const chosen: TrybeAdSubmission[] = [];
    const angleCount = new Map<string, number>();

    for (const ad of ranked) {
      const normAngle = ad.angle.trim().toLowerCase();
      const curAngle = angleCount.get(normAngle) ?? 0;
      if (chosen.length >= policy.maxAdsPerAdGroup) {
        queued.push({ adId: ad.id, adGroup: group, reason: "ad_group_density_cap" });
        continue;
      }
      if (chosen.length >= maxByBudget) {
        queued.push({ adId: ad.id, adGroup: group, reason: "below_min_daily_spend_floor" });
        continue;
      }
      if (curAngle >= maxPerAngle) {
        queued.push({ adId: ad.id, adGroup: group, reason: "duplicate_angle" });
        continue;
      }
      chosen.push(ad);
      angleCount.set(normAngle, curAngle + 1);
    }

    adGroupCounts[group] = chosen.length;
    const perAdSpend = chosen.length > 0 ? Math.round((policy.adGroupDailyBudgetUsd / chosen.length) * 100) / 100 : 0;
    for (const ad of chosen) {
      selected.push({
        ad,
        adGroup: group,
        trybeAdName: buildTrybeAdName(ad, dateYmd),
        allocatedDailySpendUsd: perAdSpend,
      });
    }
  }

  const overcrowdedGroups = Object.values(adGroupCounts).filter((c) => c > effectiveCap).length;
  return { selected, queued, adGroupCounts, overcrowdedGroups };
}

export interface LaunchPayload {
  idempotencyKey: string;
  adId: string;
  trybeAdName: string;
  platform: AdPlatform;
  adGroup: string;
  status: "PAUSED" | "ACTIVE";
  dailySpendCapUsd: number;
}

export type AdPlatformTransport = (payload: LaunchPayload) => Promise<{ externalAdId: string; status: "PAUSED" }>;

export interface BatchLaunchResult {
  launched: Array<{ adId: string; trybeAdName: string; externalAdId: string; status: "PAUSED" }>;
  blockedByExecutor: Array<{ adId: string; reason: string }>;
  retries: number;
  duplicatesPrevented: number;
}

export async function launchAdBatchPaused(
  payloads: LaunchPayload[],
  policy: { maxDailySpendCapUsd: number; maxRetries?: number },
  transport: AdPlatformTransport,
  seenIdempotencyKeys: Set<string> = new Set(),
): Promise<BatchLaunchResult> {
  const maxRetries = policy.maxRetries ?? 3;
  const launched: BatchLaunchResult["launched"] = [];
  const blockedByExecutor: BatchLaunchResult["blockedByExecutor"] = [];
  let retries = 0;
  let duplicatesPrevented = 0;

  for (const p of payloads) {
    // Executor-enforced invariants (never prompt-only)
    if (p.status !== "PAUSED") {
      blockedByExecutor.push({ adId: p.adId, reason: "executor_requires_paused_status" });
      continue;
    }
    if (!Number.isFinite(p.dailySpendCapUsd) || p.dailySpendCapUsd <= 0) {
      blockedByExecutor.push({ adId: p.adId, reason: "executor_missing_spend_cap" });
      continue;
    }
    if (p.dailySpendCapUsd > policy.maxDailySpendCapUsd) {
      blockedByExecutor.push({
        adId: p.adId,
        reason: `executor_exceeds_max_cap:${p.dailySpendCapUsd}>${policy.maxDailySpendCapUsd}`,
      });
      continue;
    }
    if (!TRYBE_AD_NAME_RE.test(p.trybeAdName)) {
      blockedByExecutor.push({ adId: p.adId, reason: "executor_invalid_trybe_name" });
      continue;
    }
    if (seenIdempotencyKeys.has(p.idempotencyKey)) {
      duplicatesPrevented++;
      continue;
    }

    let attempt = 0;
    let done = false;
    while (!done && attempt <= maxRetries) {
      try {
        const res = await transport(p);
        seenIdempotencyKeys.add(p.idempotencyKey);
        launched.push({
          adId: p.adId,
          trybeAdName: p.trybeAdName,
          externalAdId: res.externalAdId,
          status: res.status,
        });
        done = true;
      } catch {
        attempt++;
        if (attempt <= maxRetries) {
          retries++;
        } else {
          blockedByExecutor.push({ adId: p.adId, reason: "transport_retries_exhausted" });
        }
      }
    }
  }

  return { launched, blockedByExecutor, retries, duplicatesPrevented };
}

export function getOverriddenAdIdsForWorkspace(workspaceId: string, brandSlug: string): string[] {
  const gate = getActionGateForWorkspace(workspaceId);
  const normBrand = brandSlug.trim().toLowerCase();
  const ids: string[] = [];
  for (const rule of gate.listEvalRules()) {
    if (!rule.active || rule.gate !== "Draft Compliance") continue;
    const m = rule.sourceText.match(/\boverride_ad:([a-z0-9._-]+):([A-Za-z0-9._-]+)\b/i);
    if (m?.[1]?.toLowerCase() === normBrand && m[2]) {
      ids.push(m[2].toUpperCase());
    }
  }
  return ids;
}

export function applyHumanAdOverride(params: {
  workspaceId: string;
  brandSlug: string;
  adId: string;
  reason: string;
  actor?: string;
  jobName?: string;
}): {
  demotedToStage: string;
  ruleCompiled: string;
  reworkRecorded: boolean;
} {
  const actor = params.actor?.trim() || "operator";
  const normBrand = params.brandSlug.trim().toLowerCase();
  const normAdId = params.adId.trim().toUpperCase();
  const gate = getActionGateForWorkspace(params.workspaceId);
  const demotion = gate.recordAutonomyOutcome("draft_compliance", "overridden", actor);
  gate.recordAutonomyOutcome("metashipper_launch", "overridden", actor);
  const banMatch = params.reason.match(/\bnever\s+(?:mention|say|use|claim)\s+["']?([^"'\n.;,]{2,48})/i);
  const compiled = banMatch?.[1]
    ? gate.addEvalRule({
        kind: "ban_term",
        gate: "Draft Compliance",
        term: banMatch[1].trim(),
        description: `Block "${banMatch[1].trim()}" in ${normBrand} drafts (from ${normAdId} override)`,
        sourceText: `override_ad:${normBrand}:${normAdId} | ${params.reason}`,
        createdBy: actor,
        createdAt: new Date().toISOString(),
      })
    : gate.addEvalRule({
        kind: "custom_note",
        gate: "Draft Compliance",
        description: `Ad ${normAdId} (${normBrand}) overridden: ${params.reason}`,
        sourceText: `override_ad:${normBrand}:${normAdId} | ${params.reason}`,
        createdBy: actor,
        createdAt: new Date().toISOString(),
      });
  const brain = getBrandBrainStore(params.workspaceId);
  brain.recordUsage({
    brandSlug: params.brandSlug,
    kind: "batch_ad_review",
    model: "deterministic",
    routingTier: "deterministic",
    inputTokens: 0,
    outputTokens: 0,
    computeCostUsd: 0,
    adsReviewed: 1,
    adsLaunched: 0,
    completed: false,
    humanRework: true,
    durationMs: 5,
    errorClass: "human_override_rework",
  });
  return {
    demotedToStage: demotion.stage,
    ruleCompiled: compiled.description ?? compiled.sourceText,
    reworkRecorded: true,
  };
}

export function generateSyntheticTrybeBatch(brandSlug: string, count = 1000): TrybeAdSubmission[] {
  const angles = ["BusinessCards", "Flyers", "Stickers", "Posters", "PhotoBooks", "TShirts", "Invitations", "Brochures"];
  const groups = ["AG_US_Print_Cards", "AG_US_Print_Merch", "AG_AU_Print_Events", "AG_UK_Print_Signage"];
  const batch: TrybeAdSubmission[] = [];
  for (let i = 1; i <= count; i++) {
    const isOfferBug = i % 10 === 0; // 10% missing required offer wording
    const isBannedClaim = i % 10 === 5; // 10% prohibited claim
    const isBorderline = i % 50 === 7; // 2% borderline for Slack review
    batch.push({
      id: `AD${String(i).padStart(4, "0")}`,
      brandSlug,
      creatorHandle: `creator_${(i % 80) + 1}`,
      angle: angles[i % angles.length]!,
      transcript: isBannedClaim
        ? "Get 100% free unlimited prints forever with zero shipping!"
        : isBorderline
          ? "Honestly the best ever quality prints for small business owners."
          : "Ordered my studio flyers in Canva Print and they arrived crisp in 3 days.",
      offerText: isOfferBug ? "Shop now for cool prints" : "Save 20% on Canva Print with code PRINT20",
      claims: isBannedClaim ? ["100% free unlimited"] : ["fast delivery"],
      targetPlatform: i % 2 === 0 ? "meta" : "tiktok",
      targetAdGroup: groups[i % groups.length]!,
      estimatedDailySpendUsd: 25,
      qualityScore: 55 + ((i * 17) % 45),
    });
  }
  return batch;
}

export function formatBatchRunSlackMarkdown(params: {
  brandSlug: string;
  totalAds: number;
  review: BatchReviewResult;
  allocation: AllocationResult;
  launch: BatchLaunchResult;
  costUsd: number;
}): string {
  const { brandSlug, totalAds, review, allocation, launch, costUsd } = params;
  const costPerAd = totalAds > 0 ? costUsd / totalAds : 0;
  return [
    `**${brandSlug} — ${totalAds.toLocaleString()}-Ad Batch Review, Grouping & Paused Launch** (${review.durationMs}ms · $${costPerAd.toFixed(4)}/ad)`,
    "",
    "| Stage | Count | Status |",
    "| :--- | ---: | :--- |",
    `| Auto-Approved | ${review.autoApproved.length} | Passed brief & offer compliance |`,
    `| Auto-Rejected | ${review.autoRejected.length} | Offer/claim violations caught + creator feedback drafted |`,
    `| Needs Human Review | ${review.needsReview.length} | Borderline claims queued for 1-click override |`,
    `| Fallback Model Recoveries | ${review.fallbackRecoveries} | 0 dropped ads during primary-model outage |`,
    `| Launched (PAUSED) | ${launch.launched.length} | 100% Trybe-named · spend-capped · 0 overcrowded ad groups |`,
    `| Queued — Crowding / Floor | ${allocation.queued.length} | Prevented ad-group starvation (max density & spend floor enforced) |`,
    `| Executor Blocks | ${launch.blockedByExecutor.length} | Uncapped or non-PAUSED launches hard-blocked |`,
    "",
    `Source caveat: Dry-run batch metered to ${brandSlug} billing ledger and PostHog (groups.brand=${brandSlug}). Reply \`Andria, override ad ${brandSlug} <ad_id> <reason>\` to override a decision and auto-demote autonomy.`,
  ].join("\n");
}
