import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getBrandWarehouseManifest,
  queryBrandWarehouseSql,
  validateReadOnlyBrandSql,
  writeBrandParquetTable,
} from "./brand-warehouse.js";

describe("per-brand DuckDB + Parquet warehouse", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "andria-warehouse-test-"));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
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
        { ad_id: "a1", angle: "Angle A", format: "Image", spend: 1000, conversions: 10, zero_conv_waste: 0 },
        { ad_id: "a2", angle: "Angle A", format: "Video", spend: 400, conversions: 0, zero_conv_waste: 400 },
        { ad_id: "a3", angle: "Angle B", format: "Image", spend: 600, conversions: 4, zero_conv_waste: 0 },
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
        { day: "2026-12-13", conversions: 20, meta_tracked_conversions: 12, dark_unattributed_conversions: 8 },
        { day: "2026-12-14", conversions: 25, meta_tracked_conversions: 15, dark_unattributed_conversions: 10 },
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
    expect(validateReadOnlyBrandSql("SELECT * FROM meta__ad_insights WHERE angle = 'copy test'")).toContain(
      "SELECT * FROM meta__ad_insights",
    );
  });

  it("preserves every table under concurrent parallel writes without losing metadata", async () => {
    await Promise.all([
      writeBrandParquetTable({ spaceId: "brand-par", source: "meta", table: "t1", baseDir, rows: [{ v: 1 }] }),
      writeBrandParquetTable({ spaceId: "brand-par", source: "meta", table: "t2", baseDir, rows: [{ v: 2 }] }),
      writeBrandParquetTable({ spaceId: "brand-par", source: "posthog", table: "t3", baseDir, rows: [{ v: 3 }] }),
      writeBrandParquetTable({ spaceId: "brand-par", source: "posthog", table: "t4", baseDir, rows: [{ v: 4 }] }),
    ]);
    const manifest = await getBrandWarehouseManifest("brand-par", baseDir);
    expect(Object.keys(manifest.tables).sort()).toEqual([
      "meta__t1",
      "meta__t2",
      "posthog__t3",
      "posthog__t4",
    ]);
  });
});
