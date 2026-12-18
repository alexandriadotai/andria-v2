import { describe, expect, it } from "vitest";
import { enrichCreativeAsset } from "../enrichment/creative-enrichment.js";
import type { MultiConnectorBrandOntology } from "./brand-ontology.js";
import {
  computeOntologyMetricSignature,
  createDefaultGoogleAdsImpressionShareDefinitions,
  createEmptyBrandOntology,
  evaluateBrandOntology,
  reconcileBrandOntology,
  resolveBusinessLine,
  resolveGovernedActionValue,
  resolveMetricDefinition,
  setGovernedMetricDefinition,
} from "./brand-ontology.js";

describe("Multi-connector BrandOntology, strict attribution, & Eval-O", () => {
  it("never guesses acquisition actions from count ratios and fails Eval-O if uncalibrated CAC is published", () => {
    const empty = createEmptyBrandOntology("space-brand-1", "2026-12-16T00:00:00.000Z");
    const reconciled = reconcileBrandOntology(
      empty,
      [
        {
          connector: "posthog",
          role: "anchor_truth",
          proposedAt: "2026-12-16T00:00:00.000Z",
          anchorEvent: {
            rawEvent: "ORDER_PAID",
            totalCount: 2400,
            windowStart: "2026-12-09",
            windowEnd: "2026-12-15",
          },
        },
        {
          connector: "meta_ads",
          role: "ad_channel",
          proposedAt: "2026-12-16T00:00:00.000Z",
          conversionCandidates: [
            {
              rawAction: "offsite_conversion.fb_pixel_custom",
              totalCount: 5200,
              isCatchAllBucket: true,
            },
            { rawAction: "offsite_conversion.custom.222222222222222", totalCount: 3000 },
            { rawAction: "offsite_conversion.custom.111111111111111", totalCount: 650 },
          ],
        },
      ],
      "2026-12-16T00:00:00.000Z",
    );

    // Must NOT guess 222222222222222 just because 3000 is near 2400!
    expect(reconciled.acquisitionMappings.meta_ads?.status).toBe("uncalibrated");
    expect(reconciled.acquisitionMappings.meta_ads?.rawAction).toBeNull();

    const failedEval = evaluateBrandOntology({
      ontology: reconciled,
      publishedChannelConversions: { meta_ads: 3000 },
      publishedChannelCacRows: { meta_ads: 12 },
      assignedAngles: [],
    });
    expect(failedEval.passed).toBe(false);
    expect(failedEval.hardFails.some((f) => f.includes("uncalibrated"))).toBe(true);
  });

  it("downgrades prior count-guessed calibrated state and invalidates stale table signatures", () => {
    const legacyState = {
      ...createEmptyBrandOntology("space-brand-1", "2026-12-15T00:00:00.000Z"),
      acquisitionMappings: {
        meta_ads: {
          connector: "meta_ads",
          rawAction: "offsite_conversion.custom.222222222222222",
          status: "calibrated" as unknown as "uncalibrated",
          reason: "Legacy count-ratio auto-calibration",
        },
      },
    } as MultiConnectorBrandOntology;

    const migrated = reconcileBrandOntology(
      legacyState,
      [
        {
          connector: "meta_ads",
          role: "ad_channel",
          proposedAt: "2026-12-16T00:00:00.000Z",
          conversionCandidates: [
            { rawAction: "offsite_conversion.custom.222222222222222", totalCount: 3000 },
            { rawAction: "offsite_conversion.custom.111111111111111", totalCount: 650 },
          ],
        },
      ],
      "2026-12-16T00:00:00.000Z",
    );
    expect(migrated.acquisitionMappings.meta_ads?.status).toBe("uncalibrated");
    expect(migrated.acquisitionMappings.meta_ads?.rawAction).toBeNull();

    const oldSig = computeOntologyMetricSignature(migrated, "meta_ads");
    const governed = setGovernedMetricDefinition(
      migrated,
      {
        connector: "meta_ads",
        metricName: "Subscription_Created",
        rawAction: "offsite_conversion.custom.111111111111111",
        attributionWindow: "7d_click",
        accountId: "act_1001",
        definedBy: "ontology-vault/01-metrics/metric-subscription-created.md",
      },
      "2026-12-16T01:00:00.000Z",
    );
    const newSig = computeOntologyMetricSignature(governed, "meta_ads");
    expect(newSig).not.toBe(oldSig);

    const staleEval = evaluateBrandOntology({
      ontology: governed,
      publishedChannelConversions: { meta_ads: 650 },
      publishedAttributionWindows: { meta_ads: "7d_click" },
      manifestSignatures: { meta_ads: oldSig },
      assignedAngles: [],
    });
    expect(staleEval.passed).toBe(false);
    expect(staleEval.hardFails.some((f) => f.includes("stale"))).toBe(true);
  });

  it("reads strictly the governed attribution window (7d_click only) and blocks CAC when the window is missing (no default fallback)", () => {
    const base = createEmptyBrandOntology("space-brand-1", "2026-12-16T00:00:00.000Z");
    const governed = setGovernedMetricDefinition(
      base,
      {
        connector: "meta_ads",
        metricName: "Subscription_Created",
        rawAction: "offsite_conversion.custom.111111111111111",
        attributionWindow: "7d_click",
      },
      "2026-12-16T00:00:00.000Z",
    );
    const mapping = governed.acquisitionMappings.meta_ads!;

    // Case A: Raw action has both default (95) and 7d_click (42) -> MUST return 42, NOT 95
    const exact = resolveGovernedActionValue(
      [
        {
          action_type: "offsite_conversion.custom.111111111111111",
          value: 95,
          windows: { "7d_click": 42, "1d_view": 53 },
        },
        {
          action_type: "offsite_conversion.custom.222222222222222",
          value: 300,
          windows: { "7d_click": 210 },
        },
      ],
      mapping,
      { payloadHasRequestedWindow: true },
    );
    expect(exact.supported).toBe(true);
    expect(exact.cacAllowed).toBe(true);
    expect(exact.conversions).toBe(42);

    // Case B: Raw action only has default value (missing 7d_click) -> MUST block CAC, NEVER fall back to 95!
    const missingWin = resolveGovernedActionValue(
      [
        {
          action_type: "offsite_conversion.custom.111111111111111",
          value: 95,
          windows: {},
        },
      ],
      mapping,
      { payloadHasRequestedWindow: false },
    );
    expect(missingWin.supported).toBe(false);
    expect(missingWin.cacAllowed).toBe(false);
    expect(missingWin.conversions).toBeNull();
    expect(missingWin.status).toBe("unsupported_missing_attribution_window");

    // Eval-O hard-fails if default attribution was published when 7d_click is governed
    const evalMismatch = evaluateBrandOntology({
      ontology: governed,
      publishedChannelConversions: { meta_ads: 95 },
      publishedChannelCacRows: { meta_ads: 1 },
      publishedAttributionWindows: { meta_ads: "default" },
      assignedAngles: [],
    });
    expect(evalMismatch.passed).toBe(false);
    expect(evalMismatch.hardFails.some((f) => f.includes("attribution window"))).toBe(true);
  });

  it("works identically for Brand #2 on a different connector, metric, and attribution window (zero code changes)", () => {
    const brand2 = setGovernedMetricDefinition(
      createEmptyBrandOntology("space-brand-2-ecom", "2026-12-16T00:00:00.000Z"),
      {
        connector: "google_ads",
        metricName: "Order_Paid",
        rawAction: "google_ads.conversion.order_complete",
        attributionWindow: "1d_click",
        accountId: "gads_999",
        definedBy: "operator_slack",
      },
      "2026-12-16T00:00:00.000Z",
    );

    const res = resolveGovernedActionValue(
      [
        {
          action_type: "google_ads.conversion.order_complete",
          value: 140,
          windows: { "1d_click": 88, "7d_click": 140 },
        },
      ],
      brand2.acquisitionMappings.google_ads!,
      { payloadHasRequestedWindow: true },
    );
    expect(res.supported).toBe(true);
    expect(res.conversions).toBe(88);

    const evalOk = evaluateBrandOntology({
      ontology: brand2,
      publishedChannelConversions: { google_ads: 88 },
      publishedAttributionWindows: { google_ads: "1d_click" },
      manifestSignatures: {
        google_ads: computeOntologyMetricSignature(brand2, "google_ads"),
      },
      assignedAngles: [],
    });
    expect(evalOk.passed).toBe(true);
  });

  it("enforces strict closed canonical angle taxonomy (mapping out-of-taxonomy LLM labels into closest canonical angle with zero New Candidate)", () => {
    const ontology = {
      canonicalAngles: [
        { canonicalAngle: "Price & Value", description: "Cost vs traditional labs" },
        { canonicalAngle: "Comprehensive Coverage", description: "100+ biomarkers" },
        { canonicalAngle: "Preventive Health", description: "Early detection" },
      ],
    };
    const rec = enrichCreativeAsset(
      {
        adId: "ad-1",
        adName: "Test Creative",
        creativeBody: "100+ biomarkers for $199/yr",
      },
      {
        ontology,
        llmClassification: {
          assetKey: "ad:test-1",
          angle: "Affordable annual comprehensive testing",
          confidence: 0.92,
          evidenceQuote: "100+ biomarkers for $199/yr",
        },
      },
    );
    expect(["Price & Value", "Preventive Testing", "Comprehensive Coverage"]).toContain(rec.angle);
    expect(rec.angle).not.toBe("New Candidate");
  });

  it("resolves connector-agnostic deliveryIdentity (Brand Handle vs Partnership / Creator) via platform identity and LLM semantics", () => {
    const ontology = {
      canonicalAngles: [{ canonicalAngle: "Price & Value" }],
      brandHandles: ["ig_brand_123"],
    };
    // Tier 1: Deterministic platform sponsorId overrides LLM
    const metaSponsor = enrichCreativeAsset(
      {
        adId: "ad_p1",
        adName: "Dr Jane Clip",
        sponsorId: "page_brand_1",
      },
      {
        ontology,
        llmClassification: {
          assetKey: "ad:p1",
          angle: "Price & Value",
          deliveryIdentity: "Brand Handle",
          confidence: 0.9,
          evidenceQuote: "Dr Jane Clip",
        },
      },
    );
    expect(metaSponsor.deliveryIdentity).toBe("Partnership / Creator");
    expect(metaSponsor.deliveryIdentityProvenance).toBe("platform_identity");

    // Tier 1: Deterministic TikTok Spark AUTH_CODE
    const tiktokSpark = enrichCreativeAsset(
      {
        adId: "ad_tt1",
        adName: "Spark Clip",
        identityType: "AUTH_CODE",
      },
      { ontology },
    );
    expect(tiktokSpark.deliveryIdentity).toBe("Partnership / Creator");
    expect(tiktokSpark.deliveryIdentityProvenance).toBe("platform_identity");

    // Tier 1: Deterministic publisherId in brandHandles -> Brand Handle
    const brandOwned = enrichCreativeAsset(
      {
        adId: "ad_b1",
        adName: "Brand Video",
        publisherId: "ig_brand_123",
      },
      { ontology },
    );
    expect(brandOwned.deliveryIdentity).toBe("Brand Handle");
    expect(brandOwned.deliveryIdentityProvenance).toBe("platform_identity");

    // Tier 2: LLM semantic classification when raw actor IDs are absent
    const llmPartnership = enrichCreativeAsset(
      {
        adId: "ad_llm1",
        adName: "PA_DrSmith_199_9x16",
        campaignName: "Partnership Ads - Q4",
      },
      {
        ontology,
        llmClassification: {
          assetKey: "ad:llm1",
          angle: "Price & Value",
          deliveryIdentity: "Partnership / Creator",
          confidence: 0.85,
          evidenceQuote: "Partnership Ads",
        },
      },
    );
    expect(llmPartnership.deliveryIdentity).toBe("Partnership / Creator");
    expect(llmPartnership.deliveryIdentityProvenance).toBe("multimodal_llm");
  });

  it("defines Google Ads impression share fields distinctly and resolves CAC and business-line mappings", () => {
    const defaults = createDefaultGoogleAdsImpressionShareDefinitions();
    expect(Object.keys(defaults)).toEqual([
      "search_impression_share",
      "search_absolute_top_impression_share",
      "absolute_top_impression_percentage",
      "search_budget_lost_impression_share",
      "search_rank_lost_impression_share",
      "search_budget_lost_absolute_top_impression_share",
      "search_rank_lost_absolute_top_impression_share",
    ]);

    const ontology: MultiConnectorBrandOntology = {
      ...createEmptyBrandOntology("space-brand-2", "2026-12-18T00:00:00.000Z"),
      cacDefinitions: {
        mediaOnlyFormula: "paid media spend / verified new-customer orders",
        fullyLoadedFormula:
          "(paid media spend + creator fees + allocated marketing overhead) / verified new-customer orders",
        attributionBasis: "verified checkout purchases (separate from platform-attributed counts)",
      },
      businessLineMappings: {
        core: {
          businessLine: "Core",
          products: ["Starter Kit", "Annual Membership"],
          aliases: ["flagship"],
          keepSeparateFrom: ["Labs"],
        },
        labs: {
          businessLine: "Labs",
          products: ["Blood Panel"],
          keepSeparateFrom: ["Core"],
        },
      },
    };

    const absTopIs = resolveMetricDefinition(ontology, "abs impr share");
    expect(absTopIs?.canonicalName).toBe("search_absolute_top_impression_share");
    expect(absTopIs?.distinctFrom).toContain("search_impression_share");
    expect(absTopIs?.distinctFrom).toContain("absolute_top_impression_percentage");

    const absTopPct = resolveMetricDefinition(ontology, "impr. (abs. top) %");
    expect(absTopPct?.canonicalName).toBe("absolute_top_impression_percentage");

    expect(resolveMetricDefinition(ontology, "lost IS (budget)")?.canonicalName).toBe(
      "search_budget_lost_impression_share",
    );
    expect(resolveMetricDefinition(ontology, "lost IS (rank)")?.canonicalName).toBe(
      "search_rank_lost_impression_share",
    );
    expect(resolveMetricDefinition(ontology, "lost abs top IS (budget)")?.canonicalName).toBe(
      "search_budget_lost_absolute_top_impression_share",
    );
    expect(resolveMetricDefinition(ontology, "lost abs top IS (rank)")?.canonicalName).toBe(
      "search_rank_lost_absolute_top_impression_share",
    );

    expect(resolveBusinessLine(ontology, "Annual Membership")?.businessLine).toBe("Core");
    expect(resolveBusinessLine(ontology, "flagship")?.keepSeparateFrom).toEqual(["Labs"]);
    expect(resolveBusinessLine(ontology, "unknown")).toBeNull();
  });
});
