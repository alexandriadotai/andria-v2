import { describe, expect, it } from "vitest";
import { enrichCreativeAsset } from "../enrichment/creative-enrichment.js";
import {
  createEmptyBrandOntology,
  evaluateBrandOntology,
  reconcileBrandOntology,
} from "./brand-ontology.js";

describe("Multi-Connector BrandOntology + OntologyReconciler + Eval-O", () => {
  it("NEVER calibrates catch-all fb_pixel_custom as paid_acquisition and fails Eval-O if conversions are fabricated", () => {
    const base = createEmptyBrandOntology("space-1");
    const reconciled = reconcileBrandOntology(base, [
      {
        connector: "posthog",
        role: "anchor_truth",
        proposedAt: "2026-12-16T00:00:00Z",
        anchorEvent: { rawEvent: "ORDER_PAID", totalCount: 2331, windowStart: "2026-12-09", windowEnd: "2026-12-15" },
      },
      {
        connector: "meta_ads",
        role: "ad_channel",
        proposedAt: "2026-12-16T00:00:00Z",
        conversionCandidates: [
          { rawAction: "offsite_conversion.fb_pixel_custom", totalCount: 2768, isCatchAllBucket: true },
          { rawAction: "link_click", totalCount: 41000 },
        ],
      },
    ]);
    expect(reconciled.acquisitionMappings.meta_ads?.status).toBe("uncalibrated");
    expect(reconciled.acquisitionMappings.meta_ads?.rawAction).toBeNull();

    const badEval = evaluateBrandOntology({
      ontology: reconciled,
      publishedChannelConversions: { meta_ads: 2768 },
      assignedAngles: [],
    });
    expect(badEval.passed).toBe(false);
    expect(badEval.hardFails[0]).toContain("uncalibrated");

    const honestEval = evaluateBrandOntology({
      ontology: reconciled,
      publishedChannelConversions: { meta_ads: 0 },
      assignedAngles: [],
    });
    expect(honestEval.passed).toBe(true);
  });

  it("calibrates BOTH Meta Ads and Google Ads against PostHog ORDER_PAID anchor truth with 0 core changes", () => {
    const base = createEmptyBrandOntology("space-2");
    const reconciled = reconcileBrandOntology(base, [
      {
        connector: "posthog",
        role: "anchor_truth",
        proposedAt: "2026-12-16T00:00:00Z",
        anchorEvent: { rawEvent: "ORDER_PAID", totalCount: 1000, windowStart: "2026-12-09", windowEnd: "2026-12-15" },
      },
      {
        connector: "meta_ads",
        role: "ad_channel",
        proposedAt: "2026-12-16T00:00:00Z",
        conversionCandidates: [
          { rawAction: "offsite_conversion.fb_pixel_custom", totalCount: 5400, isCatchAllBucket: true },
          { rawAction: "offsite_conversion.custom.12345", totalCount: 410 },
        ],
      },
      {
        connector: "google_ads",
        role: "ad_channel",
        proposedAt: "2026-12-16T00:00:00Z",
        conversionCandidates: [
          { rawAction: "all_conversions", totalCount: 3900, isCatchAllBucket: true },
          { rawAction: "Subscription Purchase", totalCount: 280 },
        ],
      },
    ]);
    expect(reconciled.acquisitionMappings.meta_ads?.status).toBe("calibrated");
    expect(reconciled.acquisitionMappings.meta_ads?.rawAction).toBe("offsite_conversion.custom.12345");
    expect(reconciled.acquisitionMappings.google_ads?.status).toBe("calibrated");
    expect(reconciled.acquisitionMappings.google_ads?.rawAction).toBe("Subscription Purchase");
  });

  it("enforces closed canonicalAngles taxonomy so LLM cannot invent 1-angle-per-ad variants", () => {
    const ontology = {
      canonicalAngles: [
        { canonicalAngle: "Price & Value" },
        { canonicalAngle: "Preventive Health" },
        { canonicalAngle: "Biomarker Coverage" },
      ],
    };
    const rec = enrichCreativeAsset(
      { adId: "ad_1", adName: "Annual Lab Value", creativeBody: "Get 100+ biomarkers for $199/yr" },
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
    expect(rec.angle).toBe("New Candidate");
  });
});
