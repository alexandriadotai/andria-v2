/**
 * General 3rd-party Entity Enrichment & Semantic Dimension System.
 *
 * Works across ANY connector (Meta Ads, TikTok, PostHog, Notion, Drive, CRM):
 * 1. Parses structured naming-grammar tokens embedded in raw entity names.
 * 2. Falls back to inspecting entity detail/content payloads (copy, headline, LP, doc body)
 *    once per (spaceId, connector, entityId) in a bounded tenant-scoped cache.
 * 3. Computes full-population dimensional rollups (coverage %, $0-output waste, hit rate,
 *    prior-period delta, provenance mix, and sample-size confidence).
 * 4. Grades dimensional answers via deterministic Eval-E and Eval-A gates.
 */

type EnrichmentProvenance = "named" | "inferred" | "unclassified";

export interface BrandDimensionRule {
  dimension: string;
  canonicalValue: string;
  namePatterns: RegExp[];
  contentPatterns: RegExp[];
}

interface EntityContentPayload {
  title?: string;
  body?: string;
  cta?: string;
  linkUrl?: string;
  transcript?: string;
}

export interface RawConnectorEntity {
  id: string;
  connector: string;
  name: string;
  spend: number;
  conversions: number;
  priorSpend?: number;
  priorConversions?: number;
  content?: EntityContentPayload;
}

interface ParsedNamingTokens {
  tokens: string[];
  format: string;
  subDimension: string;
  creatorOrSource?: string;
  matchedPrimary?: string;
}

interface EnrichedEntityRecord extends RawConnectorEntity {
  primaryValue: string;
  subDimension: string;
  format: string;
  provenance: EnrichmentProvenance;
  confidence: number;
  evidence: string;
}

interface DimensionalBucketSummary {
  value: string;
  spend: number;
  spendSharePct: number;
  conversions: number;
  cac: number | null;
  priorCac: number | null;
  cacDeltaPct: number | null;
  testedCount: number;
  winnerCount: number;
  hitRatePct: number;
  zeroConvSpend: number;
  topSubDimension: string;
  topFormat: string;
  namedCount: number;
  inferredCount: number;
  sampleConfidence: "high" | "medium" | "low";
}

interface DimensionalRollup {
  totalSpend: number;
  coveredSpend: number;
  coveragePct: number;
  untaggedSpend: number;
  untaggedSpendPct: number;
  totalZeroConvSpend: number;
  totalEntities: number;
  buckets: DimensionalBucketSummary[];
}

interface EvalEResult {
  score: number;
  maxScore: 10;
  passed: boolean;
  hardFails: string[];
  breakdown: {
    populationCoverage: number;
    enrichmentResolution: number;
    subDimensionNuance: number;
    hitRateAndSampleRigor: number;
    baselineAndWaste: number;
  };
}

interface EvalAResult {
  passed: boolean;
  violations: string[];
}

const FORMAT_PATTERNS: Array<{ format: string; re: RegExp }> = [
  {
    format: "Static",
    re: /(?:^|[\s_|/\-–—·:])(static|img|image|graphic|carousel|banner|meme)(?=$|[\s_|/\-–—·:])/i,
  },
  {
    format: "Whitelist / Creator",
    re: /(?:^|[\s_|/\-–—·:])(whitelist|wl|creator|ugc|influencer|trybe|spark)(?=$|[\s_|/\-–—·:])/i,
  },
  {
    format: "Founder / Authority",
    re: /(?:^|[\s_|/\-–—·:])(founder|ceo|md|doctor|clinician|doc|expert|podcast)(?=$|[\s_|/\-–—·:])/i,
  },
  {
    format: "Video",
    re: /(?:^|[\s_|/\-–—·:])(video|vid|reel|tiktok|vsl|motion|hook)(?=$|[\s_|/\-–—·:])/i,
  },
];

function splitNamingTokens(name: string): string[] {
  return name
    .split(/[\s_|/\-–—·:]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Parse structured tokens from any 3rd-party entity name (ad_name, utm_campaign, page_path).
 */
function parseEntityNamingTokens(name: string, rules: BrandDimensionRule[]): ParsedNamingTokens {
  const tokens = splitNamingTokens(name);
  let format = "Mixed";
  for (const fp of FORMAT_PATTERNS) {
    if (fp.re.test(name)) {
      format = fp.format;
      break;
    }
  }

  let matchedPrimary: string | undefined;
  let subDimension = "";
  for (const rule of rules) {
    for (const pat of rule.namePatterns) {
      const m = pat.exec(name);
      if (m) {
        matchedPrimary = rule.canonicalValue;
        subDimension = m[0].replace(/^[_\-\s]+|[_\-\s]+$/g, "");
        break;
      }
    }
    if (matchedPrimary) break;
  }

  if (!subDimension) {
    const descriptive = tokens.find(
      (t) =>
        !/^(?:sp|ads?|v\d+|\d{4}|q[1-4]|prospecting|retargeting|asc|cbo|abo|us|uk|au|en|meta|fb|ig|tt|static|video|vid|ugc)$/i.test(
          t,
        ) && t.length >= 4,
    );
    subDimension = descriptive ?? tokens[0] ?? "General";
  }

  return { tokens, format, subDimension, matchedPrimary };
}

function classifyFromContent(
  content: EntityContentPayload | undefined,
  rules: BrandDimensionRule[],
): { value: string; evidence: string; confidence: number } | null {
  if (!content) return null;
  const corpus = [content.title, content.body, content.cta, content.linkUrl, content.transcript]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .join(" ");
  if (!corpus) return null;

  for (const rule of rules) {
    for (const pat of rule.contentPatterns) {
      const m = pat.exec(corpus);
      if (m) {
        return {
          value: rule.canonicalValue,
          evidence: `inferred from content ("${m[0].slice(0, 40)}")`,
          confidence: 0.85,
        };
      }
    }
  }
  return null;
}

/**
 * Bounded, tenant-scoped per-entity enrichment cache so each (spaceId, connector, entityId)
 * is classified once and reused across turns without re-fetching or re-classifying.
 */
export class EntityEnrichmentCache {
  private readonly store = new Map<string, Omit<EnrichedEntityRecord, keyof RawConnectorEntity>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  private key(spaceId: string, connector: string, entityId: string): string {
    return `${spaceId}::${connector}::${entityId}`;
  }

  enrich(
    spaceId: string,
    entity: RawConnectorEntity,
    rules: BrandDimensionRule[],
  ): EnrichedEntityRecord {
    const k = this.key(spaceId, entity.connector, entity.id);
    const cached = this.store.get(k);
    if (cached) {
      // Refresh LRU position
      this.store.delete(k);
      this.store.set(k, cached);
      return { ...entity, ...cached };
    }

    const parsed = parseEntityNamingTokens(entity.name, rules);
    let enriched: Omit<EnrichedEntityRecord, keyof RawConnectorEntity>;

    if (parsed.matchedPrimary) {
      enriched = {
        primaryValue: parsed.matchedPrimary,
        subDimension: parsed.subDimension,
        format: parsed.format,
        provenance: "named",
        confidence: 0.95,
        evidence: `from name ("${parsed.subDimension}")`,
      };
    } else {
      const fromContent = classifyFromContent(entity.content, rules);
      if (fromContent) {
        enriched = {
          primaryValue: fromContent.value,
          subDimension: parsed.subDimension,
          format: parsed.format,
          provenance: "inferred",
          confidence: fromContent.confidence,
          evidence: fromContent.evidence,
        };
      } else {
        enriched = {
          primaryValue: "Untagged",
          subDimension: parsed.subDimension,
          format: parsed.format,
          provenance: "unclassified",
          confidence: 0,
          evidence: "no naming or content match",
        };
      }
    }

    this.store.set(k, enriched);
    if (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest) this.store.delete(oldest);
    }
    return { ...entity, ...enriched };
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

/**
 * Compute a full-population dimensional rollup including $0-conversion waste,
 * hit rate (winning entities / tested entities), prior-period delta, provenance mix,
 * and sample-size confidence.
 */
export function computeDimensionalRollup(
  entities: EnrichedEntityRecord[],
  options: { targetCac?: number; totalAccountSpend?: number } = {},
): DimensionalRollup {
  const active = entities.filter((e) => e.spend > 0 || e.conversions > 0);
  const coveredSpend = active.reduce((acc, e) => acc + e.spend, 0);
  const totalSpend = Math.max(coveredSpend, options.totalAccountSpend ?? coveredSpend);
  const targetCac = options.targetCac ?? 300;

  const byValue = new Map<string, EnrichedEntityRecord[]>();
  for (const e of active) {
    const list = byValue.get(e.primaryValue) ?? [];
    list.push(e);
    byValue.set(e.primaryValue, list);
  }

  let untaggedSpend = 0;
  let totalZeroConvSpend = 0;
  const buckets: DimensionalBucketSummary[] = [];

  for (const [value, items] of byValue.entries()) {
    const spend = items.reduce((s, e) => s + e.spend, 0);
    const conversions = items.reduce((s, e) => s + e.conversions, 0);
    const priorSpend = items.reduce((s, e) => s + (e.priorSpend ?? 0), 0);
    const priorConversions = items.reduce((s, e) => s + (e.priorConversions ?? 0), 0);
    const zeroConvSpend = items.filter((e) => e.conversions === 0).reduce((s, e) => s + e.spend, 0);
    totalZeroConvSpend += zeroConvSpend;
    if (value === "Untagged") untaggedSpend += spend;

    const cac = conversions > 0 ? Math.round(spend / conversions) : null;
    const priorCac = priorConversions > 0 ? Math.round(priorSpend / priorConversions) : null;
    const cacDeltaPct =
      cac !== null && priorCac !== null && priorCac > 0
        ? Math.round(((cac - priorCac) / priorCac) * 100)
        : null;

    const winnerCount = items.filter(
      (e) => e.conversions > 0 && e.spend / e.conversions <= targetCac,
    ).length;
    const hitRatePct = items.length > 0 ? Math.round((winnerCount / items.length) * 100) : 0;

    // Pick highest-spend sub-dimension and format as the headline driver
    const subSpend = new Map<string, number>();
    const fmtSpend = new Map<string, number>();
    for (const e of items) {
      subSpend.set(e.subDimension, (subSpend.get(e.subDimension) ?? 0) + e.spend);
      fmtSpend.set(e.format, (fmtSpend.get(e.format) ?? 0) + e.spend);
    }
    const topSubDimension =
      [...subSpend.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "General";
    const topFormat = [...fmtSpend.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Mixed";

    const namedCount = items.filter((e) => e.provenance === "named").length;
    const inferredCount = items.filter((e) => e.provenance === "inferred").length;
    const sampleConfidence: "high" | "medium" | "low" =
      conversions >= 20 ? "high" : conversions >= 10 ? "medium" : "low";

    buckets.push({
      value,
      spend: Math.round(spend),
      spendSharePct: totalSpend > 0 ? Math.round((spend / totalSpend) * 100) : 0,
      conversions,
      cac,
      priorCac,
      cacDeltaPct,
      testedCount: items.length,
      winnerCount,
      hitRatePct,
      zeroConvSpend: Math.round(zeroConvSpend),
      topSubDimension,
      topFormat,
      namedCount,
      inferredCount,
      sampleConfidence,
    });
  }

  buckets.sort((a, b) => b.spend - a.spend);

  return {
    totalSpend: Math.round(totalSpend),
    coveredSpend: Math.round(coveredSpend),
    coveragePct: totalSpend > 0 ? Number((coveredSpend / totalSpend).toFixed(4)) : 1,
    untaggedSpend: Math.round(untaggedSpend),
    untaggedSpendPct: totalSpend > 0 ? Number((untaggedSpend / totalSpend).toFixed(4)) : 0,
    totalZeroConvSpend: Math.round(totalZeroConvSpend),
    totalEntities: active.length,
    buckets,
  };
}

/**
 * Deterministic Eval-E gate (0-10, pass >= 8 + 0 hard fails) for dimensional answers.
 */
export function evaluateEnrichedRollup(
  rollup: DimensionalRollup,
  options: { contentEndpointAvailable: boolean; contentInspected?: boolean },
): EvalEResult {
  const hardFails: string[] = [];

  // 1. Population coverage (>= 95%)
  const populationCoverage = rollup.coveragePct >= 0.95 ? 2 : rollup.coveragePct >= 0.8 ? 1 : 0;
  if (rollup.coveragePct < 0.8) {
    hardFails.push(
      `Silent sample truncation: only ${Math.round(rollup.coveragePct * 100)}% of active spend covered.`,
    );
  }

  // 2. Enrichment honesty: Untagged is a valid spend category once available naming + content
  // have been inspected. Only penalize/hard-fail when content exists but was never inspected.
  const skippedContentInspection =
    options.contentEndpointAvailable &&
    options.contentInspected === false &&
    rollup.untaggedSpendPct > 0.15;
  const enrichmentResolution = skippedContentInspection ? 0 : 2;
  if (skippedContentInspection) {
    hardFails.push(
      `Uninspected Untagged bucket: ${Math.round(rollup.untaggedSpendPct * 100)}% of spend left untagged without inspecting available content.`,
    );
  }

  // 3. Sub-dimension & format nuance
  const hasNuance = rollup.buckets.some(
    (b) => b.value !== "Untagged" && b.topSubDimension !== "General" && b.topFormat !== "Mixed",
  );
  const subDimensionNuance = hasNuance ? 2 : rollup.buckets.length > 0 ? 1 : 0;

  // 4. Hit rate & sample-size rigor
  const hasHitRate = rollup.buckets.every(
    (b) => b.testedCount > 0 && b.sampleConfidence !== undefined,
  );
  const hitRateAndSampleRigor = hasHitRate ? 2 : 0;

  // 5. Prior-period baseline & $0-conv waste visibility
  const hasBaseline = rollup.buckets.some((b) => b.priorCac !== null);
  const baselineAndWaste = hasBaseline ? 2 : 1;

  const score =
    populationCoverage +
    enrichmentResolution +
    subDimensionNuance +
    hitRateAndSampleRigor +
    baselineAndWaste;

  return {
    score,
    maxScore: 10,
    passed: score >= 8 && hardFails.length === 0,
    hardFails,
    breakdown: {
      populationCoverage,
      enrichmentResolution,
      subDimensionNuance,
      hitRateAndSampleRigor,
      baselineAndWaste,
    },
  };
}

/**
 * Deterministic Eval-A gate for governed actions and opt-in routines.
 */
export function evaluateActionGovernance(params: {
  actions: Array<{ entity?: string; impact?: string; gated?: boolean }>;
  routineOptIn: boolean;
}): EvalAResult {
  const violations: string[] = [];
  for (const act of params.actions) {
    if (!act.entity || !act.entity.trim()) {
      violations.push("Suggested action is missing target entity ID/name.");
    }
    if (!act.impact || !act.impact.trim()) {
      violations.push("Suggested action is missing quantified $ or metric impact.");
    }
    if (act.gated !== true) {
      violations.push("Mutating action attempted to bypass the Action Gate.");
    }
  }
  if (!params.routineOptIn) {
    violations.push("Routine must be strictly opt-in (never auto-scheduled without user click).");
  }
  return { passed: violations.length === 0, violations };
}
