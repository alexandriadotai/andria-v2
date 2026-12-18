import type { BrandAngleOntologyEntry } from "../enrichment/creative-enrichment.js";
import { DEFAULT_CANONICAL_DELIVERY_IDENTITIES } from "../enrichment/creative-enrichment.js";

type ConnectorRole = "ad_channel" | "anchor_truth" | "crm" | "ecommerce";

type AttributionWindow =
  | "7d_click"
  | "1d_click"
  | "28d_click"
  | "1d_view"
  | "7d_view"
  | "7d_click_1d_view"
  | "default"
  | (string & {});

interface MetricScope {
  spaceId: string;
  connector: string;
  accountId?: string | null;
}

interface OntologyConversionCandidate {
  rawAction: string;
  totalCount: number;
  /** Observed per-window counts for this raw action (e.g. { "7d_click": 42, "1d_view": 53 }). */
  windowCounts?: Record<string, number>;
  /** Catch-all aggregate buckets (e.g. offsite_conversion.fb_pixel_custom, all_conversions) must NEVER be used as paid_acquisition. */
  isCatchAllBucket?: boolean;
}

export interface OntologyProposal {
  connector: string;
  role: ConnectorRole;
  proposedAt: string;
  accountId?: string | null;
  availableAttributionWindows?: string[];
  conversionCandidates?: OntologyConversionCandidate[];
  anchorEvent?: {
    rawEvent: string;
    totalCount: number;
    windowStart: string;
    windowEnd: string;
  };
}

export interface RevenueProperties {
  customer: string;
  amount: string;
  currency: string;
  unitsPerMajor: number;
}

export function validateRevenueProperties(properties: RevenueProperties) {
  const fields = [properties.customer, properties.amount, properties.currency];
  if (
    !fields.every(
      (field) => typeof field === "string" && /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(field),
    ) ||
    !Number.isSafeInteger(properties.unitsPerMajor) ||
    properties.unitsPerMajor < 1
  )
    throw new Error(
      "Specify customer, amount and currency identifiers using letters, digits, underscores or $, with no leading digit, and positive units per major currency unit.",
    );
}

export interface ConnectorMetricMapping {
  revenueProperties?: RevenueProperties;
  connector: string;
  /** Canonical business metric name (e.g. "Subscription_Created", "Order_Paid"). */
  metricName?: string | null;
  /** Exact provider raw action identifier (e.g. "offsite_conversion.custom.<id>"). */
  rawAction: string | null;
  /** Governed attribution window (e.g. "7d_click", "1d_click"). Never silently fall back to default attribution. */
  attributionWindow?: AttributionWindow | null;
  /** Explicit brand/connector/account scope for this governed definition. */
  scope?: MetricScope;
  /**
   * Governance status:
   * - "operator_confirmed": explicitly governed brand metric identity + attribution window.
   * - "uncalibrated": no governed metric definition persisted yet (CAC must be blocked).
   */
  status: "operator_confirmed" | "uncalibrated";
  definedBy?: string | null;
  definedAt?: string;
  definitionVersion?: string;
  reason?: string;
}

interface AnchorTruthConfig {
  connector: string;
  rawEvent: string;
  lastObservedCount: number;
  windowStart: string;
  windowEnd: string;
}

export interface CreativeGoldExample {
  source: string;
  assetKey: string;
  dimension: "angle" | "format";
  expected: string;
}

interface MetricDefinitionEntry {
  id: string;
  topic: string;
  canonicalName: string;
  aliases: string[];
  source: string;
  formula: string;
  distinctFrom?: string[];
  notes?: string;
}

interface CacDefinitionConfig {
  mediaOnlyFormula: string;
  fullyLoadedFormula: string;
  fixedOverheadAllocation?: string;
  attributionBasis?: string;
  cuts?: string[];
}

interface BusinessLineMapping {
  businessLine: string;
  products: string[];
  aliases?: string[];
  keepSeparateFrom?: string[];
  notes?: string;
}

export interface MultiConnectorBrandOntology {
  creativeGold?: CreativeGoldExample[];
  version: 1;
  spaceId: string;
  updatedAt: string;
  anchorTruth: AnchorTruthConfig | null;
  /** Per-connector governed mapping for canonical paid_acquisition (meta_ads, google_ads, tiktok_ads, etc.). */
  acquisitionMappings: Record<string, ConnectorMetricMapping>;
  /** Brand-wide closed taxonomy of 5–8 strategic creative angles shared across all channels. */
  canonicalAngles: BrandAngleOntologyEntry[];
  /** Brand-owned account/page/handle IDs across ad connectors for deterministic Partnership vs Brand Handle resolution. */
  brandHandles?: string[];
  /** Brand-wide closed delivery identity taxonomy (Brand Handle vs Partnership / Creator). */
  canonicalDeliveryIdentities?: readonly ("Brand Handle" | "Partnership / Creator")[];
  /** Governed metric definitions (e.g. Google Ads impression share, attribution, lead stages). */
  metricDefinitions?: Record<string, MetricDefinitionEntry>;
  /** Governed CAC definitions (media-only vs fully loaded, overhead allocation, attribution basis). */
  cacDefinitions?: CacDefinitionConfig;
  /** Governed product-to-business-line mapping and separation rules. */
  businessLineMappings?: Record<string, BusinessLineMapping>;
  /** Latest discovery proposal received from each connected System of Record (discovery metadata only). */
  proposals: Record<string, OntologyProposal>;
}

/**
 * Standard Google Ads API Search impression share metric definitions.
 * Kept distinct so eligible-auction share is never confused with received-impression position share.
 */
export function createDefaultGoogleAdsImpressionShareDefinitions(): Record<
  string,
  MetricDefinitionEntry
> {
  return {
    search_impression_share: {
      id: "ONT-GADS-IS-01",
      topic: "impression_share",
      canonicalName: "search_impression_share",
      aliases: ["search IS", "impression share", "overall impression share"],
      source: "google_ads",
      formula: "received Search impressions / estimated eligible Search impressions (any position)",
      distinctFrom: ["search_absolute_top_impression_share", "absolute_top_impression_percentage"],
    },
    search_absolute_top_impression_share: {
      id: "ONT-GADS-IS-02",
      topic: "impression_share",
      canonicalName: "search_absolute_top_impression_share",
      aliases: [
        "abs impr share",
        "abs top IS",
        "absolute top impression share",
        "search abs top IS",
      ],
      source: "google_ads",
      formula:
        "received Search impressions in the very first position above organic results / estimated eligible Search top impressions",
      distinctFrom: ["search_impression_share", "absolute_top_impression_percentage"],
      notes: "Measures eligible auctions won in position #1, not share of received impressions.",
    },
    absolute_top_impression_percentage: {
      id: "ONT-GADS-IS-03",
      topic: "impression_share",
      canonicalName: "absolute_top_impression_percentage",
      aliases: ["impr. (abs. top) %", "abs top %", "absolute top impression percentage"],
      source: "google_ads",
      formula: "impressions in the very first position / total received impressions",
      distinctFrom: ["search_absolute_top_impression_share"],
      notes: "Denominator is received impressions, not eligible auctions.",
    },
    search_budget_lost_impression_share: {
      id: "ONT-GADS-IS-04",
      topic: "impression_share",
      canonicalName: "search_budget_lost_impression_share",
      aliases: ["lost IS (budget)", "budget lost impression share", "search lost IS budget"],
      source: "google_ads",
      formula:
        "eligible Search auctions lost due to insufficient daily budget / eligible Search impressions",
      distinctFrom: ["search_rank_lost_impression_share"],
    },
    search_rank_lost_impression_share: {
      id: "ONT-GADS-IS-05",
      topic: "impression_share",
      canonicalName: "search_rank_lost_impression_share",
      aliases: ["lost IS (rank)", "rank lost impression share", "search lost IS rank"],
      source: "google_ads",
      formula:
        "eligible Search auctions lost due to low Ad Rank (bid and Quality Score) / eligible Search impressions",
      distinctFrom: ["search_budget_lost_impression_share"],
    },
    search_budget_lost_absolute_top_impression_share: {
      id: "ONT-GADS-IS-06",
      topic: "impression_share",
      canonicalName: "search_budget_lost_absolute_top_impression_share",
      aliases: ["lost abs top IS (budget)", "budget lost abs top impression share"],
      source: "google_ads",
      formula:
        "eligible Search absolute top auctions lost due to insufficient daily budget / eligible Search top impressions",
      distinctFrom: ["search_rank_lost_absolute_top_impression_share"],
    },
    search_rank_lost_absolute_top_impression_share: {
      id: "ONT-GADS-IS-07",
      topic: "impression_share",
      canonicalName: "search_rank_lost_absolute_top_impression_share",
      aliases: ["lost abs top IS (rank)", "rank lost abs top impression share"],
      source: "google_ads",
      formula:
        "eligible Search absolute top auctions lost due to low Ad Rank / eligible Search top impressions",
      distinctFrom: ["search_budget_lost_absolute_top_impression_share"],
    },
  };
}

export function resolveMetricDefinition(
  ontology: MultiConnectorBrandOntology,
  term: string,
): MetricDefinitionEntry | null {
  const norm = term.trim().toLowerCase();
  if (!norm) return null;
  const defs = {
    ...createDefaultGoogleAdsImpressionShareDefinitions(),
    ...(ontology.metricDefinitions ?? {}),
  };
  for (const entry of Object.values(defs)) {
    if (
      entry.canonicalName.toLowerCase() === norm ||
      entry.id.toLowerCase() === norm ||
      entry.aliases.some((alias) => alias.toLowerCase() === norm)
    ) {
      return entry;
    }
  }
  return null;
}

export function resolveBusinessLine(
  ontology: MultiConnectorBrandOntology,
  term: string,
): BusinessLineMapping | null {
  const norm = term.trim().toLowerCase();
  if (!norm || !ontology.businessLineMappings) return null;
  for (const mapping of Object.values(ontology.businessLineMappings)) {
    if (
      mapping.businessLine.toLowerCase() === norm ||
      mapping.products.some((p) => p.toLowerCase() === norm) ||
      (mapping.aliases ?? []).some((a) => a.toLowerCase() === norm)
    ) {
      return mapping;
    }
  }
  return null;
}

const CATCH_ALL_ACTIONS = new Set([
  "offsite_conversion.fb_pixel_custom",
  "all_conversions",
  "actions",
]);

export function isCatchAllConversionBucket(rawAction: string): boolean {
  const norm = rawAction.trim().toLowerCase();
  return CATCH_ALL_ACTIONS.has(norm);
}

export function createEmptyBrandOntology(
  spaceId: string,
  nowIso = new Date().toISOString(),
): MultiConnectorBrandOntology {
  return {
    version: 1,
    spaceId,
    updatedAt: nowIso,
    anchorTruth: null,
    acquisitionMappings: {},
    canonicalAngles: [],
    brandHandles: [],
    canonicalDeliveryIdentities: [...DEFAULT_CANONICAL_DELIVERY_IDENTITIES],
    proposals: {},
  };
}

export function computeOntologyMetricSignature(
  ontology: MultiConnectorBrandOntology,
  connector: string,
): string {
  const m = ontology.acquisitionMappings[connector];
  if (!m || m.status !== "operator_confirmed" || !m.rawAction || !m.attributionWindow) {
    return connector.trim().toLowerCase() + "|uncalibrated";
  }
  const acct = m.scope?.accountId?.trim() ?? "*";
  const metric = (m.metricName ?? "").trim();
  return [
    connector.trim().toLowerCase(),
    "operator_confirmed",
    metric,
    m.rawAction.trim().toLowerCase(),
    m.attributionWindow.trim().toLowerCase(),
    acct,
  ].join("|");
}

export interface SetGovernedMetricInput {
  revenueProperties?: RevenueProperties;
  connector: string;
  metricName: string;
  rawAction: string;
  attributionWindow: AttributionWindow;
  accountId?: string | null;
  definedBy?: string | null;
  reason?: string;
}

/**
 * Persist an explicit, scoped brand metric identity and attribution window as data.
 * Rejects forbidden catch-all buckets and empty fields.
 */
export function setGovernedMetricDefinition(
  existing: MultiConnectorBrandOntology,
  input: SetGovernedMetricInput,
  nowIso = new Date().toISOString(),
): MultiConnectorBrandOntology {
  const connector = input.connector.trim().toLowerCase();
  const metricName = input.metricName.trim();
  const rawAction = input.rawAction.trim();
  const attributionWindow = input.attributionWindow.trim();
  if (!connector) throw new Error("connector is required for a governed metric definition.");
  if (!metricName) throw new Error("metricName is required for a governed metric definition.");
  if (!rawAction) throw new Error("rawAction is required for a governed metric definition.");
  if (!attributionWindow) {
    throw new Error("attributionWindow is required for a governed metric definition.");
  }
  if (isCatchAllConversionBucket(rawAction)) {
    throw new Error(
      'Forbidden catch-all bucket "' +
        rawAction +
        '" cannot be saved as a governed acquisition metric.',
    );
  }

  const accountId = input.accountId?.trim() || null;
  const prior = existing.acquisitionMappings[connector];
  const sameEvent =
    prior?.status === "operator_confirmed" &&
    prior.rawAction === rawAction &&
    (prior.scope?.accountId ?? null) === accountId;
  const revenue = input.revenueProperties ?? (sameEvent ? prior.revenueProperties : undefined);
  if (revenue) validateRevenueProperties(revenue);
  const mapping: ConnectorMetricMapping = {
    ...(revenue ? { revenueProperties: revenue } : {}),
    connector,
    metricName,
    rawAction,
    attributionWindow,
    scope: {
      spaceId: existing.spaceId,
      connector,
      accountId,
    },
    status: "operator_confirmed",
    definedBy: input.definedBy?.trim() || "operator",
    definedAt: nowIso,
    reason:
      input.reason?.trim() ||
      "Governed " +
        metricName +
        " (" +
        rawAction +
        ", " +
        attributionWindow +
        ") saved for " +
        connector +
        ".",
  };
  const next: MultiConnectorBrandOntology = {
    ...existing,
    updatedAt: nowIso,
    acquisitionMappings: {
      ...existing.acquisitionMappings,
      [connector]: mapping,
    },
  };
  mapping.definitionVersion = computeOntologyMetricSignature(next, connector);
  return next;
}

/**
 * Normalize legacy or persisted acquisition mappings:
 * Any legacy count-guessed "calibrated" mapping is downgraded to "uncalibrated".
 */
export function normalizeAcquisitionMapping(
  connector: string,
  mapping: ConnectorMetricMapping | undefined,
  nowIso = new Date().toISOString(),
): ConnectorMetricMapping {
  if (!mapping) {
    return {
      connector,
      metricName: null,
      rawAction: null,
      attributionWindow: null,
      status: "uncalibrated",
      reason:
        "No governed metric definition (rawAction + attributionWindow) persisted for this connector.",
    };
  }
  if (
    mapping.status === "operator_confirmed" &&
    mapping.rawAction &&
    !isCatchAllConversionBucket(mapping.rawAction) &&
    mapping.attributionWindow
  ) {
    return mapping;
  }
  return {
    connector,
    metricName: null,
    rawAction: null,
    attributionWindow: null,
    status: "uncalibrated",
    definedAt: nowIso,
    reason:
      mapping.status !== "uncalibrated"
        ? "Downgraded legacy or incomplete mapping; explicit governed metric definition (rawAction + attributionWindow) required."
        : mapping.reason || "No governed metric definition persisted for this connector.",
  };
}

/**
 * Cross-system Ontology Reconciler:
 * Records lossless discovery proposals from every connected System of Record and updates anchor truth metadata.
 * NEVER guesses or auto-calibrates paid_acquisition from aggregate count ratios or default attribution.
 * Only explicitly governed (operator_confirmed) definitions with a rawAction and attributionWindow are active.
 */
export function reconcileBrandOntology(
  existing: MultiConnectorBrandOntology,
  incomingProposals: readonly OntologyProposal[],
  nowIso = new Date().toISOString(),
): MultiConnectorBrandOntology {
  const proposals: Record<string, OntologyProposal> = { ...existing.proposals };
  let anchorTruth = existing.anchorTruth;

  for (const prop of incomingProposals) {
    proposals[prop.connector] = prop;
    if (prop.role === "anchor_truth" && prop.anchorEvent && prop.anchorEvent.totalCount > 0) {
      anchorTruth = {
        connector: prop.connector,
        rawEvent: prop.anchorEvent.rawEvent,
        lastObservedCount: prop.anchorEvent.totalCount,
        windowStart: prop.anchorEvent.windowStart,
        windowEnd: prop.anchorEvent.windowEnd,
      };
    }
  }

  const acquisitionMappings: Record<string, ConnectorMetricMapping> = {};
  for (const [connector, mapping] of Object.entries(existing.acquisitionMappings)) {
    acquisitionMappings[connector] = normalizeAcquisitionMapping(connector, mapping, nowIso);
  }

  for (const prop of Object.values(proposals)) {
    if (prop.role !== "ad_channel") continue;
    const prior = acquisitionMappings[prop.connector];
    if (prior?.status === "operator_confirmed" && prior.rawAction && prior.attributionWindow) {
      continue;
    }
    acquisitionMappings[prop.connector] = {
      connector: prop.connector,
      metricName: null,
      rawAction: null,
      attributionWindow: null,
      status: "uncalibrated",
      definedAt: nowIso,
      reason:
        "Ungoverned connector: raw actions preserved in warehouse, but paid_acquisition requires an explicit governed metric definition (rawAction + attributionWindow). Refusing count-ratio guessing.",
    };
  }

  return {
    ...existing,
    updatedAt: nowIso,
    anchorTruth,
    acquisitionMappings,
    proposals,
  };
}

export interface RawActionWithWindows {
  action_type: string;
  /** Provider default attribution value (NEVER substituted when a specific attributionWindow is governed). */
  value: number;
  /** Explicit per-attribution-window values preserved from provider payload (e.g. { "7d_click": 42, "1d_view": 53 }). */
  windows?: Record<string, number>;
}

export type GovernedCacStatus =
  | "governed"
  | "unsupported_uncalibrated"
  | "unsupported_missing_attribution_window";

interface GovernedActionResolution {
  supported: boolean;
  cacAllowed: boolean;
  conversions: number | null;
  status: GovernedCacStatus;
  metricName: string | null;
  rawAction: string | null;
  attributionWindow: string | null;
  reason?: string;
}

/**
 * Strictly resolve a row's governed acquisition conversion count from raw actions + attribution windows.
 * - Uncalibrated / ungoverned connector -> conversions=null, cacAllowed=false.
 * - Governed non-default attributionWindow (e.g. "7d_click") missing from raw payload -> conversions=null, cacAllowed=false (NEVER falls back to default action.value).
 */
export function resolveGovernedActionValue(
  rawActions: readonly RawActionWithWindows[],
  mapping: ConnectorMetricMapping | undefined,
  options: { payloadHasRequestedWindow?: boolean; accountId?: string | null } = {},
): GovernedActionResolution {
  if (
    !mapping ||
    mapping.status !== "operator_confirmed" ||
    !mapping.rawAction ||
    isCatchAllConversionBucket(mapping.rawAction) ||
    !mapping.attributionWindow
  ) {
    return {
      supported: false,
      cacAllowed: false,
      conversions: null,
      status: "unsupported_uncalibrated",
      metricName: mapping?.metricName ?? null,
      rawAction: mapping?.rawAction ?? null,
      attributionWindow: mapping?.attributionWindow ?? null,
      reason:
        "Connector has no governed acquisition metric definition (rawAction + attributionWindow).",
    };
  }
  const scopedAcct = mapping.scope?.accountId?.trim();
  const actualAcct = options.accountId?.trim();
  if (scopedAcct && actualAcct && scopedAcct.toLowerCase() !== actualAcct.toLowerCase()) {
    return {
      supported: false,
      cacAllowed: false,
      conversions: null,
      status: "unsupported_uncalibrated",
      metricName: mapping.metricName ?? null,
      rawAction: mapping.rawAction,
      attributionWindow: mapping.attributionWindow,
      reason:
        'Governed definition is scoped to account "' + scopedAcct + '", not "' + actualAcct + '".',
    };
  }

  const targetAction = mapping.rawAction.trim().toLowerCase();
  const targetWindow = mapping.attributionWindow.trim();
  const targetWindowLower = targetWindow.toLowerCase();
  const matched = rawActions.find((a) => a.action_type.trim().toLowerCase() === targetAction);

  if (targetWindowLower === "default") {
    return {
      supported: true,
      cacAllowed: true,
      conversions: matched ? matched.value : 0,
      status: "governed",
      metricName: mapping.metricName ?? null,
      rawAction: mapping.rawAction,
      attributionWindow: targetWindow,
    };
  }

  // Check if the matched action directly carries the governed attribution window
  if (matched?.windows) {
    const winMap = new Map<string, number>();
    for (const [winKey, winVal] of Object.entries(matched.windows)) {
      if (Number.isFinite(winVal)) winMap.set(winKey.trim().toLowerCase(), winVal);
    }
    if (winMap.has(targetWindowLower)) {
      return {
        supported: true,
        cacAllowed: true,
        conversions: winMap.get(targetWindowLower)!,
        status: "governed",
        metricName: mapping.metricName ?? null,
        rawAction: mapping.rawAction,
        attributionWindow: targetWindow,
      };
    }
    if (
      targetWindowLower === "7d_click_1d_view" &&
      winMap.has("7d_click") &&
      winMap.has("1d_view")
    ) {
      return {
        supported: true,
        cacAllowed: true,
        conversions: winMap.get("7d_click")! + winMap.get("1d_view")!,
        status: "governed",
        metricName: mapping.metricName ?? null,
        rawAction: mapping.rawAction,
        attributionWindow: targetWindow,
      };
    }
  }

  // If the requested attribution window was not returned by the source payload,
  // block CAC instead of silently falling back to default attribution.
  const anyRowHasWindow = rawActions.some(
    (a) =>
      a.windows && Object.keys(a.windows).some((k) => k.trim().toLowerCase() === targetWindowLower),
  );
  const windowConfirmedAvailable = Boolean(options.payloadHasRequestedWindow) || anyRowHasWindow;

  if (!windowConfirmedAvailable) {
    return {
      supported: false,
      cacAllowed: false,
      conversions: null,
      status: "unsupported_missing_attribution_window",
      metricName: mapping.metricName ?? null,
      rawAction: mapping.rawAction,
      attributionWindow: targetWindow,
      reason:
        'Required attribution window "' +
        targetWindow +
        '" is absent from raw connector payload; refusing default-attribution fallback.',
    };
  }

  // Window IS confirmed present in the sync payload; this specific row simply had 0 conversions under that window.
  return {
    supported: true,
    cacAllowed: true,
    conversions: 0,
    status: "governed",
    metricName: mapping.metricName ?? null,
    rawAction: mapping.rawAction,
    attributionWindow: targetWindow,
  };
}

interface EvalOInput {
  ontology: MultiConnectorBrandOntology;
  /** Observed conversions published into ad-channel warehouse tables per connector. */
  publishedChannelConversions: Record<string, number>;
  /** Count of warehouse rows with non-null CAC per connector. */
  publishedChannelCacRows?: Record<string, number>;
  /** Actual attribution window used when computing published conversions per connector. */
  publishedAttributionWindows?: Record<string, string | null>;
  /** Recorded ontologyMetricSignature stored on published warehouse tables per connector. */
  manifestSignatures?: Record<string, string | undefined>;
  /** Distinct non-pending angles assigned to creatives in this sync. */
  assignedAngles: readonly string[];
}

interface EvalOReport {
  passed: boolean;
  governedConnectors: number;
  uncalibratedConnectors: number;
  canonicalAngleCount: number;
  outOfTaxonomyAngles: string[];
  hardFails: string[];
}

/**
 * System-level Eval-O (Ontology Governance, Strict Attribution, & Freshness Gate):
 * Hard-fails if:
 * 1. Any ungoverned/uncalibrated connector publishes conversions or non-null CAC.
 * 2. Any mapping references a forbidden catch-all bucket.
 * 3. Published attribution window does not match the governed attributionWindow (e.g. fell back to default).
 * 4. Published warehouse table signature is stale relative to the current BrandOntology.
 * 5. Any assigned creative angle falls outside the brand's closed canonical taxonomy.
 */
export function evaluateBrandOntology(input: EvalOInput): EvalOReport {
  const hardFails: string[] = [];
  let governedConnectors = 0;
  let uncalibratedConnectors = 0;

  for (const [connector, mapping] of Object.entries(input.ontology.acquisitionMappings)) {
    const publishedConv = input.publishedChannelConversions[connector] ?? 0;
    const publishedCacRows = input.publishedChannelCacRows?.[connector] ?? 0;
    if (
      mapping.status !== "operator_confirmed" ||
      !mapping.rawAction ||
      !mapping.attributionWindow
    ) {
      uncalibratedConnectors += 1;
      if (publishedConv > 0 || publishedCacRows > 0) {
        hardFails.push(
          "Connector " +
            connector +
            " is uncalibrated/ungoverned but published " +
            publishedConv +
            " conversions (" +
            publishedCacRows +
            " CAC rows).",
        );
      }
    } else {
      governedConnectors += 1;
      if (isCatchAllConversionBucket(mapping.rawAction)) {
        hardFails.push(
          "Connector " +
            connector +
            " mapped to forbidden catch-all bucket " +
            mapping.rawAction +
            ".",
        );
      }
      if (input.publishedAttributionWindows && connector in input.publishedAttributionWindows) {
        const pubWin = input.publishedAttributionWindows[connector];
        if (
          (publishedConv > 0 || publishedCacRows > 0) &&
          (!pubWin ||
            pubWin.trim().toLowerCase() !== mapping.attributionWindow.trim().toLowerCase())
        ) {
          hardFails.push(
            "Connector " +
              connector +
              ' requires attribution window "' +
              mapping.attributionWindow +
              '" but published "' +
              (pubWin ?? "none") +
              '".',
          );
        }
      }
      if (input.manifestSignatures && connector in input.manifestSignatures) {
        const expectedSig = computeOntologyMetricSignature(input.ontology, connector);
        const actualSig = input.manifestSignatures[connector];
        if (!actualSig || actualSig !== expectedSig) {
          hardFails.push(
            "Connector " +
              connector +
              ' warehouse table signature is stale (found "' +
              (actualSig ?? "none") +
              '", expected "' +
              expectedSig +
              '").',
          );
        }
      }
    }
  }

  const outOfTaxonomyAngles: string[] = [];
  if (input.ontology.canonicalAngles.length > 0) {
    const allowed = new Set(
      input.ontology.canonicalAngles.map((a) => a.canonicalAngle.trim().toLowerCase()),
    );

    allowed.add("pending enrichment");
    for (const angle of input.assignedAngles) {
      const norm = angle.trim().toLowerCase();
      if (norm && !allowed.has(norm)) {
        outOfTaxonomyAngles.push(angle);
      }
    }
    if (outOfTaxonomyAngles.length > 0) {
      hardFails.push(
        "Assigned angles outside closed brand taxonomy: " +
          outOfTaxonomyAngles.slice(0, 5).join(", "),
      );
    }
  }

  return {
    passed: hardFails.length === 0,
    governedConnectors,
    uncalibratedConnectors,
    canonicalAngleCount: input.ontology.canonicalAngles.length,
    outOfTaxonomyAngles,
    hardFails,
  };
}
