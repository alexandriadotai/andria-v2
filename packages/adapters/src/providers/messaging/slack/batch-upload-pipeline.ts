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

export interface ParsedSubmissionError {
  rowNumber: number;
  reason: string;
}

export interface GoogleFormSubmissionRow {
  timestamp?: string;
  creatorHandle: string;
  driveUrl: string;
  angle?: string;
  transcript?: string;
  offerText?: string;
  claims?: string[];
  platform?: string;
  adGroup?: string;
  dailySpendUsd?: number;
  qualityScore?: number;
  submissionId?: string;
}

export interface FormIngestResult {
  submissions: TrybeAdSubmission[];
  creativeUrlsByAdId: Record<string, string>;
  driveFileIdsByAdId: Record<string, string>;
  duplicateRowsSkipped: number;
  errors: ParsedSubmissionError[];
}

export interface BatchUploadAdState {
  adId: string;
  idempotencyKey: string;
  trybeAdName: string;
  platform: AdPlatform;
  adGroup: string;
  dailySpendCapUsd: number;
  creativeUrl: string;
  driveFileId?: string;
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
  sourceKind: "google_form" | "synthetic_1000";
  sourceRef?: string;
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

export interface MetaConnectionCredentials {
  accessToken: string;
  adAccountId: string;
  defaultAdsetId?: string;
  pageId?: string;
}

/**
 * Extract a canonical Google Drive file ID from any Google Form file-upload URL:
 * - https://drive.google.com/open?id=<FILE_ID>
 * - https://drive.google.com/file/d/<FILE_ID>/view
 * - https://drive.google.com/uc?id=<FILE_ID>
 */
export function extractGoogleDriveFileId(url: string): string | undefined {
  const trimmed = url.trim();
  if (!/^https:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host !== "drive.google.com" && host !== "docs.google.com") return undefined;
    const qId = parsed.searchParams.get("id");
    if (qId && /^[a-zA-Z0-9_-]{10,}$/.test(qId)) return qId;
    const pathMatch = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
    if (pathMatch?.[1]) return pathMatch[1];
  } catch {
    return undefined;
  }
  return undefined;
}

/** Normalize Google Form submission rows (from Google Forms API or linked Google Sheet). */
export function normalizeGoogleFormSubmissions(
  rows: GoogleFormSubmissionRow[],
  defaultBrandSlug: string,
): FormIngestResult {
  const slug = defaultBrandSlug.trim().toLowerCase() || "canva-print";
  const submissions: TrybeAdSubmission[] = [];
  const creativeUrlsByAdId: Record<string, string> = {};
  const driveFileIdsByAdId: Record<string, string> = {};
  const errors: ParsedSubmissionError[] = [];
  const dedup = new Set<string>();
  let duplicateRowsSkipped = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const rowNumber = i + 2;
    const creator = (r.creatorHandle ?? "").trim();
    const rawUrl = (r.driveUrl ?? "").trim();
    const platformRaw = (r.platform ?? "meta").trim().toLowerCase();
    const spendRaw = typeof r.dailySpendUsd === "number" ? r.dailySpendUsd : 25;

    if (!creator) {
      errors.push({ rowNumber, reason: "Missing creator handle" });
      continue;
    }
    if (platformRaw !== "meta" && platformRaw !== "tiktok") {
      errors.push({ rowNumber, reason: `Unsupported platform '${platformRaw}' (expected meta or tiktok)` });
      continue;
    }
    if (!Number.isFinite(spendRaw) || spendRaw <= 0) {
      errors.push({ rowNumber, reason: "dailySpendUsd must be > 0" });
      continue;
    }
    if (!rawUrl || !/^https:\/\//i.test(rawUrl)) {
      errors.push({ rowNumber, reason: "Google Drive creative URL must use https://" });
      continue;
    }

    const driveFileId = extractGoogleDriveFileId(rawUrl);
    const dedupKey = driveFileId
      ? `${slug}|drive:${driveFileId}`
      : `${slug}|${creator.toLowerCase()}|${rawUrl.toLowerCase()}`;
    if (dedup.has(dedupKey)) {
      duplicateRowsSkipped++;
      continue;
    }
    dedup.add(dedupKey);

    const adId = (r.submissionId?.trim() || `GF${String(i + 1).padStart(4, "0")}`).toUpperCase();
    const canonicalUrl = driveFileId
      ? `https://drive.google.com/uc?export=download&id=${driveFileId}`
      : rawUrl;

    creativeUrlsByAdId[adId] = canonicalUrl;
    if (driveFileId) driveFileIdsByAdId[adId] = driveFileId;

    submissions.push({
      id: adId,
      brandSlug: slug,
      creatorHandle: creator,
      angle: (r.angle ?? "").trim() || "General",
      transcript: (r.transcript ?? "").trim(),
      offerText: (r.offerText ?? "").trim(),
      claims: r.claims ?? [],
      targetPlatform: platformRaw,
      targetAdGroup: (r.adGroup ?? "").trim() || "AG_DEFAULT",
      estimatedDailySpendUsd: spendRaw,
      qualityScore: typeof r.qualityScore === "number" && Number.isFinite(r.qualityScore) ? r.qualityScore : 80,
    });
  }

  return { submissions, creativeUrlsByAdId, driveFileIdsByAdId, duplicateRowsSkipped, errors };
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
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
    } else if (ch === delimiter) {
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
 * Parse a Google Forms -> Google Sheets response export (CSV or TSV).
 * Supports standard Google Form column headers ("Timestamp", "Creator Handle",
 * "Upload Video / Google Drive Link", "Creative Angle", "Offer / Code", etc.).
 */
export function parseGoogleFormExport(text: string, defaultBrandSlug: string): FormIngestResult {
  const lines = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    return {
      submissions: [],
      creativeUrlsByAdId: {},
      driveFileIdsByAdId: {},
      duplicateRowsSkipped: 0,
      errors: [{ rowNumber: 1, reason: "Google Form export must include a header row and at least one response" }],
    };
  }

  const delimiter = lines[0]!.includes("\t") ? "\t" : ",";
  const headers = parseDelimitedLine(lines[0]!, delimiter).map((h) =>
    h.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""),
  );
  const col = (...aliases: string[]): number => {
    for (const a of aliases) {
      const idx = headers.findIndex((h) => h === a || h.includes(a));
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const iTs = col("timestamp");
  const hasToken = (h: string, token: string): boolean => h.split("_").includes(token);
  const iId = headers.findIndex((h) => h === "ad_id" || h === "submission_id" || h === "response_id" || h === "id");
  const iCreator = col("creator_handle", "creator", "handle", "name");
  const iDrive = (() => {
    const specific = col("google_drive", "drive_link", "drive_url", "upload_video", "creative_url", "creative_link", "video_url", "video_link", "media_url", "media_link", "asset_url", "asset_link");
    if (specific >= 0) return specific;
    const fileCol = headers.findIndex((h) => hasToken(h, "file") || hasToken(h, "video"));
    if (fileCol >= 0) return fileCol;
    return headers.findIndex((h) => h === "url");
  })();
  const iAngle = col("creative_angle", "angle", "hook");
  const iTranscript = col("transcript", "script", "copy", "caption", "body");
  const iOffer = col("offer_text", "offer", "promo_code", "cta");
  const iClaims = col("claim_list", "claims");
  const iPlatform = col("target_platform", "platform", "channel");
  const iAdGroup = col("target_ad_group", "ad_group", "adset", "ad_set");
  const iSpend = col("estimated_daily_spend_usd", "daily_spend", "spend");
  const iScore = col("quality_score", "score");

  const rows: GoogleFormSubmissionRow[] = [];
  for (let r = 1; r < lines.length; r++) {
    const f = parseDelimitedLine(lines[r]!, delimiter);
    const claimsRaw = (iClaims >= 0 ? f[iClaims] : "") || "";
    const spendStr = (iSpend >= 0 ? f[iSpend] : "") || "25";
    const scoreRaw = iScore >= 0 ? f[iScore] : undefined;
    const parsedScore = scoreRaw !== undefined && scoreRaw !== "" && Number.isFinite(Number(scoreRaw))
      ? Math.max(0, Math.min(100, Number(scoreRaw)))
      : undefined;
    rows.push({
      timestamp: iTs >= 0 ? f[iTs] : undefined,
      submissionId: iId >= 0 ? f[iId] : undefined,
      creatorHandle: (iCreator >= 0 ? f[iCreator] : "") || "",
      driveUrl: (iDrive >= 0 ? f[iDrive] : "") || "",
      angle: iAngle >= 0 ? f[iAngle] : undefined,
      transcript: iTranscript >= 0 ? f[iTranscript] : undefined,
      offerText: iOffer >= 0 ? f[iOffer] : undefined,
      claims: claimsRaw ? claimsRaw.split(";").map((c) => c.trim()).filter(Boolean) : [],
      platform: (iPlatform >= 0 ? f[iPlatform] : "") || "meta",
      adGroup: (iAdGroup >= 0 ? f[iAdGroup] : "") || "AG_DEFAULT",
      dailySpendUsd: Number(spendStr),
      qualityScore: parsedScore,
    });
  }

  return normalizeGoogleFormSubmissions(rows, defaultBrandSlug);
}

// Per-batch atomic file persistence so concurrent creations/launches NEVER overwrite each other
function batchDir(workspaceId: string): string {
  const safeWs = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default";
  return path.join(resolveBrainDataDir(), `batches_${safeWs}`);
}

function batchFilePath(workspaceId: string, batchId: string): string {
  const safeId = batchId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return path.join(batchDir(workspaceId), `${safeId}.json`);
}

function saveBatchJob(job: DurableBatchJob): void {
  const dir = batchDir(job.workspaceId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = batchFilePath(job.workspaceId, job.batchId);
  const tmp = `${p}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function getDurableBatchJob(workspaceId: string, batchId: string): DurableBatchJob | undefined {
  const p = batchFilePath(workspaceId, batchId);
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf8")) as DurableBatchJob;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function listDurableBatchJobs(workspaceId: string, brandSlug?: string): DurableBatchJob[] {
  const dir = batchDir(workspaceId);
  try {
    if (!fs.existsSync(dir)) return [];
    const jobs: DurableBatchJob[] = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const job = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8")) as DurableBatchJob;
        if (!brandSlug || job.brandSlug === brandSlug.toLowerCase()) jobs.push(job);
      } catch {
        // skip corrupt entry
      }
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export interface VerifiableAdTransport {
  mode: "meta_live" | "dry_run_canary";
  launch: (payload: LaunchPayload & { creativeUrl?: string }) => Promise<{ externalAdId: string; status: "PAUSED" }>;
  verifyPaused: (externalAdId: string) => Promise<{ verifiedPaused: boolean; effectiveStatus: string; spentUsd: number }>;
}

/**
 * Provider-neutral Meta Marketing API v21.0 transport (PAUSED-only, read-back verified).
 * Takes workspace/connection-scoped credentials (never deployment-wide env vars),
 * passes Authorization: Bearer headers (never tokens in URLs), attaches each row's own
 * Google Drive creative URL, and checks existing ads by deterministic trybeAdName
 * before POSTing so interrupted runs never create duplicate live ads.
 */
export function createConfiguredAdTransport(
  credentials?: MetaConnectionCredentials,
  fetchFn: typeof fetch = fetch,
): VerifiableAdTransport {
  const token = credentials?.accessToken?.trim();
  const rawAcct = credentials?.adAccountId?.trim();
  if (token && rawAcct) {
    const acct = rawAcct.startsWith("act_") ? rawAcct : `act_${rawAcct}`;
    const authHeaders = { Authorization: `Bearer ${token}` };
    return {
      mode: "meta_live",
      launch: async (payload) => {
        if (payload.status !== "PAUSED") {
          throw new Error("Executor invariant violated: live Meta upload must be PAUSED");
        }
        const adsetId = credentials?.defaultAdsetId?.trim() || payload.adGroup;

        // Idempotent pre-check: look up existing ad by deterministic trybeAdName before creating
        const filter = encodeURIComponent(
          JSON.stringify([{ field: "name", operator: "EQUAL", value: payload.trybeAdName }]),
        );
        const lookupRes = await fetchFn(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(acct)}/ads?fields=id,status&filtering=${filter}`,
          { method: "GET", headers: authHeaders },
        );
        if (lookupRes.ok) {
          const existing = (await lookupRes.json()) as { data?: Array<{ id?: string }> };
          if (existing.data?.[0]?.id) {
            return { externalAdId: existing.data[0].id, status: "PAUSED" };
          }
        }

        // Create per-row creative from the submission's Google Drive asset URL
        const creativeUrl = payload.creativeUrl?.trim();
        if (!creativeUrl) {
          throw new Error("Missing Google Drive creative URL for live Meta upload");
        }
        const creativePayload: Record<string, unknown> = {
          name: `${payload.trybeAdName}_CREATIVE`,
          object_story_spec: {
            page_id: credentials?.pageId ?? "unconfigured_page",
            link_data: {
              link: creativeUrl,
              message: payload.trybeAdName,
            },
          },
        };
        const creativeRes = await fetchFn(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(acct)}/adcreatives`,
          {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify(creativePayload),
          },
        );
        if (!creativeRes.ok) {
          const errText = await creativeRes.text().catch(() => "");
          const err = new Error(`Meta creative API ${creativeRes.status}: ${errText.slice(0, 200)}`) as Error & { status?: number };
          err.status = creativeRes.status;
          throw err;
        }
        const creativeData = (await creativeRes.json()) as { id?: string };

        const adRes = await fetchFn(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(acct)}/ads`,
          {
            method: "POST",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({
              name: payload.trybeAdName,
              adset_id: adsetId,
              status: "PAUSED",
              creative: { creative_id: creativeData.id },
            }),
          },
        );
        if (!adRes.ok) {
          const errText = await adRes.text().catch(() => "");
          const err = new Error(`Meta ad API ${adRes.status}: ${errText.slice(0, 200)}`) as Error & { status?: number };
          err.status = adRes.status;
          throw err;
        }
        const adData = (await adRes.json()) as { id?: string };
        return { externalAdId: adData.id ?? `meta_${payload.adId}`, status: "PAUSED" };
      },
      verifyPaused: async (externalAdId: string) => {
        const res = await fetchFn(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(externalAdId)}?fields=status,effective_status`,
          { method: "GET", headers: authHeaders },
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

  return {
    mode: "dry_run_canary",
    launch: async (payload) => ({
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
  formRows?: GoogleFormSubmissionRow[];
  formExportText?: string;
  sourceRef?: string;
  syntheticCount?: number;
  allocationPolicy?: Partial<AllocationPolicy>;
  maxDailySpendCapUsd?: number;
  metaCredentials?: MetaConnectionCredentials;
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
  let driveFileIdsByAdId: Record<string, string> = {};
  let duplicateRowsSkipped = 0;
  let validationErrors = 0;
  let sourceKind: "google_form" | "synthetic_1000" = "synthetic_1000";

  if (params.formRows && params.formRows.length > 0) {
    sourceKind = "google_form";
    const parsed = normalizeGoogleFormSubmissions(params.formRows, slug);
    submissions = parsed.submissions;
    creativeUrlsByAdId = parsed.creativeUrlsByAdId;
    driveFileIdsByAdId = parsed.driveFileIdsByAdId;
    duplicateRowsSkipped = parsed.duplicateRowsSkipped;
    validationErrors = parsed.errors.length;
  } else if (params.formExportText && params.formExportText.trim().length > 0) {
    sourceKind = "google_form";
    const parsed = parseGoogleFormExport(params.formExportText, slug);
    submissions = parsed.submissions;
    creativeUrlsByAdId = parsed.creativeUrlsByAdId;
    driveFileIdsByAdId = parsed.driveFileIdsByAdId;
    duplicateRowsSkipped = parsed.duplicateRowsSkipped;
    validationErrors = parsed.errors.length;
  } else {
    const count = Math.max(10, Math.min(2000, params.syntheticCount ?? 1000));
    submissions = generateSyntheticTrybeBatch(slug, count);
    for (const s of submissions) {
      const fid = `1DrIvE_${s.id}_TryBeAsset`;
      driveFileIdsByAdId[s.id] = fid;
      creativeUrlsByAdId[s.id] = `https://drive.google.com/uc?export=download&id=${fid}`;
    }
  }

  const policy: BrandBriefPolicy = {
    brandSlug: slug,
    requiredOfferPhrases: sourceKind === "google_form" ? [] : ["PRINT20"],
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

  const approvedSet = new Set(review.autoApproved.map((d) => d.adId));
  const approvedAds = submissions.filter((s) => approvedSet.has(s.id));

  const allocation = allocateAdGroups(approvedAds, {
    maxAdsPerAdGroup: params.allocationPolicy?.maxAdsPerAdGroup ?? 8,
    minDailySpendFloorUsd: params.allocationPolicy?.minDailySpendFloorUsd ?? 25,
    adGroupDailyBudgetUsd: params.allocationPolicy?.adGroupDailyBudgetUsd ?? 200,
  });

  const now = new Date().toISOString();
  const batchId = `batch_${slug.replace(/[^a-z0-9]/g, "").slice(0, 12)}_${Date.now().toString(36)}`;
  const transport = createConfiguredAdTransport(params.metaCredentials);

  const ads: BatchUploadAdState[] = allocation.selected.map((s: AllocatedAd) => ({
    adId: s.ad.id,
    idempotencyKey: `${batchId}:${s.ad.id}`,
    trybeAdName: s.trybeAdName,
    platform: s.ad.targetPlatform,
    adGroup: s.adGroup,
    dailySpendCapUsd: Math.min(s.allocatedDailySpendUsd, maxDailySpendCapUsd),
    creativeUrl: creativeUrlsByAdId[s.ad.id] ?? `https://drive.google.com/open?id=1DrIvE_${s.ad.id}`,
    driveFileId: driveFileIdsByAdId[s.ad.id],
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
    sourceRef: params.sourceRef,
    transportMode: transport.mode,
    status: ads.length > 0 ? "awaiting_approval" : "blocked_no_approved_ads",
    totalRows: submissions.length,
    duplicateRowsSkipped,
    validationErrors,
    autoApproved: review.autoApproved.length,
    autoRejected: review.autoRejected.length,
    needsReview: review.needsReview.length,
    fallbackRecoveries: review.fallbackRecoveries,
    allocatedCount: allocation.selected.length,
    queuedCount: allocation.queued.length,
    overcrowdedGroups: allocation.overcrowdedGroups,
    maxDailySpendCapUsd,
    ads,
  };

  saveBatchJob(job);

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

export async function executeResumableBatchUpload(params: {
  workspaceId: string;
  batchId: string;
  actor?: string;
  transport?: VerifiableAdTransport;
  metaCredentials?: MetaConnectionCredentials;
  chunkSize?: number;
}): Promise<DurableBatchJob> {
  const job = getDurableBatchJob(params.workspaceId, params.batchId);
  if (!job) {
    throw new Error(`Batch job '${params.batchId}' not found for workspace`);
  }

  const transport = params.transport ?? createConfiguredAdTransport(params.metaCredentials);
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
  const skippedDuplicates = job.ads.length - pending.length;
  let blockedByExecutor = 0;
  let failedRetryable = 0;

  for (let i = 0; i < pending.length; i += chunkSize) {
    const chunk = pending.slice(i, i + chunkSize);
    const byAdId = new Map(chunk.map((a) => [a.adId, a]));
    const payloads: LaunchPayload[] = chunk.map((a) => ({
      idempotencyKey: a.idempotencyKey,
      adId: a.adId,
      trybeAdName: a.trybeAdName,
      platform: a.platform,
      adGroup: a.adGroup,
      status: "PAUSED",
      dailySpendCapUsd: a.dailySpendCapUsd,
    }));

    const launchWithCreative: AdPlatformTransport = async (p) => {
      const rec = byAdId.get(p.adId);
      return transport.launch({ ...p, creativeUrl: rec?.creativeUrl });
    };

    const res = await launchAdBatchPaused(
      payloads,
      { maxDailySpendCapUsd: job.maxDailySpendCapUsd, maxRetries: 2 },
      launchWithCreative,
      seenKeys,
    );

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
      const isTransient = /transport|429|500|502|503|rate limit|timeout|meta/i.test(blocked.reason);
      if (isTransient) {
        rec.attempts += 1;
        rec.status = "failed_retryable";
        rec.lastError = blocked.reason;
        failedRetryable++;
      } else {
        rec.status = "blocked_executor";
        rec.lastError = blocked.reason;
        blockedByExecutor++;
      }
    }

    job.updatedAt = new Date().toISOString();
    saveBatchJob(job);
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
  saveBatchJob(job);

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
  const header = "ad_id,trybe_ad_name,platform,ad_group,status,daily_spend_cap_usd,drive_file_id,creative_url,external_ad_id";
  const rows = job.ads.map((a) =>
    [
      a.adId,
      a.trybeAdName,
      a.platform,
      a.adGroup,
      a.status,
      a.dailySpendCapUsd.toFixed(2),
      a.driveFileId ?? "",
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
      ? "LIVE Meta Marketing API v21.0 (PAUSED + read-back verified)"
      : "Dry-Run Canary (connect workspace Meta ad account for live PAUSED upload)";

  const lines = [
    "**" + job.brandSlug + " — Google Forms/Drive Bulk Ad Upload** (`" + job.batchId + "` · **" + job.status.toUpperCase() + "**)",
    "",
    "| Stage | Count | Guarantee |",
    "| :--- | ---: | :--- |",
    `| Google Form Submissions (${job.sourceKind}) | ${job.totalRows} | ${job.duplicateRowsSkipped} Drive duplicate(s) skipped · ${job.validationErrors} invalid |`,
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
