import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateCreativeEnrichment } from "@alexandria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executiveChartSources,
  extractExecutiveVisualSpecFromBody,
  renderExecutiveChartPng,
} from "../providers/messaging/slack/slack-executive-chart.js";
import {
  readBrandOntology,
  saveCanonicalAngles,
  saveCreativeGold,
  saveGovernedMetricDefinition,
} from "./brand-ontology-store.js";
import {
  getBrandWarehouseManifest,
  queryBrandWarehouseSql,
  resolveBrandWarehouseDir,
  validateReadOnlyBrandSql,
  writeBrandParquetTable,
} from "./brand-warehouse.js";
import {
  appendCreativeEnrichmentCheckpoint,
  buildZernioAsyncReportArgs,
  buildZernioInsightsQueryArgs,
  computeCoverageCompleteness,
  extractMetaActionBreakdown,
  extractNextCursor,
  loadCreativeEnrichmentCheckpoint,
  paginateZernioInsights,
  resolveRequestedAttributionWindows,
} from "./brand-warehouse-sync.js";
import { runBatchedCreativeClassification } from "./creative-semantics-worker.js";
import { posthogDefinition, posthogSchemas } from "./posthog-aggregates.js";
import { metaAdManagerUrl } from "./warehouse-meta-publication.js";

describe("per-brand DuckDB + Parquet warehouse", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "andria-warehouse-test-"));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("publishes queryable empty analytics views without manufacturing zero values", async () => {
    const spaceId = "empty";
    for (const [table, emptySchema] of Object.entries(posthogSchemas)) {
      const entry = await writeBrandParquetTable({
        spaceId,
        baseDir,
        source: "posthog",
        table,
        emptySchema,
        rows: [],
      });
      expect(entry.columns).toEqual(Object.keys(emptySchema));
    }
    const { rows } = await queryBrandWarehouseSql({
      spaceId,
      baseDir,
      sql: "SELECT observed_buyer_ltv, cohort_date, buyers FROM posthog__buyer_ltv_by_utm",
    });
    expect(rows).toEqual([]);
  });

  it("rejects a late warehouse write after a brand changes its revenue scale", async () => {
    const spaceId = "shop";
    const input = {
      connector: "posthog",
      metricName: "Paid",
      rawAction: "checkout_complete",
      attributionWindow: "7d_click" as const,
      revenueProperties: { customer: "buyer", amount: "net", currency: "iso", unitsPerMajor: 100 },
    };
    const { ontology } = await saveGovernedMetricDefinition(spaceId, input, baseDir);
    const previous = posthogDefinition(ontology)!;
    expect(previous.properties).toEqual(input.revenueProperties);
    const { revenueProperties, ...metric } = input;
    const renamed = await saveGovernedMetricDefinition(
      spaceId,
      { ...metric, metricName: "Net paid" },
      baseDir,
    );
    expect(posthogDefinition(renamed.ontology)).toEqual(previous);
    await expect(
      saveGovernedMetricDefinition(
        spaceId,
        { ...metric, revenueProperties: { ...revenueProperties, amount: "net-cents" } },
        baseDir,
      ),
    ).rejects.toThrow("identifiers");
    const changed = await saveGovernedMetricDefinition(
      spaceId,
      { ...metric, rawAction: "signup" },
      baseDir,
    );
    expect(posthogDefinition(changed.ontology)?.properties).toBeUndefined();
    await saveGovernedMetricDefinition(
      spaceId,
      {
        ...input,
        revenueProperties: { ...input.revenueProperties, unitsPerMajor: 1 },
      },
      baseDir,
    );
    await writeBrandParquetTable({
      spaceId,
      baseDir,
      source: "posthog",
      table: "buyer_ltv_by_utm",
      ontologyMetricSignature: previous.signature,
      rows: [{ observed_buyer_ltv: 12 }],
    });
    await expect(
      queryBrandWarehouseSql({ spaceId, baseDir, sql: "SELECT * FROM posthog__buyer_ltv_by_utm" }),
    ).rejects.toThrow("stale");
  });

  it("applies brand corrections once to analytical projections without training on overwritten predictions", async () => {
    const spaceId = "studio";
    const example = {
      assetKey: "cid:first",
      source: "sample",
      dimension: "angle" as const,
      expected: "Quality",
    };
    await saveCanonicalAngles(
      spaceId,
      [{ canonicalAngle: "Quality" }, { canonicalAngle: "Speed" }],
      baseDir,
    );
    for (const space of [spaceId, "other"]) {
      for (const table of ["ad_insights", "creative_enrichments"]) {
        await writeBrandParquetTable({
          spaceId: space,
          source: example.source,
          table,
          baseDir,
          rows: [{ asset_key: example.assetKey, angle: "Price", format: "Unknown" }],
        });
      }
    }
    await saveCreativeGold(spaceId, example, baseDir);
    await saveCreativeGold(spaceId, { ...example, expected: "Speed" }, baseDir);
    await expect(
      saveCreativeGold(spaceId, { ...example, expected: "Missing" }, baseDir),
    ).rejects.toThrow();
    const sql = "SELECT angle FROM sample__ad_insights";
    expect((await queryBrandWarehouseSql({ spaceId, baseDir, sql })).rows).toEqual([
      { angle: "Speed" },
    ]);
    expect(
      (
        await queryBrandWarehouseSql({
          spaceId,
          baseDir,
          sql: "SELECT predicted, expected FROM brand__correction_eval",
        })
      ).rows,
    ).toEqual([{ predicted: "Price", expected: "Speed" }]);
    expect((await queryBrandWarehouseSql({ spaceId: "other", baseDir, sql })).rows).toEqual([
      { angle: "Price" },
    ]);
  });

  it("compiles both charts for independent native delivery", () => {
    const chart = '[CHART:{"title":"Spend","labels":["a","b"],"values":[1,2]}]';
    const sources = executiveChartSources(chart + "\n" + chart.replace("Spend", "Clicks"));
    expect(sources.map((s) => extractExecutiveVisualSpecFromBody(s)?.actionTitle)).toEqual([
      "Spend",
      "Clicks",
    ]);
    for (const type of ["waterfall", "funnel", "doughnut", "stackedBar"]) {
      const special = chart.replace('{"title"', `{"type":"${type}","title"`);
      const pair = executiveChartSources(special + "\n" + chart);
      expect(extractExecutiveVisualSpecFromBody(pair[0]!)).toBeNull();
      expect(extractExecutiveVisualSpecFromBody(pair[1]!)?.actionTitle).toBe("Spend");
    }
  });

  it("writes Parquet tables and executes exact multi-source SQL joins in milliseconds", async () => {
    await writeBrandParquetTable({
      spaceId: "brand-alpha",
      source: "meta",
      table: "ad_insights",
      baseDir,
      windowStart: "2026-12-08",
      windowEnd: "2026-12-14",
      rows: [
        {
          ad_id: "a1",
          angle: "Angle A",
          format: "Image",
          spend: 1000,
          conversions: 10,
          zero_conv_waste: 0,
        },
        {
          ad_id: "a2",
          angle: "Angle A",
          format: "Video",
          spend: 400,
          conversions: 0,
          zero_conv_waste: 400,
        },
        {
          ad_id: "a3",
          angle: "Angle B",
          format: "Image",
          spend: 600,
          conversions: 4,
          zero_conv_waste: 0,
        },
      ],
    });
    await writeBrandParquetTable({
      spaceId: "brand-alpha",
      source: "posthog",
      table: "conversions_daily",
      baseDir,
      windowStart: "2026-12-08",
      windowEnd: "2026-12-14",
      rows: [
        {
          day: "2026-12-13",
          conversions: 20,
          meta_tracked_conversions: 12,
          dark_unattributed_conversions: 8,
        },
        {
          day: "2026-12-14",
          conversions: 25,
          meta_tracked_conversions: 15,
          dark_unattributed_conversions: 10,
        },
      ],
    });

    const res = await queryBrandWarehouseSql({
      spaceId: "brand-alpha",
      baseDir,
      sql: `
        WITH meta_rollup AS (
          SELECT
            angle,
            SUM(spend) AS spend,
            SUM(conversions) AS conv,
            SUM(zero_conv_waste) AS waste
          FROM meta__ad_insights
          GROUP BY angle
        ),
        ph_totals AS (
          SELECT SUM(conversions) AS verified_conv FROM posthog__conversions_daily
        )
        SELECT m.angle, m.spend, m.conv, m.waste, p.verified_conv
        FROM meta_rollup m CROSS JOIN ph_totals p
        ORDER BY m.spend DESC
      `,
    });

    expect(res.rowCount).toBe(2);
    expect(res.rows[0]).toEqual({
      angle: "Angle A",
      spend: 1400,
      conv: 10,
      waste: 400,
      verified_conv: 45,
    });
    expect(res.rows[1]).toEqual({
      angle: "Angle B",
      spend: 600,
      conv: 4,
      waste: 0,
      verified_conv: 45,
    });
    expect(res.durationMs).toBeLessThan(2000);
  });

  it("enforces physical cross-brand isolation so Brand B cannot see Brand A tables", async () => {
    await writeBrandParquetTable({
      spaceId: "brand-alpha",
      source: "meta",
      table: "ad_insights",
      baseDir,
      rows: [{ ad_id: "secret-a", spend: 9999 }],
    });
    await writeBrandParquetTable({
      spaceId: "brand-beta",
      source: "meta",
      table: "ad_insights",
      baseDir,
      rows: [{ ad_id: "beta-1", spend: 123 }],
    });

    const betaRes = await queryBrandWarehouseSql({
      spaceId: "brand-beta",
      baseDir,
      sql: "SELECT ad_id, spend FROM meta__ad_insights",
    });
    expect(betaRes.rows).toEqual([{ ad_id: "beta-1", spend: 123 }]);

    const manifest = await getBrandWarehouseManifest("brand-gamma", baseDir);
    expect(Object.keys(manifest.tables)).toHaveLength(0);
  });

  it("blocks mutating SQL and direct filesystem reads", () => {
    expect(() => validateReadOnlyBrandSql("DROP TABLE meta__ad_insights")).toThrow();
    expect(() => validateReadOnlyBrandSql("SELECT * FROM read_parquet('/etc/passwd')")).toThrow();
    expect(() => validateReadOnlyBrandSql("COPY meta__ad_insights TO '/tmp/out.csv'")).toThrow();
    expect(() => validateReadOnlyBrandSql("SELECT 1; DROP TABLE x")).toThrow();
    expect(
      validateReadOnlyBrandSql("SELECT * FROM meta__ad_insights WHERE angle = 'copy test'"),
    ).toContain("SELECT * FROM meta__ad_insights");
  });

  it("preserves every table under concurrent parallel writes without losing metadata", async () => {
    await Promise.all([
      writeBrandParquetTable({
        spaceId: "brand-par",
        source: "meta",
        table: "t1",
        baseDir,
        rows: [{ v: 1 }],
      }),
      writeBrandParquetTable({
        spaceId: "brand-par",
        source: "meta",
        table: "t2",
        baseDir,
        rows: [{ v: 2 }],
      }),
      writeBrandParquetTable({
        spaceId: "brand-par",
        source: "posthog",
        table: "t3",
        baseDir,
        rows: [{ v: 3 }],
      }),
      writeBrandParquetTable({
        spaceId: "brand-par",
        source: "posthog",
        table: "t4",
        baseDir,
        rows: [{ v: 4 }],
      }),
    ]);
    const manifest = await getBrandWarehouseManifest("brand-par", baseDir);
    expect(Object.keys(manifest.tables).sort()).toEqual([
      "meta__t1",
      "meta__t2",
      "posthog__t3",
      "posthog__t4",
    ]);
  });

  it("extracts raw attribution windows and enforces governed 7d_click without falling back to default attribution", () => {
    const rawRow = {
      spend: "1000",
      actions: [
        {
          action_type: "offsite_conversion.custom.111111111111111",
          value: "18",
          "7d_click": "5",
          "1d_view": "13",
        },
        {
          action_type: "offsite_conversion.custom.222222222222222",
          value: "60",
          "7d_click": "40",
        },
      ],
    };

    // Ungoverned -> conversions=null, cacAllowed=false (never guesses from counts or falls back)
    const ungoverned = extractMetaActionBreakdown(rawRow);
    expect(ungoverned.conversions).toBeNull();
    expect(ungoverned.cacAllowed).toBe(false);
    expect(ungoverned.cacStatus).toBe("unsupported_uncalibrated");
    expect(ungoverned.actions[0]?.windows).toEqual({ "7d_click": 5, "1d_view": 13 });

    // Governed 7d_click -> strictly returns 5 (NOT default 18)
    const mapping = {
      connector: "meta_ads",
      metricName: "Subscription_Created",
      rawAction: "offsite_conversion.custom.111111111111111",
      attributionWindow: "7d_click" as const,
      status: "operator_confirmed" as const,
    };
    const governed = extractMetaActionBreakdown(rawRow, mapping, {
      payloadHasRequestedWindow: true,
    });
    expect(governed.conversions).toBe(5);
    expect(governed.cacAllowed).toBe(true);
    expect(governed.cacStatus).toBe("governed");

    // Raw row missing 7d_click -> blocks CAC instead of falling back to default 18
    const defaultOnlyRow = {
      spend: "1000",
      actions: [{ action_type: "offsite_conversion.custom.111111111111111", value: "18" }],
    };
    const blocked = extractMetaActionBreakdown(defaultOnlyRow, mapping, {
      payloadHasRequestedWindow: false,
    });
    expect(blocked.conversions).toBeNull();
    expect(blocked.cacAllowed).toBe(false);
    expect(blocked.cacStatus).toBe("unsupported_missing_attribution_window");
  });

  it("downgrades legacy count-guessed ontology state and invalidates stale tables when governed metric is saved", async () => {
    const spaceId = "brand-governed";
    const otherSpaceId = "brand-other-ecom";
    const warehouseDir = resolveBrandWarehouseDir(spaceId, baseDir);
    await mkdir(warehouseDir, { recursive: true });

    // Seed prior legacy count-guessed ontology state + stale Meta Parquet table
    await writeFile(
      path.join(warehouseDir, "brand_ontology.json"),
      JSON.stringify({
        version: 1,
        spaceId,
        updatedAt: "2026-12-15T00:00:00.000Z",
        anchorTruth: null,
        acquisitionMappings: {
          meta_ads: {
            connector: "meta_ads",
            rawAction: "offsite_conversion.custom.222222222222222",
            status: "calibrated",
          },
        },
        canonicalAngles: [],
        proposals: {},
      }),
      "utf8",
    );
    await writeBrandParquetTable({
      spaceId,
      source: "meta",
      table: "ad_insights",
      baseDir,
      ontologyMetricSignature: "meta_ads|legacy",
      rows: [{ ad_id: "stale-1", spend: 500, conversions: 20, cac: 25 }],
    });
    await writeBrandParquetTable({
      spaceId: otherSpaceId,
      source: "google",
      table: "ad_insights",
      baseDir,
      ontologyMetricSignature:
        "google_ads|operator_confirmed|Order_Paid|google_ads.conversion.order|1d_click|*",
      rows: [{ ad_id: "g-1", spend: 300, conversions: 6, cac: 50 }],
    });

    // Reading legacy ontology downgrades count-guessed "calibrated" -> "uncalibrated"
    const downgraded = await readBrandOntology(spaceId, baseDir);
    expect(downgraded.acquisitionMappings.meta_ads?.status).toBe("uncalibrated");
    expect(downgraded.acquisitionMappings.meta_ads?.rawAction).toBeNull();

    // Persisting governed definition invalidates stale Meta tables for spaceId without touching Brand #2
    const saved = await saveGovernedMetricDefinition(
      spaceId,
      {
        connector: "meta_ads",
        metricName: "Subscription_Created",
        rawAction: "offsite_conversion.custom.111111111111111",
        attributionWindow: "7d_click",
        accountId: "act_1001",
      },
      baseDir,
    );
    expect(saved.invalidatedTables).toContain("meta__ad_insights");
    expect(saved.ontology.acquisitionMappings.meta_ads?.status).toBe("operator_confirmed");
    expect(saved.ontology.acquisitionMappings.meta_ads?.attributionWindow).toBe("7d_click");

    const afterManifest = await getBrandWarehouseManifest(spaceId, baseDir);
    expect(afterManifest.tables["meta__ad_insights"]).toBeUndefined();

    // Brand #2 remains intact
    const otherManifest = await getBrandWarehouseManifest(otherSpaceId, baseDir);
    expect(otherManifest.tables["google__ad_insights"]).toBeDefined();
  });

  it("formats Zernio GET ad-insights actionAttributionWindows as a camelCase comma-separated string and reads paging.after", () => {
    const out = buildZernioInsightsQueryArgs({
      objectId: "act_123",
      level: "ad",
      fields: "ad_id,spend,actions",
    });
    expect(out.actionAttributionWindows).toBe("7d_click,1d_view,1d_click,28d_click");
    expect("action_attribution_windows" in out).toBe(false);
    expect(typeof out.actionAttributionWindows).toBe("string");

    const single = buildZernioInsightsQueryArgs({ objectId: "act_123" }, ["7d_click"]);
    expect(single.actionAttributionWindows).toBe("7d_click");

    expect(extractNextCursor({ data: [], paging: { after: "cursor_page_2" } })).toBe(
      "cursor_page_2",
    );
    expect(extractNextCursor({ data: [], paging: { cursors: { after: "cursor_nested" } } })).toBe(
      "cursor_nested",
    );

    // Scoped attribution window keeps GET payloads lean
    expect(
      resolveRequestedAttributionWindows({
        connector: "meta_ads",
        metricName: "Subscription_Created",
        rawAction: "offsite_conversion.custom.111",
        attributionWindow: "7d_click",
        status: "operator_confirmed",
      }),
    ).toEqual(["7d_click"]);
    expect(
      resolveRequestedAttributionWindows({
        connector: "meta_ads",
        metricName: "Subscription_Created",
        rawAction: "offsite_conversion.custom.111",
        attributionWindow: "7d_click_1d_view",
        status: "operator_confirmed",
      }),
    ).toEqual(["7d_click", "1d_view"]);
    expect(resolveRequestedAttributionWindows(undefined)).toEqual(["7d_click", "1d_view"]);
  });

  it("retries failed later pages with smaller limits and flags repeated cursors or exhausted retries as incomplete", async () => {
    const limitsSeen: number[] = [];
    let p2Attempts = 0;
    const recovered = await paginateZernioInsights({
      initialLimit: 100,
      minLimit: 25,
      maxRetriesPerPage: 3,
      retryDelayMs: 0,
      fetchPage: async (limit, _after, page) => {
        limitsSeen.push(limit);
        if (page === 1) {
          return { data: [{ ad_id: "a1", spend: 100 }], paging: { after: "c2" } };
        }
        p2Attempts++;
        if (p2Attempts === 1) throw new Error("Meta payload too large");
        return { data: [{ ad_id: "a2", spend: 200 }], paging: {} };
      },
    });
    expect(recovered.incomplete).toBe(false);
    expect(recovered.rows).toHaveLength(2);
    expect(limitsSeen).toEqual([100, 100, 50]);

    const repeated = await paginateZernioInsights({
      retryDelayMs: 0,
      fetchPage: async (_limit, _after, page) => ({
        data: [{ ad_id: `r_${page}`, spend: 10 }],
        paging: { after: "same_cursor" },
      }),
    });
    expect(repeated.incomplete).toBe(true);
    expect(repeated.repeatedCursor).toBe(true);

    const failed = await paginateZernioInsights({
      maxRetriesPerPage: 2,
      retryDelayMs: 0,
      fetchPage: async (_limit, _after, page) => {
        if (page === 1) return { data: [{ ad_id: "a1", spend: 50 }], paging: { after: "c2" } };
        throw new Error("504 Gateway Timeout");
      },
    });
    expect(failed.incomplete).toBe(true);
    expect(failed.errors.length).toBeGreaterThan(0);
    expect(failed.rows).toHaveLength(1);
  });

  it("formats Zernio async report args with array action_attribution_windows and requires both spend and conversion completeness", () => {
    const asyncArgs = buildZernioAsyncReportArgs({
      socialAccountId: "soc_1",
      objectId: "act_123",
      level: "ad",
      fields: "ad_id,spend,actions",
      datePreset: "last_7d",
      windows: ["7d_click"],
    });
    expect(asyncArgs.account_id).toBe("soc_1");
    expect(asyncArgs.object_id).toBe("act_123");
    expect(asyncArgs.date_preset).toBe("last_7d");
    expect(asyncArgs.action_attribution_windows).toEqual(["7d_click"]);

    // 96% spend with 82% conversions must NOT be marked complete
    const partialConv = computeCoverageCompleteness({
      accountSpend: 100000,
      adLevelSpend: 96000,
      accountConversions: 300,
      adLevelConversions: 246,
      paginationIncomplete: false,
    });
    expect(partialConv.coverageComplete).toBe(false);
    expect(partialConv.conversionCoverageRatio).toBe(0.82);

    // >=98% spend AND >=98% conversions with complete pagination IS complete
    const full = computeCoverageCompleteness({
      accountSpend: 100000,
      adLevelSpend: 99500,
      accountConversions: 300,
      adLevelConversions: 298,
      paginationIncomplete: false,
    });
    expect(full.coverageComplete).toBe(true);
    expect(full.spendCoverageRatio).toBe(0.995);
    expect(full.conversionCoverageRatio).toBe(0.993);
  });

  it("classifies 100+ unique creative assets in parallel batches, splits failed batches, and enforces Eval-C pending coverage gate", async () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ assetKey: "ad_" + i }));
    let inFlight = 0;
    let maxInFlight = 0;
    let failedOnce = false;

    const { results, stats } = await runBatchedCreativeClassification(
      items,
      async (batch, batchIdx) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        // Simulate batch 1 returning empty once -> worker must split & retry so all items converge
        if (batchIdx === 1 && !failedOnce) {
          failedOnce = true;
          return new Map();
        }
        const map = new Map();
        for (const item of batch) {
          map.set(item.assetKey, {
            assetKey: item.assetKey,
            angle: "Price & Value",
            confidence: 0.72,
            evidenceQuote: item.assetKey,
          });
        }
        return map;
      },
      { batchSize: 35, concurrency: 3 },
    );

    expect(stats.totalItems).toBe(100);
    expect(stats.batches).toBe(3);
    expect(stats.classifiedCount).toBe(100);
    expect(results.size).toBe(100);
    expect(maxInFlight).toBeLessThanOrEqual(3);

    const evalFailed = evaluateCreativeEnrichment(
      [
        {
          assetKey: "a1",
          adId: "1",
          creativeId: "",
          angle: "Price & Value",
          hook: "",
          format: "Video",
          offer: "",
          creator: "",
          aspectRatio: "9x16",
          provenance: "multimodal_llm",
          confidence: 0.72,
          evidenceQuote: "price",
          contentFetched: false,
          creativeTitle: "",
          creativeBody: "",
          enrichedAt: "2026-12-16T00:00:00Z",
          spend: 200,
        },
        {
          assetKey: "a2",
          adId: "2",
          creativeId: "",
          angle: "Pending enrichment",
          hook: "",
          format: "Unknown",
          offer: "",
          creator: "",
          aspectRatio: "Unknown",
          provenance: "pending_enrichment",
          confidence: 0,
          evidenceQuote: "",
          contentFetched: false,
          creativeTitle: "",
          creativeBody: "",
          enrichedAt: "2026-12-16T00:00:00Z",
          spend: 800,
        },
      ],
      { minEnrichedSpendPct: 0.95 },
    );
    expect(evalFailed.passed).toBe(false);
    expect(evalFailed.pendingAdsCount).toBe(1);
    expect(evalFailed.pendingSpendPct).toBe(0.8);
  });

  it.each(["line", "bar", "horizontalBar"] as const)(
    "does not replace a full %s series with a cropped upload",
    (type) => {
      const count = type === "line" ? 31 : 8;
      const values = Array.from({ length: count }, (_, i) => i + 1);
      const chart = { type, title: "Volume", labels: values.map(String), values };
      expect(extractExecutiveVisualSpecFromBody("", chart)).toBeNull();
    },
  );

  it("auto-extracts an ExecutiveVisualSpec from an analytical Markdown table and renders a valid 2x PNG buffer", async () => {
    const md = [
      "### Angle Performance",
      "| Angle | Spend | Conv | CAC |",
      "|---|---:|---:|---:|",
      "| Price & Value | $31,990 | 83 | $385 |",
      "| Preventive Testing | $9,648 | 18 | $536 |",
      "| Medical Authority | $4,389 | 11 | $399 |",
      "| **Total** | **$46,027** | **112** | **$411** |",
    ].join("\n");
    const spec = extractExecutiveVisualSpecFromBody(md);
    expect(spec).not.toBeNull();
    expect(spec!.chartFamily).toBe("ranked_bar");
    expect(spec!.items).toHaveLength(3);
    expect(spec!.items[0]!.label).toBe("Price & Value");
    expect(spec!.items[0]!.value).toBe(31990);
    expect(spec!.items[0]!.annotation).toBe("CAC $385");

    const png = await renderExecutiveChartPng(spec!);
    // PNG magic bytes: 89 50 4E 47
    expect(png.byteLength).toBeGreaterThan(1000);
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(png[2]).toBe(0x4e);
    expect(png[3]).toBe(0x47);
  });

  it("checkpoints completed enrichment batches durably and converges to 0 pending on resume after interruption", async () => {
    const spaceId = "space-checkpoint-resume";
    const items = Array.from({ length: 40 }, (_, i) => ({
      assetKey: "ck_" + i,
      adId: "ad_" + i,
    }));

    // Run 1: batch 0 succeeds and checkpoints; batch 1 aborts/fails
    await runBatchedCreativeClassification(
      items,
      async (batch, batchIdx) => {
        const out = new Map();
        if (batchIdx === 0) {
          for (const it of batch) {
            out.set(it.assetKey, {
              assetKey: it.assetKey,
              angle: "Price & Value",
              hook: "Save today",
              format: "Video",
              offer: "$199",
              creator: "",
              aspectRatio: "9x16",
              confidence: 0.85,
              evidenceQuote: "Save today",
            });
          }
        }
        return out;
      },
      {
        batchSize: 20,
        concurrency: 2,
        retrySplitOnEmpty: false,
        onBatchComplete: async (batchMap) => {
          const recs = [...batchMap.entries()].map(([k, v]) => ({
            assetKey: k,
            adId: k,
            creativeId: "",
            angle: v.angle,
            hook: v.hook ?? "",
            format: "Video" as const,
            offer: v.offer ?? "",
            creator: "",
            aspectRatio: "9x16" as const,
            provenance: "multimodal_llm" as const,
            confidence: v.confidence,
            evidenceQuote: v.evidenceQuote ?? "",
            contentFetched: false,
            creativeTitle: "",
            creativeBody: "",
            enrichedAt: new Date().toISOString(),
          }));
          await appendCreativeEnrichmentCheckpoint(spaceId, recs, baseDir);
        },
      },
    );

    const afterInterrupt = await loadCreativeEnrichmentCheckpoint(spaceId, baseDir);
    expect(afterInterrupt.size).toBe(20);

    // Run 2 (resume): skip already-checkpointed keys and classify the remaining 20
    const remaining = items.filter((it) => !afterInterrupt.has(it.assetKey));
    expect(remaining).toHaveLength(20);
    await runBatchedCreativeClassification(
      remaining,
      async (batch) => {
        const out = new Map();
        for (const it of batch) {
          out.set(it.assetKey, {
            assetKey: it.assetKey,
            angle: "Preventive Testing",
            hook: "Early detection",
            format: "Static",
            offer: "",
            creator: "",
            aspectRatio: "4x5",
            confidence: 0.82,
            evidenceQuote: "Early detection",
          });
        }
        return out;
      },
      {
        batchSize: 20,
        concurrency: 2,
        onBatchComplete: async (batchMap) => {
          const recs = [...batchMap.entries()].map(([k, v]) => ({
            assetKey: k,
            adId: k,
            creativeId: "",
            angle: v.angle,
            hook: v.hook ?? "",
            format: "Static" as const,
            offer: v.offer ?? "",
            creator: "",
            aspectRatio: "4x5" as const,
            provenance: "multimodal_llm" as const,
            confidence: v.confidence,
            evidenceQuote: v.evidenceQuote ?? "",
            contentFetched: false,
            creativeTitle: "",
            creativeBody: "",
            enrichedAt: new Date().toISOString(),
          }));
          await appendCreativeEnrichmentCheckpoint(spaceId, recs, baseDir);
        },
      },
    );

    const converged = await loadCreativeEnrichmentCheckpoint(spaceId, baseDir);
    expect(converged.size).toBe(40);
    const evalC = evaluateCreativeEnrichment(
      [...converged.values()].map((r) => ({ ...r, spend: 100 })),
      { minEnrichedSpendPct: 0.95 },
    );
    expect(evalC.passed).toBe(true);
    expect(evalC.pendingAdsCount).toBe(0);
    expect(evalC.enrichedSpendPct).toBe(1);
  });

  it("builds deterministic Meta Ads Manager deep links for ad rows", () => {
    expect(metaAdManagerUrl("act_999888777", "111222333")).toBe(
      "https://adsmanager.facebook.com/adsmanager/manage/ads?act=999888777&selected_ad_ids=111222333",
    );
    expect(metaAdManagerUrl("999888777", "111222333")).toBe(
      "https://adsmanager.facebook.com/adsmanager/manage/ads?act=999888777&selected_ad_ids=111222333",
    );
    expect(metaAdManagerUrl("", "111222333")).toBe("");
    expect(metaAdManagerUrl("act_999888777", "")).toBe("");
  });
});
