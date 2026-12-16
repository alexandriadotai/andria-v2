import { bestEffort, getLogger } from "@rakazo/logging";
import { submitOntologyProposal } from "./brand-ontology-store.js";
import type { BrandTableManifestEntry } from "./brand-warehouse.js";
import { writeBrandParquetTable } from "./brand-warehouse.js";
import type { DiscoveredConnectorHelper } from "./warehouse-connector.js";
import { asNumber, findRowsArray, unwrapMcpPayload } from "./warehouse-connector.js";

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
        STRING_COL_RE.test(h) || /^0\d+/.test(rawVal) || rawVal.replace(/[^0-9]/g, "").length > 15;
      const numVal =
        !keepString && rawVal !== "" && /^-?\d+(?:\.\d+)?$/.test(rawVal) ? Number(rawVal) : rawVal;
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

export async function syncPostHogToWarehouse(
  helper: Omit<DiscoveredConnectorHelper, "allowedContext">,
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
          uniqueSlugs.find((s) =>
            /CREATE_QUERY|PROJECT_QUERY|QUERY_CREATE|RUN_QUERY|HOGQL/i.test(s),
          ) ??
          uniqueSlugs.find((s) => /QUERY/i.test(s)) ??
          "POSTHOG_CREATE_PROJECT_QUERY";

        const unwrapComposioBatch = (res: unknown): unknown[] => {
          const obj = res && typeof res === "object" ? (res as Record<string, unknown>) : null;
          const nested = obj?.data;
          const results =
            nested && typeof nested === "object" && "results" in nested
              ? nested.results
              : undefined;
          const arr: unknown[] = Array.isArray(obj?.results)
            ? obj.results
            : Array.isArray(results)
              ? results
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
      const host = (process.env.ANDRIA_POSTHOG_HOST?.trim() || "https://us.posthog.com").replace(
        /\/$/,
        "",
      );
      const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      let projectId = process.env.ANDRIA_POSTHOG_PROJECT_ID?.trim();
      if (!projectId) {
        const projResp = await fetch(`${host}/api/projects/`, { headers });
        if (!projResp.ok) throw new Error(`PostHog /api/projects HTTP ${projResp.status}`);
        const projects = (await projResp.json()) as {
          results?: Array<{ id: number }>;
          next?: string;
        };
        if (projects.next || projects.results?.length !== 1 || !projects.results[0]?.id)
          throw new Error("Configure a single PostHog project for this space.");
        projectId = String(projects.results[0].id);
      }
      const queryUrl = `${host}/api/projects/${encodeURIComponent(projectId)}/query/`;
      const runHttp = async (q: string) => {
        const r = await fetch(queryUrl, {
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
    await bestEffort(
      "submitOntologyProposal",
      submitOntologyProposal(spaceId, {
        connector: "posthog",
        role: "anchor_truth",
        proposedAt: new Date().toISOString(),
        anchorEvent: {
          rawEvent: "ORDER_PAID",
          totalCount: anchorTotal,
          windowStart,
          windowEnd,
        },
      }),
    );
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
