import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CreativeGoldExample, MultiConnectorBrandOntology } from "@alexandria/core";
import { computeOntologyMetricSignature, retry } from "@alexandria/core";
import { bestEffort } from "@alexandria/logging";
import { posthogDefinition } from "./posthog-aggregates.js";

export interface BrandTableManifestEntry {
  source: string;
  table: string;
  viewName: string;
  parquetPath: string;
  rowCount: number;
  columns: string[];
  syncedAt: string;
  windowStart?: string;
  windowEnd?: string;
  /** Deterministic BrandOntology metric signature used to derive conversions/CAC in this table. */
  ontologyMetricSignature?: string;
}

interface BrandWarehouseManifest {
  spaceId: string;
  updatedAt: string;
  tables: Record<string, BrandTableManifestEntry>;
}

interface BrandSqlQueryResult {
  rows: Record<string, unknown>[];
  columns: string[];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  availableTables: Array<{
    viewName: string;
    source: string;
    table: string;
    rowCount: number;
    syncedAt: string;
    ageSec: number;
    columns: string[];
  }>;
}

const SAFE_IDENT_RE = /[^a-zA-Z0-9_-]/g;
const MAX_SQL_LENGTH = 16_000;
const DEFAULT_ROW_LIMIT = 200;
const MAX_ROW_LIMIT = 1_000;

const ALLOWED_LEADING_SQL_RE = /^\s*(?:SELECT|WITH|DESCRIBE|SHOW|EXPLAIN)\b/i;
const FORBIDDEN_SQL_RE =
  /\b(?:ATTACH|DETACH|COPY|EXPORT|IMPORT|INSTALL|LOAD|PRAGMA|SET\s+|RESET\s+|CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CALL|CHECKPOINT|VACUUM|FORCE|read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_ndjson|read_ndjson_auto|read_text|read_blob|parquet_scan|csv_scan|json_scan|glob|duckdb_settings|getenv|current_setting)\b/i;

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(SAFE_IDENT_RE, "_")
    .replace(/^_+|_+$/g, "");
  return (cleaned || fallback).slice(0, 64);
}

function resolveBrandWarehouseRoot(baseDir?: string): string {
  const root =
    baseDir?.trim() ||
    process.env.BRAND_WAREHOUSE_DIR?.trim() ||
    process.env.DATA_DIR?.trim() ||
    process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim() ||
    tmpdir();
  return path.join(root, "brand-warehouses");
}

export function resolveBrandWarehouseDir(spaceId: string, baseDir?: string): string {
  const safeSpace = sanitizeSegment(spaceId, "default");
  return path.join(resolveBrandWarehouseRoot(baseDir), safeSpace);
}

function viewNameFor(source: string, table: string): string {
  return `${sanitizeSegment(source, "src")}__${sanitizeSegment(table, "tbl")}`;
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function normalizeCell(value: unknown): unknown {
  if (typeof value === "bigint") {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (
    value &&
    typeof value === "object" &&
    "days" in value &&
    typeof (value as { days: unknown }).days === "number" &&
    Object.keys(value).length === 1
  ) {
    return new Date((value as { days: number }).days * 86_400_000).toISOString().slice(0, 10);
  }
  if (Array.isArray(value)) return value.map(normalizeCell);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeCell(v);
    }
    return out;
  }
  return value;
}

export function validateReadOnlyBrandSql(sql: string): string {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed) throw new Error("SQL query is empty.");
  if (trimmed.length > MAX_SQL_LENGTH) {
    throw new Error(`SQL query exceeds maximum length (${MAX_SQL_LENGTH} chars).`);
  }
  if (trimmed.includes(";")) {
    throw new Error("Only a single read-only SQL statement is allowed.");
  }
  // Strip single-quoted string literals before keyword scanning so filter values like 'copy' pass.
  const withoutStrings = trimmed.replace(/'(?:''|[^'])*'/g, "''");
  if (!ALLOWED_LEADING_SQL_RE.test(withoutStrings)) {
    throw new Error(
      "Only read-only SELECT / WITH / DESCRIBE / SHOW / EXPLAIN queries are allowed.",
    );
  }
  const forbidden = withoutStrings.match(FORBIDDEN_SQL_RE);
  if (forbidden) {
    throw new Error(
      `Disallowed SQL operation or function in read-only warehouse query: ${forbidden[0]}`,
    );
  }
  return trimmed;
}

async function loadDuckDb() {
  return import("@duckdb/node-api");
}

async function readManifestFile(
  warehouseDir: string,
  spaceId: string,
): Promise<BrandWarehouseManifest> {
  const tablesRoot = path.join(warehouseDir, "tables");
  const tables: Record<string, BrandTableManifestEntry> = {};
  let latestMs = 0;
  try {
    const sourceDirs = await readdir(tablesRoot, { withFileTypes: true });
    for (const sDir of sourceDirs) {
      if (!sDir.isDirectory()) continue;
      const dirPath = path.join(tablesRoot, sDir.name);
      const files = await readdir(dirPath);
      for (const file of files) {
        if (!file.endsWith(".meta.json")) continue;
        try {
          const raw = await readFile(path.join(dirPath, file), "utf8");
          const entry = JSON.parse(raw) as BrandTableManifestEntry;
          if (
            entry &&
            typeof entry.viewName === "string" &&
            typeof entry.parquetPath === "string"
          ) {
            tables[entry.viewName] = entry;
            const ms = Date.parse(entry.syncedAt);
            if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
          }
        } catch {
          // Ignore malformed/in-flight temp metadata files.
        }
      }
    }
  } catch {
    // Warehouse directory not created yet.
  }
  return {
    spaceId,
    updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : new Date(0).toISOString(),
    tables,
  };
}

async function writeTableMetaFile(
  sourceDir: string,
  safeTable: string,
  entry: BrandTableManifestEntry,
): Promise<void> {
  const metaPath = path.join(sourceDir, `${safeTable}.meta.json`);
  const tmpPath = path.join(sourceDir, `.${safeTable}.${randomUUID()}.meta.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(entry, null, 2), "utf8");
    await rename(tmpPath, metaPath);
  } catch (error) {
    await bestEffort("remove unpublished metadata", rm(tmpPath, { force: true }));
    throw error;
  }
}

export async function getBrandWarehouseManifest(
  spaceId: string,
  baseDir?: string,
): Promise<BrandWarehouseManifest> {
  const warehouseDir = resolveBrandWarehouseDir(spaceId, baseDir);
  return readManifestFile(warehouseDir, spaceId);
}

// The previous release invalidates every unfamiliar *.parquet file, including creatives.
const GENERATION_SUFFIX = ".parquet.gen";

// A writer keeps its input beside the generation until its metadata rename commits.
// Snapshot retired candidates *before* reading the live pointer: new generations
// can never re-use a name, even when another process publishes during cleanup.
async function retireGenerations(dir: string, table: string) {
  const candidates = (await readdir(dir)).filter(
    (file) =>
      file.startsWith(`${table}.`) &&
      (file === `${table}.parquet` || file.endsWith(GENERATION_SUFFIX)) &&
      !existsSync(path.join(dir, `${file}.ndjson`)),
  );
  const meta = path.join(dir, `${table}.meta.json`);
  let current: string | undefined;
  try {
    current = path.basename(JSON.parse(await readFile(meta, "utf8")).parquetPath);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  for (const file of candidates)
    if (file !== current) await rm(path.join(dir, file), { force: true });
}

const PRESERVED_CREATIVE_TABLES = new Set(["creative_enrichments", "raw_creatives"]);

export async function invalidateBrandWarehouseTablesBySource(
  spaceId: string,
  sources: readonly string[],
  baseDir?: string,
): Promise<string[]> {
  const warehouseDir = resolveBrandWarehouseDir(spaceId, baseDir);
  const removed: string[] = [];
  for (const src of sources) {
    const safeSource = sanitizeSegment(src, "source");
    const sourceDir = path.join(warehouseDir, "tables", safeSource);
    const files = await readdir(sourceDir).catch(() => [] as string[]);
    for (const file of files) {
      if (!file.endsWith(".meta.json")) continue;
      const tableName = file.slice(0, -".meta.json".length);
      if (PRESERVED_CREATIVE_TABLES.has(tableName)) continue;
      await rm(path.join(sourceDir, file), { force: true });
      removed.push(viewNameFor(safeSource, tableName));
      await bestEffort("retire invalidated generations", retireGenerations(sourceDir, tableName));
    }
  }
  return removed;
}

export async function writeBrandParquetTable(input: {
  spaceId: string;
  source: string;
  table: string;
  rows: Record<string, unknown>[];
  emptySchema?: Record<string, "VARCHAR" | "BIGINT" | "DOUBLE" | "DATE">;
  windowStart?: string;
  windowEnd?: string;
  ontologyMetricSignature?: string;
  syncedAt?: string;
  baseDir?: string;
}): Promise<BrandTableManifestEntry> {
  const safeSource = sanitizeSegment(input.source, "source");
  const safeTable = sanitizeSegment(input.table, "table");
  const viewName = viewNameFor(safeSource, safeTable);
  const warehouseDir = resolveBrandWarehouseDir(input.spaceId, input.baseDir);
  const sourceDir = path.join(warehouseDir, "tables", safeSource);
  await mkdir(sourceDir, { recursive: true });

  const parquetPath = path.join(sourceDir, `${safeTable}.${randomUUID()}${GENERATION_SUFFIX}`);
  const ndjsonPath = `${parquetPath}.ndjson`;
  const rowsToWrite = input.rows.length > 0 ? input.rows : [{ _empty: true }];
  const ndjson = rowsToWrite.map((r) => JSON.stringify(r)).join("\n") + "\n";
  try {
    await writeFile(ndjsonPath, ndjson, "utf8");

    const { DuckDBInstance } = await loadDuckDb();
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    let columns: string[] = [];
    try {
      if (input.rows.length > 0) {
        await conn.run(
          `COPY (SELECT * FROM read_json_auto(${sqlLiteral(ndjsonPath)}, maximum_object_size=33554432)) TO ${sqlLiteral(parquetPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`,
        );
        const schemaRes = await conn.runAndReadAll(
          `DESCRIBE SELECT * FROM read_parquet(${sqlLiteral(parquetPath)})`,
        );
        columns = schemaRes
          .getRowObjects()
          .map((r) => String(r.column_name ?? ""))
          .filter(Boolean);
      } else {
        const fields = Object.entries(input.emptySchema ?? {});
        const projection = fields
          .map(([name, type]) => `CAST(NULL AS ${type}) AS ${sqlIdent(name)}`)
          .join(", ");
        await conn.run(
          `COPY (SELECT ${projection || "CAST(NULL AS VARCHAR) AS _empty"} WHERE FALSE) TO ${sqlLiteral(parquetPath)} (FORMAT PARQUET)`,
        );
        columns = fields.map(([name]) => name);
      }
    } finally {
      conn.closeSync();
      instance.closeSync();
    }

    const syncedAt = input.syncedAt ?? new Date().toISOString();
    const entry: BrandTableManifestEntry = {
      source: safeSource,
      table: safeTable,
      viewName,
      parquetPath,
      rowCount: input.rows.length,
      columns,
      syncedAt,
      ...(input.windowStart ? { windowStart: input.windowStart } : {}),
      ...(input.windowEnd ? { windowEnd: input.windowEnd } : {}),
      ...(input.ontologyMetricSignature
        ? { ontologyMetricSignature: input.ontologyMetricSignature }
        : {}),
    };

    await writeTableMetaFile(sourceDir, safeTable, entry);
    return entry;
  } finally {
    await bestEffort("rm", rm(ndjsonPath, { force: true }));
    await bestEffort("retire replaced generations", retireGenerations(sourceDir, safeTable));
  }
}

interface WarehouseQuery {
  spaceId: string;
  sql: string;
  limit?: number;
  rawPredictions?: boolean;
  baseDir?: string;
}
class RetiredGeneration extends Error {}

export function queryBrandWarehouseSql(input: WarehouseQuery) {
  return retry(() => querySnapshot(input), {
    attempts: 4,
    delayMs: 0,
    retryable: (error) => error instanceof RetiredGeneration,
  });
}

async function querySnapshot(input: WarehouseQuery): Promise<BrandSqlQueryResult> {
  const safeSql = validateReadOnlyBrandSql(input.sql);
  const limit = Math.max(
    1,
    Math.min(
      MAX_ROW_LIMIT,
      Number.isFinite(input.limit) ? Math.floor(input.limit!) : DEFAULT_ROW_LIMIT,
    ),
  );
  const warehouseDir = resolveBrandWarehouseDir(input.spaceId, input.baseDir);
  const manifest = await readManifestFile(warehouseDir, input.spaceId);
  const entries = Object.values(manifest.tables);
  const nowMs = Date.now();
  const availableTables = entries.map((e) => ({
    viewName: e.viewName,
    source: e.source,
    table: e.table,
    rowCount: e.rowCount,
    syncedAt: e.syncedAt,
    ageSec: Math.max(0, Math.round((nowMs - Date.parse(e.syncedAt)) / 1000)),
    columns: e.columns,
  }));

  if (entries.length === 0) {
    throw new Error(
      "Brand warehouse has no synced tables yet. Call sync_brand_warehouse first to populate this brand's DuckDB Parquet tables.",
    );
  }

  const t0 = performance.now();
  const { DuckDBInstance } = await loadDuckDb();
  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();
  try {
    // Track short table name collisions so unambiguous short aliases work too.
    const shortNameCounts = new Map<string, number>();
    for (const e of entries) {
      shortNameCounts.set(e.table, (shortNameCounts.get(e.table) ?? 0) + 1);
    }
    // Guard against stale metric tables written by an in-flight sync before a governed metric edit completed
    let gold: CreativeGoldExample[] = [];
    let ontology: MultiConnectorBrandOntology | undefined;
    try {
      const ontRaw = await readFile(path.join(warehouseDir, "brand_ontology.json"), "utf8");
      const parsed = JSON.parse(ontRaw) as MultiConnectorBrandOntology;
      if (parsed.spaceId === input.spaceId) {
        ontology = parsed;
        if (!input.rawPredictions) gold = parsed.creativeGold ?? [];
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const purchaseSignature = ontology && posthogDefinition(ontology)?.signature;

    if (gold.length) {
      await conn.run(
        "CREATE TABLE brand__correction_eval (source VARCHAR, asset_key VARCHAR, dimension VARCHAR, expected VARCHAR, predicted VARCHAR)",
      );
      const values = gold.map(
        (g) =>
          "(" + [g.source, g.assetKey, g.dimension, g.expected].map(sqlLiteral).join(",") + ")",
      );
      await conn.run(
        "INSERT INTO brand__correction_eval(source,asset_key,dimension,expected) VALUES " +
          values.join(","),
      );
    }
    for (const e of entries) {
      if (e.ontologyMetricSignature) {
        const connector = e.ontologyMetricSignature.split("|")[0]?.trim().toLowerCase() ?? "";
        const stale =
          e.source === "posthog"
            ? purchaseSignature !== e.ontologyMetricSignature
            : ontology?.acquisitionMappings?.[connector] &&
              computeOntologyMetricSignature(ontology, connector) !== e.ontologyMetricSignature;
        if (stale) {
          throw new Error(
            `Warehouse table ${e.viewName} is stale after Brand Ontology metric update; run sync_brand_warehouse to refresh.`,
          );
        }
      }
      // Ensure parquetPath stays strictly inside this brand's warehouse directory.
      const resolvedParquet = path.resolve(e.parquetPath);
      const resolvedBrandDir = path.resolve(warehouseDir) + path.sep;
      if (!resolvedParquet.startsWith(resolvedBrandDir)) continue;
      try {
        await conn.run(
          `CREATE OR REPLACE TABLE ${sqlIdent(e.viewName)} AS SELECT * FROM read_parquet(${sqlLiteral(resolvedParquet)})`,
        );
      } catch (error) {
        if (!existsSync(resolvedParquet))
          throw new RetiredGeneration("Warehouse changed during query", { cause: error });
        throw error;
      }
      // Correct the analytical projection only. The raw prediction remains available for evaluation.
      if (
        gold.length &&
        ["creative_enrichments", "ad_insights"].includes(e.table) &&
        e.columns.includes("asset_key")
      ) {
        const table = sqlIdent(e.viewName);
        for (const dimension of ["angle", "format"]) {
          if (!e.columns.includes(dimension)) continue;
          const matches =
            "g.source=" +
            sqlLiteral(e.source) +
            " AND g.dimension=" +
            sqlLiteral(dimension) +
            " AND g.asset_key=t.asset_key";
          if (e.table === "creative_enrichments") {
            await conn.run(
              "UPDATE brand__correction_eval AS g SET predicted=t." +
                dimension +
                " FROM " +
                table +
                " AS t WHERE " +
                matches,
            );
          }
          const provenance = e.table === "ad_insights" ? "angle_source" : "provenance";
          const mark =
            dimension === "angle" && e.columns.includes(provenance)
              ? ", " + provenance + "='brand_ontology_override'"
              : "";
          await conn.run(
            "UPDATE " +
              table +
              " AS t SET " +
              dimension +
              "=g.expected" +
              mark +
              " FROM brand__correction_eval AS g WHERE " +
              matches,
          );
        }
      }
      if (shortNameCounts.get(e.table) === 1) {
        await conn.run(
          `CREATE OR REPLACE VIEW ${sqlIdent(e.table)} AS SELECT * FROM ${sqlIdent(e.viewName)}`,
        );
      }
    }

    await conn.run("SET enable_external_access = false");
    const reader = await conn.runAndReadAll(safeSql);
    const allRows = reader.getRowObjects();
    const truncated = allRows.length > limit;
    const sliced = (truncated ? allRows.slice(0, limit) : allRows).map((row) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) out[k] = normalizeCell(v);
      return out;
    });
    const columns = sliced.length > 0 ? Object.keys(sliced[0]!) : reader.columnNames();
    const durationMs = Math.round((performance.now() - t0) * 10) / 10;

    return {
      rows: sliced,
      columns,
      rowCount: allRows.length,
      truncated,
      durationMs,
      availableTables,
    };
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}
