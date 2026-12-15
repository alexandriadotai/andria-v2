import { getLogger } from "@rakazo/logging";
import { withAllowedConnections } from "../integrations/connection-context.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import {
  type BrandTableManifestEntry,
  getBrandWarehouseManifest,
  writeBrandParquetTable,
} from "./brand-warehouse.js";

export interface BrandWarehouseSyncInput {
  sources?: string[];
  days?: number;
  force?: boolean;
}

export interface BrandWarehouseSyncSummary {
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
}

const DEFAULT_SYNC_TTL_MS = 15 * 60 * 1000;
const DEFAULT_SYNC_DAYS = 7;
const MAX_SYNC_DAYS = 90;

function isoDateDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function asNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[^0-9.-]/g, ""));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function extractConversions(row: Record<string, unknown>): number {
  if (typeof row.conversions === "number") return row.conversions;
  const actions = Array.isArray(row.actions) ? row.actions : [];
  let best = 0;
  for (const act of actions) {
    if (!act || typeof act !== "object") continue;
    const entry = act as Record<string, unknown>;
    const type = String(entry.action_type ?? "").toLowerCase();
    if (
      type === "purchase" ||
      type === "offsite_conversion.fb_pixel_purchase" ||
      type === "omni_purchase"
    ) {
      best = Math.max(best, asNumber(entry.value));
    }
  }
  return best || asNumber(row.purchases ?? row.conversions);
}

function classifyAdRow(row: Record<string, unknown>): Record<string, unknown> {
  const adName = String(row.ad_name ?? row.name ?? "");
  const campaignName = String(row.campaign_name ?? "");
  const adsetName = String(row.adset_name ?? "");
  const spend = asNumber(row.spend);
  const impressions = asNumber(row.impressions);
  const clicks = asNumber(row.clicks);
  const conversions = extractConversions(row);
  const tokens = adName.split(/[\s_|/-]+/).filter(Boolean);
  const lower = adName.toLowerCase();

  let angle = "Untagged";
  if (/physical|15k|199|biomarker|price|vs|compare/i.test(lower)) angle = "Physical comparison";
  else if (/catch.?it|early|prevent|silent/i.test(lower)) angle = "Catch it early";
  else if (/normal|gyno|dismiss|doctor|told/i.test(lower)) angle = "Told it's normal";
  else if (/measure|work|track|optimize|data/i.test(lower)) angle = "Measure the work";

  let format = "Unknown";
  if (/static|img|image|card/i.test(lower)) format = "Image";
  else if (/ugc|video|vid|reel|founder|talking/i.test(lower)) format = "Video";

  const hook = tokens.find((t) => t.length >= 4 && !/^(?:sp|ad|img|vid|ugc|static|video|image|\d+)$/i.test(t)) ?? "";

  return {
    ad_id: String(row.ad_id ?? row.id ?? ""),
    ad_name: adName,
    campaign_name: campaignName,
    adset_name: adsetName,
    date_start: String(row.date_start ?? ""),
    date_stop: String(row.date_stop ?? ""),
    angle,
    hook,
    format,
    spend: Math.round(spend * 100) / 100,
    impressions,
    clicks,
    conversions,
    cac: conversions > 0 ? Math.round((spend / conversions) * 100) / 100 : null,
    is_zero_conv_waste: spend > 0 && conversions === 0,
    zero_conv_waste: spend > 0 && conversions === 0 ? Math.round(spend * 100) / 100 : 0,
  };
}

function unwrapMcpPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        const txt = String((block as Record<string, unknown>).text).trim();
        try {
          return JSON.parse(txt);
        } catch {
          return txt;
        }
      }
    }
  }
  if (obj.structuredContent) return obj.structuredContent;
  return raw;
}

function findRowsArray(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
  }
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  for (const key of ["tools", "data", "insights", "ads", "accounts", "adAccounts", "items", "results", "rows"]) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      return candidate.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
    }
    if (candidate && typeof candidate === "object") {
      const nested = findRowsArray(candidate);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

async function runConnectorTool(
  ctx: RunContext,
  tool: string,
  args: Record<string, unknown>,
  execSuffix: string,
  connectorId = "installed",
): Promise<unknown> {
  if (!ctx.deps.connector) throw new Error("No connector runtime available.");
  const allowedContext = await withAllowedConnections(ctx.deps.prisma, ctx.context);
  let out: unknown;
  for await (const event of ctx.deps.connector.execute(
    {
      tool,
      args,
      route: { connectorId, toolName: tool },
      executionId: `warehouse-${ctx.run.id}-${execSuffix}`,
      withApp: false,
    },
    allowedContext,
  )) {
    if (event.type === "result") out = event.data;
    if (event.type === "error") throw new Error(event.message);
  }
  return unwrapMcpPayload(out);
}

async function syncPostHogToWarehouse(
  spaceId: string,
  days: number,
  windowStart: string,
  windowEnd: string,
): Promise<BrandTableManifestEntry[]> {
  const apiKey = process.env.ANDRIA_POSTHOG_API_KEY?.trim();
  const host = (process.env.ANDRIA_POSTHOG_HOST?.trim() || "https://us.posthog.com").replace(/\/$/, "");
  if (!apiKey) return [];

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  const projResp = await fetch(`${host}/api/projects/`, { headers });
  if (!projResp.ok) throw new Error(`PostHog /api/projects HTTP ${projResp.status}`);
  const projJson = (await projResp.json()) as { results?: Array<{ id: number; name?: string }> };
  const projectId = projJson.results?.[0]?.id;
  if (!projectId) throw new Error("No PostHog project found for configured API key.");

  const runHogql = async (query: string): Promise<Record<string, unknown>[]> => {
    const resp = await fetch(`${host}/api/projects/${projectId}/query/`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
    });
    if (!resp.ok) throw new Error(`PostHog HogQL HTTP ${resp.status}`);
    const data = (await resp.json()) as { columns?: string[]; results?: unknown[][] };
    const cols = data.columns ?? [];
    const rows = data.results ?? [];
    return rows.map((arr) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) obj[cols[i]!] = arr[i];
      return obj;
    });
  };

  // Run daily ORDER_PAID + attribution split AND UTM campaign/content breakdown in parallel.
  const [dailyRows, utmRows] = await Promise.all([
    runHogql(`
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
    `),
    runHogql(`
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
    `),
  ]);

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
  ctx: RunContext,
  days: number,
  windowStart: string,
  windowEnd: string,
): Promise<BrandTableManifestEntry[]> {
  if (!ctx.deps.connector) return [];

  // Discover Zernio's call_tool ID once via installed_search_tools.
  const found = await runConnectorTool(ctx, "installed_search_tools", { query: "zernio call_tool" }, "search-zernio");
  const candidates = findRowsArray(found);
  const callToolEntry = candidates.find((c) => {
    const id = String(c.id ?? c.name ?? "").toLowerCase();
    return id.includes("zernio") && id.includes("call_tool");
  });
  const callToolId = callToolEntry ? String(callToolEntry.id ?? callToolEntry.name) : "";
  if (!callToolId) return [];

  const callZernio = async (toolName: string, args: Record<string, unknown>, suffix: string) =>
    runConnectorTool(
      ctx,
      "installed_execute_tool",
      { id: callToolId, arguments: { name: toolName, arguments: args } },
      `zernio-${suffix}`,
    );

  // 1. Fetch ad accounts
  const accountsPayload = await callZernio("ad_accounts_list_ad_accounts", {}, "accounts");
  const accounts = findRowsArray(accountsPayload);
  const account = accounts.find((a) => String(a.id ?? a.accountId ?? a._id ?? "")) ?? accounts[0];
  const accountId = account ? String(account.id ?? account.accountId ?? account._id ?? "") : "";
  if (!accountId) return [];

  const dateRange = { since: windowStart, until: windowEnd };
  // Use explicit since/until dates so any lookback (7d, 14d, 30d, 90d) matches the exact manifest window.
  const rangeArgs: Record<string, unknown> = {
    since: windowStart,
    until: windowEnd,
  };

  const fetchAllAdPages = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (let page = 1; page <= 10; page++) {
      const pageRaw = await callZernio(
        "ad_insights_query_ad_insights",
        {
          objectId: accountId,
          level: "ad",
          ...rangeArgs,
          fields: "ad_id,ad_name,campaign_name,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr",
          limit: 100,
          ...(after ? { after } : {}),
        },
        `ads-p${page}`,
      ).catch(() => null);
      const rows = findRowsArray(pageRaw);
      all.push(...rows);
      const obj = pageRaw && typeof pageRaw === "object" ? (pageRaw as Record<string, unknown>) : null;
      const paging = obj?.paging && typeof obj.paging === "object" ? (obj.paging as Record<string, unknown>) : null;
      const cursors = paging?.cursors && typeof paging.cursors === "object" ? (paging.cursors as Record<string, unknown>) : null;
      const nextCursor =
        (typeof cursors?.after === "string" && cursors.after) ||
        (typeof obj?.nextCursor === "string" && obj.nextCursor) ||
        (typeof obj?.after === "string" && obj.after) ||
        "";
      if (!nextCursor || rows.length < 100 || nextCursor === after) break;
      after = nextCursor;
    }
    return all;
  };

  // 2. Pull account-level totals, full paginated ad-level insights, and daily series in PARALLEL.
  const [accountTotalsRaw, adRawRows, dailyRaw] = await Promise.all([
    callZernio(
      "ad_insights_query_ad_insights",
      {
        objectId: accountId,
        level: "account",
        ...rangeArgs,
        fields: "spend,impressions,clicks,actions,action_values,cpm,cpc,ctr",
        limit: 50,
      },
      "acct-totals",
    ).catch(() => null),
    fetchAllAdPages(),
    callZernio(
      "ad_insights_query_ad_insights",
      {
        objectId: accountId,
        level: "account",
        ...rangeArgs,
        timeIncrement: "1",
        fields: "spend,impressions,clicks,actions,date_start,date_stop",
        limit: 100,
      },
      "acct-daily",
    ).catch(() => null),
  ]);

  const accountTotalRows = findRowsArray(accountTotalsRaw).map((r) => ({
    account_id: accountId,
    window_start: dateRange.since,
    window_end: dateRange.until,
    spend: Math.round(asNumber(r.spend) * 100) / 100,
    impressions: asNumber(r.impressions),
    clicks: asNumber(r.clicks),
    conversions: extractConversions(r),
    cac:
      extractConversions(r) > 0
        ? Math.round((asNumber(r.spend) / extractConversions(r)) * 100) / 100
        : null,
  }));

  const adRows = adRawRows.map(classifyAdRow);
  const dailyRows = findRowsArray(dailyRaw).map((r) => ({
    date_start: String(r.date_start ?? ""),
    date_stop: String(r.date_stop ?? ""),
    spend: Math.round(asNumber(r.spend) * 100) / 100,
    impressions: asNumber(r.impressions),
    clicks: asNumber(r.clicks),
    conversions: extractConversions(r),
    cac:
      extractConversions(r) > 0
        ? Math.round((asNumber(r.spend) / extractConversions(r)) * 100) / 100
        : null,
  }));

  const writes: Promise<BrandTableManifestEntry>[] = [];
  if (accountTotalRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId: ctx.run.spaceId,
        source: "meta",
        table: "account_totals",
        rows: accountTotalRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (adRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId: ctx.run.spaceId,
        source: "meta",
        table: "ad_insights",
        rows: adRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (dailyRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId: ctx.run.spaceId,
        source: "meta",
        table: "daily_insights",
        rows: dailyRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  return Promise.all(writes);
}

export async function syncBrandWarehouse(
  ctx: RunContext,
  input: BrandWarehouseSyncInput = {},
): Promise<BrandWarehouseSyncSummary> {
  const t0 = performance.now();
  const spaceId = ctx.run.spaceId;
  const days = Math.max(1, Math.min(MAX_SYNC_DAYS, Math.floor(input.days ?? DEFAULT_SYNC_DAYS)));
  const windowStart = isoDateDaysAgo(days);
  const windowEnd = isoDateDaysAgo(0);
  const requestedSources = new Set(
    (input.sources?.length ? input.sources : ["posthog", "meta"]).map((s) => s.trim().toLowerCase()),
  );

  // Fast path: if all requested sources are already fresh (< 15 min) for this window, skip API calls!
  if (!input.force) {
    const existing = await getBrandWarehouseManifest(spaceId);
    const entries = Object.values(existing.tables);
    const nowMs = Date.now();
    const hasFreshForSource = (src: string) =>
      entries.some(
        (e) =>
          e.source === src &&
          e.rowCount > 0 &&
          nowMs - Date.parse(e.syncedAt) < DEFAULT_SYNC_TTL_MS &&
          e.windowStart === windowStart,
      );
    if (entries.length > 0 && [...requestedSources].every(hasFreshForSource)) {
      return {
        spaceId,
        windowStart,
        windowEnd,
        days,
        skippedFresh: true,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        tables: entries.map((e) => ({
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

  const tasks: Array<{ source: string; run: Promise<BrandTableManifestEntry[]> }> = [];
  if (requestedSources.has("posthog")) {
    tasks.push({
      source: "posthog",
      run: syncPostHogToWarehouse(ctx, spaceId, days, windowStart, windowEnd),
    });
  }
  if (requestedSources.has("meta") || requestedSources.has("zernio")) {
    tasks.push({
      source: "meta",
      run: syncZernioMetaToWarehouse(ctx, days, windowStart, windowEnd),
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
