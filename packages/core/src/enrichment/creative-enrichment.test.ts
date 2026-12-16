import { describe, expect, it } from "vitest";
import { compileExecutiveChartSvg } from "../plot/executive-chart-compiler.js";
import { evaluateDataPlaneIntegrity } from "../warehouse/warehouse-evals.js";
import type { CreativeAssetInput } from "./creative-enrichment.js";
import {
  computeCreativeAssetKey,
  deriveAspectRatioFromDimensions,
  enrichCreativeAsset,
  evaluateCreativeEnrichment,
  selectUnenrichedUniqueAssets,
} from "./creative-enrichment.js";

describe("3-Pillar System Evals (Eval-D, Eval-C, Executive Visual Compiler)", () => {
  it("Eval-D hard-fails when ad-level spend coverage drops below 95% and passes at 99%+", () => {
    const broken = evaluateDataPlaneIntegrity({
      accountSpend: 156800,
      adLevelSpend: 8100,
      adRowCount: 54,
      adActionsCount: 898,
      rawCreativesFetched: 0,
      spendingAdsCount: 54,
      pagesFetched: 1,
    });
    expect(broken.passed).toBe(false);
    expect(broken.spendCoverageRatio).toBeLessThan(0.1);

    const healthy = evaluateDataPlaneIntegrity({
      accountSpend: 156800,
      adLevelSpend: 156200,
      adRowCount: 210,
      adActionsCount: 3400,
      rawCreativesFetched: 180,
      spendingAdsCount: 210,
      pagesFetched: 3,
    });
    expect(healthy.passed).toBe(true);
    expect(healthy.spendCoverageRatio).toBeGreaterThan(0.99);
  });

  it("derives aspect ratios purely from native platform pixel dimensions without regex", () => {
    expect(deriveAspectRatioFromDimensions(1080, 1920)).toBe("9x16");
    expect(deriveAspectRatioFromDimensions(1080, 1350)).toBe("4x5");
    expect(deriveAspectRatioFromDimensions(1080, 1080)).toBe("1x1");
    expect(deriveAspectRatioFromDimensions(1920, 1080)).toBe("16x9");
    expect(deriveAspectRatioFromDimensions(undefined, undefined)).toBe("Unknown");
  });

  it("deduplicates 1,000 ads down to 200 unique creative assets sorted by spend descending", () => {
    const ads: CreativeAssetInput[] = [];
    for (let i = 0; i < 200; i++) {
      for (let v = 0; v < 5; v++) {
        ads.push({
          adId: `ad_${i}_${v}`,
          adName: `CAMPAIGN_${i}_V${v}`,
          creativeId: `cr_${i}`,
          creativeTitle: `Title ${i}`,
          creativeBody: `Body ${i}`,
          spend: i * 10,
        });
      }
    }
    const cold = selectUnenrichedUniqueAssets(ads, new Set());
    expect(cold.totalAds).toBe(1000);
    expect(cold.uniqueCount).toBe(200);
    expect(cold.uniqueAssets[0]!.assetKey).toBe("cid:cr_199");

    const warm = selectUnenrichedUniqueAssets(
      ads,
      new Set(cold.uniqueAssets.map((u) => u.assetKey)),
    );
    expect(warm.uniqueAssets.length).toBe(0);
  });

  it("enforces grounded LLM evidence and confidence >= 0.7 in Eval-C", () => {
    const asset: CreativeAssetInput = {
      adId: "ad_1",
      adName: "BRAND_101",
      creativeId: "cr_101",
      creativeBody: "Comprehensive 100+ biomarker lab panel for $199/yr.",
      mediaWidth: 1080,
      mediaHeight: 1920,
      spend: 5000,
    };
    const assetKey = computeCreativeAssetKey(asset);
    const grounded = enrichCreativeAsset(asset, {
      llmClassification: {
        assetKey,
        angle: "Comprehensive lab access",
        hook: "100+ biomarkers for $199/yr",
        format: "Talking Head",
        offer: "$199/yr",
        creator: "Logan",
        confidence: 0.91,
        evidenceQuote: "Comprehensive 100+ biomarker lab panel for $199/yr.",
      },
    });
    expect(grounded.provenance).toBe("multimodal_llm");
    expect(grounded.aspectRatio).toBe("9x16");
    expect(evaluateCreativeEnrichment([{ ...grounded, spend: 5000 }]).passed).toBe(true);

    const ungrounded = evaluateCreativeEnrichment([
      { ...grounded, evidenceQuote: "", spend: 5000 },
    ]);
    expect(ungrounded.passed).toBe(false);
  });

  it("compiles Economist/McKinsey executive SVG with action title, target line, and source footer", () => {
    const svg = compileExecutiveChartSvg({
      actionTitle: "Comprehensive Labs drives 42% of conversions at $185 CAC",
      subtitle: "Meta Ads · Dec 9–15 · Ranked by Spend",
      chartFamily: "ranked_bar",
      items: [
        { label: "Comprehensive Labs", value: 185, highlight: "positive", annotation: "42% share" },
        { label: "Early Prevention", value: 240, highlight: "negative" },
      ],
      valuePrefix: "$",
      targetValue: 220,
      targetLabel: "Target CAC: $220",
      sourceFooter: "Source: Meta + PostHog · 100% spend coverage",
    });
    expect(svg).toContain("<svg");
    expect(svg).toContain("Comprehensive Labs drives 42% of conversions at $185 CAC");
    expect(svg).toContain("Target CAC: $220");
    expect(svg).toContain("100% spend coverage");
  });
});

it("fails the format gate when evidence is missing", () => {
  const record = enrichCreativeAsset({ adId: "empty", adName: "empty" }, {});
  expect(evaluateCreativeEnrichment([record], { requireZeroUnknownFormat: true })).toMatchObject({
    passed: false,
    unknownFormatCount: 1,
  });
});
