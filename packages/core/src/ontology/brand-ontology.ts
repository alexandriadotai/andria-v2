import type { BrandAngleOntologyEntry } from "../enrichment/creative-enrichment.js";

export type ConnectorRole = "ad_channel" | "anchor_truth" | "crm" | "ecommerce";

export interface OntologyConversionCandidate {
  rawAction: string;
  totalCount: number;
  /** Catch-all aggregate buckets (e.g. offsite_conversion.fb_pixel_custom, all_conversions) must NEVER calibrate as paid_acquisition. */
  isCatchAllBucket?: boolean;
}

export interface OntologyProposal {
  connector: string;
  role: ConnectorRole;
  proposedAt: string;
  conversionCandidates?: OntologyConversionCandidate[];
  anchorEvent?: {
    rawEvent: string;
    totalCount: number;
    windowStart: string;
    windowEnd: string;
  };
}

export interface ConnectorMetricMapping {
  connector: string;
  rawAction: string | null;
  status: "calibrated" | "uncalibrated" | "operator_confirmed";
  ratioToAnchor?: number | null;
  calibratedAt?: string;
  reason?: string;
}

export interface AnchorTruthConfig {
  connector: string;
  rawEvent: string;
  lastObservedCount: number;
  windowStart: string;
  windowEnd: string;
}

export interface MultiConnectorBrandOntology {
  version: 1;
  spaceId: string;
  updatedAt: string;
  anchorTruth: AnchorTruthConfig | null;
  /** Per-connector mapping for canonical paid_acquisition (meta_ads, google_ads, tiktok_ads, etc.). */
  acquisitionMappings: Record<string, ConnectorMetricMapping>;
  /** Brand-wide closed taxonomy of 5–8 strategic creative angles shared across all channels. */
  canonicalAngles: BrandAngleOntologyEntry[];
  /** Latest discovery proposal received from each connected System of Record. */
  proposals: Record<string, OntologyProposal>;
}

const CATCH_ALL_ACTIONS = new Set([
  "offsite_conversion.fb_pixel_custom",
  "all_conversions",
  "actions",
]);

const NON_ACQUISITION_ACTIONS = new Set([
  "link_click",
  "landing_page_view",
  "omni_landing_page_view",
  "page_engagement",
  "post_engagement",
  "post_reaction",
  "comment",
  "post",
  "video_view",
  "view_content",
  "omni_view_content",
  "offsite_conversion.fb_pixel_view_content",
  "add_to_cart",
  "omni_add_to_cart",
  "offsite_conversion.fb_pixel_add_to_cart",
  "initiate_checkout",
  "omni_initiated_checkout",
  "offsite_conversion.fb_pixel_initiate_checkout",
  "onsite_conversion.post_save",
]);

export function isCatchAllConversionBucket(rawAction: string): boolean {
  const norm = rawAction.trim().toLowerCase();
  return CATCH_ALL_ACTIONS.has(norm);
}

function isEligibleAcquisitionAction(candidate: OntologyConversionCandidate): boolean {
  if (candidate.isCatchAllBucket) return false;
  if (candidate.totalCount <= 0) return false;
  const norm = candidate.rawAction.trim().toLowerCase();
  if (!norm || isCatchAllConversionBucket(norm) || NON_ACQUISITION_ACTIONS.has(norm)) return false;
  // Explicit acquisition signals across Meta, Google Ads, TikTok, etc.
  return (
    norm === "purchase" ||
    norm === "omni_purchase" ||
    norm === "offsite_conversion.fb_pixel_purchase" ||
    norm === "subscribe_total" ||
    norm === "subscribe_website" ||
    norm.startsWith("offsite_conversion.custom.") ||
    norm.includes("purchase") ||
    norm.includes("subscri") ||
    norm.includes("order_paid") ||
    norm.includes("conversion")
  );
}

function acquisitionPriorityScore(rawAction: string): number {
  const norm = rawAction.trim().toLowerCase();
  if (norm === "subscribe_total" || norm === "subscribe_website") return 100;
  if (norm === "offsite_conversion.fb_pixel_purchase" || norm === "omni_purchase" || norm === "purchase") return 95;
  if (norm.startsWith("offsite_conversion.custom.")) return 90;
  if (norm.includes("subscri") || norm.includes("order_paid") || norm.includes("purchase")) return 80;
  return 50;
}

export function createEmptyBrandOntology(spaceId: string, nowIso = new Date().toISOString()): MultiConnectorBrandOntology {
  return {
    version: 1,
    spaceId,
    updatedAt: nowIso,
    anchorTruth: null,
    acquisitionMappings: {},
    canonicalAngles: [],
    proposals: {},
  };
}

/**
 * Cross-system Ontology Reconciler:
 * Merges proposals from any number of connected Systems of Record (Meta, Google Ads, TikTok, PostHog, Stripe, Shopify),
 * calibrates each ad channel's paid_acquisition action against the brand's Anchor Truth, and NEVER falls back to catch-all buckets.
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

  const acquisitionMappings: Record<string, ConnectorMetricMapping> = { ...existing.acquisitionMappings };

  for (const prop of Object.values(proposals)) {
    if (prop.role !== "ad_channel") continue;
    const prior = acquisitionMappings[prop.connector];
    if (prior?.status === "operator_confirmed") continue;

    const eligible = (prop.conversionCandidates ?? []).filter(isEligibleAcquisitionAction);
    if (eligible.length === 0) {
      acquisitionMappings[prop.connector] = {
        connector: prop.connector,
        rawAction: null,
        status: "uncalibrated",
        ratioToAnchor: null,
        calibratedAt: nowIso,
        reason: "No specific non-catch-all acquisition action observed (refusing generic catch-all buckets like fb_pixel_custom).",
      };
      continue;
    }

    if (anchorTruth && anchorTruth.lastObservedCount > 0) {
      // Cross-system calibration: channel conversions must be plausible relative to brand anchor truth (0.02x .. 1.35x)
      const plausible = eligible
        .map((c) => ({
          candidate: c,
          ratio: c.totalCount / anchorTruth!.lastObservedCount,
          priority: acquisitionPriorityScore(c.rawAction),
        }))
        .filter((x) => x.ratio >= 0.02 && x.ratio <= 1.35)
        .sort((a, b) => {
          if (b.priority !== a.priority) return b.priority - a.priority;
          return Math.abs(1 - a.ratio) - Math.abs(1 - b.ratio);
        });

      if (plausible.length > 0) {
        const best = plausible[0]!;
        acquisitionMappings[prop.connector] = {
          connector: prop.connector,
          rawAction: best.candidate.rawAction,
          status: "calibrated",
          ratioToAnchor: Math.round(best.ratio * 1000) / 1000,
          calibratedAt: nowIso,
          reason: `Calibrated against ${anchorTruth.connector}.${anchorTruth.rawEvent} (${best.candidate.totalCount} vs ${anchorTruth.lastObservedCount}, ratio ${(best.ratio * 100).toFixed(1)}%).`,
        };
      } else {
        acquisitionMappings[prop.connector] = {
          connector: prop.connector,
          rawAction: null,
          status: "uncalibrated",
          ratioToAnchor: null,
          calibratedAt: nowIso,
          reason: `No candidate action matched ${anchorTruth.connector}.${anchorTruth.rawEvent} (${anchorTruth.lastObservedCount}) within plausible bounds (2%–135%).`,
        };
      }
    } else {
      // Without an anchor truth yet, only calibrate explicit standard purchase/subscribe events — never custom or catch-all guesses
      const standard = eligible
        .filter((c) => {
          const n = c.rawAction.trim().toLowerCase();
          return n === "purchase" || n === "omni_purchase" || n === "offsite_conversion.fb_pixel_purchase" || n === "subscribe_total" || n === "subscribe_website";
        })
        .sort((a, b) => acquisitionPriorityScore(b.rawAction) - acquisitionPriorityScore(a.rawAction));
      if (standard.length > 0) {
        const best = standard[0]!;
        acquisitionMappings[prop.connector] = {
          connector: prop.connector,
          rawAction: best.rawAction,
          status: "calibrated",
          ratioToAnchor: null,
          calibratedAt: nowIso,
          reason: `Calibrated on standard acquisition event ${best.rawAction} (no backend anchor connected yet).`,
        };
      } else {
        acquisitionMappings[prop.connector] = {
          connector: prop.connector,
          rawAction: null,
          status: "uncalibrated",
          ratioToAnchor: null,
          calibratedAt: nowIso,
          reason: "Only custom events present and no anchor truth (PostHog/Stripe/Shopify) connected to calibrate against.",
        };
      }
    }
  }

  return {
    ...existing,
    updatedAt: nowIso,
    anchorTruth,
    acquisitionMappings,
    proposals,
  };
}

export interface EvalOInput {
  ontology: MultiConnectorBrandOntology;
  /** Observed conversions published into ad-channel warehouse tables per connector. */
  publishedChannelConversions: Record<string, number>;
  /** Distinct non-pending angles assigned to creatives in this sync. */
  assignedAngles: readonly string[];
}

export interface EvalOReport {
  passed: boolean;
  calibratedConnectors: number;
  uncalibratedConnectors: number;
  canonicalAngleCount: number;
  outOfTaxonomyAngles: string[];
  hardFails: string[];
}

/**
 * System-level Eval-O (Ontology Governance & Calibration Gate):
 * Hard-fails if any uncalibrated connector fabricates conversions/CAC, maps to a catch-all bucket,
 * drifts >1.5x above anchor truth without operator confirmation, or emits angles outside the closed taxonomy.
 */
export function evaluateBrandOntology(input: EvalOInput): EvalOReport {
  const hardFails: string[] = [];
  let calibratedConnectors = 0;
  let uncalibratedConnectors = 0;

  for (const [connector, mapping] of Object.entries(input.ontology.acquisitionMappings)) {
    const published = input.publishedChannelConversions[connector] ?? 0;
    if (mapping.status === "uncalibrated") {
      uncalibratedConnectors += 1;
      if (published > 0) {
        hardFails.push(`Connector ${connector} is uncalibrated but published ${published} conversions (would fabricate CAC).`);
      }
    } else {
      calibratedConnectors += 1;
      if (mapping.rawAction && isCatchAllConversionBucket(mapping.rawAction)) {
        hardFails.push(`Connector ${connector} mapped to forbidden catch-all bucket ${mapping.rawAction}.`);
      }
      if (mapping.status !== "operator_confirmed" && mapping.ratioToAnchor != null && mapping.ratioToAnchor > 1.5) {
        hardFails.push(`Connector ${connector} conversion ratio to anchor truth is ${mapping.ratioToAnchor}x (>1.5x ceiling).`);
      }
    }
  }

  const outOfTaxonomyAngles: string[] = [];
  if (input.ontology.canonicalAngles.length > 0) {
    const allowed = new Set(
      input.ontology.canonicalAngles.map((a) => a.canonicalAngle.trim().toLowerCase()),
    );
    allowed.add("new candidate");
    allowed.add("pending enrichment");
    for (const angle of input.assignedAngles) {
      const norm = angle.trim().toLowerCase();
      if (norm && !allowed.has(norm)) {
        outOfTaxonomyAngles.push(angle);
      }
    }
    if (outOfTaxonomyAngles.length > 0) {
      hardFails.push(`Assigned angles outside closed brand taxonomy: ${outOfTaxonomyAngles.slice(0, 5).join(", ")}`);
    }
  }

  return {
    passed: hardFails.length === 0,
    calibratedConnectors,
    uncalibratedConnectors,
    canonicalAngleCount: input.ontology.canonicalAngles.length,
    outOfTaxonomyAngles,
    hardFails,
  };
}
