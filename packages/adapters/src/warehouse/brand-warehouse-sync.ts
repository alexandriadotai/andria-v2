import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import {
  type ConnectorMetricMapping,
  type CreativeAssetInput,
  type CreativeEnrichmentRecord,
  type DataPlaneIntegrityReport,
  type EvalCCreativeReport,
  type GovernedCacStatus,
  type RawActionWithWindows,
  computeCreativeAssetKey,
  computeOntologyMetricSignature,
  deriveAspectRatioFromDimensions,
  enrichCreativeAsset,
  resolveCreativeDeliveryIdentity,
  evaluateBrandOntology,
  evaluateCreativeEnrichment,
  evaluateDataPlaneIntegrity,
  isCatchAllConversionBucket,
  resolveGovernedActionValue,
  selectUnenrichedUniqueAssets,
} from "@rakazo/core";
import {
  readBrandOntology,
  saveCanonicalAngles,
  submitOntologyProposal,
} from "./brand-ontology-store.js";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  classifyUniqueCreativesWithLlm,
  DEFAULT_CREATIVE_ENRICH_BACKGROUND_BUDGET_MS,
  DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS,
  discoverBrandCanonicalAngles,
  MAX_CREATIVE_ENRICH_SYNC_BATCH,
} from "./creative-semantics-worker.js";
import { getLogger } from "@rakazo/logging";
import { withAllowedConnections } from "../integrations/connection-context.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import {
  type BrandTableManifestEntry,
  getBrandWarehouseManifest,
  queryBrandWarehouseSql,
  resolveBrandWarehouseDir,
  writeBrandParquetTable,
} from "./brand-warehouse.js";

const DEFAULT_SYNC_DAYS = 7;
const MAX_SYNC_DAYS = 90;
const FRESHNESS_TTL_MS = 15 * 60 * 1000;

export interface BrandWarehouseSyncInput {
  sources?: string[];
  days?: number;
  force?: boolean;
}

export interface BrandWarehouseSyncResult {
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
  errors: Array<{ source: string; error: string }>;
  evalD?: DataPlaneIntegrityReport;
  evalC?: EvalCCreativeReport;
}

function isoDateDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function asNumber(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v.replace(/[$,%\s,]/g, ""));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

const KNOWN_ATTRIBUTION_WINDOWS = [
  "7d_click",
  "1d_click",
  "28d_click",
  "1d_view",
  "7d_view",
  "28d_view",
  "7d_click_1d_view",
  "dda",
  "inline",
] as const;

export interface MetaActionBreakdown {
  conversions: number | null;
  cacAllowed: boolean;
  cacStatus: GovernedCacStatus;
  metricName: string | null;
  attributionWindow: string | null;
  conversionsPurchase: number;
  conversionsSubscribe: number;
  conversionsCustom: number;
  primaryActionType: string;
  actions: RawActionWithWindows[];
}

export function extractRawMetaActions(row: Record<string, unknown>): RawActionWithWindows[] {
  const rawActions = Array.isArray(row.actions) ? row.actions : [];
  const actions: RawActionWithWindows[] = [];
  for (const a of rawActions) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    const rawType = String(rec.action_type ?? rec.type ?? "").trim();
    if (!rawType) continue;
    const val = asNumber(rec.value ?? rec.count);
    const windows: Record<string, number> = {};
    for (const [k, v] of Object.entries(rec)) {
      const kl = k.trim().toLowerCase();
      if (kl === "action_type" || kl === "type" || kl === "value" || kl === "count") {
        continue;
      }
      if (
        (KNOWN_ATTRIBUTION_WINDOWS as readonly string[]).includes(kl) ||
        /^\d+d_(?:click|view)$/i.test(kl)
      ) {
        const num = Number(v);
        if (Number.isFinite(num)) windows[kl] = num;
      }
    }
    if (val > 0 || Object.keys(windows).length > 0) {
      actions.push({
        action_type: rawType,
        value: val,
        ...(Object.keys(windows).length > 0 ? { windows } : {}),
      });
    }
  }
  return actions;
}

export function extractMetaActionBreakdown(
  row: Record<string, unknown>,
  mapping?: ConnectorMetricMapping,
  options: { payloadHasRequestedWindow?: boolean; accountId?: string | null } = {},
): MetaActionBreakdown {
  const actions = extractRawMetaActions(row);
  let purchaseTotal = 0;
  let subscribeTotal = 0;
  let customTotal = 0;

  for (const act of actions) {
    const type = act.action_type.toLowerCase();
    if (
      type === "purchase" ||
      type === "omni_purchase" ||
      type === "offsite_conversion.fb_pixel_purchase"
    ) {
      purchaseTotal = Math.max(purchaseTotal, act.value);
    } else if (
      type.includes("subscription_created") ||
      type === "subscribe" ||
      type === "subscribe_total" ||
      type === "offsite_conversion.fb_pixel_subscribe"
    ) {
      subscribeTotal = Math.max(subscribeTotal, act.value);
    } else if (
      type === "offsite_conversion.fb_pixel_custom" ||
      type.startsWith("offsite_conversion.custom.")
    ) {
      customTotal = Math.max(customTotal, act.value);
    }
  }

  // Strictly resolve governed acquisition conversions from BrandOntology (rawAction + attributionWindow).
  // ZERO guessing from counts, ZERO fallback to default attribution, ZERO fb_pixel_custom fallback.
  const governed = resolveGovernedActionValue(actions, mapping, options);
  const primaryActionType = governed.supported
    ? "governed:" + governed.rawAction + "@" + governed.attributionWindow
    : governed.status;

  return {
    conversions: governed.conversions,
    cacAllowed: governed.cacAllowed,
    cacStatus: governed.status,
    metricName: governed.metricName,
    attributionWindow: governed.attributionWindow,
    conversionsPurchase: purchaseTotal,
    conversionsSubscribe: subscribeTotal,
    conversionsCustom: customTotal,
    primaryActionType,
    actions,
  };
}

interface CreativeDetailSnapshot {
  creativeId?: string;
  creativeTitle?: string;
  creativeBody?: string;
  creativeCta?: string;
  linkUrl?: string;
  mediaUrl?: string;
  objectType?: string;
  mediaWidth?: number;
  mediaHeight?: number;
  publisherId?: string;
  sponsorId?: string;
  identityType?: string;
}

export const ZERNIO_DEFAULT_ATTRIBUTION_WINDOWS = [
  "7d_click",
  "1d_view",
  "1d_click",
  "28d_click",
] as const;

/**
 * Request only the governed attribution window(s) when configured so Meta/Zernio
 * ad-level payloads stay lean and avoid size/timeout truncation on large accounts.
 */
export function resolveRequestedAttributionWindows(
  mapping?: ConnectorMetricMapping,
): string[] {
  if (mapping?.status === "operator_confirmed" && mapping.attributionWindow) {
    const win = mapping.attributionWindow.trim().toLowerCase();
    if (win === "default") return [];
    if (win === "7d_click_1d_view") return ["7d_click", "1d_view"];
    if (win.length > 0) return [win];
  }
  return ["7d_click", "1d_view"];
}

/**
 * Zernio GET /v1/ads/insights expects `actionAttributionWindows` as a camelCase
 * comma-separated string (never snake_case or an array).
 */
export function buildZernioInsightsQueryArgs(
  args: Record<string, unknown>,
  windows: readonly string[] = ZERNIO_DEFAULT_ATTRIBUTION_WINDOWS,
): Record<string, unknown> {
  const cleaned = windows.map((w) => w.trim()).filter(Boolean);
  if (cleaned.length === 0) return { ...args };
  return {
    ...args,
    actionAttributionWindows: cleaned.join(","),
  };
}

/**
 * Zernio MCP ad_insights_create_ad_insights_report expects snake_case parameters
 * with `action_attribution_windows` as a string array.
 */
export function buildZernioAsyncReportArgs(options: {
  socialAccountId: string;
  objectId: string;
  level: "ad" | "adset" | "campaign" | "account";
  fields: string;
  datePreset?: string;
  fromDate?: string;
  toDate?: string;
  windows?: readonly string[];
}): Record<string, unknown> {
  const cleaned = (options.windows ?? []).map((w) => w.trim()).filter(Boolean);
  return {
    account_id: options.socialAccountId,
    object_id: options.objectId,
    level: options.level,
    fields: options.fields,
    ...(options.datePreset ? { date_preset: options.datePreset } : {}),
    ...(options.fromDate ? { from_date: options.fromDate } : {}),
    ...(options.toDate ? { to_date: options.toDate } : {}),
    ...(cleaned.length > 0 ? { action_attribution_windows: cleaned } : {}),
  };
}

export interface CoverageCompleteness {
  spendCoverageRatio: number;
  conversionCoverageRatio: number | null;
  coverageComplete: boolean;
}

/**
 * Require BOTH spend coverage >= 98% AND governed conversion coverage >= 98%
 * (when account conversions > 0) before marking ad-level coverage complete.
 */
export function computeCoverageCompleteness(input: {
  accountSpend: number;
  adLevelSpend: number;
  accountConversions: number | null;
  adLevelConversions: number | null;
  paginationIncomplete: boolean;
}): CoverageCompleteness {
  const spendCoverageRatio =
    input.accountSpend > 0
      ? Math.round((input.adLevelSpend / input.accountSpend) * 1000) / 1000
      : 1;
  const hasPositiveAccountConversions =
    input.accountConversions != null && input.accountConversions > 0;
  const conversionCoverageRatio =
    hasPositiveAccountConversions && input.adLevelConversions != null
      ? Math.round((input.adLevelConversions / input.accountConversions!) * 1000) / 1000
      : null;
  const spendOk = spendCoverageRatio >= 0.98;
  const convOk = hasPositiveAccountConversions
    ? conversionCoverageRatio !== null && conversionCoverageRatio >= 0.98
    : true;
  const coverageComplete = spendOk && convOk && !input.paginationIncomplete;
  return {
    spendCoverageRatio,
    conversionCoverageRatio,
    coverageComplete,
  };
}

export interface PaginateZernioResult {
  rows: Record<string, unknown>[];
  pagesFetched: number;
  incomplete: boolean;
  repeatedCursor: boolean;
  hitPageCap: boolean;
  errors: string[];
}

/**
 * Resilient cursor paginator for Zernio GET /v1/ads/insights:
 * - Never swallows page errors as EOF; retries with backoff and halved page limit.
 * - Detects repeated cursors and page caps explicitly so partial results cannot masquerade as full.
 */
export async function paginateZernioInsights(options: {
  fetchPage: (limit: number, after: string | undefined, page: number) => Promise<unknown>;
  initialLimit?: number;
  minLimit?: number;
  maxPages?: number;
  maxRetriesPerPage?: number;
  retryDelayMs?: number;
  keyFn?: (row: Record<string, unknown>, idx: number) => string;
}): Promise<PaginateZernioResult> {
  const initialLimit = options.initialLimit ?? 100;
  const minLimit = options.minLimit ?? 25;
  const maxPages = options.maxPages ?? 80;
  const maxRetries = options.maxRetriesPerPage ?? 3;
  const baseDelay = options.retryDelayMs ?? 300;
  const keyFn =
    options.keyFn ??
    ((r, idx) => String(r.ad_id ?? r.adId ?? r.id ?? r.adset_id ?? r.campaign_id ?? `row_${idx}`));

  const byKey = new Map<string, Record<string, unknown>>();
  const seenCursors = new Set<string>();
  const errors: string[] = [];
  let after: string | undefined;
  let currentLimit = initialLimit;
  let pagesFetched = 0;
  let incomplete = false;
  let repeatedCursor = false;
  let hitPageCap = false;

  for (let page = 1; page <= maxPages; page++) {
    let pageRaw: unknown = null;
    let succeeded = false;
    let lastErr = "";

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        pageRaw = await options.fetchPage(currentLimit, after, page);
        succeeded = true;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (currentLimit > minLimit) {
          currentLimit = Math.max(minLimit, Math.floor(currentLimit / 2));
        }
        if (attempt < maxRetries && baseDelay > 0) {
          await new Promise((r) => setTimeout(r, baseDelay * attempt));
        }
      }
    }

    if (!succeeded) {
      incomplete = true;
      errors.push(`page ${page} failed after ${maxRetries} attempts (limit=${currentLimit}): ${lastErr}`);
      break;
    }

    pagesFetched = page;
    const rows = findRowsArray(pageRaw);
    let addedNew = 0;
    for (const r of rows) {
      const k = keyFn(r, byKey.size);
      if (!byKey.has(k)) addedNew++;
      byKey.set(k, r);
    }

    const nextCursor = extractNextCursor(pageRaw);
    if (rows.length === 0 || !nextCursor) break;
    if (seenCursors.has(nextCursor) || nextCursor === after) {
      repeatedCursor = true;
      incomplete = true;
      errors.push(`page ${page} returned repeated cursor "${nextCursor}"`);
      break;
    }
    if (addedNew === 0) {
      // Cursor advanced without new unique rows — guard against infinite loops
      repeatedCursor = true;
      incomplete = true;
      errors.push(`page ${page} returned 0 new rows with cursor "${nextCursor}"`);
      break;
    }
    seenCursors.add(nextCursor);
    after = nextCursor;
    if (page === maxPages) {
      hitPageCap = true;
      incomplete = true;
      errors.push(`reached maxPages=${maxPages} with remaining cursor`);
    }
  }

  return {
    rows: [...byKey.values()],
    pagesFetched,
    incomplete,
    repeatedCursor,
    hitPageCap,
    errors,
  };
}

export function extractNextCursor(raw: unknown): string {
  const queue: unknown[] = [raw];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const obj = cur as Record<string, unknown>;
    const paging = obj.paging && typeof obj.paging === "object" ? (obj.paging as Record<string, unknown>) : null;
    if (typeof paging?.after === "string" && paging.after.trim()) return paging.after.trim();
    const cursors =
      paging?.cursors && typeof paging.cursors === "object"
        ? (paging.cursors as Record<string, unknown>)
        : null;
    if (typeof cursors?.after === "string" && cursors.after.trim()) return cursors.after.trim();
    if (typeof paging?.next === "string" && paging.next.includes("after=")) {
      const m = paging.next.match(/[?&]after=([^&]+)/);
      if (m?.[1]) return decodeURIComponent(m[1]);
    }
    if (typeof obj.nextCursor === "string" && obj.nextCursor.trim()) return obj.nextCursor.trim();
    if (typeof obj.next_cursor === "string" && obj.next_cursor.trim()) return obj.next_cursor.trim();
    if (typeof obj.after === "string" && obj.after.trim()) return obj.after.trim();
    if (obj.data && typeof obj.data === "object") queue.push(obj.data);
    if (obj.result && typeof obj.result === "object") queue.push(obj.result);
    if (obj.pagination && typeof obj.pagination === "object") queue.push(obj.pagination);
  }
  return "";
}

const CREATIVE_CHECKPOINT_FILE = "creative_enrichments_checkpoint.jsonl";
const activeCreativeBackfillSpaces = new Set<string>();

export async function appendCreativeEnrichmentCheckpoint(
  spaceId: string,
  records: readonly CreativeEnrichmentRecord[],
  baseDir?: string,
): Promise<void> {
  const nonPending = records.filter(
    (r) =>
      r.provenance === "multimodal_llm" ||
      r.provenance === "brand_ontology_override" ||
      r.provenance === "closed_taxonomy_fallback",
  );
  if (nonPending.length === 0) return;
  const dir = resolveBrandWarehouseDir(spaceId, baseDir);
  await mkdir(dir, { recursive: true });
  const lines = nonPending.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await appendFile(path.join(dir, CREATIVE_CHECKPOINT_FILE), lines, "utf8");
}

export async function loadCreativeEnrichmentCheckpoint(
  spaceId: string,
  baseDir?: string,
): Promise<Map<string, CreativeEnrichmentRecord>> {
  const out = new Map<string, CreativeEnrichmentRecord>();
  try {
    const raw = await readFile(
      path.join(resolveBrandWarehouseDir(spaceId, baseDir), CREATIVE_CHECKPOINT_FILE),
      "utf8",
    );
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as CreativeEnrichmentRecord;
        if (rec && typeof rec.assetKey === "string" && rec.assetKey.trim()) {
          out.set(rec.assetKey.trim(), rec);
        }
      } catch {
        // Ignore truncated trailing line after an abrupt crash
      }
    }
  } catch {
    // No checkpoint file yet
  }
  return out;
}

async function loadExistingCreativeEnrichmentCache(
  spaceId: string,
): Promise<Map<string, CreativeEnrichmentRecord>> {
  const cache = new Map<string, CreativeEnrichmentRecord>();
  try {
    const allRows: Record<string, unknown>[] = [];
    for (let page = 0; page < 10; page++) {
      const res = await queryBrandWarehouseSql({
        spaceId,
        sql: `SELECT * FROM meta__creative_enrichments LIMIT 1000 OFFSET ${page * 1000}`,
        limit: 1000,
      });
      allRows.push(...res.rows);
      if (res.rows.length < 1000) break;
    }
    for (const r of allRows) {
      const assetKey = String(r.asset_key ?? "").trim();
      if (!assetKey) continue;
      cache.set(assetKey, {
        assetKey,
        adId: String(r.ad_id ?? ""),
        creativeId: String(r.creative_id ?? ""),
        angle: String(r.angle ?? "Untagged"),
        hook: String(r.hook ?? ""),
        format: String(r.format ?? "Unknown") as CreativeEnrichmentRecord["format"],
        offer: String(r.offer ?? ""),
        creator: String(r.creator ?? ""),
        aspectRatio: String(r.aspect_ratio ?? "Unknown") as CreativeEnrichmentRecord["aspectRatio"],
        deliveryIdentity: (String(r.delivery_identity ?? "").trim() || undefined) as
          | CreativeEnrichmentRecord["deliveryIdentity"]
          | undefined,
        deliveryIdentityProvenance: (String(r.delivery_identity_provenance ?? "").trim() || undefined) as
          | CreativeEnrichmentRecord["deliveryIdentityProvenance"]
          | undefined,
        provenance: String(r.provenance ?? "untagged") as CreativeEnrichmentRecord["provenance"],
        confidence: asNumber(r.confidence),
        evidenceQuote: String(r.evidence_quote ?? ""),
        contentFetched: Boolean(r.content_fetched),
        creativeTitle: String(r.creative_title ?? ""),
        creativeBody: String(r.creative_body ?? ""),
        enrichedAt: String(r.enriched_at ?? new Date().toISOString()),
      });
    }
  } catch {
    // Table does not exist yet on first cold sync
  }
  // Merge durable JSONL batch checkpoints written during any prior sync or interrupted backfill
  const checkpoint = await loadCreativeEnrichmentCheckpoint(spaceId);
  for (const [k, rec] of checkpoint.entries()) {
    const existing = cache.get(k);
    if (
      !existing ||
      existing.provenance === "pending_enrichment" ||
      existing.provenance === "untagged" ||
      rec.provenance === "brand_ontology_override" ||
      ((!existing.deliveryIdentity || existing.deliveryIdentity === "Unknown") &&
        rec.deliveryIdentity &&
        rec.deliveryIdentity !== "Unknown")
    ) {
      cache.set(k, rec);
    }
  }
  return cache;
}

function unwrapMcpPayload(raw: unknown): unknown {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/<taxonomy_warnings>[\s\S]*?<\/taxonomy_warnings>\s*/gi, "").trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const objIdx = cleaned.indexOf("{");
      const arrIdx = cleaned.indexOf("[");
      const start =
        objIdx >= 0 && arrIdx >= 0 ? Math.min(objIdx, arrIdx) : Math.max(objIdx, arrIdx);
      if (start >= 0) {
        const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
        if (end > start) {
          try {
            return JSON.parse(cleaned.slice(start, end + 1));
          } catch {
            // fall through
          }
        }
      }
      return cleaned;
    }
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.isError === true) {
      const msg =
        (Array.isArray(obj.content)
          ? obj.content
              .map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>).text ?? "") : ""))
              .filter(Boolean)
              .join(" ")
          : "") || String(obj.error ?? "Connector tool returned isError=true");
      throw new Error(msg.slice(0, 300));
    }
    if (obj.structuredContent !== undefined) return unwrapMcpPayload(obj.structuredContent);
    if (Array.isArray(obj.content)) {
      const textPart = obj.content.find(
        (p) => p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string",
      ) as { text?: string } | undefined;
      if (textPart?.text) {
        try {
          return JSON.parse(textPart.text);
        } catch {
          return textPart.text;
        }
      }
    }
    if (obj.result !== undefined) return unwrapMcpPayload(obj.result);
    if (obj.data !== undefined && typeof obj.data === "string") {
      try {
        return JSON.parse(obj.data);
      } catch {
        return obj;
      }
    }
  }
  return raw;
}

function findRowsArray(payload: unknown): Record<string, unknown>[] {
  const unwrapped = unwrapMcpPayload(payload);
  if (Array.isArray(unwrapped)) {
    return unwrapped.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
  }
  if (!unwrapped || typeof unwrapped !== "object") return [];
  const obj = unwrapped as Record<string, unknown>;
  for (const key of ["tools", "data", "insights", "ads", "accounts", "adAccounts", "items", "results", "rows", "projects"]) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    }
    if (val && typeof val === "object") {
      const nested = findRowsArray(val);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

interface DiscoveredConnectorHelper {
  allowedContext: AdapterContext;
  tools: ConnectorTool[];
  callTool: (tool: ConnectorTool, args: Record<string, unknown>, suffix: string) => Promise<unknown>;
  searchInstalled: (query: string, suffix: string) => Promise<Record<string, unknown>[]>;
  executeInstalled: (toolId: string, args: Record<string, unknown>, suffix: string) => Promise<unknown>;
}

async function createConnectorHelper(ctx: RunContext): Promise<DiscoveredConnectorHelper> {
  if (!ctx.deps.connector) throw new Error("No connector runtime available.");
  const allowedContext = await withAllowedConnections(ctx.deps.prisma, ctx.context);
  const discovered = await ctx.deps.connector.discoverTools(allowedContext);

  const callTool = async (
    tool: ConnectorTool,
    args: Record<string, unknown>,
    suffix: string,
  ): Promise<unknown> => {
    let out: unknown;
    for await (const event of ctx.deps.connector!.execute(
      {
        tool: tool.name,
        args,
        route: tool.route,
        executionId: `warehouse-${ctx.run.id}-${suffix}`,
        withApp: false,
      },
      allowedContext,
    )) {
      if (event.type === "error") throw new Error(event.message);
      if (event.type === "result") out = event.data;
    }
    return unwrapMcpPayload(out);
  };

  const searchTool = discovered.find((t) => t.name === "installed_search_tools");
  const execTool = discovered.find((t) => t.name === "installed_execute_tool");

  const searchInstalled = async (query: string, suffix: string): Promise<Record<string, unknown>[]> => {
    const q = query.toLowerCase();
    // 1. Check directly advertised tools (e.g. OAuth MCP connections or un-wrapped installed tools)
    const directMatches: Record<string, unknown>[] = discovered
      .filter((t) => {
        if (t.name === "installed_search_tools" || t.name === "installed_execute_tool") return false;
        const hay = `${t.name} ${t.route?.toolName ?? ""} ${t.route?.catalogGroup ?? ""} ${t.description ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
      .map((t) => ({ id: t.name, name: t.name, routeToolName: t.route?.toolName ?? t.name }));

    // 2. Also query lazy installed catalog when present
    let catalogMatches: Record<string, unknown>[] = [];
    if (searchTool) {
      const res = await callTool(searchTool, { query }, `search-${suffix}`).catch(() => null);
      catalogMatches = findRowsArray(res);
    }
    return [...directMatches, ...catalogMatches];
  };

  const executeInstalled = async (
    toolId: string,
    args: Record<string, unknown>,
    suffix: string,
  ): Promise<unknown> => {
    // Prefer direct discovered tool (handles both OAuth MCP and directly exposed installed tools)
    const direct = discovered.find((t) => t.name === toolId || t.route?.toolName === toolId);
    if (direct) return callTool(direct, args, suffix);
    if (!execTool) throw new Error(`Tool ${toolId} not available in installed connectors.`);
    return callTool(execTool, { id: toolId, arguments: args }, suffix);
  };

  return { allowedContext, tools: discovered, callTool, searchInstalled, executeInstalled };
}

function splitUnescapedPipes(line: string): string[] {
  const trimmed = line.startsWith("|") && line.endsWith("|") ? line.slice(1, -1) : line;
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

const STRING_COL_RE = /^(?:day|date|utm_|campaign|ad_|id$|.*_id$|source|medium|content|term|name)/i;

function parsePipeDelimitedTable(text: string): Record<string, unknown>[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.includes("|"));
  if (lines.length < 2) return [];
  const headers = splitUnescapedPipes(lines[0]!);
  if (headers.length < 2 || headers.some((h) => !h || h.length > 80)) return [];
  const hasSep = /^\|?[\s:-]+(\|[\s:-]+)+\|?$/.test(lines[1]!);
  const dataLines = hasSep ? lines.slice(2) : lines.slice(1);
  if (dataLines.length === 0) return [];
  const rows: Record<string, unknown>[] = [];
  for (const line of dataLines) {
    const cells = splitUnescapedPipes(line);
    const row: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i]!;
      const rawVal = cells[i] ?? "";
      const keepString =
        STRING_COL_RE.test(h) ||
        /^0\d+/.test(rawVal) ||
        rawVal.replace(/[^0-9]/g, "").length > 15;
      const numVal =
        !keepString && rawVal !== "" && /^-?\d+(?:\.\d+)?$/.test(rawVal)
          ? Number(rawVal)
          : rawVal;
      row[h] = numVal;
    }
    rows.push(row);
  }
  return rows;
}

function parseHogqlMcpResult(raw: unknown): Record<string, unknown>[] {
  const unwrapped = unwrapMcpPayload(raw);
  if (typeof unwrapped === "string") {
    return parsePipeDelimitedTable(unwrapped);
  }
  if (!unwrapped || typeof unwrapped !== "object") return [];
  const obj = unwrapped as Record<string, unknown>;
  const cols = Array.isArray(obj.columns) ? obj.columns.map(String) : [];
  const results = Array.isArray(obj.results) ? obj.results : [];
  if (cols.length > 0 && results.length > 0 && Array.isArray(results[0])) {
    return results.map((arr) => {
      const row: Record<string, unknown> = {};
      const cells = arr as unknown[];
      for (let i = 0; i < cols.length; i++) row[cols[i]!] = cells[i];
      return row;
    });
  }
  return findRowsArray(unwrapped);
}

async function syncPostHogToWarehouse(
  helper: DiscoveredConnectorHelper,
  spaceId: string,
  days: number,
  windowStart: string,
  windowEnd: string,
): Promise<BrandTableManifestEntry[]> {
  const dailyHogql = `
    SELECT
      toDate(timestamp) AS day,
      count() AS conversions,
      count(DISTINCT distinct_id) AS unique_buyers,
      countIf(
        coalesce(properties._fbp, '') != ''
        OR coalesce(properties._fbc, '') != ''
        OR coalesce(properties.fbclid, '') != ''
        OR lower(coalesce(properties.utm_source, '')) IN ('fb', 'facebook', 'ig', 'instagram', 'meta')
      ) AS meta_tracked_conversions,
      countIf(
        coalesce(properties._fbp, '') = ''
        AND coalesce(properties._fbc, '') = ''
        AND coalesce(properties.fbclid, '') = ''
        AND lower(coalesce(properties.utm_source, '')) NOT IN ('fb', 'facebook', 'ig', 'instagram', 'meta')
      ) AS dark_unattributed_conversions
    FROM events
    WHERE event = 'ORDER_PAID'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY day
    ORDER BY day ASC
  `;
  const utmHogql = `
    SELECT
      coalesce(nullIf(properties.utm_source, ''), '(none)') AS utm_source,
      coalesce(nullIf(properties.utm_campaign, ''), '(none)') AS utm_campaign,
      coalesce(nullIf(properties.utm_content, ''), '(none)') AS utm_content,
      count() AS conversions,
      count(DISTINCT distinct_id) AS unique_buyers
    FROM events
    WHERE event = 'ORDER_PAID'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY utm_source, utm_campaign, utm_content
    ORDER BY conversions DESC
    LIMIT 250
  `;

  // 1. Primary path: Space's own installed PostHog MCP connector (tenant-isolated, zero env key needed!)
  const phTools = await helper.searchInstalled("query-run", "posthog");
  const queryRunEntry = phTools.find((t) =>
    `${t.id ?? ""} ${t.name ?? ""}`.toLowerCase().includes("query-run"),
  );
  const queryRunToolId = String(queryRunEntry?.id ?? queryRunEntry?.name ?? "");

  let dailyRows: Record<string, unknown>[] = [];
  let utmRows: Record<string, unknown>[] = [];

  if (queryRunToolId) {
    const [dailyRaw, utmRaw] = await Promise.all([
      helper.executeInstalled(
        queryRunToolId,
        { query: { kind: "HogQLQuery", query: dailyHogql } },
        "posthog-daily",
      ),
      helper.executeInstalled(
        queryRunToolId,
        { query: { kind: "HogQLQuery", query: utmHogql } },
        "posthog-utm",
      ),
    ]);
    dailyRows = parseHogqlMcpResult(dailyRaw);
    utmRows = parseHogqlMcpResult(utmRaw);
  } else {
    // 2. Composio PostHog connection (Space-authorized via COMPOSIO_SEARCH_TOOLS + COMPOSIO_MULTI_EXECUTE_TOOL)
    const composioSearch = helper.tools.find(
      (t) =>
        t.name === "COMPOSIO_SEARCH_TOOLS" ||
        t.route?.toolName === "COMPOSIO_SEARCH_TOOLS" ||
        t.name.endsWith("COMPOSIO_SEARCH_TOOLS"),
    );
    const composioExec = helper.tools.find(
      (t) =>
        t.name === "COMPOSIO_MULTI_EXECUTE_TOOL" ||
        t.route?.toolName === "COMPOSIO_MULTI_EXECUTE_TOOL" ||
        t.name.endsWith("COMPOSIO_MULTI_EXECUTE_TOOL"),
    );
    let composioSynced = false;
    if (composioSearch && composioExec) {
      try {
        const found = await helper.callTool(
          composioSearch,
          {
            queries: [
              { use_case: "posthog run hogql sql query in project" },
              { use_case: "posthog list projects" },
            ],
          },
          "posthog-composio-search",
        );
        const rawStr = JSON.stringify(found ?? "");
        const slugMatches = [...rawStr.matchAll(/POSTHOG_[A-Z0-9_]+/g)].map((m) => m[0]);
        const uniqueSlugs = [...new Set(slugMatches)];
        const listProjSlug = uniqueSlugs.find((s) =>
          /PROJECTS?_LIST|LIST_PROJECTS|RETRIEVE_PROJECTS|GET_PROJECTS/i.test(s),
        );
        const mcpExecSlug = uniqueSlugs.find((s) => s === "POSTHOG_MCP_EXEC");
        const querySlug =
          mcpExecSlug ??
          uniqueSlugs.find((s) => /CREATE_QUERY|PROJECT_QUERY|QUERY_CREATE|RUN_QUERY|HOGQL/i.test(s)) ??
          uniqueSlugs.find((s) => /QUERY/i.test(s)) ??
          "POSTHOG_CREATE_PROJECT_QUERY";

        const unwrapComposioBatch = (res: unknown): unknown[] => {
          const obj = res && typeof res === "object" ? (res as Record<string, unknown>) : null;
          const arr = Array.isArray(obj?.results)
            ? obj.results
            : Array.isArray((obj?.data as Record<string, unknown> | undefined)?.results)
              ? ((obj?.data as Record<string, unknown>).results as unknown[])
              : [];
          return arr.map((entry) => {
            if (!entry || typeof entry !== "object") return entry;
            const e = entry as Record<string, unknown>;
            const resp =
              e.response && typeof e.response === "object"
                ? (e.response as Record<string, unknown>)
                : null;
            return resp?.data ?? resp ?? e.data ?? e;
          });
        };

        const pinnedSpace = process.env.ANDRIA_POSTHOG_SPACE_ID?.trim();
        const pinnedProjId =
          pinnedSpace && pinnedSpace === spaceId
            ? process.env.ANDRIA_POSTHOG_PROJECT_ID?.trim()
            : undefined;
        let projectId: unknown = pinnedProjId || undefined;
        let projCount = 0;
        if (!projectId && listProjSlug) {
          const projRes = await helper.callTool(
            composioExec,
            { tools: [{ tool_slug: listProjSlug, arguments: {} }] },
            "posthog-composio-projects",
          );
          const projEntries = unwrapComposioBatch(projRes);
          const projRows = findRowsArray(projEntries[0] ?? projRes);
          projCount = projRows.length;
          const chosenProj =
            (projRows.length === 1 ? projRows[0] : undefined) ??
            projRows.find((r) => /superpower/i.test(String(r.name ?? ""))) ??
            projRows[0];
          projectId = chosenProj?.id ?? chosenProj?.project_id;
        }
        getLogger().info("brand_warehouse.posthog_composio_diag", {
          "space.id": spaceId,
          uniqueSlugs: uniqueSlugs.slice(0, 10),
          listProjSlug: listProjSlug ?? null,
          querySlug,
          projCount,
          chosenProjectId: projectId ? String(projectId) : null,
        });
        if (mcpExecSlug) {
          // PostHog's MCP exec tool parses 'call execute-sql <raw-json>' directly for HogQL.
          const dailyCmd = `call execute-sql ${JSON.stringify({ query: dailyHogql })}`;
          const utmCmd = `call execute-sql ${JSON.stringify({ query: utmHogql })}`;
          const batchRes = await helper.callTool(
            composioExec,
            {
              tools: [
                { tool_slug: mcpExecSlug, arguments: { command: dailyCmd } },
                { tool_slug: mcpExecSlug, arguments: { command: utmCmd } },
              ],
            },
            "posthog-composio-mcp-hogql",
          );
          const unwrapExecEntry = (entry: unknown): unknown => {
            const first = unwrapMcpPayload(entry);
            if (first && typeof first === "object") {
              const o = first as Record<string, unknown>;
              for (const k of ["output", "stdout", "result", "response", "text", "data"]) {
                if (o[k] !== undefined) return unwrapMcpPayload(o[k]);
              }
            }
            return first;
          };
          const batchEntries = unwrapComposioBatch(batchRes);
          if (batchEntries.length >= 2) {
            dailyRows = parseHogqlMcpResult(unwrapExecEntry(batchEntries[0]));
            utmRows = parseHogqlMcpResult(unwrapExecEntry(batchEntries[1]));
            composioSynced = dailyRows.length > 0 || utmRows.length > 0;
            if (!composioSynced) {
              getLogger().info("brand_warehouse.posthog_exec_shape", {
                "space.id": spaceId,
                entryCount: batchEntries.length,
                preview: JSON.stringify(batchEntries[0] ?? null).slice(-500),
              });
            }
          }
        } else if (projectId !== undefined && projectId !== null) {
          const batchRes = await helper.callTool(
            composioExec,
            {
              tools: [
                {
                  tool_slug: querySlug,
                  arguments: {
                    project_id: String(projectId),
                    query: { kind: "HogQLQuery", query: dailyHogql },
                  },
                },
                {
                  tool_slug: querySlug,
                  arguments: {
                    project_id: String(projectId),
                    query: { kind: "HogQLQuery", query: utmHogql },
                  },
                },
              ],
            },
            "posthog-composio-hogql",
          );
          const unwrapExecEntry = (entry: unknown): unknown => {
            const first = unwrapMcpPayload(entry);
            if (first && typeof first === "object") {
              const o = first as Record<string, unknown>;
              for (const k of ["output", "stdout", "result", "response", "text", "data"]) {
                if (o[k] !== undefined) return unwrapMcpPayload(o[k]);
              }
            }
            return first;
          };
          const batchEntries = unwrapComposioBatch(batchRes);
          if (batchEntries.length >= 2) {
            dailyRows = parseHogqlMcpResult(unwrapExecEntry(batchEntries[0]));
            utmRows = parseHogqlMcpResult(unwrapExecEntry(batchEntries[1]));
            composioSynced = dailyRows.length > 0 || utmRows.length > 0;
            if (!composioSynced) {
              getLogger().info("brand_warehouse.posthog_exec_shape", {
                "space.id": spaceId,
                entryCount: batchEntries.length,
                preview: JSON.stringify(batchEntries[0] ?? null).slice(-500),
              });
            }
          }
        }
      } catch (err) {
        getLogger().warn("brand_warehouse.posthog_composio_failed", {
          "space.id": spaceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!composioSynced) {
    // 3. Fallback: explicit Space-pinned env key (only if ANDRIA_POSTHOG_SPACE_ID matches this Space)
    const pinnedSpaceId = process.env.ANDRIA_POSTHOG_SPACE_ID?.trim();
    const apiKey = process.env.ANDRIA_POSTHOG_API_KEY?.trim();
    if (!apiKey || !pinnedSpaceId || pinnedSpaceId !== spaceId) return [];
    const host = (process.env.ANDRIA_POSTHOG_HOST?.trim() || "https://us.posthog.com").replace(/\/$/, "");
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const projResp = await fetch(`${host}/api/projects/`, { headers });
    if (!projResp.ok) throw new Error(`PostHog /api/projects HTTP ${projResp.status}`);
    const projJson = (await projResp.json()) as { results?: Array<{ id: number }> };
    const projectId = projJson.results?.[0]?.id;
    if (!projectId) throw new Error("No PostHog project found.");
    const runHttp = async (q: string) => {
      const r = await fetch(`${host}/api/projects/${projectId}/query/`, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: { kind: "HogQLQuery", query: q } }),
      });
      if (!r.ok) throw new Error(`PostHog HogQL HTTP ${r.status}`);
      return parseHogqlMcpResult(await r.json());
    };
    [dailyRows, utmRows] = await Promise.all([runHttp(dailyHogql), runHttp(utmHogql)]);
    }
  }

  const anchorTotal = dailyRows.reduce(
    (s, r) => s + asNumber(r.conversions ?? r.orders ?? r.count ?? r.total ?? 0),
    0,
  );
  if (anchorTotal > 0) {
    await submitOntologyProposal(spaceId, {
      connector: "posthog",
      role: "anchor_truth",
      proposedAt: new Date().toISOString(),
      anchorEvent: {
        rawEvent: "ORDER_PAID",
        totalCount: anchorTotal,
        windowStart,
        windowEnd,
      },
    }).catch(() => undefined);
  }
  const [t1, t2] = await Promise.all([
    writeBrandParquetTable({
      spaceId,
      source: "posthog",
      table: "conversions_daily",
      rows: dailyRows,
      windowStart,
      windowEnd,
    }),
    writeBrandParquetTable({
      spaceId,
      source: "posthog",
      table: "conversions_by_utm",
      rows: utmRows,
      windowStart,
      windowEnd,
    }),
  ]);
  return [t1, t2];
}

async function syncZernioMetaToWarehouse(
  helper: DiscoveredConnectorHelper,
  spaceId: string,
  windowStart: string,
  windowEnd: string,
  ctx: RunContext,
  posthogDone: Promise<unknown> = Promise.resolve(),
): Promise<BrandTableManifestEntry[]> {
  const [acctSearch, insightsSearch, dynamicExecSearch, zernioServerSearch] = await Promise.all([
    helper.searchInstalled("ad_accounts_list_ad_accounts", "zernio-acct"),
    helper.searchInstalled("ad_insights_query_ad_insights", "zernio-insights"),
    helper.searchInstalled("execute_tool", "zernio-dynamic"),
    helper.searchInstalled("zernio", "zernio-server"),
  ]);
  const allExecCandidates = [...zernioServerSearch, ...dynamicExecSearch];
  const resolveId = (list: Record<string, unknown>[], needle: string): string => {
    const match = list.find((t) =>
      `${t.id ?? ""} ${t.name ?? ""} ${t.routeToolName ?? ""}`
        .toLowerCase()
        .includes(needle.toLowerCase()),
    );
    return String(match?.id ?? match?.name ?? "");
  };
  const allZernio = [...acctSearch, ...insightsSearch, ...allExecCandidates];
  const directAcctId =
    resolveId(allZernio, "ad_accounts_list_ad_accounts") ||
    resolveId(allZernio, "list_ad_accounts") ||
    resolveId(allZernio, "ad_accounts");
  const directInsightsId =
    resolveId(allZernio, "ad_insights_query_ad_insights") ||
    resolveId(allZernio, "query_ad_insights") ||
    resolveId(allZernio, "ad_insights");
  const zernioExecEntry = allExecCandidates.find((t) => {
    const text = `${t.id ?? ""} ${t.name ?? ""} ${t.group ?? ""} ${t.summary ?? ""} ${t.description ?? ""}`.toLowerCase();
    return (
      (text.includes("execute_tool") || text.includes("call_tool") || text.includes("run_tool")) &&
      !text.includes("installed_execute_tool") &&
      !text.includes("composio") &&
      !text.includes("multi_execute")
    );
  });
  const zernioExecId = String(zernioExecEntry?.id ?? zernioExecEntry?.name ?? "");

  const callZernioOp = async (
    opName: string,
    directId: string,
    args: Record<string, unknown>,
    suffix: string,
  ): Promise<unknown> => {
    if (directId) return helper.executeInstalled(directId, args, suffix);
    if (!zernioExecId) throw new Error(`Zernio tool ${opName} unavailable`);
    return helper.executeInstalled(zernioExecId, { name: opName, arguments: args }, suffix);
  };

  getLogger().info("brand_warehouse.zernio_diag", {
    "space.id": spaceId,
    directAcctId: directAcctId || null,
    directInsightsId: directInsightsId || null,
    zernioExecId: zernioExecId || null,
    candidateCount: allExecCandidates.length,
    candidateIds: allExecCandidates.slice(0, 15).map((t) => String(t.id ?? t.name ?? "")),
  });
  if (!directAcctId && !zernioExecId) return [];

  // 1a. Fetch connected Zernio social accounts to obtain account_id required by ad_accounts_list_ad_accounts
  let socialPayload: unknown = null;
  for (const op of ["accounts_list_accounts", "accounts_list", "profiles_list_profiles"]) {
    socialPayload = await callZernioOp(op, "", {}, `zernio-${op}`).catch(() => null);
    if (findRowsArray(socialPayload).length > 0) break;
  }
  if (findRowsArray(socialPayload).length === 0) {
    const healthId = resolveId(allZernio, "show_account_health");
    if (healthId) {
      socialPayload = await helper.executeInstalled(healthId, {}, "zernio-health").catch(() => null);
    }
  }
  const socialAccounts = findRowsArray(socialPayload);
  const fbFirst = socialAccounts.filter((a) =>
    /facebook|meta/i.test(String(a.platform ?? a.provider ?? "")),
  );
  const igNext = socialAccounts.filter(
    (a) =>
      /instagram/i.test(String(a.platform ?? a.provider ?? "")) && !fbFirst.includes(a),
  );
  const orderedSocial = [...fbFirst, ...igNext, ...socialAccounts.filter((a) => !fbFirst.includes(a) && !igNext.includes(a))];

  // 1b. Fetch Meta ad accounts by trying eligible social accounts (facebook/meta before instagram) until one returns ad accounts
  let socialAccountId = "";
  let accounts: Record<string, unknown>[] = [];
  let lastAcctErr: unknown = null;
  for (const candidate of orderedSocial.slice(0, 6)) {
    const cid = String(
      candidate._id ?? candidate.id ?? candidate.accountId ?? candidate.account_id ?? "",
    );
    if (!cid) continue;
    try {
      const payload = await callZernioOp(
        "ad_accounts_list_ad_accounts",
        directAcctId,
        { account_id: cid },
        "zernio-accounts",
      );
      const rows = findRowsArray(payload);
      if (rows.length > 0) {
        socialAccountId = cid;
        accounts = rows;
        break;
      }
    } catch (err) {
      lastAcctErr = err;
    }
  }
  if (accounts.length === 0 && lastAcctErr) {
    throw lastAcctErr instanceof Error ? lastAcctErr : new Error(String(lastAcctErr));
  }
  const isActiveAccount = (a: Record<string, unknown>) => {
    const st = String(a.account_status ?? a.status ?? "").toLowerCase();
    return st === "1" || st === "active" || st === "";
  };
  const rankedAccounts = [...accounts].sort((a, b) => {
    const activeDiff = Number(isActiveAccount(b)) - Number(isActiveAccount(a));
    if (activeDiff !== 0) return activeDiff;
    const spentB = Number(b.amount_spent ?? b.spend ?? 0) || 0;
    const spentA = Number(a.amount_spent ?? a.spend ?? 0) || 0;
    return spentB - spentA;
  });
  const windowDays = Math.max(
    1,
    Math.round(
      (Date.parse(`${windowEnd}T00:00:00Z`) - Date.parse(`${windowStart}T00:00:00Z`)) /
        86_400_000,
    ),
  );
  const datePreset =
    windowDays <= 7
      ? "last_7d"
      : windowDays <= 14
        ? "last_14d"
        : windowDays <= 30
          ? "last_30d"
          : "last_90d";
  const rangeArgs: Record<string, unknown> = {
    date_preset: datePreset,
  };
  const candidateAccountIds = rankedAccounts
    .map((a) => String(a.id ?? a.accountId ?? a._id ?? ""))
    .filter(Boolean)
    .slice(0, 12);
  if (candidateAccountIds.length === 0) return [];

  // Probe account-level totals in parallel across active ad accounts so multi-account spaces
  // automatically pick the ad account with real spend in the requested window.
  let accountId = candidateAccountIds[0]!;
  let preFetchedTotalRows: Record<string, unknown>[] | null = null;
  if (candidateAccountIds.length > 1) {
    const probes = await Promise.all(
      candidateAccountIds.map(async (id) => {
        const res = await callZernioOp(
          "ad_insights_query_ad_insights",
          directInsightsId,
          {
            ...(socialAccountId ? { account_id: socialAccountId } : {}),
            objectId: id,
            level: "account",
            ...rangeArgs,
            fields: "spend,impressions,clicks,actions,action_values,cpm,cpc,ctr",
            limit: 50,
          },
          "zernio-probe",
        ).catch(() => null);
        const rows = findRowsArray(res);
        const spend = rows.reduce((s, r) => s + (Number(r.spend ?? 0) || 0), 0);
        return { id, rows, spend };
      }),
    );
    const configuredOnt = await readBrandOntology(spaceId);
    const scopedMetaAccountId =
      configuredOnt.acquisitionMappings.meta_ads?.scope?.accountId?.trim().toLowerCase() ?? "";
    const scopedProbe = scopedMetaAccountId
      ? probes.find((p) => p.id.trim().toLowerCase() === scopedMetaAccountId)
      : undefined;
    probes.sort((a, b) => b.spend - a.spend);
    const chosen = scopedProbe ?? probes[0];
    if (chosen && (chosen.spend > 0 || chosen.rows.length > 0 || Boolean(scopedProbe))) {
      accountId = chosen.id;
      preFetchedTotalRows = chosen.rows;
    }
  }
  getLogger().info("brand_warehouse.zernio_accounts", {
    "space.id": spaceId,
    socialAccountId: socialAccountId || null,
    adAccountId: accountId || null,
    adAccountCount: accounts.length,
    probedSpend: preFetchedTotalRows
      ? preFetchedTotalRows.reduce((s, r) => s + (Number(r.spend ?? 0) || 0), 0)
      : null,
  });

  const preSyncOntology = await readBrandOntology(spaceId);
  const requestedWindows = resolveRequestedAttributionWindows(
    preSyncOntology.acquisitionMappings.meta_ads,
  );
  let adPagesFetched = 0;
  let paginationIncomplete = false;
  const paginationErrors: string[] = [];

  const queryZernioInsights = async (
    args: Record<string, unknown>,
    label: string,
    windows: readonly string[] = requestedWindows,
  ): Promise<unknown> => {
    const outbound = buildZernioInsightsQueryArgs(args, windows);
    try {
      return await callZernioOp("ad_insights_query_ad_insights", directInsightsId, outbound, label);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (windows.length > 0 && /attribution|invalid.*param|400/i.test(msg)) {
        const fallbackRes = await callZernioOp(
          "ad_insights_query_ad_insights",
          directInsightsId,
          args,
          label,
        );
        for (const r of findRowsArray(fallbackRes)) {
          r.__windowFallback = true;
        }
        return fallbackRes;
      }
      throw err;
    }
  };

  let adSyncMode: "async_report" | "sync_get" = "sync_get";
  const fetchAdsViaAsyncReport = async (): Promise<Record<string, unknown>[] | null> => {
    if (!socialAccountId) return null;
    try {
      const createArgs = buildZernioAsyncReportArgs({
        socialAccountId,
        objectId: accountId,
        level: "ad",
        fields:
          "ad_id,ad_name,campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr",
        datePreset:
          typeof rangeArgs.datePreset === "string"
            ? rangeArgs.datePreset
            : typeof (rangeArgs as Record<string, unknown>).date_preset === "string"
              ? String((rangeArgs as Record<string, unknown>).date_preset)
              : undefined,
        fromDate:
          typeof rangeArgs.fromDate === "string"
            ? rangeArgs.fromDate
            : typeof (rangeArgs as Record<string, unknown>).from_date === "string"
              ? String((rangeArgs as Record<string, unknown>).from_date)
              : undefined,
        toDate:
          typeof rangeArgs.toDate === "string"
            ? rangeArgs.toDate
            : typeof (rangeArgs as Record<string, unknown>).to_date === "string"
              ? String((rangeArgs as Record<string, unknown>).to_date)
              : undefined,
        windows: requestedWindows,
      });
      const created = await callZernioOp(
        "ad_insights_create_ad_insights_report",
        "",
        createArgs,
        "zernio-async-create",
      );
      const findReportId = (v: unknown): string => {
        if (!v || typeof v !== "object") return "";
        const o = v as Record<string, unknown>;
        const direct = o.reportRunId ?? o.report_run_id;
        if (typeof direct === "string" && direct.trim()) return direct.trim();
        for (const child of Object.values(o)) {
          if (child && typeof child === "object") {
            const nested = findReportId(child);
            if (nested) return nested;
          }
        }
        return "";
      };
      const reportRunId = findReportId(created);
      if (!reportRunId) {
        getLogger().warn("brand_warehouse.zernio_async_no_run_id", {
          "space.id": spaceId,
          adAccountId: accountId,
        });
        return null;
      }

      // Poll until Job Completed (up to 75s)
      let firstCompletedPage: unknown = null;
      for (let poll = 0; poll < 30; poll++) {
        if (poll > 0) await new Promise((r) => setTimeout(r, 2500));
        const res = await callZernioOp(
          "ad_insights_get_ad_insights_report",
          "",
          {
            report_run_id: reportRunId,
            account_id: socialAccountId,
            limit: 100,
          },
          `zernio-async-poll-${poll}`,
        );
        const findStatus = (v: unknown): string => {
          if (!v || typeof v !== "object") return "";
          const o = v as Record<string, unknown>;
          if (typeof o.status === "string" && o.status.trim()) return o.status.trim();
          for (const child of Object.values(o)) {
            if (child && typeof child === "object") {
              const nested = findStatus(child);
              if (nested) return nested;
            }
          }
          return "";
        };
        const st = findStatus(res);
        if (st === "Job Completed") {
          firstCompletedPage = res;
          break;
        }
        if (st === "Job Failed" || st === "Job Skipped") {
          getLogger().warn("brand_warehouse.zernio_async_failed", {
            "space.id": spaceId,
            adAccountId: accountId,
            reportRunId,
            status: st,
          });
          return null;
        }
      }
      if (!firstCompletedPage) {
        getLogger().warn("brand_warehouse.zernio_async_timeout", {
          "space.id": spaceId,
          adAccountId: accountId,
          reportRunId,
        });
        return null;
      }

      // Paginate every page of the completed async report using paginateZernioInsights!
      const paged = await paginateZernioInsights({
        initialLimit: 100,
        minLimit: 25,
        maxPages: 120,
        maxRetriesPerPage: 3,
        retryDelayMs: 350,
        fetchPage: async (limit, after, page) => {
          if (page === 1 && !after) return firstCompletedPage;
          return callZernioOp(
            "ad_insights_get_ad_insights_report",
            "",
            {
              report_run_id: reportRunId,
              account_id: socialAccountId,
              limit,
              ...(after ? { after } : {}),
            },
            `zernio-async-p${page}`,
          );
        },
      });
      adPagesFetched = paged.pagesFetched;
      adSyncMode = "async_report";
      if (paged.incomplete) {
        paginationIncomplete = true;
        paginationErrors.push(...paged.errors);
      }
      getLogger().info("brand_warehouse.zernio_async_completed", {
        "space.id": spaceId,
        adAccountId: accountId,
        reportRunId,
        rowsFetched: paged.rows.length,
        pagesFetched: paged.pagesFetched,
        incomplete: paged.incomplete,
      });
      return paged.rows;
    } catch (err) {
      getLogger().warn("brand_warehouse.zernio_async_err", {
        "space.id": spaceId,
        adAccountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  const fetchAllAdPages = async (): Promise<Record<string, unknown>[]> => {
    const asyncRows = await fetchAdsViaAsyncReport();
    if (asyncRows && asyncRows.length > 0) return asyncRows;
    const paged = await paginateZernioInsights({
      initialLimit: 100,
      minLimit: 25,
      maxPages: 80,
      maxRetriesPerPage: 3,
      retryDelayMs: 350,
      fetchPage: (limit, after, page) =>
        queryZernioInsights(
          {
            ...(socialAccountId ? { account_id: socialAccountId } : {}),
            objectId: accountId,
            level: "ad",
            ...rangeArgs,
            fields:
              "ad_id,ad_name,campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr",
            limit,
            ...(after ? { after } : {}),
          },
          `zernio-ads-p${page}`,
        ),
    });
    adPagesFetched = paged.pagesFetched;
    if (paged.incomplete) {
      paginationIncomplete = true;
      paginationErrors.push(...paged.errors);
      getLogger().warn("brand_warehouse.zernio_ad_pagination_incomplete", {
        "space.id": spaceId,
        adAccountId: accountId,
        rowsFetched: paged.rows.length,
        pagesFetched: paged.pagesFetched,
        repeatedCursor: paged.repeatedCursor,
        hitPageCap: paged.hitPageCap,
        errors: paged.errors.slice(0, 5),
      });
    }
    return paged.rows;
  };

  const [accountTotalsRaw, adRawRows, dailyRaw] = await Promise.all([
    queryZernioInsights(
      {
        ...(socialAccountId ? { account_id: socialAccountId } : {}),
        objectId: accountId,
        level: "account",
        ...rangeArgs,
        fields: "spend,impressions,clicks,actions,action_values,cpm,cpc,ctr",
        limit: 50,
      },
      "zernio-acct-totals",
    ).catch((err) => {
      getLogger().warn("brand_warehouse.zernio_insights_err", {
        "space.id": spaceId,
        adAccountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return preFetchedTotalRows ?? null;
    }),
    fetchAllAdPages(),
    queryZernioInsights(
      {
        ...(socialAccountId ? { account_id: socialAccountId } : {}),
        objectId: accountId,
        level: "account",
        ...rangeArgs,
        timeIncrement: "1",
        fields: "spend,impressions,clicks,actions,date_start,date_stop",
        limit: 100,
      },
      "zernio-acct-daily",
    ).catch(() => null),
  ]);

  // Fetch raw creative payloads (copy, headline, CTA, media URL, native dimensions) dynamically via Zernio
  const creativeByAdId = new Map<string, CreativeDetailSnapshot>();
  try {
    const adsListTools = await helper.searchInstalled("ads_list", "zernio-ads-list");
    const adsListToolId =
      resolveId(adsListTools, "ads_list_ads") ||
      resolveId(adsListTools, "ad_campaigns_list_ads") ||
      resolveId(allZernio, "ads_list_ads") ||
      "";
    const creativeOps = adsListToolId ? ["ads_list_ads"] : ["ads_list_ads", "ad_campaigns_list_ads"];
    for (const opName of creativeOps) {
      const adsListRaw = await callZernioOp(
        opName,
        adsListToolId,
        {
          ...(socialAccountId ? { account_id: socialAccountId } : {}),
          objectId: accountId,
          adAccountId: accountId,
          limit: 200,
        },
        "zernio-ads-meta",
      ).catch(() => null);
      const items = findRowsArray(adsListRaw);
      for (const item of items) {
        const aid = String(item.ad_id ?? item.id ?? "").trim();
        if (!aid) continue;
        const creative =
          item.creative && typeof item.creative === "object"
            ? (item.creative as Record<string, unknown>)
            : item;
        const storySpec =
          creative.object_story_spec && typeof creative.object_story_spec === "object"
            ? (creative.object_story_spec as Record<string, unknown>)
            : undefined;
        creativeByAdId.set(aid, {
          creativeId: String(creative.creative_id ?? creative.id ?? item.creative_id ?? "").trim() || undefined,
          creativeTitle: String(creative.title ?? creative.headline ?? item.title ?? "").trim() || undefined,
          creativeBody: String(creative.body ?? creative.primary_text ?? item.body ?? "").trim() || undefined,
          creativeCta: String(creative.call_to_action_type ?? creative.cta ?? "").trim() || undefined,
          linkUrl: String(creative.link_url ?? creative.url ?? "").trim() || undefined,
          mediaUrl: String(creative.thumbnail_url ?? creative.image_url ?? creative.video_id ?? "").trim() || undefined,
          objectType: String(creative.object_type ?? item.object_type ?? "").trim() || undefined,
          mediaWidth: asNumber(creative.width ?? item.width) || undefined,
          mediaHeight: asNumber(creative.height ?? item.height) || undefined,
          publisherId:
            String(
              creative.instagram_actor_id ??
                creative.actor_id ??
                storySpec?.instagram_actor_id ??
                storySpec?.page_id ??
                item.instagram_actor_id ??
                item.actor_id ??
                "",
            ).trim() || undefined,
          sponsorId:
            String(
              creative.branded_content_sponsor_page_id ??
                creative.branded_content_sponsor_id ??
                creative.partnership_code ??
                item.branded_content_sponsor_page_id ??
                item.partnership_code ??
                "",
            ).trim() || undefined,
          identityType:
            String(
              creative.identity_type ??
                item.identity_type ??
                (creative.branded_content_sponsor_page_id || item.branded_content_sponsor_page_id
                  ? "branded_content"
                  : ""),
            ).trim() || undefined,
        });
      }
      if (creativeByAdId.size > 0) break;
    }
  } catch {
    // Graceful fallback: creative payload tool unavailable in this Space
  }

  const accountActionRows: Array<Record<string, unknown>> = [];
  const observedMetaWindows = new Set<string>();
  const accountTotalRows: Array<Record<string, unknown>> = findRowsArray(accountTotalsRaw).map((r) => {
    const bd = extractMetaActionBreakdown(r);
    const spend = Math.round(asNumber(r.spend) * 100) / 100;
    for (const act of bd.actions) {
      for (const wk of Object.keys(act.windows ?? {})) observedMetaWindows.add(wk);
      accountActionRows.push({
        account_id: accountId,
        window_start: windowStart,
        window_end: windowEnd,
        action_type: act.action_type,
        value: act.value,
        value_7d_click: act.windows?.["7d_click"] ?? null,
        value_1d_view: act.windows?.["1d_view"] ?? null,
        value_1d_click: act.windows?.["1d_click"] ?? null,
        value_28d_click: act.windows?.["28d_click"] ?? null,
        windows_json: JSON.stringify(act.windows ?? {}),
      });
    }
    return {
      account_id: accountId,
      window_start: windowStart,
      window_end: windowEnd,
      spend,
      impressions: asNumber(r.impressions),
      clicks: asNumber(r.clicks),
      conversions: bd.conversions,
      cac_status: bd.cacStatus,
      metric_name: bd.metricName ?? "",
      attribution_window: bd.attributionWindow ?? "",
      conversions_purchase: bd.conversionsPurchase,
      conversions_subscribe: bd.conversionsSubscribe,
      conversions_custom: bd.conversionsCustom,
      primary_action_type: bd.primaryActionType,
      cac:
        bd.cacAllowed && bd.conversions != null && bd.conversions > 0
          ? Math.round((spend / bd.conversions) * 100) / 100
          : null,
    };
  });

  // Coverage recovery: if single-account level="ad" returned <95% of account spend,
  // paginate level="campaign" and paginate level="ad" per spending campaign in parallel!
  const acctSpendCheck = accountTotalRows.reduce((s, r) => s + asNumber(r.spend), 0);
  const initialAdSpend = adRawRows.reduce((s, r) => s + asNumber(r.spend), 0);
  let allAdRawRows = adRawRows;
  if (paginationIncomplete || (acctSpendCheck > 0 && initialAdSpend / acctSpendCheck < 0.98)) {
    const campMap = new Map<string, { id: string; spend: number }>();
    let campCursor: string | undefined;
    for (let cp = 0; cp < 10; cp++) {
      const campRaw = await callZernioOp(
        "ad_insights_query_ad_insights",
        directInsightsId,
        {
          ...(socialAccountId ? { account_id: socialAccountId } : {}),
          objectId: accountId,
          level: "campaign",
          ...rangeArgs,
          fields: "campaign_id,campaign_name,spend",
          limit: 100,
          ...(campCursor ? { after: campCursor } : {}),
        },
        `zernio-campaigns-p${cp}`,
      ).catch(() => null);
      const cRows = findRowsArray(campRaw);
      if (cRows.length === 0) break;
      for (const c of cRows) {
        const id = String(c.campaign_id ?? c.id ?? "").trim();
        const spend = asNumber(c.spend);
        if (id && spend > 0) campMap.set(id, { id, spend });
      }
      const nextC = extractNextCursor(campRaw);
      if (!nextC || nextC === campCursor) break;
      campCursor = nextC;
    }
    const topCampaigns = [...campMap.values()]
      .sort((a, b) => b.spend - a.spend)
      .slice(0, 40);
    if (topCampaigns.length > 0) {
      const merged = new Map<string, Record<string, unknown>>();
      for (const r of adRawRows) {
        merged.set(String(r.ad_id ?? r.adId ?? r.id ?? `init_${merged.size}`), r);
      }
      const fetchCampaignAdPages = async (campId: string): Promise<{ rows: Record<string, unknown>[]; pages: number }> => {
        const collected: Record<string, unknown>[] = [];
        let cursor: string | undefined;
        let pages = 0;
        for (let page = 0; page < 10; page++) {
          const res = await queryZernioInsights(
            {
              ...(socialAccountId ? { account_id: socialAccountId } : {}),
              objectId: campId,
              level: "ad",
              ...rangeArgs,
              fields: "ad_id,ad_name,campaign_name,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr",
              limit: 100,
              ...(cursor ? { after: cursor } : {}),
            },
            `zernio-camp-${campId}-p${page}`,
          ).catch(() => null);
          pages += 1;
          const rows = findRowsArray(res);
          if (rows.length === 0) break;
          collected.push(...rows);
          const next = extractNextCursor(res);
          if (!next || next === cursor) break;
          cursor = next;
        }
        return { rows: collected, pages };
      };
      const campResults: Array<{ rows: Record<string, unknown>[]; pages: number }> = [];
      const CONCURRENCY = 4;
      for (let i = 0; i < topCampaigns.length; i += CONCURRENCY) {
        const chunk = topCampaigns.slice(i, i + CONCURRENCY);
        const batch = await Promise.all(
          chunk.map(async (c) => {
            const first = await fetchCampaignAdPages(c.id);
            if (first.rows.length > 0) return first;
            await new Promise((r) => setTimeout(r, 350));
            return fetchCampaignAdPages(c.id);
          }),
        );
        campResults.push(...batch);
      }
      for (const { rows, pages } of campResults) {
        adPagesFetched += pages;
        for (const r of rows) {
          const key = String(r.ad_id ?? r.adId ?? r.id ?? `camp_${merged.size}`);
          merged.set(key, r);
        }
      }
      allAdRawRows = [...merged.values()];
    }
  }

  // Incremental write-time asset-hash cache: reuse already-classified unique creative assets
  const enrichmentCache = await loadExistingCreativeEnrichmentCache(spaceId);
  const creativeInputs: CreativeAssetInput[] = allAdRawRows.map((r) => {
    const adId = String(r.ad_id ?? r.adId ?? r.id ?? "");
    const detail = creativeByAdId.get(adId);
    return {
      adId,
      adName: String(r.ad_name ?? r.adName ?? r.name ?? ""),
      campaignName: String(r.campaign_name ?? r.campaignName ?? ""),
      adsetName: String(r.adset_name ?? r.adsetName ?? ""),
      creativeId: detail?.creativeId ?? (String(r.creative_id ?? "").trim() || undefined),
      creativeTitle: detail?.creativeTitle,
      creativeBody: detail?.creativeBody,
      creativeCta: detail?.creativeCta,
      linkUrl: detail?.linkUrl,
      mediaUrl: detail?.mediaUrl,
      objectType: detail?.objectType,
      mediaWidth: detail?.mediaWidth,
      mediaHeight: detail?.mediaHeight,
      publisherId:
        detail?.publisherId ??
        (String(r.instagram_actor_id ?? r.actor_id ?? r.publisher_id ?? "").trim() || undefined),
      sponsorId:
        detail?.sponsorId ??
        (String(
          r.branded_content_sponsor_page_id ?? r.sponsor_id ?? r.partnership_code ?? "",
        ).trim() || undefined),
      identityType:
        detail?.identityType ??
        (String(r.identity_type ?? "").trim() || undefined),
      spend: asNumber(r.spend),
    };
  });

  // Skip genuinely classified assets, while allowing closed_taxonomy_fallback records to upgrade
  // if newly fetched creative copy/media becomes available for the same asset_key.
  const keysWithFreshContent = new Set<string>();
  for (const asset of creativeInputs) {
    if (
      asset.creativeTitle?.trim() ||
      asset.creativeBody?.trim() ||
      asset.creativeCta?.trim() ||
      asset.mediaUrl?.trim()
    ) {
      keysWithFreshContent.add(computeCreativeAssetKey(asset));
    }
  }
  const classifiedKeys = new Set<string>();
  for (const [k, v] of enrichmentCache.entries()) {
    const hasDeliveryIdentity = Boolean(v.deliveryIdentity && v.deliveryIdentity !== "Unknown");
    if (
      hasDeliveryIdentity &&
      (v.provenance === "multimodal_llm" ||
        v.provenance === "brand_ontology_override" ||
        (v.provenance === "closed_taxonomy_fallback" &&
          (v.contentFetched || !keysWithFreshContent.has(k))))
    ) {
      classifiedKeys.add(k);
    }
  }
  const { uniqueAssets, totalAds, uniqueCount } = selectUnenrichedUniqueAssets(
    creativeInputs,
    classifiedKeys,
  );
  const nowIso = new Date().toISOString();

  // Collect all observed attribution windows across ad rows too
  for (const r of allAdRawRows) {
    for (const act of extractRawMetaActions(r)) {
      for (const wk of Object.keys(act.windows ?? {})) observedMetaWindows.add(wk);
    }
  }

  // Wait for PostHog anchor_truth proposal (already running in parallel) before reconciling Meta Ads ontology
  await posthogDone.catch(() => undefined);
  let brandOntology = await submitOntologyProposal(spaceId, {
    connector: "meta_ads",
    role: "ad_channel",
    proposedAt: nowIso,
    accountId,
    availableAttributionWindows: [...observedMetaWindows],
    conversionCandidates: accountActionRows.map((a) => {
      const rawAction = String(a.action_type ?? "");
      let winCounts: Record<string, number> | undefined;
      try {
        const parsed = JSON.parse(String(a.windows_json ?? "{}"));
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
          winCounts = parsed as Record<string, number>;
        }
      } catch {}
      return {
        rawAction,
        totalCount: asNumber(a.value),
        ...(winCounts ? { windowCounts: winCounts } : {}),
        isCatchAllBucket: isCatchAllConversionBucket(rawAction),
      };
    }),
  });

  // One-time closed taxonomy discovery (5–8 canonical angles shared across all ad channels)
  if (brandOntology.canonicalAngles.length === 0 && creativeInputs.length > 0) {
    const topBySpend = [...creativeInputs]
      .sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0))
      .slice(0, 40);
    const discovered = await discoverBrandCanonicalAngles(ctx, topBySpend);
    if (discovered.length > 0) {
      brandOntology = await saveCanonicalAngles(spaceId, discovered);
    }
  }

  const metaMapping = brandOntology.acquisitionMappings.meta_ads;
  const metaMetricSignature = computeOntologyMetricSignature(brandOntology, "meta_ads");
  const governedMetaAction =
    metaMapping && metaMapping.status === "operator_confirmed" && metaMapping.rawAction
      ? metaMapping.rawAction
      : undefined;
  const governedMetaWindow = metaMapping?.attributionWindow?.trim().toLowerCase() ?? "";
  const hasWindowInRows = (rows: readonly Record<string, unknown>[]): boolean => {
    if (!governedMetaWindow) return false;
    if (governedMetaWindow === "default") return true;
    const wins = new Set<string>();
    for (const r of rows) {
      for (const act of extractRawMetaActions(r)) {
        for (const wk of Object.keys(act.windows ?? {})) wins.add(wk.toLowerCase());
      }
    }
    if (wins.has(governedMetaWindow)) return true;
    if (governedMetaWindow === "7d_click_1d_view" && wins.has("7d_click") && wins.has("1d_view")) {
      return true;
    }
    return false;
  };
  const accountTotalsRawRows = findRowsArray(accountTotalsRaw);
  const dailyRawRows = findRowsArray(dailyRaw);
  const accountHasWindow = hasWindowInRows(accountTotalsRawRows);
  const adsHaveWindow = hasWindowInRows(allAdRawRows);
  const dailyHasWindow = hasWindowInRows(dailyRawRows);
  const payloadHasRequestedWindow = adsHaveWindow || accountHasWindow;

  // Re-apply governed Meta metric & attribution window strictly to accountTotalRows (account-scoped!)
  for (let i = 0; i < accountTotalRows.length; i++) {
    const rawRow = accountTotalsRawRows[i];
    if (!rawRow) continue;
    const calBd = extractMetaActionBreakdown(rawRow, metaMapping, {
      payloadHasRequestedWindow: accountHasWindow,
      accountId,
    });
    const row = accountTotalRows[i]!;
    const spend = asNumber(row.spend);
    row.conversions = calBd.conversions;
    row.cac_status = calBd.cacStatus;
    row.metric_name = calBd.metricName ?? "";
    row.attribution_window = calBd.attributionWindow ?? "";
    row.primary_action_type = calBd.primaryActionType;
    row.cac =
      calBd.cacAllowed && calBd.conversions != null && calBd.conversions > 0
        ? Math.round((spend / calBd.conversions) * 100) / 100
        : null;
  }

  // Re-queue any cached classifications whose angle falls outside the brand's locked canonicalAngles taxonomy
  let batchPool = uniqueAssets;
  if (brandOntology.canonicalAngles.length > 0) {
    const allowedSet = new Set(
      brandOntology.canonicalAngles.map((a) => a.canonicalAngle.trim().toLowerCase()),
    );

    const staleKeys = new Set<string>();
    for (const [k, v] of enrichmentCache.entries()) {
      if (
        (v.provenance === "multimodal_llm" || v.provenance === "closed_taxonomy_fallback") &&
        !allowedSet.has(v.angle.trim().toLowerCase())
      ) {
        staleKeys.add(k);
        classifiedKeys.delete(k);
      }
    }
    if (staleKeys.size > 0) {
      batchPool = selectUnenrichedUniqueAssets(creativeInputs, classifiedKeys).uniqueAssets;
    }
  }
  const closedOntology = {
    primaryConversionAction: governedMetaAction,
    canonicalAngles: brandOntology.canonicalAngles,
    brandHandles: brandOntology.brandHandles,
    canonicalDeliveryIdentities: brandOntology.canonicalDeliveryIdentities,
  };
  const assetByKey = new Map<string, CreativeAssetInput>();
  for (const item of batchPool) assetByKey.set(item.assetKey, item.asset);

  // Bounded fast synchronous pass (checkpointing every completed batch to disk immediately)
  // so Slack stays fast while durable background backfill drains any remaining unseen assets to 0 pending.
  const immediateBatch = batchPool.slice(0, MAX_CREATIVE_ENRICH_SYNC_BATCH);
  const llmResults = await classifyUniqueCreativesWithLlm(
    ctx,
    immediateBatch,
    brandOntology.canonicalAngles,
    {
      budgetMs: DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS,
      onBatchComplete: async (batchMap) => {
        const recs: CreativeEnrichmentRecord[] = [];
        for (const [k, llm] of batchMap.entries()) {
          const asset = assetByKey.get(k);
          if (!asset) continue;
          recs.push(
            enrichCreativeAsset(asset, {
              llmClassification: llm,
              ontology: closedOntology,
              nowIso,
            }),
          );
        }
        await appendCreativeEnrichmentCheckpoint(spaceId, recs);
      },
    },
  );
  for (const { assetKey, asset } of batchPool) {
    const llm = llmResults.get(assetKey);
    const existing = enrichmentCache.get(assetKey);
    if (
      !llm &&
      existing &&
      (existing.provenance === "multimodal_llm" ||
        existing.provenance === "brand_ontology_override" ||
        existing.provenance === "closed_taxonomy_fallback")
    ) {
      // Preserve previously classified angle/hook/format while background backfill fills missing deliveryIdentity
      continue;
    }
    enrichmentCache.set(
      assetKey,
      enrichCreativeAsset(asset, {
        llmClassification: llm,
        ontology: closedOntology,
        nowIso,
      }),
    );
  }
  const remainingForBackground = batchPool.filter(({ assetKey }) => {
    const rec = enrichmentCache.get(assetKey);
    const hasDeliveryIdentity = Boolean(rec?.deliveryIdentity && rec.deliveryIdentity !== "Unknown");
    return (
      !rec ||
      !hasDeliveryIdentity ||
      (rec.provenance !== "multimodal_llm" &&
        rec.provenance !== "brand_ontology_override" &&
        rec.provenance !== "closed_taxonomy_fallback")
    );
  });

  const evalCRecords: Array<CreativeEnrichmentRecord & { spend?: number }> = [];
  const adActionRows: Array<Record<string, unknown>> = [];
  let totalAdLevelSpend = 0;
  let totalPublishedMetaConversions = 0;
  let totalPublishedMetaCacRows = 0;
  const adRows = allAdRawRows.map((r, idx) => {
    const asset = creativeInputs[idx]!;
    const assetKey = computeCreativeAssetKey(asset);
    const cached =
      enrichmentCache.get(assetKey) ??
      enrichCreativeAsset(asset, { ontology: closedOntology, nowIso });
    const nativeAr = deriveAspectRatioFromDimensions(asset.mediaWidth, asset.mediaHeight);
    const adDelivery = resolveCreativeDeliveryIdentity(asset, {
      llmDeliveryIdentity: cached.deliveryIdentity,
      ontology: closedOntology,
    });
    const enriched: CreativeEnrichmentRecord = {
      ...cached,
      adId: asset.adId,
      aspectRatio: nativeAr !== "Unknown" ? nativeAr : cached.aspectRatio,
      deliveryIdentity:
        adDelivery.deliveryIdentity !== "Unknown"
          ? adDelivery.deliveryIdentity
          : cached.deliveryIdentity,
      deliveryIdentityProvenance:
        adDelivery.deliveryIdentity !== "Unknown"
          ? adDelivery.deliveryIdentityProvenance
          : cached.deliveryIdentityProvenance,
    };
    const bd = extractMetaActionBreakdown(r, metaMapping, {
      payloadHasRequestedWindow: adsHaveWindow && !r.__windowFallback,
      accountId,
    });
    if (bd.conversions != null) totalPublishedMetaConversions += bd.conversions;
    const spend = Math.round(asNumber(r.spend) * 100) / 100;
    const cac =
      bd.cacAllowed && bd.conversions != null && bd.conversions > 0
        ? Math.round((spend / bd.conversions) * 100) / 100
        : null;
    if (cac != null) totalPublishedMetaCacRows += 1;
    totalAdLevelSpend += spend;
    evalCRecords.push({ ...enriched, spend });

    for (const act of bd.actions) {
      adActionRows.push({
        ad_id: asset.adId,
        ad_name: asset.adName,
        action_type: act.action_type,
        value: act.value,
        value_7d_click: act.windows?.["7d_click"] ?? null,
        value_1d_view: act.windows?.["1d_view"] ?? null,
        value_1d_click: act.windows?.["1d_click"] ?? null,
        value_28d_click: act.windows?.["28d_click"] ?? null,
        windows_json: JSON.stringify(act.windows ?? {}),
      });
    }

    return {
      ad_id: asset.adId,
      asset_key: assetKey,
      ad_name: asset.adName,
      campaign_name: asset.campaignName ?? "",
      adset_name: asset.adsetName ?? "",
      date_start: String(r.date_start ?? r.dateStart ?? ""),
      date_stop: String(r.date_stop ?? r.dateStop ?? ""),
      spend,
      impressions: asNumber(r.impressions),
      clicks: asNumber(r.clicks),
      conversions: bd.conversions,
      cac_status: bd.cacStatus,
      metric_name: bd.metricName ?? "",
      attribution_window: bd.attributionWindow ?? "",
      conversions_purchase: bd.conversionsPurchase,
      conversions_subscribe: bd.conversionsSubscribe,
      conversions_custom: bd.conversionsCustom,
      primary_action_type: bd.primaryActionType,
      cac,
      zero_conv_waste: !bd.cacAllowed ? null : bd.conversions === 0 && spend > 0 ? spend : 0,
      angle: enriched.angle,
      hook: enriched.hook,
      format: enriched.format,
      offer: enriched.offer,
      creator: enriched.creator,
      aspect_ratio: enriched.aspectRatio,
      delivery_identity: enriched.deliveryIdentity ?? "Unknown",
      delivery_identity_provenance: enriched.deliveryIdentityProvenance ?? "unclassified",
      angle_source: enriched.provenance,
      angle_confidence: enriched.confidence,
      evidence_quote: enriched.evidenceQuote,
      content_fetched: enriched.contentFetched,
    };
  });

  const accountSpendTotal = accountTotalRows.reduce((s, r) => s + asNumber(r.spend), 0);
  const evalD = evaluateDataPlaneIntegrity({
    accountSpend: accountSpendTotal,
    adLevelSpend: totalAdLevelSpend,
    adRowCount: adRows.length,
    adActionsCount: adActionRows.length,
    rawCreativesFetched: creativeByAdId.size,
    spendingAdsCount: adRows.filter((r) => r.spend > 0).length,
    pagesFetched: adPagesFetched,
  });
  const accountGovernedConversions = accountTotalRows.reduce<number | null>((acc, r) => {
    const c = (r as Record<string, unknown>).conversions;
    if (typeof c !== "number" || !Number.isFinite(c)) return acc;
    return (acc ?? 0) + c;
  }, null);
  const adLevelGovernedConversions = adRows.reduce<number | null>((acc, r) => {
    const c = r.conversions;
    if (typeof c !== "number" || !Number.isFinite(c)) return acc;
    return (acc ?? 0) + c;
  }, null);
  const completeness = computeCoverageCompleteness({
    accountSpend: accountSpendTotal,
    adLevelSpend: totalAdLevelSpend,
    accountConversions: accountGovernedConversions,
    adLevelConversions: adLevelGovernedConversions,
    paginationIncomplete,
  });
  for (const row of accountTotalRows) {
    (row as Record<string, unknown>).ad_level_spend_captured = Math.round(totalAdLevelSpend * 100) / 100;
    (row as Record<string, unknown>).spend_coverage_ratio = completeness.spendCoverageRatio;
    (row as Record<string, unknown>).ad_level_conversions_captured = adLevelGovernedConversions;
    (row as Record<string, unknown>).conversion_coverage_ratio = completeness.conversionCoverageRatio;
    (row as Record<string, unknown>).coverage_complete = completeness.coverageComplete;
    (row as Record<string, unknown>).pagination_incomplete = paginationIncomplete;
    (row as Record<string, unknown>).sync_mode = adSyncMode;
  }
  getLogger().info("brand_warehouse.eval_d", {
    spaceId,
    passed: evalD.passed,
    spendCoverageRatio: evalD.spendCoverageRatio,
    accountSpend: evalD.accountSpend,
    adLevelSpend: evalD.adLevelSpend,
    adRowCount: evalD.adRowCount,
    pagesFetched: evalD.pagesFetched,
    rawCreativesFetched: creativeByAdId.size,
    hardFails: evalD.hardFails,
  });

  const evalC = evaluateCreativeEnrichment(evalCRecords, {
    minEnrichedSpendPct: 1,
    requireZeroPending: true,
    requireZeroNewCandidate: brandOntology.canonicalAngles.length > 0,
    requireZeroUnclassifiedDeliveryIdentity: true,
  });
  getLogger().info("brand_warehouse.eval_c", {
    spaceId,
    totalAds,
    uniqueAssets: uniqueCount,
    newlyClassifiedLlm: llmResults.size,
    pendingAdsCount: evalC.pendingAdsCount,
    pendingSpendPct: evalC.pendingSpendPct,
    newCandidateAdsCount: evalC.newCandidateAdsCount,
    unclassifiedDeliveryIdentityCount: evalC.unclassifiedDeliveryIdentityCount,
    passed: evalC.passed,
    evidenceGroundingRate: evalC.evidenceGroundingRate,
    contentCoverageRate: evalC.contentCoverageRate,
    enrichedSpendPct: evalC.enrichedSpendPct,
    hardFails: evalC.hardFails,
  });

  const enrichmentTableRows = [...enrichmentCache.values()].map((e) => ({
    asset_key: e.assetKey,
    ad_id: e.adId,
    creative_id: e.creativeId,
    angle: e.angle,
    hook: e.hook,
    format: e.format,
    offer: e.offer,
    creator: e.creator,
    aspect_ratio: e.aspectRatio,
    delivery_identity: e.deliveryIdentity ?? "Unknown",
    delivery_identity_provenance: e.deliveryIdentityProvenance ?? "unclassified",
    provenance: e.provenance,
    confidence: e.confidence,
    evidence_quote: e.evidenceQuote,
    content_fetched: e.contentFetched,
    creative_title: e.creativeTitle,
    creative_body: e.creativeBody,
    enriched_at: e.enrichedAt,
  }));

  const dailyRows = dailyRawRows.map((r) => {
    const bd = extractMetaActionBreakdown(r, metaMapping, {
      payloadHasRequestedWindow: dailyHasWindow,
      accountId,
    });
    const spend = Math.round(asNumber(r.spend) * 100) / 100;
    return {
      date_start: String(r.date_start ?? ""),
      date_stop: String(r.date_stop ?? ""),
      spend,
      impressions: asNumber(r.impressions),
      clicks: asNumber(r.clicks),
      conversions: bd.conversions,
      cac_status: bd.cacStatus,
      metric_name: bd.metricName ?? "",
      attribution_window: bd.attributionWindow ?? "",
      conversions_purchase: bd.conversionsPurchase,
      conversions_subscribe: bd.conversionsSubscribe,
      conversions_custom: bd.conversionsCustom,
      primary_action_type: bd.primaryActionType,
      cac:
        bd.cacAllowed && bd.conversions != null && bd.conversions > 0
          ? Math.round((spend / bd.conversions) * 100) / 100
          : null,
    };
  });

  const writes: Promise<BrandTableManifestEntry>[] = [];
  if (accountTotalRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "account_totals",
        rows: accountTotalRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (adRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "ad_insights",
        rows: adRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (enrichmentTableRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "creative_enrichments",
        rows: enrichmentTableRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (accountActionRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "account_actions",
        rows: accountActionRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (adActionRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "ad_actions",
        rows: adActionRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (creativeByAdId.size > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "raw_creatives",
        rows: [...creativeByAdId.entries()].map(([ad_id, c]) => ({
          ad_id,
          creative_id: c.creativeId ?? "",
          title: c.creativeTitle ?? "",
          body: c.creativeBody ?? "",
          call_to_action: c.creativeCta ?? "",
          link_url: c.linkUrl ?? "",
          media_url: c.mediaUrl ?? "",
          object_type: c.objectType ?? "",
          width: c.mediaWidth ?? null,
          height: c.mediaHeight ?? null,
        })),
        windowStart,
        windowEnd,
      }),
    );
  }
  const evalO = evaluateBrandOntology({
    ontology: brandOntology,
    publishedChannelConversions: { meta_ads: totalPublishedMetaConversions },
    publishedChannelCacRows: { meta_ads: totalPublishedMetaCacRows },
    publishedAttributionWindows: {
      meta_ads: payloadHasRequestedWindow ? (metaMapping?.attributionWindow ?? null) : null,
    },
    manifestSignatures: { meta_ads: metaMetricSignature },
    assignedAngles: evalCRecords.map((r) => r.angle),
  });
  getLogger().info("brand_warehouse.eval_o", {
    spaceId,
    passed: evalO.passed,
    governedConnectors: evalO.governedConnectors,
    uncalibratedConnectors: evalO.uncalibratedConnectors,
    canonicalAngleCount: evalO.canonicalAngleCount,
    metaMetric: metaMapping?.metricName ?? "uncalibrated",
    metaAction: governedMetaAction ?? "uncalibrated",
    metaAttributionWindow: metaMapping?.attributionWindow ?? "none",
    metaStatus: metaMapping?.status ?? "uncalibrated",
    payloadHasRequestedWindow,
    observedMetaWindows: [...observedMetaWindows],
    anchorConnector: brandOntology.anchorTruth?.connector ?? "none",
    anchorEvent: brandOntology.anchorTruth?.rawEvent ?? "none",
    anchorCount: brandOntology.anchorTruth?.lastObservedCount ?? 0,
    hardFails: evalO.hardFails,
  });

  const ontologyRows = Object.values(brandOntology.acquisitionMappings).map((m) => ({
    connector: m.connector,
    metric_name: m.metricName ?? "",
    raw_action: m.rawAction ?? "",
    attribution_window: m.attributionWindow ?? "",
    account_id: m.scope?.accountId ?? "",
    status: m.status,
    defined_by: m.definedBy ?? "",
    definition_version: m.definitionVersion ?? "",
    reason: m.reason ?? "",
    observed_windows: (brandOntology.proposals[m.connector]?.availableAttributionWindows ?? []).join(","),
    anchor_connector: brandOntology.anchorTruth?.connector ?? "",
    anchor_event: brandOntology.anchorTruth?.rawEvent ?? "",
    anchor_count: brandOntology.anchorTruth?.lastObservedCount ?? 0,
    canonical_angles: brandOntology.canonicalAngles.map((a) => a.canonicalAngle).join(" | "),
    updated_at: brandOntology.updatedAt,
  }));
  if (ontologyRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "brand",
        table: "ontology",
        rows: ontologyRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (dailyRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "daily_insights",
        rows: dailyRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  const written = await Promise.all(writes);
  const initialAdInsightsEntry = written.find(
    (entry) => entry.source === "meta" && entry.table === "ad_insights",
  );
  const initialAdSyncedAt = initialAdInsightsEntry?.syncedAt;

  // Durable background drain: if the bounded synchronous pass left pending assets, keep classifying
  // in bounded continuation passes with per-batch JSONL checkpointing until pending reaches 0 or no progress is made.
  if (remainingForBackground.length > 0 && !activeCreativeBackfillSpaces.has(spaceId)) {
    activeCreativeBackfillSpaces.add(spaceId);
    const bgAssetByKey = new Map(assetByKey);
    const bgCache = new Map(enrichmentCache);
    const bgAdRows = adRows.map((row) => ({ ...row }));
    const bgCanonicalAngles = [...brandOntology.canonicalAngles];
    void (async () => {
      try {
        let pendingQueue = [...remainingForBackground];
        let totalClassified = 0;
        for (let pass = 0; pass < 3 && pendingQueue.length > 0; pass++) {
          const passResults = await classifyUniqueCreativesWithLlm(
            ctx,
            pendingQueue,
            bgCanonicalAngles,
            {
              budgetMs: DEFAULT_CREATIVE_ENRICH_BACKGROUND_BUDGET_MS,
              onBatchComplete: async (batchMap) => {
                const recs: CreativeEnrichmentRecord[] = [];
                const batchIso = new Date().toISOString();
                for (const [k, llm] of batchMap.entries()) {
                  const asset = bgAssetByKey.get(k);
                  if (!asset) continue;
                  const rec = enrichCreativeAsset(asset, {
                    llmClassification: llm,
                    ontology: closedOntology,
                    nowIso: batchIso,
                  });
                  bgCache.set(k, rec);
                  recs.push(rec);
                }
                await appendCreativeEnrichmentCheckpoint(spaceId, recs);
              },
            },
          );
          if (passResults.size === 0) break;
          totalClassified += passResults.size;
          const passIso = new Date().toISOString();
          for (const { assetKey, asset } of pendingQueue) {
            const llm = passResults.get(assetKey);
            if (!llm) continue;
            bgCache.set(
              assetKey,
              enrichCreativeAsset(asset, {
                llmClassification: llm,
                ontology: closedOntology,
                nowIso: passIso,
              }),
            );
          }
          for (const row of bgAdRows) {
            const rec = bgCache.get(String(row.asset_key ?? ""));
            if (!rec) continue;
            row.angle = rec.angle;
            row.hook = rec.hook;
            row.format = rec.format;
            row.offer = rec.offer;
            row.creator = rec.creator;
            if (row.aspect_ratio === "Unknown" && rec.aspectRatio !== "Unknown") {
              row.aspect_ratio = rec.aspectRatio;
            }
            row.delivery_identity = rec.deliveryIdentity ?? "Unknown";
            row.delivery_identity_provenance = rec.deliveryIdentityProvenance ?? "unclassified";
            row.angle_source = rec.provenance;
            row.angle_confidence = rec.confidence;
            row.evidence_quote = rec.evidenceQuote;
          }
          const updatedEnrichRows = [...bgCache.values()].map((e) => ({
            asset_key: e.assetKey,
            ad_id: e.adId,
            creative_id: e.creativeId,
            angle: e.angle,
            hook: e.hook,
            format: e.format,
            offer: e.offer,
            creator: e.creator,
            aspect_ratio: e.aspectRatio,
            delivery_identity: e.deliveryIdentity ?? "Unknown",
            delivery_identity_provenance: e.deliveryIdentityProvenance ?? "unclassified",
            provenance: e.provenance,
            confidence: e.confidence,
            evidence_quote: e.evidenceQuote,
            content_fetched: e.contentFetched,
            creative_title: e.creativeTitle,
            creative_body: e.creativeBody,
            enriched_at: e.enrichedAt,
          }));
          // Only update meta__ad_insights if no newer Meta sync replaced it, and preserve original syncedAt TTL
          const currentManifest = await getBrandWarehouseManifest(spaceId);
          const currentAdEntry = currentManifest.tables.find(
            (t) => t.source === "meta" && t.table === "ad_insights",
          );
          const adTableUnchanged =
            Boolean(initialAdSyncedAt) &&
            currentAdEntry?.syncedAt === initialAdSyncedAt &&
            currentAdEntry?.windowStart === windowStart &&
            currentAdEntry?.windowEnd === windowEnd;
          const bgWrites: Promise<BrandTableManifestEntry>[] = [
            writeBrandParquetTable({
              spaceId,
              source: "meta",
              table: "creative_enrichments",
              rows: updatedEnrichRows,
              windowStart,
              windowEnd,
              ...(initialAdSyncedAt ? { syncedAt: initialAdSyncedAt } : {}),
            }),
          ];
          if (adTableUnchanged) {
            bgWrites.push(
              writeBrandParquetTable({
                spaceId,
                source: "meta",
                table: "ad_insights",
                rows: bgAdRows,
                windowStart,
                windowEnd,
                ontologyMetricSignature: metaMetricSignature,
                syncedAt: initialAdSyncedAt,
              }),
            );
          }
          await Promise.all(bgWrites);
          pendingQueue = pendingQueue.filter(({ assetKey }) => {
            const rec = bgCache.get(assetKey);
            const hasDeliveryIdentity = Boolean(rec?.deliveryIdentity && rec.deliveryIdentity !== "Unknown");
            return (
              !rec ||
              !hasDeliveryIdentity ||
              (rec.provenance !== "multimodal_llm" &&
                rec.provenance !== "brand_ontology_override" &&
                rec.provenance !== "closed_taxonomy_fallback")
            );
          });
        }
        getLogger().info("brand_warehouse.creative_backfill_completed", {
          spaceId,
          requested: remainingForBackground.length,
          classified: totalClassified,
          remainingPending: pendingQueue.length,
        });
      } catch (err) {
        getLogger().warn("brand_warehouse.creative_backfill_failed", {
          spaceId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        activeCreativeBackfillSpaces.delete(spaceId);
      }
    })();
  }

  return written;
}

export async function syncBrandWarehouse(
  ctx: RunContext,
  input: BrandWarehouseSyncInput = {},
): Promise<BrandWarehouseSyncResult> {
  const t0 = performance.now();
  const spaceId = ctx.run.spaceId;
  const days = Math.min(Math.max(1, Math.floor(input.days ?? DEFAULT_SYNC_DAYS)), MAX_SYNC_DAYS);
  const windowEnd = isoDateDaysAgo(0);
  const windowStart = isoDateDaysAgo(days);
  const requestedSources = new Set(
    (input.sources?.length ? input.sources : ["meta", "posthog"]).map((s) => s.toLowerCase()),
  );

  const [existing, currentOntology] = await Promise.all([
    getBrandWarehouseManifest(spaceId),
    readBrandOntology(spaceId),
  ]);
  const currentMetaSig = computeOntologyMetricSignature(currentOntology, "meta_ads");
  const existingEntries = Object.values(existing.tables);
  if (!input.force && existingEntries.length > 0) {
    const now = Date.now();
    const allFresh = [...requestedSources].every((src) =>
      existingEntries.some((e) => {
        if (e.source !== src || e.windowStart !== windowStart) return false;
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
  const errors: Array<{ source: string; error: string }> = [];
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i]!;
    if (res.status === "rejected") {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      errors.push({ source: tasks[i]!.source, error: msg });
      getLogger().warn("brand_warehouse.sync_source_failed", {
        "space.id": spaceId,
        source: tasks[i]!.source,
        error: msg,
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
