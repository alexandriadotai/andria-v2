import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { withAllowedConnections } from "../integrations/connection-context.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import {
  type BrandTableManifestEntry,
  getBrandWarehouseManifest,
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

function extractConversions(row: Record<string, unknown>): number {
  const direct =
    row.conversions ?? row.purchases ?? row.purchase ?? row.subscription_created ?? row.orders;
  if (direct !== undefined && direct !== null) return asNumber(direct);
  const actions = Array.isArray(row.actions) ? row.actions : [];
  let purchaseTotal = 0;
  let customOrSubTotal = 0;
  for (const a of actions) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    const type = String(rec.action_type ?? rec.type ?? "").toLowerCase();
    const val = asNumber(rec.value ?? rec.count);
    if (
      type === "purchase" ||
      type === "omni_purchase" ||
      type === "offsite_conversion.fb_pixel_purchase"
    ) {
      purchaseTotal = Math.max(purchaseTotal, val);
    } else if (
      type.includes("subscription_created") ||
      type === "subscribe" ||
      type === "subscribe_total" ||
      type === "offsite_conversion.fb_pixel_subscribe" ||
      type === "offsite_conversion.fb_pixel_custom" ||
      type.startsWith("offsite_conversion.custom.")
    ) {
      customOrSubTotal = Math.max(customOrSubTotal, val);
    }
  }
  return purchaseTotal > 0 ? purchaseTotal : customOrSubTotal;
}

function classifyAdRow(row: Record<string, unknown>): Record<string, unknown> {
  const adName = String(row.ad_name ?? row.adName ?? row.name ?? "");
  const campaignName = String(row.campaign_name ?? row.campaignName ?? "");
  const adsetName = String(row.adset_name ?? row.adsetName ?? "");
  const spend = asNumber(row.spend);
  const impressions = asNumber(row.impressions);
  const clicks = asNumber(row.clicks);
  const conversions = extractConversions(row);
  const lower = `${adName} ${adsetName} ${campaignName}`.toLowerCase();

  let angle = "Untagged";
  let angleSource: "named" | "inferred" | "untagged" = "untagged";
  const tokens = adName.split(/[\s_|/-]+/).filter(Boolean);
  if (/physical[-_\s]?comp|15k[-_\s]?vs[-_\s]?199|price[-_\s]?value|blood[-_\s]?panel/i.test(lower)) {
    angle = "Physical comparison";
    angleSource = "named";
  } else if (/catch[-_\s]?it[-_\s]?early|early[-_\s]?detect|prevent|silent/i.test(lower)) {
    angle = "Catch it early";
    angleSource = "named";
  } else if (/told[-_\s]?it.?s[-_\s]?normal|gynowrong|doctor[-_\s]?said[-_\s]?normal|dismissed/i.test(lower)) {
    angle = "Told it's normal";
    angleSource = "named";
  } else if (/measure[-_\s]?the[-_\s]?work|bio[-_\s]?age|track[-_\s]?progress|ranking/i.test(lower)) {
    angle = "Measure the work";
    angleSource = "named";
  } else if (/longevity|biomarker|100\+?[-_\s]?labs|health[-_\s]?score/i.test(lower)) {
    angle = "Biomarkers / longevity";
    angleSource = "inferred";
  } else if (tokens.length >= 2) {
    const candidate = tokens.find(
      (t) => t.length >= 4 && !/^(sp|v\d+|vid|img|ugc|static|reel|ad|meta|fb|ig|\d+)$/i.test(t),
    );
    if (candidate) {
      angle = candidate;
      angleSource = "inferred";
    }
  }

  let format = "Unknown";
  if (/\b(?:ugc|creator|talking|founder|testimonial|selfie)\b/i.test(lower)) format = "UGC / Talking Head";
  else if (/\b(?:static|img|image|graphic|infographic|carousel|card)\b/i.test(lower)) format = "Static";
  else if (/\b(?:vid|video|reel|motion|vsl)\b/i.test(lower)) format = "Video";

  return {
    ad_id: String(row.ad_id ?? row.adId ?? row.id ?? ""),
    ad_name: adName,
    campaign_name: campaignName,
    adset_name: adsetName,
    date_start: String(row.date_start ?? row.dateStart ?? ""),
    date_stop: String(row.date_stop ?? row.dateStop ?? ""),
    spend: Math.round(spend * 100) / 100,
    impressions,
    clicks,
    conversions,
    cac: conversions > 0 ? Math.round((spend / conversions) * 100) / 100 : null,
    zero_conv_waste: conversions === 0 && spend > 0 ? Math.round(spend * 100) / 100 : 0,
    angle,
    angle_source: angleSource,
    format,
  };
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
    probes.sort((a, b) => b.spend - a.spend);
    if (probes[0] && (probes[0].spend > 0 || probes[0].rows.length > 0)) {
      accountId = probes[0].id;
      preFetchedTotalRows = probes[0].rows;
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

  const fetchAllAdPages = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (let page = 1; page <= 10; page++) {
      const pageRaw = await callZernioOp(
        "ad_insights_query_ad_insights",
        directInsightsId,
        {
          ...(socialAccountId ? { account_id: socialAccountId } : {}),
          objectId: accountId,
          level: "ad",
          ...rangeArgs,
          fields: "ad_id,ad_name,campaign_name,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr",
          limit: 100,
          ...(after ? { after } : {}),
        },
        `zernio-ads-p${page}`,
      ).catch(() => null);
      const rows = findRowsArray(pageRaw);
      all.push(...rows);
      const obj = pageRaw && typeof pageRaw === "object" ? (pageRaw as Record<string, unknown>) : null;
      const paging = obj?.paging && typeof obj.paging === "object" ? (obj.paging as Record<string, unknown>) : null;
      const cursors =
        paging?.cursors && typeof paging.cursors === "object"
          ? (paging.cursors as Record<string, unknown>)
          : null;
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

  const [accountTotalsRaw, adRawRows, dailyRaw] = await Promise.all([
    preFetchedTotalRows
      ? Promise.resolve(preFetchedTotalRows)
      : callZernioOp(
          "ad_insights_query_ad_insights",
          directInsightsId,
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
          return null;
        }),
    fetchAllAdPages(),
    callZernioOp(
      "ad_insights_query_ad_insights",
      directInsightsId,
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

  const accountTotalRows = findRowsArray(accountTotalsRaw).map((r) => ({
    account_id: accountId,
    window_start: windowStart,
    window_end: windowEnd,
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
        spaceId,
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
        spaceId,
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
        spaceId,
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
): Promise<BrandWarehouseSyncResult> {
  const t0 = performance.now();
  const spaceId = ctx.run.spaceId;
  const days = Math.min(Math.max(1, Math.floor(input.days ?? DEFAULT_SYNC_DAYS)), MAX_SYNC_DAYS);
  const windowEnd = isoDateDaysAgo(0);
  const windowStart = isoDateDaysAgo(days);
  const requestedSources = new Set(
    (input.sources?.length ? input.sources : ["meta", "posthog"]).map((s) => s.toLowerCase()),
  );

  const existing = await getBrandWarehouseManifest(spaceId);
  const existingEntries = Object.values(existing.tables);
  if (!input.force && existingEntries.length > 0) {
    const now = Date.now();
    const allFresh = [...requestedSources].every((src) =>
      existingEntries.some(
        (e) =>
          e.source === src &&
          e.windowStart === windowStart &&
          now - Date.parse(e.syncedAt) < FRESHNESS_TTL_MS,
      ),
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
  if (requestedSources.has("posthog")) {
    tasks.push({
      source: "posthog",
      run: syncPostHogToWarehouse(helper, spaceId, days, windowStart, windowEnd),
    });
  }
  if (requestedSources.has("meta") || requestedSources.has("zernio")) {
    tasks.push({
      source: "meta",
      run: syncZernioMetaToWarehouse(helper, spaceId, windowStart, windowEnd),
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
