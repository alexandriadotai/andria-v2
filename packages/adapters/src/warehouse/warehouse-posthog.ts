import { bestEffort, getLogger } from "@alexandria/logging";
import { readBrandOntology, submitOntologyProposal } from "./brand-ontology-store.js";
import type { BrandTableManifestEntry } from "./brand-warehouse.js";
import { writeBrandParquetTable } from "./brand-warehouse.js";
import type { AnalyticsQuery } from "./observed-revenue.js";
import { posthogAggregates, posthogDefinition, posthogSchemas } from "./posthog-aggregates.js";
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
    const rows = parsePipeDelimitedTable(unwrapped);
    if (!rows.length && !unwrapped.includes("|"))
      throw new Error("Unrecognized analytics query result");
    return rows;
  }
  if (!unwrapped || typeof unwrapped !== "object")
    throw new Error("Missing analytics query result");
  const obj = unwrapped as Record<string, unknown>;
  if (obj.error) throw new Error("Analytics query failed");
  if (obj.data && !obj.results) return parseHogqlMcpResult(obj.data);
  const cols = Array.isArray(obj.columns) ? obj.columns.map(String) : [];
  const results = Array.isArray(obj.results) ? obj.results : [];
  if (cols.length > 0 && results.length > 0 && Array.isArray(results[0])) {
    return results.map((arr) => {
      const row: Record<string, unknown> = {};
      if (!Array.isArray(arr) || arr.length !== cols.length)
        throw new Error("Incomplete analytics query row");
      const cells = arr as unknown[];
      for (let i = 0; i < cols.length; i++) row[cols[i]!] = cells[i];
      return row;
    });
  }
  if (Array.isArray(obj.results) && !results.length) return [];
  const rows = findRowsArray(unwrapped);
  if (!rows.length && !Array.isArray(unwrapped))
    throw new Error("Unrecognized analytics query shape");
  return rows;
}

export async function syncPostHogToWarehouse(
  helper: Omit<DiscoveredConnectorHelper, "allowedContext">,
  spaceId: string,
  days: number,
  windowStart: string,
  windowEnd: string,
): Promise<BrandTableManifestEntry[]> {
  const ontology = await readBrandOntology(spaceId);
  const definition = posthogDefinition(ontology);
  let query: AnalyticsQuery | undefined;
  // 1. Primary path: Space's own installed PostHog MCP connector (tenant-isolated, zero env key needed!)
  const phTools = await helper.searchInstalled("query-run", "posthog");
  const queryRunEntry =
    phTools.find((t) => t.routeToolName === "query-run") ??
    phTools.find((t) => `${t.id ?? ""} ${t.name ?? ""}`.toLowerCase().includes("query-run"));
  const queryRunToolId = String(queryRunEntry?.id ?? queryRunEntry?.name ?? "");

  if (queryRunToolId) {
    query = async (sql, label) =>
      parseHogqlMcpResult(
        await helper.executeInstalled(
          queryRunToolId,
          { query: { kind: "HogQLQuery", query: sql } },
          "posthog-" + label,
        ),
      );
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
          const nested = (obj?.data as Record<string, unknown> | undefined)?.results;
          const arr = Array.isArray(obj?.results)
            ? obj.results
            : Array.isArray(nested)
              ? nested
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
          const chosenProj = projRows.length === 1 ? projRows[0] : undefined;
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
        if (mcpExecSlug || projectId) {
          query = async (sql, label) => {
            const args = mcpExecSlug
              ? { command: "call execute-sql " + JSON.stringify({ query: sql }) }
              : { project_id: String(projectId), query: { kind: "HogQLQuery", query: sql } };
            const batch = await helper.callTool(
              composioExec,
              { tools: [{ tool_slug: querySlug, arguments: args }] },
              "posthog-composio-" + label,
            );
            const first = unwrapMcpPayload(unwrapComposioBatch(batch)[0]);
            if (!first) throw new Error("Missing PostHog response");
            if (typeof first === "object") {
              const obj = first as Record<string, unknown>;
              for (const key of ["output", "stdout", "result", "response", "text", "data"]) {
                if (obj[key] !== undefined) return parseHogqlMcpResult(obj[key]);
              }
            }
            return parseHogqlMcpResult(first);
          };
        }
      } catch (err) {
        getLogger().warn("brand_warehouse.posthog_composio_failed", {
          "space.id": spaceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!query) {
      // 3. Fallback: explicit Space-pinned env key (only if ANDRIA_POSTHOG_SPACE_ID matches this Space)
      const pinnedSpaceId = process.env.ANDRIA_POSTHOG_SPACE_ID?.trim();
      const apiKey = process.env.ANDRIA_POSTHOG_API_KEY?.trim();
      if (!apiKey || !pinnedSpaceId || pinnedSpaceId !== spaceId) {
        if (definition) throw new Error("No PostHog query route available for this space.");
        return [];
      }
      const host = (process.env.ANDRIA_POSTHOG_HOST?.trim() || "https://us.posthog.com")
        .replace(".i.posthog.com", ".posthog.com")
        .replace(/\/$/, "");
      const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      const projectId = process.env.ANDRIA_POSTHOG_PROJECT_ID?.trim();
      if (!projectId) throw new Error("Select the analytics project for this space.");
      query = async (q) => {
        const r = await fetch(`${host}/api/projects/${projectId}/query/`, {
          method: "POST",
          headers,
          body: JSON.stringify({ query: { kind: "HogQLQuery", query: q } }),
        });
        if (!r.ok) throw new Error(`PostHog HogQL HTTP ${r.status}`);
        return parseHogqlMcpResult(await r.json());
      };
    }
  }
  if (!definition)
    throw new Error(
      "Select the conversion event for this space using the brand metric definition.",
    );
  const { event, properties, signature } = definition;
  const tables = await posthogAggregates(query, days, event, properties);
  const dailyRows = tables.conversions_daily;
  const anchorTotal = dailyRows.reduce(
    (s, r) => s + asNumber(r.conversions ?? r.orders ?? r.count ?? r.total ?? 0),
    0,
  );
  if (anchorTotal > 0) {
    await bestEffort(
      "submit analytics proposal",
      submitOntologyProposal(spaceId, {
        connector: "posthog",
        role: "anchor_truth",
        proposedAt: new Date().toISOString(),
        anchorEvent: {
          rawEvent: event,
          totalCount: anchorTotal,
          windowStart,
          windowEnd,
        },
      }),
    );
  }
  return Promise.all(
    (Object.keys(posthogSchemas) as Array<keyof typeof posthogSchemas>).map((table) =>
      writeBrandParquetTable({
        spaceId,
        source: "posthog",
        table,
        rows: tables[table],
        emptySchema: posthogSchemas[table],
        ontologyMetricSignature: signature,
        windowStart,
        windowEnd,
      }),
    ),
  );
}
