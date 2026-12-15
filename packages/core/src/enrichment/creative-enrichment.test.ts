import { describe, expect, it } from "vitest";
import {
  type BrandAngleTaxonomyEntry,
  type CreativeAssetInput,
  computeCreativeAssetKey,
  enrichCreativeAsset,
  evaluateCreativeEnrichment,
  extractOrthogonalMetadata,
  isNonAngleToken,
  sanitizeAngleLabel,
  selectUnenrichedUniqueAssets,
} from "./creative-enrichment.js";

describe("Creative Enrichment & Eval-C System", () => {
  it("rejects format, offer, aspect-ratio, creator, and code tokens from angle", () => {
    const impure = ["TALKH", "199AD", "Logan", "9X16", "General", "SP-2159", "DEC13", "V2", "UGC", "STATIC"];
    for (const token of impure) {
      expect(isNonAngleToken(token)).toBe(true);
      expect(sanitizeAngleLabel(token)).toBe("Untagged");
    }
    expect(isNonAngleToken("Hidden disease risk")).toBe(false);
    expect(sanitizeAngleLabel("Hidden disease risk")).toBe("Hidden disease risk");
    expect(sanitizeAngleLabel("Untagged")).toBe("Untagged");
  });

  it("extracts format, aspect ratio, offer, and creator into strictly orthogonal columns", () => {
    const meta = extractOrthogonalMetadata({
      adId: "ad_1",
      adName: "ACME-401_TALKH_199AD_Logan_9X16_V2",
    });
    expect(meta.format).toBe("Talking Head");
    expect(meta.offer).toBe("$199");
    expect(meta.creator).toBe("Logan");
    expect(meta.aspectRatio).toBe("9x16");

    const enriched = enrichCreativeAsset({
      adId: "ad_1",
      adName: "ACME-401_TALKH_199AD_Logan_9X16_V2",
    });
    expect(enriched.angle).toBe("Untagged");
    expect(enriched.provenance).toBe("untagged");
    expect(enriched.format).toBe("Talking Head");
    expect(enriched.offer).toBe("$199");
    expect(enriched.creator).toBe("Logan");
    expect(enriched.aspectRatio).toBe("9x16");
  });

  it("deduplicates 1,000 synthetic ads down to 200 unique creative assets and respects incremental cache", () => {
    const ads: CreativeAssetInput[] = [];
    const ratios = ["9X16", "4X5", "1X1", "9X16_V2", "4X5_BROAD"];
    for (let assetIdx = 0; assetIdx < 200; assetIdx++) {
      for (let variant = 0; variant < 5; variant++) {
        ads.push({
          adId: `ad_${assetIdx}_${variant}`,
          adName: `BRAND-${assetIdx}_TALKH_${ratios[variant]}`,
          creativeId: `cr_${assetIdx}`,
          creativeTitle: `Creative Headline ${assetIdx}`,
          creativeBody: `Body copy for unique creative ${assetIdx}`,
        });
      }
    }
    expect(ads.length).toBe(1000);

    const cold = selectUnenrichedUniqueAssets(ads, new Set());
    expect(cold.totalAds).toBe(1000);
    expect(cold.uniqueCount).toBe(200);
    expect(cold.uniqueAssets.length).toBe(200);

    const cachedKeys = new Set(cold.uniqueAssets.map((u) => u.assetKey));
    const warm = selectUnenrichedUniqueAssets(ads, cachedKeys);
    expect(warm.uniqueAssets.length).toBe(0);
  });

  it("grounds angles via Brand Brain taxonomy and verified LLM output, and hard-fails Eval-C on pollution", () => {
    const taxonomy: BrandAngleTaxonomyEntry[] = [
      {
        canonicalAngle: "Early prevention",
        contentKeywords: ["catch silent issues", "before symptoms"],
        nameKeywords: ["early-detect"],
      },
    ];

    const contentMatched = enrichCreativeAsset(
      {
        adId: "ad_10",
        adName: "BRAND-10_TALKH_9X16",
        creativeTitle: "Why wait for symptoms?",
        creativeBody: "Run one comprehensive lab panel to catch silent issues early.",
      },
      { taxonomy },
    );
    expect(contentMatched.angle).toBe("Early prevention");
    expect(contentMatched.provenance).toBe("content_rule");
    expect(contentMatched.contentFetched).toBe(true);

    const assetKey = computeCreativeAssetKey({ adId: "ad_11", adName: "BRAND-11_STATIC_199AD" });
    const llmImpure = enrichCreativeAsset(
      { adId: "ad_11", adName: "BRAND-11_STATIC_199AD", creativeBody: "Save today for $199" },
      {
        llmClassification: {
          assetKey,
          angle: "199AD",
          confidence: 0.95,
          evidenceQuote: "Save today for $199",
        },
      },
    );
    expect(llmImpure.angle).toBe("Untagged");

    const cleanReport = evaluateCreativeEnrichment([
      { ...contentMatched, spend: 1000 },
      { ...llmImpure, spend: 500 },
    ]);
    expect(cleanReport.passed).toBe(true);
    expect(cleanReport.dimensionPurityRate).toBe(1);
    expect(cleanReport.evidenceGroundingRate).toBe(1);

    // Injecting an impure angle directly into Eval-C must hard-fail
    const pollutedReport = evaluateCreativeEnrichment([
      { ...contentMatched, angle: "TALKH", spend: 1000 },
    ]);
    expect(pollutedReport.passed).toBe(false);
    expect(pollutedReport.impureAngles).toContain("TALKH");
  });
});
