import { describe, expect, it } from "vitest";
import type { BrandDimensionRule, RawConnectorEntity } from "./entity-enrichment.js";
import {
  computeDimensionalRollup,
  EntityEnrichmentCache,
  evaluateActionGovernance,
  evaluateEnrichedRollup,
} from "./entity-enrichment.js";

const SAMPLE_RULES: BrandDimensionRule[] = [
  {
    dimension: "angle",
    canonicalValue: "Physical comparison",
    namePatterns: [/15kVs199/i, /PriceValue/i, /PhysicalComparison/i],
    contentPatterns: [/\$15,?000|\$199|annual physical/i],
  },
  {
    dimension: "angle",
    canonicalValue: "Told it's normal",
    namePatterns: [/GynoWrong/i, /ToldItsNormal/i, /Dismissed/i],
    contentPatterns: [/told (?:me |you )?it'?s normal|doctor dismissed|normal labs/i],
  },
  {
    dimension: "angle",
    canonicalValue: "Catch it early",
    namePatterns: [/CatchItEarly/i, /Prevention/i],
    contentPatterns: [/catch it early|before symptoms|100\+ biomarkers/i],
  },
];

describe("General 3rd-Party Entity Enrichment System & Eval-E / Eval-A", () => {
  it("parses naming tokens, enriches untagged entities from creative content once per entity ID, and isolates tenants", () => {
    const cache = new EntityEnrichmentCache(64);
    const entities: RawConnectorEntity[] = [
      {
        id: "ad_1",
        connector: "zernio:meta",
        name: "SP_Static_15kVs199_V2",
        spend: 12000,
        conversions: 45,
        priorSpend: 10000,
        priorConversions: 32,
      },
      {
        id: "ad_2",
        connector: "zernio:meta",
        name: "SP_UGC_GynoWrong_Hook1",
        spend: 1800,
        conversions: 9,
        priorSpend: 1200,
        priorConversions: 5,
      },
      {
        // Untagged in ad_name, but creative copy clearly reveals "Catch it early"
        id: "ad_3",
        connector: "zernio:meta",
        name: "SP_Video_TestBatch04_A",
        spend: 5200,
        conversions: 22,
        priorSpend: 4800,
        priorConversions: 18,
        content: {
          title: "100+ biomarkers in one visit",
          body: "Catch it early before symptoms appear.",
          linkUrl: "https://example.com/early-detection",
        },
      },
      {
        // Zero-conversion spend burner — must be counted in waste and hit rate!
        id: "ad_4",
        connector: "zernio:meta",
        name: "SP_Static_PriceValue_Burner",
        spend: 1400,
        conversions: 0,
      },
    ];

    const enriched = entities.map((e) => cache.enrich("brand-a", e, SAMPLE_RULES));
    expect(enriched[0]?.provenance).toBe("named");
    expect(enriched[0]?.format).toBe("Static");
    expect(enriched[0]?.subDimension).toBe("15kVs199");

    expect(enriched[2]?.primaryValue).toBe("Catch it early");
    expect(enriched[2]?.provenance).toBe("inferred");
    expect(enriched[2]?.format).toBe("Video");

    // Cache hit reuses classification without recomputing
    const repeat = cache.enrich("brand-a", { ...entities[2]!, content: undefined }, SAMPLE_RULES);
    expect(repeat.primaryValue).toBe("Catch it early");
    expect(repeat.provenance).toBe("inferred");

    // Tenant isolation: brand-b does not inherit brand-a's cached classification
    const otherTenant = cache.enrich(
      "brand-b",
      { ...entities[2]!, content: undefined },
      SAMPLE_RULES,
    );
    expect(otherTenant.primaryValue).toBe("Untagged");

    const rollup = computeDimensionalRollup(enriched, { targetCac: 300, totalAccountSpend: 20400 });
    expect(rollup.coveragePct).toBe(1);
    expect(rollup.untaggedSpendPct).toBe(0);
    expect(rollup.totalZeroConvSpend).toBe(1400);

    const phys = rollup.buckets.find((b) => b.value === "Physical comparison")!;
    expect(phys.testedCount).toBe(2);
    expect(phys.winnerCount).toBe(1);
    expect(phys.hitRatePct).toBe(50);
    expect(phys.zeroConvSpend).toBe(1400);
    expect(phys.sampleConfidence).toBe("high");

    const told = rollup.buckets.find((b) => b.value === "Told it's normal")!;
    expect(told.sampleConfidence).toBe("low");

    const evalE = evaluateEnrichedRollup(rollup, { contentEndpointAvailable: true });
    expect(evalE.passed).toBe(true);
    expect(evalE.score).toBe(10);
    expect(evalE.hardFails).toEqual([]);
  });

  it("Eval-E accepts Untagged as a valid spend category when inspected, and hard-fails truncation or uninspected lazy Untagged", () => {
    // Valid case: 25% of spend is genuinely Untagged after inspecting available creative content
    const validUntaggedRollup = computeDimensionalRollup(
      [
        {
          id: "ad_named",
          connector: "zernio:meta",
          name: "SP_Static_15kVs199_V2",
          spend: 15000,
          conversions: 50,
          priorSpend: 14000,
          priorConversions: 44,
          primaryValue: "Physical comparison",
          subDimension: "15kVs199",
          format: "Static",
          provenance: "named",
          confidence: 0.95,
          evidence: 'from name ("15kVs199")',
        },
        {
          id: "ad_untagged",
          connector: "zernio:meta",
          name: "SP_Evergreen_Brand_Retargeting",
          spend: 5000,
          conversions: 20,
          primaryValue: "Untagged",
          subDimension: "General",
          format: "Mixed",
          provenance: "unclassified",
          confidence: 0,
          evidence: "no naming or content match",
        },
      ],
      { totalAccountSpend: 20000 },
    );
    const validEval = evaluateEnrichedRollup(validUntaggedRollup, {
      contentEndpointAvailable: true,
      contentInspected: true,
    });
    expect(validEval.passed).toBe(true);
    expect(validEval.hardFails).toEqual([]);

    // Failure case: silent top-N truncation AND uninspected lazy Untagged
    const badRollup = computeDimensionalRollup(
      [
        {
          id: "ad_x",
          connector: "zernio:meta",
          name: "Untagged_Ad",
          spend: 6000,
          conversions: 20,
          primaryValue: "Untagged",
          subDimension: "General",
          format: "Mixed",
          provenance: "unclassified",
          confidence: 0,
          evidence: "none",
        },
      ],
      { totalAccountSpend: 30000 },
    );
    const evalE = evaluateEnrichedRollup(badRollup, {
      contentEndpointAvailable: true,
      contentInspected: false,
    });
    expect(evalE.passed).toBe(false);
    expect(evalE.hardFails.length).toBe(2);
  });

  it("Eval-A enforces entity+impact specificity, Action Gate, and opt-in routines", () => {
    expect(
      evaluateActionGovernance({
        actions: [
          { entity: "ad_4 (SP_Static_PriceValue_Burner)", impact: "saves $1.4K/wk", gated: true },
        ],
        routineOptIn: true,
      }).passed,
    ).toBe(true);

    const bad = evaluateActionGovernance({
      actions: [{ entity: "", impact: "", gated: false }],
      routineOptIn: false,
    });
    expect(bad.passed).toBe(false);
    expect(bad.violations.length).toBe(4);
  });
});
