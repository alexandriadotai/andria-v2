import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  getBrandWarehouseManifest,
  invalidateBrandWarehouseTablesBySource,
  queryBrandWarehouseSql,
  resolveBrandWarehouseDir,
  validateReadOnlyBrandSql,
  writeBrandParquetTable,
} from "./brand-warehouse.js";
import {
  computeCoverageCompleteness,
  paginateZernioInsights,
  warehouseWindow,
} from "./brand-warehouse-sync.js";

it("bounds the UTC lookback even across midnight, month and leap-year boundaries", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: -20, max: 120 }),
      fc.integer({ min: 0, max: 25000 }),
      fc.boolean(),
      (requested, day, last) => {
        const now = day * 86400000 + (last ? 86399999 : 0);
        const window = warehouseWindow(requested, now);
        expect(window.days).toBe(Math.max(1, Math.min(requested, 90)));
        expect(Date.parse(window.windowEnd)).toBe(day * 86400000);
        expect(Date.parse(window.windowStart)).toBe((day - window.days) * 86400000);
      },
    ),
    {
      seed: 525,
      examples: [
        [1, 19783, true],
        [90, 19784, false],
      ],
    },
  );
});

it("retains every fetched row and marks a capped cursor stream incomplete", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 12 }),
      async (pages, maxPages) => {
        const result = await paginateZernioInsights({
          maxPages,
          fetchPage: async (_, after) => {
            const id = Number(after ?? 1);
            return { data: [{ id }], nextCursor: id < pages ? String(id + 1) : undefined };
          },
        });
        expect(result.rows).toEqual(
          Array.from({ length: Math.min(pages, maxPages) }, (_, i) => ({ id: i + 1 })),
        );
        expect(result.incomplete).toBe(pages > maxPages);
      },
    ),
    { seed: 904 },
  );
});

it("never claims complete coverage for partial pagination or missing conversions", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 10000 }),
      fc.integer({ min: 0, max: 10000 }),
      fc.boolean(),
      fc.option(fc.integer({ min: 0, max: 10000 })),
      (total, actual, paginationIncomplete, conversions) => {
        const result = computeCoverageCompleteness({
          accountSpend: total,
          adLevelSpend: actual,
          accountConversions: total,
          adLevelConversions: conversions,
          paginationIncomplete,
        });
        expect(result.coverageComplete).toBe(
          !paginationIncomplete &&
            conversions !== null &&
            Math.min(actual, conversions) * 100 >= total * 98,
        );
      },
    ),
    {
      seed: 104,
      numRuns: 200,
      examples: [
        [10000, 9799, false, 10000],
        [10000, 10000, false, 9799],
        [10000, 9800, false, 9800],
      ],
    },
  );
});

it("recognizes exact decimal coverage despite floating-point summation", () => {
  const spend = Array.from({ length: 98 }, () => 0.1).reduce((sum, value) => sum + value, 0);
  const coverage = (adLevelSpend: number) =>
    computeCoverageCompleteness({
      accountSpend: 10,
      adLevelSpend,
      accountConversions: null,
      adLevelConversions: null,
      paginationIncomplete: false,
    });
  expect(coverage(spend)).toMatchObject({ spendCoverageRatio: 0.98, coverageComplete: true });
  expect(coverage(spend - 0.000001).coverageComplete).toBe(false);
});

it("supports quoted filter data in CTEs and refuses external readers", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("read_csv", "read_json", "read_parquet", "read_blob"),
      fc.stringMatching(/^[a-z']{0,20}$/),
      (fn, text) => {
        const sql = `WITH t AS (SELECT '${text.replaceAll("'", "''")}${fn}' AS value) SELECT * FROM t`;
        expect(validateReadOnlyBrandSql(`${sql};`)).toEqual(sql);
        expect(() =>
          validateReadOnlyBrandSql(`${sql} /* fixture */ JOIN ${fn}('fixture') ON true`),
        ).toThrow(/Disallowed/);
        expect(() => validateReadOnlyBrandSql(`${sql}; SELECT 1`)).toThrow(/single/);
      },
    ),
    { seed: 122 },
  );
});

it("keeps every warehouse below its root", () => {
  fc.assert(
    fc.property(fc.string(), (space) => {
      const root = path.resolve(tmpdir(), "brand-fixture");
      expect(path.dirname(resolveBrandWarehouseDir(space, root))).toBe(
        path.join(root, "brand-warehouses"),
      );
    }),
    { seed: 91 },
  );
});

it("reads one complete generation while replacing and invalidating tables", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "warehouse-model-"));
  try {
    const scope = { baseDir, spaceId: "brand-a" };
    const write = (size: number, table = "daily") =>
      writeBrandParquetTable({
        ...scope,
        source: "ads",
        table,
        rows: Array.from({ length: size }, () => ({ generation: size })),
      });
    const read = async () => {
      const result = await queryBrandWarehouseSql({
        ...scope,
        sql: "SELECT generation FROM ads__daily",
      });
      const n = result.availableTables.find((t) => t.viewName === "ads__daily")!.rowCount;
      expect(result.rows).toEqual(Array.from({ length: n }, () => ({ generation: n })));
    };
    await write(1, "raw_creatives");
    await write(2, "creative_enrichments");
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { minLength: 3, maxLength: 4 }),
        async (sizes) => {
          await write(sizes[0]!);
          await Promise.all([...sizes.slice(1).map((n) => write(n)), read(), read()]);
          await read();
          const invalidate = () =>
            invalidateBrandWarehouseTablesBySource(scope.spaceId, ["ads"], baseDir);
          const inspect = queryBrandWarehouseSql({
            ...scope,
            sql: "SELECT table_name FROM information_schema.tables WHERE table_name = 'ads__daily'",
          });
          const [snapshot] = await Promise.all([inspect, write(sizes[0]!), invalidate()]);
          expect(snapshot.rowCount).toBe(
            snapshot.availableTables.some((t) => t.viewName === "ads__daily") ? 1 : 0,
          );
          if ((await getBrandWarehouseManifest(scope.spaceId, baseDir)).tables.ads__daily)
            await read();
          await invalidate();
          const files = await readdir(
            path.join(resolveBrandWarehouseDir(scope.spaceId, baseDir), "tables", "ads"),
          );
          // The previous release deletes unknown *.parquet files even for preserved tables.
          expect(files.filter((name) => name.endsWith(".parquet"))).toEqual([]);
          expect(files.filter((name) => !name.endsWith(".meta.json"))).toHaveLength(2);
          const manifest = await getBrandWarehouseManifest(scope.spaceId, baseDir);
          expect(Object.keys(manifest.tables).sort()).toEqual([
            "ads__creative_enrichments",
            "ads__raw_creatives",
          ]);
          expect(
            (await queryBrandWarehouseSql({ ...scope, sql: "SELECT * FROM ads__raw_creatives" }))
              .rowCount,
          ).toBe(1);
        },
      ),
      { seed: 203, numRuns: 10, endOnFailure: true },
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}, 60000);
