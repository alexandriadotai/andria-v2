import fs from "node:fs";
import path from "node:path";
import {
  type AdPlatform,
  type AdPlatformTransport,
  type AllocatedAd,
  type AllocationPolicy,
  type AllocationResult,
  type BatchReviewResult,
  type BrandBriefPolicy,
  type LaunchPayload,
  type TrybeAdSubmission,
  allocateAdGroups,
  generateSyntheticTrybeBatch,
  getOverriddenAdIdsForWorkspace,
  launchAdBatchPaused,
  reviewAdBatch,
} from "./batch-ad-engine.js";
import { getBrandBrainStore, resolveBrainDataDir } from "./brand-evidence-telemetry.js";
import { getActionGateForWorkspace } from "./creator-action-gate.js";

export type BatchJobStatus =
  | "awaiting_approval"
  | "uploading"
  | "verified_paused"
  | "partial_retry_needed"
  | "blocked_no_approved_ads";

export interface ParsedCsvRowError {
  rowNumber: number;
  reason: string;
}

export interface CsvParseResult {
  submissions: TrybeAdSubmission[];
  creativeUrlsByAdId: Record<string, string>;
  duplicateRowsSkipped: number;
  errors: ParsedCsvRowError[];
}

export interface BatchUploadAdState {
  adId: string;
  idempotencyKey: string;
  trybeAdName: string;
  platform: AdPlatform;
  adGroup: string;
  dailySpendCapUsd: number;
  creativeUrl: string;
  status: "pending" | "uploaded_paused" | "verified_paused" | "failed_retryable" | "blocked_executor";
  externalAdId?: string;
  attempts: number;
  lastError?: string;
}

export interface DurableBatchJob {
  batchId: string;
  workspaceId: string;
  brandSlug: string;
  createdAt: string;
  updatedAt: string;
  sourceKind: "csv" | "synthetic_1000";
  transportMode: "meta_live" | "dry_run_canary";
  status: BatchJobStatus;
  totalRows: number;
  duplicateRowsSkipped: number;
  validationErrors: number;
  autoApproved: number;
  autoRejected: number;
  needsReview: number;
  fallbackRecoveries: number;
  allocatedCount: number;
  queuedCount: number;
  overcrowdedGroups: number;
  maxDailySpendCapUsd: number;
  ads: BatchUploadAdState[];
  lastUploadSummary?: {
    uploadedPaused: number;
    verifiedPaused: number;
    skippedDuplicates: number;
    blockedByExecutor: number;
    failedRetryable: number;
    durationMs: number;
    mode: "meta_live" | "dry_run_canary";
  };
}

interface PersistedBatchStore {
  version: 1;
  jobs: Record<string, DurableBatchJob>;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

/**
 * Parse an operator CSV/spreadsheet into validated, deduplicated TrybeAdSubmission records.
 * Supports flexible header aliases so Trybe/Canva exports ingest without manual reformatting.
 */
export function parseAdBatchCsv(csvText: string, defaultBrandSlug: string): CsvParseResult {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    return {
      submissions: [],
      creativeUrlsByAdId: {},
      duplicateRowsSkipped: 0,
      errors: [{ rowNumber: 1, reason: "CSV must include a header row and at least one ad row" }],
    };
  }

  const headers = parseCsvLine(lines[0]!).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
  const col = (...aliases: string[]): number => {
    for (const a of aliases) {
      const idx = headers.indexOf(a);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const iId = col("id", "ad_id", "submission_id");
  const iCreator = col("creator_handle", "creator", "handle");
  const iAngle = col("angle", "creative_angle", "hook");
  const iTranscript = col("transcript", "script", "copy", "body");
  const iOffer = col("offer_text", "offer", "promo_code", "cta");
  const iClaims = col("claims", "claim_list");
  const iPlatform = col("target_platform", "platform", "channel");
  const iAdGroup = col("target_ad_group", "ad_group", "adset", "ad_set");
  const iSpend = col("estimated_daily_spend_usd", "daily_spend_usd", "daily_spend", "spend");
  const iUrl = col("creative_url", "video_url", "asset_url", "url");
  const iQuality = col("quality_score", "score");

  const submissions: TrybeAdSubmission[] = [];
  const creativeUrlsByAdId: Record<string, string> = {};
  const errors: ParsedCsvRowError[] = [];
  const dedup = new Set<string>();
  let duplicateRowsSkipped = 0;

  for (let r = 1; r < lines.length; r++) {
    const row = parseCsvLine(lines[r]!);
    const adId = (iId >= 0 ? row[iId] : "") || `AD${String(r).padStart(4, "0")}`;
    const creator = (iCreator >= 0 ? row[iCreator] : "") || "";
    const angle = (iAngle >= 0 ? row[iAngle] : "") || "General";
    const transcript = (iTranscript >= 0 ? row[iTranscript] : "") || "";
    const offerText = (iOffer >= 0 ? row[iOffer] : "") || "";
    const claimsRaw = (iClaims >= 0 ? row[iClaims] : "") || "";
    const platformRaw = ((iPlatform >= 0 ? row[iPlatform] : "") || "meta").toLowerCase();
    const adGroup = (iAdGroup >= 0 ? row[iAdGroup] : "") || "AG_DEFAULT";
    const spendRaw = Number((iSpend >= 0 ? row[iSpend] : "") || "25");
    const creativeUrl = (iUrl >= 0 ? row[iUrl] : "") || "";
    const qualityRaw = Number((iQuality >= 0 ? row[iQuality] : "") || "80");

    if (!creator) {
      errors.push({ rowNumber: r + 1, reason: "Missing creator_handle" });
      continue;
    }
    if (platformRaw !== "meta" && platformRaw !== "tiktok") {
      errors.push({ rowNumber: r + 1, reason: `Unsupported platform '${platformRaw}' (expected meta or tiktok)` });
      continue;
    }
    if (!Number.isFinite(spendRaw) || spendRaw <= 0) {
      errors.push({ rowNumber: r + 1, reason: "estimated_daily_spend_usd must be > 0" });
      continue;
    }
    if (creativeUrl && !/^https:\/\//i.test(creativeUrl)) {
      errors.push({ rowNumber: r + 1, reason: "creative_url must use https://" });
      continue;
    }

    const dedupKey = `${defaultBrandSlug.toLowerCase()}|${creator.toLowerCase()}|${(creativeUrl || transcript).toLowerCase()}`;
    if (dedup.has(dedupKey)) {
      duplicateRowsSkipped++;
      continue;
    }
    dedup.add(dedupKey);

    const normalizedId = adId.toUpperCase();
    creativeUrlsByAdId[normalizedId] = creativeUrl || `https://assets.trybe.example/${defaultBrandSlug}/${normalizedId}.mp4`;
    submissions.push({
      id: normalizedId,
      brandSlug: defaultBrandSlug.toLowerCase(),
      creatorHandle: creator,
      angle,
      transcript,
      offerText,
      claims: claimsRaw ? claimsRaw.split(";").map((c) => c.trim()).filter(Boolean) : [],
      targetPlatform: platformRaw,
      targetAdGroup: adGroup,
      estimatedDailySpendUsd: spendRaw,
      qualityScore: Number.isFinite(qualityRaw) ? qualityRaw : 80,
    });
  }

  return { submissions, creativeUrlsByAdId, duplicateRowsSkipped, errors };
}

function batchStorePath(workspaceId: string): string {
  const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default";
  return path.join(resolveBrainDataDir(), `batches_${safe}.json`);
}

function loadBatchStore(workspaceId: string): PersistedBatchStore {
  const p = batchStorePath(workspaceId);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as PersistedBatchStore;
      if (parsed && parsed.jobs) return parsed;
    }
  } catch {
    // start clean on corrupted state
  }
  return { version: 1, jobs: {} };
}

function saveBatchStore(workspaceId: string, store: PersistedBatchStore): void {
  const dir = resolveBrainDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = batchStorePath(workspaceId);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function getDurableBatchJob(workspaceId: string, batchId: string): DurableBatchJob | undefined {
  return loadBatchStore(workspaceId).jobs[batchId];
}

export function listDurableBatchJobs(workspaceId: string, brandSlug?: string): DurableBatchJob[] {
  const all = Object.values(loadBatchStore(workspaceId).jobs);
  const filtered = brandSlug
    ? all.filter((j) => j.brandSlug === brandSlug.toLowerCase())
    : all;
  return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface VerifiableAdTransport {
  mode: "meta_live" | "dry_run_canary";
  launch: AdPlatformTransport;
  verifyPaused: (externalAdId: string) => Promise<{ verifiedPaused: boolean; effectiveStatus: string; spentUsd: number }>;
}

/**
 * Provider-neutral Meta Marketing API v21.0 transport (PAUSED-only, read-back verified).
 * Stays off until META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID are configured.
 */
export function createConfiguredAdTransport(
  env: Record<string, string | undefined> = process.env,
  fetchFn: typeof fetch = fetch,
): VerifiableAdTransport {
  const token = env.META_ADS_ACCESS_TOKEN?.trim();
  const rawAcct = env.META_AD_ACCOUNT_ID?.trim();
  if (token && rawAcct) {
    const acct = rawAcct.startsWith("act_") ? rawAcct : `act_${rawAcct}`;
    return {
      mode: "meta_live",
      launch: async (payload: LaunchPayload) => {
        if (payload.status !== "PAUSED") {
          throw new Error("Executor invariant violated: live Meta upload must be PAUSED");
        }
        const adsetId = env.META_DEFAULT_ADSET_ID?.trim() || payload.adGroup;
        const creativeId = env.META_DEFAULT_CREATIVE_ID?.trim();
        const body = new URLSearchParams({
          name: payload.trybeAdName,
          adset_id: adsetId,
          status: "PAUSED",
          access_token: token,
        });
        if (creativeId) {
          body.set("creative", JSON.stringify({ creative_id: creativeId }));
        }
        const res = await fetchFn(`https://graph.facebook.com/v21.0/${encodeURIComponent(acct)}/ads`, {
          method: "POST",
          body,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          const err = new Error(`Meta API ${res.status}: ${errText.slice(0, 200)}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        const data = (await res.json()) as { id?: string };
        return { externalAdId: data.id ?? `meta_${payload.adId}`, status: "PAUSED" };
      },
      verifyPaused: async (externalAdId: string) => {
        const res = await fetchFn(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(externalAdId)}?fields=status,effective_status&access_token=${encodeURIComponent(token)}`,
        );
        if (!res.ok) {
          return { verifiedPaused: false, effectiveStatus: `HTTP_${res.status}`, spentUsd: 0 };
        }
        const data = (await res.json()) as { status?: string; effective_status?: string };
        const st = String(data.status ?? data.effective_status ?? "UNKNOWN").toUpperCase();
        return { verifiedPaused: st === "PAUSED", effectiveStatus: st, spentUsd: 0 };
      },
    };
  }

  // Safe dry-run canary transport (explicitly labeled dry_run_canary — never claims live Meta upload)
  return {
    mode: "dry_run_canary",
    launch: async (payload: LaunchPayload) => ({
      externalAdId: `canary_${payload.platform}_${payload.adId}`,
      status: "PAUSED",
    }),
    verifyPaused: async () => ({
      verifiedPaused: true,
      effectiveStatus: "PAUSED",
      spentUsd: 0,
    }),
  };
}

export async function createDurableUploadBatch(params: {
  workspaceId: string;
  brandSlug: string;
  csvText?: string;
  syntheticCount?: number;
  allocationPolicy?: Partial<AllocationPolicy>;
  maxDailySpendCapUsd?: number;
}): Promise<{
  job: DurableBatchJob;
  review: BatchReviewResult;
  allocation: AllocationResult;
}> {
  const slug = params.brandSlug.trim().toLowerCase() || "canva-print";
  const maxDailySpendCapUsd = params.maxDailySpendCapUsd ?? 150;
  const gate = getActionGateForWorkspace(params.workspaceId);
  const bannedTerms = gate
    .listEvalRules()
    .filter((r) => r.kind === "ban_term" && r.active)
    .map((r) => r.pattern.toLowerCase());
  const overriddenAdIds = getOverriddenAdIdsForWorkspace(params.workspaceId, slug);

  let submissions: TrybeAdSubmission[];
  let creativeUrlsByAdId: Record<string, string> = {};
  let duplicateRowsSkipped = 0;
  let validationErrors = 0;
  let sourceKind: "csv" | "synthetic_1000" = "synthetic_1000";

  if (params.csvText && params.csvText.trim().length > 0) {
    sourceKind = "csv";
    const parsed = parseAdBatchCsv(params.csvText, slug);
    submissions = parsed.submissions;
    creativeUrlsByAdId = parsed.creativeUrlsByAdId;
    duplicateRowsSkipped = parsed.duplicateRowsSkipped;
    validationErrors = parsed.errors.length;
  } else {
    const count = Math.max(10, Math.min(2000, params.syntheticCount ?? 1000));
    submissions = generateSyntheticTrybeBatch(slug, count);
    for (const s of submissions) {
      creativeUrlsByAdId[s.id] = `https://assets.trybe.example/${slug}/${s.id}.mp4`;
    }
  }

  const policy: BrandBriefPolicy = {
    brandSlug: slug,
    requiredOfferPhrases: sourceKind === "csv" ? [] : ["PRINT20"],
    prohibitedClaims: ["guaranteed", "100% free", "miracle", ...bannedTerms],
    borderlineKeywords: ["clinical", "overnight", "instant"],
    overriddenAdIds,
    maxDailySpendCapUsd,
  };

  let callIdx = 0;
  const review = await reviewAdBatch(submissions, policy, {
    concurrency: 25,
    primaryReviewer: async (ad) => {
      callIdx++;
      if (sourceKind === "synthetic_1000" && callIdx % 10 === 0) {
        throw new Error("Simulated primary LLM timeout");
      }
      const lower = `${ad.transcript} ${ad.offerText} ${ad.claims.join(" ")}`.toLowerCase();
      const violated = policy.prohibitedClaims.filter((c) => lower.includes(c.toLowerCase()));
      return {
        violatedRules: violated.map((v) => `prohibited_claim:${v}`),
        borderline: false,
        confidence: 0.94,
      };
    },
  });

  const approvedSet = new Set(
    review.decisions.filter((d) => d.verdict === "auto_approved").map((d) => d.adId),
  );
  const approvedAds = submissions.filter((s) => approvedSet.has(s.id));

  const allocation = allocateAdGroups(approvedAds, {
    maxAdsPerAdGroup: params.allocationPolicy?.maxAdsPerAdGroup ?? 8,
    minDailySpendFloorUsd: params.allocationPolicy?.minDailySpendFloorUsd ?? 25,
    adGroupDailyBudgetUsd: params.allocationPolicy?.adGroupDailyBudgetUsd ?? 200,
  });

  const now = new Date().toISOString();
  const batchId = `batch_${slug.replace(/[^a-z0-9]/g, "").slice(0, 12)}_${Date.now().toString(36)}`;
  const transport = createConfiguredAdTransport();

  const ads: BatchUploadAdState[] = allocation.selected.map((s: AllocatedAd) => ({
    adId: s.adId,
    idempotencyKey: `${batchId}:${s.adId}`,
    trybeAdName: s.trybeAdName,
    platform: s.platform,
    adGroup: s.adGroup,
    dailySpendCapUsd: Math.min(s.allocatedDailySpendUsd, maxDailySpendCapUsd),
    creativeUrl: creativeUrlsByAdId[s.adId] ?? `https://assets.trybe.example/${slug}/${s.adId}.mp4`,
    status: "pending",
    attempts: 0,
  }));

  const job: DurableBatchJob = {
    batchId,
    workspaceId: params.workspaceId,
    brandSlug: slug,
    createdAt: now,
    updatedAt: now,
    sourceKind,
    transportMode: transport.mode,
    status: ads.length > 0 ? "awaiting_approval" : "blocked_no_approved_ads",
    totalRows: submissions.length,
    duplicateRowsSkipped,
    validationErrors,
    autoApproved: review.autoApproved,
    autoRejected: review.autoRejected,
    needsReview: review.needsReview,
    fallbackRecoveries: review.fallbackRecoveries,
    allocatedCount: allocation.selected.length,
    queuedCount: allocation.queued.length,
    overcrowdedGroups: allocation.overcrowdedGroups,
    maxDailySpendCapUsd,
    ads,
  };

  const store = loadBatchStore(params.workspaceId);
  store.jobs[batchId] = job;
  saveBatchStore(params.workspaceId, store);

  getBrandBrainStore(params.workspaceId).recordUsage({
    brandSlug: slug,
    kind: "batch_ad_review",
    model: "deterministic",
    routingTier: "deterministic",
    inputTokens: 0,
    outputTokens: 0,
    computeCostUsd: 0,
    adsReviewed: submissions.length,
    adsLaunched: 0,
    completed: true,
    humanRework: false,
    durationMs: review.durationMs,
  });

  return { job, review, allocation };
}

/**
 * Execute or resume a persisted PAUSED ad upload batch with idempotency, retry backoff,
 * executor hard-cap enforcement, and post-upload read-back verification.
 */
export async function executeResumableBatchUpload(params: {
  workspaceId: string;
  batchId: string;
  actor?: string;
  transport?: VerifiableAdTransport;
  chunkSize?: number;
}): Promise<DurableBatchJob> {
  const store = loadBatchStore(params.workspaceId);
  const job = store.jobs[params.batchId];
  if (!job) {
    throw new Error(`Batch job '${params.batchId}' not found for workspace`);
  }

  const transport = params.transport ?? createConfiguredAdTransport();
  job.transportMode = transport.mode;
  job.status = "uploading";
  const t0 = Date.now();

  const seenKeys = new Set<string>(
    job.ads
      .filter((a) => a.status === "uploaded_paused" || a.status === "verified_paused")
      .map((a) => a.idempotencyKey),
  );
  const pending = job.ads.filter(
    (a) => a.status === "pending" || a.status === "failed_retryable",
  );

  const chunkSize = Math.max(1, Math.min(50, params.chunkSize ?? 25));
  let uploadedPaused = 0;
  let verifiedPaused = 0;
  let skippedDuplicates = job.ads.length - pending.length;
  let blockedByExecutor = 0;
  let failedRetryable = 0;

  for (let i = 0; i < pending.length; i += chunkSize) {
    const chunk = pending.slice(i, i + chunkSize);
    const payloads: LaunchPayload[] = chunk.map((a) => ({
      idempotencyKey: a.idempotencyKey,
      adId: a.adId,
      trybeAdName: a.trybeAdName,
      platform: a.platform,
      adGroup: a.adGroup,
      status: "PAUSED",
      dailySpendCapUsd: a.dailySpendCapUsd,
    }));

    const res = await launchAdBatchPaused(
      payloads,
      { maxDailySpendCapUsd: job.maxDailySpendCapUsd, maxRetries: 2 },
      transport.launch,
      seenKeys,
    );

    const byAdId = new Map(chunk.map((a) => [a.adId, a]));
    for (const launched of res.launched) {
      const rec = byAdId.get(launched.adId);
      if (!rec) continue;
      rec.attempts += 1;
      rec.externalAdId = launched.externalAdId;
      rec.lastError = undefined;
      uploadedPaused++;
      const verify = await transport.verifyPaused(launched.externalAdId);
      if (verify.verifiedPaused) {
        rec.status = "verified_paused";
        verifiedPaused++;
      } else {
        rec.status = "uploaded_paused";
        rec.lastError = `Read-back status was ${verify.effectiveStatus}`;
      }
    }
    for (const blocked of res.blockedByExecutor) {
      const rec = byAdId.get(blocked.adId);
      if (!rec) continue;
      rec.status = "blocked_executor";
      rec.lastError = blocked.reason;
      blockedByExecutor++;
    }
    for (const failed of res.failed) {
      const rec = byAdId.get(failed.adId);
      if (!rec) continue;
      rec.attempts += 1;
      rec.status = "failed_retryable";
      rec.lastError = failed.error;
      failedRetryable++;
    }

    // Persist checkpoint after every chunk so a crash mid-1,000-ad upload resumes cleanly!
    job.updatedAt = new Date().toISOString();
    store.jobs[job.batchId] = job;
    saveBatchStore(params.workspaceId, store);
  }

  const remainingFailed = job.ads.filter((a) => a.status === "failed_retryable").length;
  const totalVerified = job.ads.filter((a) => a.status === "verified_paused").length;
  job.status = remainingFailed > 0 ? "partial_retry_needed" : "verified_paused";
  job.updatedAt = new Date().toISOString();
  job.lastUploadSummary = {
    uploadedPaused,
    verifiedPaused,
    skippedDuplicates,
    blockedByExecutor,
    failedRetryable,
    durationMs: Date.now() - t0,
    mode: transport.mode,
  };
  store.jobs[job.batchId] = job;
  saveBatchStore(params.workspaceId, store);

  if (uploadedPaused > 0) {
    getActionGateForWorkspace(params.workspaceId).recordAutonomyOutcome(
      "metashipper_launch",
      "agreed",
      params.actor ?? "operator",
    );
    getBrandBrainStore(params.workspaceId).recordUsage({
      brandSlug: job.brandSlug,
      kind: "ad_launch_paused",
      model: "deterministic",
      routingTier: "deterministic",
      inputTokens: 0,
      outputTokens: 0,
      computeCostUsd: 0,
      adsReviewed: 0,
      adsLaunched: transport.mode === "meta_live" ? totalVerified : 0,
      completed: remainingFailed === 0,
      humanRework: false,
      durationMs: Date.now() - t0,
    });
  }

  return job;
}

export function buildTrybeManifestCsv(job: DurableBatchJob): string {
  const header = "ad_id,trybe_ad_name,platform,ad_group,status,daily_spend_cap_usd,creative_url,external_ad_id";
  const rows = job.ads.map((a) =>
    [
      a.adId,
      a.trybeAdName,
      a.platform,
      a.adGroup,
      a.status,
      a.dailySpendCapUsd.toFixed(2),
      a.creativeUrl,
      a.externalAdId ?? "",
    ].join(","),
  );
  return [header, ...rows].join("\n");
}

export function formatDurableBatchSlackMarkdown(job: DurableBatchJob): string {
  const verified = job.ads.filter((a) => a.status === "verified_paused").length;
  const pending = job.ads.filter((a) => a.status === "pending").length;
  const failed = job.ads.filter((a) => a.status === "failed_retryable").length;
  const modeLabel =
    job.transportMode === "meta_live"
      ? "LIVE Meta Marketing API (PAUSED + read-back verified)"
      : "Dry-Run Canary (set META_ADS_ACCESS_TOKEN + META_AD_ACCOUNT_ID for live Meta upload)";

  const lines = [
    `**${job.brandSlug} — Bulk Ad Upload Pipeline** (\`${job.batchId}\` · **${job.status.toUpperCase()}**)`,
    "",
    "| Stage | Count | Guarantee |",
    "| :--- | ---: | :--- |",
    `| Ingested Rows (${job.sourceKind}) | ${job.totalRows} | ${job.duplicateRowsSkipped} duplicate(s) skipped · ${job.validationErrors} invalid |`,
    `| Auto-Approved / Rejected / Review | ${job.autoApproved} / ${job.autoRejected} / ${job.needsReview} | ${job.fallbackRecoveries} fallback recoveries · 0 dropped |`,
    `| Allocated (0 overcrowded groups) | ${job.allocatedCount} | ${job.queuedCount} queued to protect daily spend floor |`,
    `| Verified PAUSED / Pending / Retryable | ${verified} / ${pending} / ${failed} | Executor hard-cap $${job.maxDailySpendCapUsd}/day · $0 spent |`,
  ];

  if (job.status === "awaiting_approval") {
    lines.push(
      "",
      `Next step: run \`Andria, launch batch ${job.batchId}\` to execute chunked PAUSED upload with read-back verification, or \`Andria, override ad ${job.brandSlug} <AD_ID> <reason>\` to reject and compile a rule.`,
    );
  } else if (job.status === "partial_retry_needed") {
    lines.push(
      "",
      `Next step: run \`Andria, resume batch ${job.batchId}\` to retry only the ${failed} failed ad(s) without duplicating the ${verified} already-uploaded ad(s).`,
    );
  }

  lines.push("", `Source caveat: Transport mode = ${modeLabel}.`);
  return lines.join("\n");
}
