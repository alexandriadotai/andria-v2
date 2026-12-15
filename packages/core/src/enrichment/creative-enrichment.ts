/**
 * Connector-neutral, brand-agnostic Creative Enrichment & Eval-C Gate.
 *
 * Solves semantic creative classification at scale (1,000+ net-new ads/week):
 * 1. Deduplicates ads by unique creative asset key (creativeId or normalized content hash)
 *    so permutations across audiences, aspect ratios, and copy tweaks are enriched once.
 * 2. Enforces strictly orthogonal dimensions: angle, hook, format, offer, creator, aspect_ratio.
 *    Format codes (TALKH, UGC), offers (199AD, $199), aspect ratios (9X16), creator names,
 *    and campaign/date/version codes NEVER pollute the angle column.
 * 3. Grounds every non-Untagged angle in real creative content (copy/headline/transcript) or
 *    explicit Brand Brain taxonomy rules with provenance, confidence, and evidence_quote.
 * 4. Grades every enrichment batch via deterministic Eval-C (dimension purity, evidence
 *    grounding, deduplication ratio, and content coverage).
 */

export type CreativeEnrichmentProvenance =
  | "content_llm"
  | "content_rule"
  | "brand_taxonomy"
  | "untagged";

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

export interface BrandAngleTaxonomyEntry {
  canonicalAngle: string;
  description?: string;
  contentKeywords: string[];
  nameKeywords?: string[];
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
  transcript?: string;
  spend?: number;
}

export interface OrthogonalMetadata {
  format: CanonicalCreativeFormat;
  aspectRatio: CanonicalAspectRatio;
  offer: string;
  creator: string;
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
  confidence: number;
  evidenceQuote: string;
}

export interface EvalCCreativeReport {
  passed: boolean;
  totalAds: number;
  uniqueAssets: number;
  dedupRatio: number;
  dimensionPurityRate: number;
  evidenceGroundingRate: number;
  contentCoverageRate: number;
  untaggedSpendPct: number;
  impureAngles: string[];
  ungroundedAngles: string[];
  hardFails: string[];
}

const NON_ANGLE_FORMAT_RE =
  /^(?:talkh|th|talking[-_\s]?head|ugc|stat|static|img|image|graphic|vid|video|reel|reels|vsl|pod|podcast|carousel|car|broll|b[-_\s]?roll|selfie|founder|testimonial|skit|slideshow|motion|anim|gif)$/i;

const NON_ANGLE_ASPECT_RE =
  /^(?:9x16|4x5|1x1|16x9|9by16|4by5|vertical|square|landscape|story|stories|feed)$/i;

const NON_ANGLE_OFFER_RE =
  /^(?:\$?\d+(?:k|m)?(?:ad|off|pct|yr|mo|usd)?|\d+%[-_\s]?off|free[-_\s]?(?:trial|ship|shipping|gift)|promo|discount|sale|bundle|bogo|deal|offer)$/i;

const NON_ANGLE_CODE_RE =
  /^(?:general|generic|default|other|misc|unknown|none|na|n\/a|null|test|testing|draft|copy|final|new|old|v\d+|ver\d+|rev\d+|q[1-4]|20\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{0,4}|broad|lal|lookalike|retargeting|rtg|prospecting|prosp|cbo|abo|asc|dpa|tof|mof|bof|meta|fb|ig|tiktok|tt|yt|ad|ads|sp[-_]?\d+|[a-z]{1,3}[-_]?\d{2,}|[0-9a-f]{6,})$/i;

const BARE_SINGLE_NAME_RE = /^[A-Z][a-z]{2,14}$/;

const NON_ANGLE_GENERIC_WORD_RE =
  /^(?:general|evergreen|control|winner|winning|iteration|iter|variant|hook\d*|angle\d*|concept\d*|batch\d*|creative\d*|asset\d*|creator\d*|influencer\d*|bringback|relaunch|refresh|scale|scaling)$/i;

const NON_CREATOR_DOMAIN_WORD_RE =
  /^(?:performance|prevention|hormones?|clinician|multiply|health|blood|labs?|panel|doctor|doctors|member|members|women|men|annual|physical|biomarkers?|longevity|energy|sleep|fatigue|weight|normal|early|hidden|silent|compare|comparison|price|value|offer|promo|launch|measure|work|catch|told|check|score|ranking|results?|report|testing|tests?|clinic|medical|body|heart|brain|gut|aging|age|fitness|wellness|lifestyle|science|data|proof|review|reviews|story|stories|myth|truth|secret|mistake|warning|update|summer|winter|spring|fall|holiday)$/i;

export function isNonAngleToken(raw: string, knownCreator?: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === "untagged") return false;
  if (knownCreator && trimmed.toLowerCase() === knownCreator.trim().toLowerCase()) {
    return true;
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (
    NON_ANGLE_FORMAT_RE.test(trimmed) ||
    NON_ANGLE_FORMAT_RE.test(compact) ||
    NON_ANGLE_ASPECT_RE.test(trimmed) ||
    NON_ANGLE_ASPECT_RE.test(compact) ||
    NON_ANGLE_OFFER_RE.test(trimmed) ||
    NON_ANGLE_OFFER_RE.test(compact) ||
    NON_ANGLE_CODE_RE.test(trimmed) ||
    NON_ANGLE_CODE_RE.test(compact) ||
    NON_ANGLE_GENERIC_WORD_RE.test(trimmed) ||
    NON_ANGLE_GENERIC_WORD_RE.test(compact)
  ) {
    return true;
  }
  if (/^[A-Z0-9_-]{2,8}$/.test(trimmed) && !/\s/.test(trimmed)) {
    return true;
  }
  if (BARE_SINGLE_NAME_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export function sanitizeAngleLabel(raw: string | undefined | null, knownCreator?: string): string {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.toLowerCase() === "untagged") return "Untagged";
  if (isNonAngleToken(cleaned, knownCreator)) return "Untagged";
  return cleaned;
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

export function computeCreativeAssetKey(asset: CreativeAssetInput): string {
  const cid = asset.creativeId?.trim();
  if (cid) return "cid:" + cid;

  const contentParts = [
    asset.creativeTitle?.trim() ?? "",
    asset.creativeBody?.trim() ?? "",
    asset.creativeCta?.trim() ?? "",
    asset.mediaUrl?.trim() ?? "",
    asset.transcript?.trim() ?? "",
  ].filter(Boolean);
  if (contentParts.length > 0) {
    const normalized = contentParts.join("||").toLowerCase().replace(/\s+/g, " ");
    return "ch:" + fnv1aHex(normalized);
  }

  const strippedName = asset.adName
    .toLowerCase()
    .replace(/[\s_|/-]+/g, " ")
    .replace(/\b(?:9x16|4x5|1x1|16x9|v\d+|ver\d+|copy|final|broad|lal|cbo|abo)\b/g, " ")
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{1,2}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return "nh:" + fnv1aHex(strippedName || asset.adId);
}

export function extractOrthogonalMetadata(asset: CreativeAssetInput): OrthogonalMetadata {
  const nameText = [asset.adName, asset.adsetName ?? "", asset.campaignName ?? ""]
    .join(" ")
    .replace(/[_|/-]+/g, " ");
  const fullText = [nameText, asset.creativeTitle ?? "", asset.creativeBody ?? ""].join(" ");

  let format: CanonicalCreativeFormat = "Unknown";
  if (/\b(?:talkh|th|talking[-_\s]?head|selfie)\b/i.test(nameText)) {
    format = "Talking Head";
  } else if (/\b(?:pod|podcast|interview)\b/i.test(nameText)) {
    format = "Podcast / Interview";
  } else if (/\b(?:founder|ceo)\b/i.test(nameText)) {
    format = "Founder";
  } else if (/\b(?:ugc|creator|testimonial|skit)\b/i.test(nameText)) {
    format = "UGC";
  } else if (/\b(?:carousel|car)\b/i.test(nameText)) {
    format = "Carousel";
  } else if (/\b(?:static|stat|img|image|graphic|infographic|card)\b/i.test(nameText)) {
    format = "Static";
  } else if (/\b(?:vid|video|reel|reels|vsl|motion|broll)\b/i.test(nameText)) {
    format = "Video";
  }

  let aspectRatio: CanonicalAspectRatio = "Unknown";
  if (/\b9\s*[x×]\s*16\b/i.test(nameText)) aspectRatio = "9x16";
  else if (/\b4\s*[x×]\s*5\b/i.test(nameText)) aspectRatio = "4x5";
  else if (/\b1\s*[x×]\s*1\b/i.test(nameText)) aspectRatio = "1x1";
  else if (/\b16\s*[x×]\s*9\b/i.test(nameText)) aspectRatio = "16x9";

  let offer = "";
  const dollarMatch = fullText.match(/\$\d{1,5}(?:[.,]\d{1,2})?(?:\s*\/\s*(?:yr|year|mo|month))?/i);
  const compactPriceMatch = nameText.match(/\b(\d{2,4})AD\b/i);
  const pctOffMatch = fullText.match(/\b(\d{1,2}%\s*off)\b/i);
  const freeMatch = fullText.match(/\b(free\s+(?:trial|shipping|gift))\b/i);
  if (dollarMatch) {
    offer = dollarMatch[0].trim();
  } else if (compactPriceMatch) {
    offer = "$" + compactPriceMatch[1];
  } else if (pctOffMatch) {
    offer = pctOffMatch[1]!.trim();
  } else if (freeMatch) {
    offer = freeMatch[1]!.trim();
  }

  let creator = "";
  const explicitCreator = nameText.match(/\b(?:creator|ugc|feat|ft|by)[-_\s:]+([A-Z][a-z]{2,15})\b/);
  if (explicitCreator?.[1]) {
    creator = explicitCreator[1];
  } else {
    const tokens = asset.adName.split(/[\s_|/-]+/).filter(Boolean);
    const bareName = tokens.find(
      (t) =>
        BARE_SINGLE_NAME_RE.test(t) &&
        !NON_ANGLE_FORMAT_RE.test(t) &&
        !NON_ANGLE_CODE_RE.test(t) &&
        !NON_ANGLE_GENERIC_WORD_RE.test(t) &&
        !NON_ANGLE_OFFER_RE.test(t) &&
        !NON_CREATOR_DOMAIN_WORD_RE.test(t),
    );
    if (bareName) creator = bareName;
  }

  return { format, aspectRatio, offer, creator };
}

export function normalizeCanonicalFormat(raw: string | undefined): CanonicalCreativeFormat {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "Unknown";
  if (s.includes("talking") || s === "talkh" || s === "th") return "Talking Head";
  if (s.includes("podcast") || s.includes("interview")) return "Podcast / Interview";
  if (s.includes("founder")) return "Founder";
  if (s.includes("ugc")) return "UGC";
  if (s.includes("carousel")) return "Carousel";
  if (s.includes("static") || s.includes("image")) return "Static";
  if (s.includes("video") || s.includes("reel") || s.includes("vsl")) return "Video";
  return "Unknown";
}

export function normalizeCanonicalAspectRatio(raw: string | undefined): CanonicalAspectRatio {
  const s = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (s === "9x16" || s === "9:16") return "9x16";
  if (s === "4x5" || s === "4:5") return "4x5";
  if (s === "1x1" || s === "1:1") return "1x1";
  if (s === "16x9" || s === "16:9") return "16x9";
  return "Unknown";
}

function extractFirstLineHook(asset: CreativeAssetInput): string {
  const source = asset.transcript?.trim() || asset.creativeTitle?.trim() || asset.creativeBody?.trim() || "";
  if (!source) return "";
  const firstLine = source.split(/[\r\n.!?]+/).map((s) => s.trim()).find(Boolean) ?? "";
  return firstLine.slice(0, 140);
}

export function enrichCreativeAsset(
  asset: CreativeAssetInput,
  options: {
    taxonomy?: BrandAngleTaxonomyEntry[];
    llmClassification?: LlmCreativeClassification;
    nowIso?: string;
  } = {},
): CreativeEnrichmentRecord {
  const assetKey = computeCreativeAssetKey(asset);
  const ortho = extractOrthogonalMetadata(asset);
  const contentText = [
    asset.creativeTitle ?? "",
    asset.creativeBody ?? "",
    asset.creativeCta ?? "",
    asset.transcript ?? "",
  ]
    .join(" ")
    .trim();
  const contentFetched = contentText.length > 0;
  const nowIso = options.nowIso ?? new Date().toISOString();

  let angle = "Untagged";
  let provenance: CreativeEnrichmentProvenance = "untagged";
  let confidence = 0;
  let evidenceQuote = "";
  let hook = extractFirstLineHook(asset);
  let format = ortho.format;
  let offer = ortho.offer;
  let creator = ortho.creator;
  let aspectRatio = ortho.aspectRatio;

  const llm = options.llmClassification;
  if (llm) {
    const llmCreator = llm.creator?.trim() || creator;
    if (llm.creator?.trim()) creator = llm.creator.trim();
    if (llm.format?.trim()) {
      const normFmt = normalizeCanonicalFormat(llm.format);
      if (normFmt !== "Unknown") format = normFmt;
    }
    if (llm.aspectRatio?.trim()) {
      const normAr = normalizeCanonicalAspectRatio(llm.aspectRatio);
      if (normAr !== "Unknown") aspectRatio = normAr;
    }
    if (llm.offer?.trim()) offer = llm.offer.trim();
    if (llm.hook?.trim()) hook = llm.hook.trim().slice(0, 140);

    const safeAngle = sanitizeAngleLabel(llm.angle, llmCreator);
    const quote = llm.evidenceQuote.trim().slice(0, 180);
    if (safeAngle !== "Untagged" && llm.confidence >= 0.7 && quote.length > 0) {
      angle = safeAngle;
      provenance = "content_llm";
      confidence = Math.min(1, Math.max(0, Math.round(llm.confidence * 100) / 100));
      evidenceQuote = quote;
    }
  }

  if (angle === "Untagged" && options.taxonomy?.length) {
    const contentLower = contentText.toLowerCase();
    const nameLower = [asset.adName, asset.adsetName ?? "", asset.campaignName ?? ""].join(" ").toLowerCase();

    for (const entry of options.taxonomy) {
      const safeCanonical = sanitizeAngleLabel(entry.canonicalAngle, creator);
      if (safeCanonical === "Untagged") continue;

      if (contentFetched) {
        const hit = entry.contentKeywords.find((kw) => kw && contentLower.includes(kw.toLowerCase()));
        if (hit) {
          angle = safeCanonical;
          provenance = "content_rule";
          confidence = 0.88;
          evidenceQuote = 'Matched creative content keyword "' + hit + '"';
          break;
        }
      }
      const nameHit = (entry.nameKeywords ?? []).find((kw) => kw && nameLower.includes(kw.toLowerCase()));
      if (nameHit) {
        angle = safeCanonical;
        provenance = "brand_taxonomy";
        confidence = 0.8;
        evidenceQuote = 'Matched Brand Brain taxonomy tag "' + nameHit + '"';
        break;
      }
    }
  }

  return {
    assetKey,
    adId: asset.adId,
    creativeId: asset.creativeId?.trim() ?? "",
    angle,
    hook,
    format,
    offer,
    creator,
    aspectRatio,
    provenance,
    confidence,
    evidenceQuote,
    contentFetched,
    creativeTitle: (asset.creativeTitle ?? "").slice(0, 300),
    creativeBody: (asset.creativeBody ?? "").slice(0, 1000),
    enrichedAt: nowIso,
  };
}

export function selectUnenrichedUniqueAssets(
  assets: CreativeAssetInput[],
  cachedKeys: ReadonlySet<string>,
): { uniqueAssets: Array<{ assetKey: string; asset: CreativeAssetInput }>; totalAds: number; uniqueCount: number } {
  const byKey = new Map<string, CreativeAssetInput>();
  for (const a of assets) {
    const key = computeCreativeAssetKey(a);
    const existing = byKey.get(key);
    const curLen = (a.creativeBody?.length ?? 0) + (a.creativeTitle?.length ?? 0) + (a.transcript?.length ?? 0);
    const prevLen = existing
      ? (existing.creativeBody?.length ?? 0) + (existing.creativeTitle?.length ?? 0) + (existing.transcript?.length ?? 0)
      : -1;
    if (!existing || curLen > prevLen) {
      byKey.set(key, a);
    }
  }
  const uniqueAssets: Array<{ assetKey: string; asset: CreativeAssetInput }> = [];
  for (const [assetKey, asset] of byKey.entries()) {
    if (!cachedKeys.has(assetKey)) {
      uniqueAssets.push({ assetKey, asset });
    }
  }
  return { uniqueAssets, totalAds: assets.length, uniqueCount: byKey.size };
}

export function evaluateCreativeEnrichment(
  records: Array<CreativeEnrichmentRecord & { spend?: number }>,
): EvalCCreativeReport {
  const totalAds = records.length;
  const uniqueAssetKeys = new Set(records.map((r) => r.assetKey));
  const uniqueAssets = uniqueAssetKeys.size;
  const dedupRatio = totalAds > 0 ? Math.round((uniqueAssets / totalAds) * 1000) / 1000 : 1;

  const impureAngles = new Set<string>();
  const ungroundedAngles = new Set<string>();
  let pureCount = 0;
  let nonUntaggedCount = 0;
  let groundedCount = 0;
  let totalSpend = 0;
  let contentSpend = 0;
  let untaggedSpend = 0;

  for (const r of records) {
    const spend = typeof r.spend === "number" && Number.isFinite(r.spend) ? r.spend : 0;
    totalSpend += spend;
    if (r.contentFetched) contentSpend += spend;

    const isUntagged = r.angle === "Untagged" || !r.angle.trim();
    if (isUntagged) {
      pureCount++;
      untaggedSpend += spend;
      continue;
    }

    nonUntaggedCount++;
    if (isNonAngleToken(r.angle, r.creator)) {
      impureAngles.add(r.angle);
    } else {
      pureCount++;
    }

    if (r.evidenceQuote.trim().length > 0 && r.confidence >= 0.7 && r.provenance !== "untagged") {
      groundedCount++;
    } else {
      ungroundedAngles.add(r.angle);
    }
  }

  const dimensionPurityRate = totalAds > 0 ? Math.round((pureCount / totalAds) * 1000) / 1000 : 1;
  const evidenceGroundingRate =
    nonUntaggedCount > 0 ? Math.round((groundedCount / nonUntaggedCount) * 1000) / 1000 : 1;
  const contentCoverageRate =
    totalSpend > 0
      ? Math.round((contentSpend / totalSpend) * 1000) / 1000
      : totalAds > 0
        ? Math.round((records.filter((r) => r.contentFetched).length / totalAds) * 1000) / 1000
        : 0;
  const untaggedSpendPct = totalSpend > 0 ? Math.round((untaggedSpend / totalSpend) * 1000) / 1000 : 0;

  const hardFails: string[] = [];
  if (impureAngles.size > 0) {
    hardFails.push("Dimension purity violation — non-angle tokens leaked into angle: " + [...impureAngles].join(", "));
  }
  if (ungroundedAngles.size > 0) {
    hardFails.push("Ungrounded angles missing evidenceQuote or confidence >= 0.7: " + [...ungroundedAngles].join(", "));
  }

  return {
    passed: hardFails.length === 0,
    totalAds,
    uniqueAssets,
    dedupRatio,
    dimensionPurityRate,
    evidenceGroundingRate,
    contentCoverageRate,
    untaggedSpendPct,
    impureAngles: [...impureAngles],
    ungroundedAngles: [...ungroundedAngles],
    hardFails,
  };
}
