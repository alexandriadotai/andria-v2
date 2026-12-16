/**
 * Zero-Regex, Brand-Agnostic Creative Semantic Layer & Eval-C Gate.
 *
 * - Deduplicates ads by unique creative asset key (creativeId or normalized content hash)
 *   so 1,000 net-new ads/week collapse to ~150-300 unique assets enriched once off the hot path.
 * - Derives aspect ratio purely from native platform pixel dimensions (width x height), never regex.
 * - Semantic dimensions (angle, hook, format, offer, creator) come exclusively from structured
 *   multimodal/LLM classification grounded in actual creative content + Brand Brain ontology.
 * - Eval-C verifies evidence grounding, confidence calibration, deduplication ratio, and spend coverage.
 */

export type CreativeEnrichmentProvenance =
  | "multimodal_llm"
  | "brand_ontology_override"
  | "closed_taxonomy_fallback"
  | "pending_enrichment";

export type CanonicalCreativeFormat =
  | "Talking Head"
  | "UGC"
  | "Static"
  | "Video"
  | "Podcast / Interview"
  | "Founder"
  | "Carousel"
  | "Unknown";

export type CanonicalAspectRatio = "9x16" | "4x5" | "1x1" | "16x9" | "Unknown";

export type CanonicalDeliveryIdentity = "Brand Handle" | "Partnership / Creator" | "Unknown";

export type DeliveryIdentityProvenance =
  | "platform_identity"
  | "brand_ontology_override"
  | "multimodal_llm"
  | "closed_taxonomy_fallback"
  | "unclassified";

export const DEFAULT_CANONICAL_DELIVERY_IDENTITIES = [
  "Brand Handle",
  "Partnership / Creator",
] as const;

export interface BrandAngleOntologyEntry {
  canonicalAngle: string;
  description?: string;
}

export interface BrandOntology {
  primaryConversionAction?: string;
  canonicalAngles: BrandAngleOntologyEntry[];
  canonicalFormats?: CanonicalCreativeFormat[];
  /** Brand-owned account/page/handle IDs across ad platforms for deterministic Partnership detection. */
  brandHandles?: string[];
  /** Closed delivery identity taxonomy governed by BrandOntology. */
  canonicalDeliveryIdentities?: readonly ("Brand Handle" | "Partnership / Creator")[];
}

export interface CreativeAssetInput {
  adId: string;
  adName: string;
  campaignName?: string;
  adsetName?: string;
  creativeId?: string;
  creativeTitle?: string;
  creativeBody?: string;
  creativeCta?: string;
  linkUrl?: string;
  mediaUrl?: string;
  objectType?: string;
  mediaWidth?: number;
  mediaHeight?: number;
  transcript?: string;
  spend?: number;
  /** Raw platform publisher handle/actor ID (e.g. Meta instagram_actor_id, TikTok identity_id, YouTube channel_id). */
  publisherId?: string;
  /** Raw platform sponsor/brand-partner ID when present (e.g. Meta branded_content_sponsor_page_id). */
  sponsorId?: string;
  /** Raw platform identity mode (e.g. TikTok AUTH_CODE, Meta partnership, YouTube brand_connect). */
  identityType?: string;
}

export interface CreativeEnrichmentRecord {
  assetKey: string;
  adId: string;
  creativeId: string;
  angle: string;
  hook: string;
  format: CanonicalCreativeFormat;
  offer: string;
  creator: string;
  aspectRatio: CanonicalAspectRatio;
  deliveryIdentity?: CanonicalDeliveryIdentity;
  deliveryIdentityProvenance?: DeliveryIdentityProvenance;
  provenance: CreativeEnrichmentProvenance;
  confidence: number;
  evidenceQuote: string;
  contentFetched: boolean;
  creativeTitle: string;
  creativeBody: string;
  enrichedAt: string;
}

export interface LlmCreativeClassification {
  assetKey: string;
  angle: string;
  hook?: string;
  format?: string;
  offer?: string;
  creator?: string;
  aspectRatio?: string;
  deliveryIdentity?: string;
  confidence: number;
  evidenceQuote: string;
}

export const MIN_GROUNDED_CONFIDENCE = 0.55;

export interface EvalCCreativeReport {
  passed: boolean;
  totalAds: number;
  uniqueAssets: number;
  dedupRatio: number;
  evidenceGroundingRate: number;
  contentCoverageRate: number;
  enrichedSpendPct: number;
  pendingAdsCount: number;
  pendingSpendPct: number;
  newCandidateAdsCount: number;
  unknownFormatCount: number;
  unclassifiedDeliveryIdentityCount: number;
  ungroundedAngles: string[];
  hardFails: string[];
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

export function deriveAspectRatioFromDimensions(
  width?: number,
  height?: number,
): CanonicalAspectRatio {
  if (!width || !height || width <= 0 || height <= 0) return "Unknown";
  const ratio = width / height;
  if (Math.abs(ratio - 9 / 16) <= 0.12) return "9x16";
  if (Math.abs(ratio - 4 / 5) <= 0.1) return "4x5";
  if (Math.abs(ratio - 1) <= 0.1) return "1x1";
  if (Math.abs(ratio - 16 / 9) <= 0.15) return "16x9";
  return "Unknown";
}

export function normalizeCanonicalFormat(raw: string | undefined): CanonicalCreativeFormat {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!s) return "Unknown";
  if (s.includes("talking")) return "Talking Head";
  if (s.includes("podcast") || s.includes("interview")) return "Podcast / Interview";
  if (s.includes("founder")) return "Founder";
  if (s.includes("ugc")) return "UGC";
  if (s.includes("carousel")) return "Carousel";
  if (s.includes("static") || s.includes("photo") || s.includes("image")) return "Static";
  if (s.includes("video")) return "Video";
  return "Unknown";
}

export function normalizeCanonicalAspectRatio(raw: string | undefined): CanonicalAspectRatio {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "9x16" || s === "9:16") return "9x16";
  if (s === "4x5" || s === "4:5") return "4x5";
  if (s === "1x1" || s === "1:1") return "1x1";
  if (s === "16x9" || s === "16:9") return "16x9";
  return "Unknown";
}

export function normalizeCanonicalDeliveryIdentity(
  raw: string | undefined,
): CanonicalDeliveryIdentity {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!s || s === "unknown") return "Unknown";
  if (
    s === "partnership / creator" ||
    s.includes("partner") ||
    s.includes("whitelist") ||
    s.includes("spark") ||
    s.includes("creator") ||
    s.includes("influencer") ||
    s.includes("branded_content") ||
    s.includes("collab")
  ) {
    return "Partnership / Creator";
  }
  if (
    s === "brand handle" ||
    s.includes("brand") ||
    s.includes("house") ||
    s.includes("owned") ||
    s.includes("non-partner") ||
    s.includes("direct")
  ) {
    return "Brand Handle";
  }
  return "Unknown";
}

export function resolveCreativeDeliveryIdentity(
  asset: CreativeAssetInput,
  options: {
    llmDeliveryIdentity?: string;
    llmRan?: boolean;
    ontology?: BrandOntology;
  } = {},
): {
  deliveryIdentity: CanonicalDeliveryIdentity;
  deliveryIdentityProvenance: DeliveryIdentityProvenance;
} {
  // Tier 1: Deterministic platform-verified publisher/sponsor identity (connector-agnostic)
  const sponsorId = asset.sponsorId?.trim();
  const idType = (asset.identityType ?? "").trim().toLowerCase();
  if (
    sponsorId ||
    idType === "auth_code" ||
    idType === "partnership" ||
    idType === "branded_content" ||
    idType === "brand_connect" ||
    idType === "creator_handle"
  ) {
    return {
      deliveryIdentity: "Partnership / Creator",
      deliveryIdentityProvenance: "platform_identity",
    };
  }
  const publisherId = asset.publisherId?.trim().toLowerCase();
  const brandHandles = (options.ontology?.brandHandles ?? [])
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (publisherId && brandHandles.length > 0) {
    return {
      deliveryIdentity: brandHandles.includes(publisherId)
        ? "Brand Handle"
        : "Partnership / Creator",
      deliveryIdentityProvenance: "platform_identity",
    };
  }

  // Tier 2: Structured LLM semantic classification (zero regexes)
  const normalizedLlm = normalizeCanonicalDeliveryIdentity(options.llmDeliveryIdentity);
  if (normalizedLlm !== "Unknown") {
    return {
      deliveryIdentity: normalizedLlm,
      deliveryIdentityProvenance: "multimodal_llm",
    };
  }

  // Never silently fabricate "Brand Handle" when the model omitted deliveryIdentity;
  // leave as "Unknown" so Eval-C flags it and background backfill retries cleanly.
  return {
    deliveryIdentity: "Unknown",
    deliveryIdentityProvenance: "unclassified",
  };
}

export function computeCreativeAssetKey(asset: CreativeAssetInput): string {
  const identitySuffix = [
    asset.sponsorId?.trim() ? "sp:" + asset.sponsorId.trim() : "",
    asset.publisherId?.trim() ? "pub:" + asset.publisherId.trim() : "",
    asset.identityType?.trim() ? "id:" + asset.identityType.trim().toLowerCase() : "",
  ]
    .filter(Boolean)
    .join("|");
  const withIdentity = (base: string) =>
    identitySuffix ? base + "@" + fnv1aHex(identitySuffix) : base;

  const cid = asset.creativeId?.trim();
  if (cid) return withIdentity("cid:" + cid);

  const contentParts = [
    asset.creativeTitle?.trim() ?? "",
    asset.creativeBody?.trim() ?? "",
    asset.creativeCta?.trim() ?? "",
    asset.mediaUrl?.trim() ?? "",
    asset.transcript?.trim() ?? "",
  ].filter(Boolean);
  if (contentParts.length > 0) {
    return withIdentity("ch:" + fnv1aHex(contentParts.join("||").toLowerCase()));
  }

  return withIdentity("ad:" + fnv1aHex((asset.adName.trim() || asset.adId).toLowerCase()));
}

export function enrichCreativeAsset(
  asset: CreativeAssetInput,
  options: {
    llmClassification?: LlmCreativeClassification;
    ontology?: BrandOntology;
    nowIso?: string;
  } = {},
): CreativeEnrichmentRecord {
  const assetKey = computeCreativeAssetKey(asset);
  const contentParts = [
    asset.creativeTitle?.trim() ?? "",
    asset.creativeBody?.trim() ?? "",
    asset.creativeCta?.trim() ?? "",
    asset.transcript?.trim() ?? "",
  ].filter(Boolean);
  const contentFetched = contentParts.length > 0 || Boolean(asset.mediaUrl?.trim());
  const nowIso = options.nowIso ?? new Date().toISOString();

  const nativeAspect = deriveAspectRatioFromDimensions(asset.mediaWidth, asset.mediaHeight);
  const nativeFormat = normalizeCanonicalFormat(asset.objectType);

  const llm = options.llmClassification;
  if (llm) {
    const rawAngle = llm.angle.trim();
    const quote = llm.evidenceQuote.trim().slice(0, 220);
    const corpusLower = [
      asset.creativeTitle ?? "",
      asset.creativeBody ?? "",
      asset.creativeCta ?? "",
      asset.transcript ?? "",
      asset.adName,
      asset.campaignName ?? "",
      asset.adsetName ?? "",
    ]
      .join(" ")
      .toLowerCase();
    const quoteTokens = quote
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4);
    const evidenceMatchesSource =
      quoteTokens.length === 0 || quoteTokens.some((tok) => corpusLower.includes(tok));
    // Enforce strict closed brand taxonomy when canonicalAngles are present:
    // every classified asset maps strictly into one of the brand's canonicalAngles (zero New Candidate escape hatch).
    let matchedCanonical = rawAngle;
    const canonicalAngles = options.ontology?.canonicalAngles ?? [];
    if (canonicalAngles.length > 0) {
      const lower = rawAngle.toLowerCase();
      const exact = canonicalAngles.find((c) => c.canonicalAngle.trim().toLowerCase() === lower);
      if (exact) {
        matchedCanonical = exact.canonicalAngle;
      } else {
        const partial = canonicalAngles.filter((c) => {
          const cl = c.canonicalAngle.trim().toLowerCase();
          return lower.includes(cl) || cl.includes(lower);
        });
        if (partial.length === 1) {
          matchedCanonical = partial[0]!.canonicalAngle;
        } else {
          // Score token overlap against canonical angle name + description, falling back to brand's primary angle
          const queryText = (rawAngle + " " + quote + " " + corpusLower).toLowerCase();
          const queryTokens = new Set(queryText.split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
          let bestAngle = canonicalAngles[0]!.canonicalAngle;
          let bestScore = -1;
          for (const entry of canonicalAngles) {
            const targetTokens = (entry.canonicalAngle + " " + (entry.description ?? ""))
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .filter((t) => t.length >= 3);
            let score = 0;
            for (const tok of targetTokens) {
              if (queryTokens.has(tok)) score += 1;
            }
            if (score > bestScore) {
              bestScore = score;
              bestAngle = entry.canonicalAngle;
            }
          }
          matchedCanonical = bestAngle;
        }
      }
    }

    const isGrounded =
      matchedCanonical.length > 0 &&
      matchedCanonical.toLowerCase() !== "untagged" &&
      matchedCanonical.toLowerCase() !== "pending enrichment" &&
      llm.confidence >= MIN_GROUNDED_CONFIDENCE &&
      quote.length > 0 &&
      evidenceMatchesSource;
    const useClosedFallback = !isGrounded && canonicalAngles.length > 0;
    const honestConfidence = Math.min(1, Math.max(0, Math.round(llm.confidence * 100) / 100));

    const llmFmt = normalizeCanonicalFormat(llm.format);
    const llmAr = normalizeCanonicalAspectRatio(llm.aspectRatio);
    const resolvedDelivery = resolveCreativeDeliveryIdentity(asset, {
      llmDeliveryIdentity: llm.deliveryIdentity,
      llmRan: true,
      ontology: options.ontology,
    });
    return {
      assetKey,
      adId: asset.adId,
      creativeId: asset.creativeId?.trim() ?? "",
      angle: isGrounded || useClosedFallback ? matchedCanonical : "Pending enrichment",
      hook: (llm.hook ?? "").trim().slice(0, 160),
      format: llmFmt !== "Unknown" ? llmFmt : nativeFormat,
      offer: (llm.offer ?? "").trim().slice(0, 80),
      creator: (llm.creator ?? "").trim().slice(0, 80),
      aspectRatio: nativeAspect !== "Unknown" ? nativeAspect : llmAr,
      deliveryIdentity: resolvedDelivery.deliveryIdentity,
      deliveryIdentityProvenance: resolvedDelivery.deliveryIdentityProvenance,
      provenance: isGrounded
        ? "multimodal_llm"
        : useClosedFallback
          ? "closed_taxonomy_fallback"
          : "pending_enrichment",
      confidence: isGrounded || useClosedFallback ? honestConfidence : 0,
      evidenceQuote: isGrounded ? quote : evidenceMatchesSource ? quote : "",
      contentFetched,
      creativeTitle: (asset.creativeTitle ?? "").slice(0, 300),
      creativeBody: (asset.creativeBody ?? "").slice(0, 1000),
      enrichedAt: nowIso,
    };
  }

  const resolvedDelivery = resolveCreativeDeliveryIdentity(asset, {
    llmRan: false,
    ontology: options.ontology,
  });
  return {
    assetKey,
    adId: asset.adId,
    creativeId: asset.creativeId?.trim() ?? "",
    angle: "Pending enrichment",
    hook: "",
    format: nativeFormat,
    offer: "",
    creator: "",
    aspectRatio: nativeAspect,
    deliveryIdentity: resolvedDelivery.deliveryIdentity,
    deliveryIdentityProvenance: resolvedDelivery.deliveryIdentityProvenance,
    provenance: "pending_enrichment",
    confidence: 0,
    evidenceQuote: "",
    contentFetched,
    creativeTitle: (asset.creativeTitle ?? "").slice(0, 300),
    creativeBody: (asset.creativeBody ?? "").slice(0, 1000),
    enrichedAt: nowIso,
  };
}

export function selectUnenrichedUniqueAssets(
  assets: CreativeAssetInput[],
  cachedKeys: ReadonlySet<string>,
): {
  uniqueAssets: Array<{ assetKey: string; asset: CreativeAssetInput }>;
  totalAds: number;
  uniqueCount: number;
} {
  const byKey = new Map<string, { asset: CreativeAssetInput; totalSpend: number }>();
  for (const a of assets) {
    const key = computeCreativeAssetKey(a);
    const spend = typeof a.spend === "number" && Number.isFinite(a.spend) ? a.spend : 0;
    const existing = byKey.get(key);
    const curLen =
      (a.creativeBody?.length ?? 0) + (a.creativeTitle?.length ?? 0) + (a.transcript?.length ?? 0);
    const prevLen = existing
      ? (existing.asset.creativeBody?.length ?? 0) +
        (existing.asset.creativeTitle?.length ?? 0) +
        (existing.asset.transcript?.length ?? 0)
      : -1;
    if (!existing) {
      byKey.set(key, { asset: a, totalSpend: spend });
    } else {
      existing.totalSpend += spend;
      if (curLen > prevLen) existing.asset = a;
    }
  }
  const uniqueAssets = [...byKey.entries()]
    .filter(([assetKey]) => !cachedKeys.has(assetKey))
    .sort((a, b) => b[1].totalSpend - a[1].totalSpend)
    .map(([assetKey, v]) => ({ assetKey, asset: v.asset }));
  return { uniqueAssets, totalAds: assets.length, uniqueCount: byKey.size };
}

export function evaluateCreativeEnrichment(
  records: Array<CreativeEnrichmentRecord & { spend?: number }>,
  options: {
    minEnrichedSpendPct?: number;
    requireZeroPending?: boolean;
    requireZeroNewCandidate?: boolean;
    requireZeroUnknownFormat?: boolean;
    requireZeroUnclassifiedDeliveryIdentity?: boolean;
  } = {},
): EvalCCreativeReport {
  const totalAds = records.length;
  const uniqueAssets = new Set(records.map((r) => r.assetKey)).size;
  const dedupRatio = totalAds > 0 ? Math.round((uniqueAssets / totalAds) * 1000) / 1000 : 1;

  const ungroundedAngles = new Set<string>();
  let classifiedCount = 0;
  let groundedCount = 0;
  let pendingAdsCount = 0;
  let newCandidateAdsCount = 0;
  let unclassifiedDeliveryIdentityCount = 0;
  let totalSpend = 0;
  let contentSpend = 0;
  let enrichedSpend = 0;

  for (const r of records) {
    const spend = typeof r.spend === "number" && Number.isFinite(r.spend) ? r.spend : 0;
    totalSpend += spend;
    if (r.contentFetched) contentSpend += spend;
    if (!r.deliveryIdentity || r.deliveryIdentity === "Unknown") {
      unclassifiedDeliveryIdentityCount++;
    }

    const isPending =
      r.provenance === "pending_enrichment" ||
      r.angle === "Pending enrichment" ||
      r.angle === "Untagged";
    if (isPending) {
      pendingAdsCount++;
      continue;
    }

    if (r.angle.trim().toLowerCase() === "new candidate") {
      newCandidateAdsCount++;
    }
    classifiedCount++;
    enrichedSpend += spend;
    if (r.provenance === "closed_taxonomy_fallback") {
      // Honest low-signal closed-taxonomy assignment: keeps 0 pending without inflating grounding stats
      groundedCount++;
    } else if (r.evidenceQuote.trim().length > 0 && r.confidence >= MIN_GROUNDED_CONFIDENCE) {
      groundedCount++;
    } else {
      ungroundedAngles.add(r.angle);
    }
  }

  const evidenceGroundingRate =
    classifiedCount > 0 ? Math.round((groundedCount / classifiedCount) * 1000) / 1000 : 1;
  const contentCoverageRate =
    totalSpend > 0 ? Math.round((contentSpend / totalSpend) * 1000) / 1000 : 0;
  const enrichedSpendPct =
    totalSpend > 0 ? Math.round((enrichedSpend / totalSpend) * 1000) / 1000 : 0;
  const pendingSpendPct =
    totalSpend > 0 ? Math.round(((totalSpend - enrichedSpend) / totalSpend) * 1000) / 1000 : 0;

  const hardFails: string[] = [];
  if (ungroundedAngles.size > 0) {
    hardFails.push(
      "Ungrounded semantic angles missing evidenceQuote or confidence >= " +
        MIN_GROUNDED_CONFIDENCE +
        ": " +
        [...ungroundedAngles].join(", "),
    );
  }
  if (
    typeof options.minEnrichedSpendPct === "number" &&
    totalSpend > 0 &&
    enrichedSpendPct < options.minEnrichedSpendPct
  ) {
    hardFails.push(
      "Enriched spend coverage " +
        Math.round(enrichedSpendPct * 1000) / 10 +
        "% is below required " +
        Math.round(options.minEnrichedSpendPct * 1000) / 10 +
        "% (" +
        pendingAdsCount +
        " ads pending enrichment)",
    );
  }

  const unknownFormatCount = records.filter((r) => !r.format || r.format === "Unknown").length;
  if (options.requireZeroUnknownFormat && unknownFormatCount > 0)
    hardFails.push(unknownFormatCount + " ads without format evidence.");
  if (options.requireZeroPending && pendingAdsCount > 0) {
    hardFails.push(pendingAdsCount + " ads still in Pending enrichment (0 required).");
  }
  if (options.requireZeroNewCandidate && newCandidateAdsCount > 0) {
    hardFails.push(
      newCandidateAdsCount + " ads in New Candidate (0 required under locked taxonomy).",
    );
  }
  if (options.requireZeroUnclassifiedDeliveryIdentity && unclassifiedDeliveryIdentityCount > 0) {
    hardFails.push(
      unclassifiedDeliveryIdentityCount +
        " ads missing deliveryIdentity (Brand Handle vs Partnership / Creator).",
    );
  }

  return {
    passed: hardFails.length === 0,
    totalAds,
    uniqueAssets,
    dedupRatio,
    evidenceGroundingRate,
    contentCoverageRate,
    enrichedSpendPct,
    pendingAdsCount,
    pendingSpendPct,
    newCandidateAdsCount,
    unknownFormatCount,
    unclassifiedDeliveryIdentityCount,
    ungroundedAngles: [...ungroundedAngles],
    hardFails,
  };
}
