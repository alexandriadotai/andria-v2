import type { DataPlaneIntegrityReport, EvalCCreativeReport } from "@alexandria/core";
import { computeOntologyMetricSignature } from "@alexandria/core";
import { getLogger } from "@alexandria/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import { readBrandOntology } from "./brand-ontology-store.js";
import type { BrandTableManifestEntry } from "./brand-warehouse.js";
import { getBrandWarehouseManifest } from "./brand-warehouse.js";
import { posthogDefinition, posthogSchemas } from "./posthog-aggregates.js";
import type { SourceBlockerCode } from "./source-diagnostics.js";
import { classifySourceError } from "./source-diagnostics.js";
import { createConnectorHelper } from "./warehouse-connector.js";
import { syncZernioMetaToWarehouse } from "./warehouse-meta-publication.js";
import { syncPostHogToWarehouse } from "./warehouse-posthog.js";

export {
  appendCreativeEnrichmentCheckpoint,
  loadCreativeEnrichmentCheckpoint,
} from "./warehouse-checkpoints.js";
export type {
  CoverageCompleteness,
  MetaActionBreakdown,
  PaginateZernioResult,
} from "./warehouse-insights.js";
export {
  buildZernioAsyncReportArgs,
  buildZernioInsightsQueryArgs,
  computeCoverageCompleteness,
  extractMetaActionBreakdown,
  extractNextCursor,
  extractRawMetaActions,
  paginateZernioInsights,
  resolveRequestedAttributionWindows,
  ZERNIO_DEFAULT_ATTRIBUTION_WINDOWS,
} from "./warehouse-insights.js";

const DEFAULT_SYNC_DAYS = 7;
const MAX_SYNC_DAYS = 90;
const FRESHNESS_TTL_MS = 15 * 60 * 1000;

interface BrandWarehouseSyncInput {
  sources?: string[];
  days?: number;
  force?: boolean;
}

interface BrandWarehouseSyncResult {
  spaceId: string;
  windowStart: string;
  windowEnd: string;
  days: number;
  skippedFresh: boolean;
  durationMs: number;
  tables: Array<{
    viewName: string;
    source: string;
    table: string;
    rowCount: number;
    columns: string[];
    syncedAt: string;
  }>;
  errors: Array<{
    source: string;
    error: string;
    code: SourceBlockerCode;
    retryable: boolean;
    requiresUserReconnect: boolean;
  }>;
  evalD?: DataPlaneIntegrityReport;
  evalC?: EvalCCreativeReport;
}

export function warehouseWindow(requestedDays: number = DEFAULT_SYNC_DAYS, now = Date.now()) {
  const days = Math.min(Math.max(1, Math.floor(requestedDays)), MAX_SYNC_DAYS);
  return {
    days,
    windowEnd: new Date(now).toISOString().slice(0, 10),
    windowStart: new Date(now - days * 86_400_000).toISOString().slice(0, 10),
  };
}

export async function syncBrandWarehouse(
  ctx: RunContext,
  input: BrandWarehouseSyncInput = {},
): Promise<BrandWarehouseSyncResult> {
  const t0 = performance.now();
  const spaceId = ctx.run.spaceId;
  const { days, windowStart, windowEnd } = warehouseWindow(input.days);
  const requestedSources = new Set(
    (input.sources?.length ? input.sources : ["meta", "posthog"]).map((s) => s.toLowerCase()),
  );

  const [existing, currentOntology] = await Promise.all([
    getBrandWarehouseManifest(spaceId),
    readBrandOntology(spaceId),
  ]);
  const currentMetaSig = computeOntologyMetricSignature(currentOntology, "meta_ads");
  const currentSignature = posthogDefinition(currentOntology)?.signature;
  const existingEntries = Object.values(existing.tables);
  if (!input.force && existingEntries.length > 0) {
    const now = Date.now();
    const allFresh = [...requestedSources].every((src) =>
      existingEntries.some((e) => {
        if (e.source !== src || e.windowStart !== windowStart || e.windowEnd !== windowEnd)
          return false;
        if (
          src === "posthog" &&
          !Object.keys(posthogSchemas).every((table) => {
            const entry = existing.tables["posthog__" + table];
            return (
              entry?.windowStart === windowStart &&
              entry.windowEnd === windowEnd &&
              entry.columns.length > 0 &&
              Boolean(currentSignature) &&
              entry.ontologyMetricSignature === currentSignature &&
              now - Date.parse(entry.syncedAt) < FRESHNESS_TTL_MS
            );
          })
        )
          return false;
        if (now - Date.parse(e.syncedAt) >= FRESHNESS_TTL_MS) return false;
        if ((src === "meta" || src === "zernio") && e.ontologyMetricSignature !== currentMetaSig) {
          return false;
        }
        return true;
      }),
    );
    if (allFresh) {
      return {
        spaceId,
        windowStart,
        windowEnd,
        days,
        skippedFresh: true,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        tables: existingEntries.map((e) => ({
          viewName: e.viewName,
          source: e.source,
          table: e.table,
          rowCount: e.rowCount,
          columns: e.columns,
          syncedAt: e.syncedAt,
        })),
        errors: [],
      };
    }
  }

  const helper = await createConnectorHelper(ctx);
  const tasks: Array<{ source: string; run: Promise<BrandTableManifestEntry[]> }> = [];
  let posthogPromise: Promise<unknown> = Promise.resolve();
  if (requestedSources.has("posthog")) {
    const p = syncPostHogToWarehouse(helper, spaceId, days, windowStart, windowEnd);
    posthogPromise = p;
    tasks.push({
      source: "posthog",
      run: p,
    });
  }
  if (requestedSources.has("meta") || requestedSources.has("zernio")) {
    tasks.push({
      source: "meta",
      run: syncZernioMetaToWarehouse(helper, spaceId, windowStart, windowEnd, ctx, posthogPromise),
    });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.run));
  const errors: BrandWarehouseSyncResult["errors"] = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i]!;
    if (res.status === "rejected") {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      const diagnosis = classifySourceError(res.reason);
      errors.push({ source: tasks[i]!.source, error: msg, ...diagnosis });
      getLogger().warn("brand_warehouse.sync_source_failed", {
        "space.id": spaceId,
        source: tasks[i]!.source,
        error: msg,
        code: diagnosis.code,
      });
    }
  }

  const finalManifest = await getBrandWarehouseManifest(spaceId);
  const allEntries = Object.values(finalManifest.tables);
  return {
    spaceId,
    windowStart,
    windowEnd,
    days,
    skippedFresh: false,
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
    tables: allEntries.map((e) => ({
      viewName: e.viewName,
      source: e.source,
      table: e.table,
      rowCount: e.rowCount,
      columns: e.columns,
      syncedAt: e.syncedAt,
    })),
    errors,
  };
}
