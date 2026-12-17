import type { AdapterContext, ConnectorTool } from "@alexandria/adapter-kit";
import { bestEffort } from "@alexandria/logging";
import { withAllowedConnections } from "../integrations/connection-context.js";
import type { RunContext } from "../runs/assembly/run-context.js";
export function asNumber(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v.replace(/[$,%\s,]/g, ""));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function unwrapMcpPayload(raw: unknown): unknown {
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
              .map((p) =>
                p && typeof p === "object" ? String((p as Record<string, unknown>).text ?? "") : "",
              )
              .filter(Boolean)
              .join(" ")
          : "") || String(obj.error ?? "Connector tool returned isError=true");
      throw new Error(msg.slice(0, 300));
    }
    if (obj.structuredContent !== undefined) return unwrapMcpPayload(obj.structuredContent);
    if (Array.isArray(obj.content)) {
      const textPart = obj.content.find(
        (p) =>
          p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string",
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

export function findRowsArray(payload: unknown): Record<string, unknown>[] {
  const unwrapped = unwrapMcpPayload(payload);
  if (Array.isArray(unwrapped)) {
    return unwrapped.filter((x): x is Record<string, unknown> =>
      Boolean(x && typeof x === "object"),
    );
  }
  if (!unwrapped || typeof unwrapped !== "object") return [];
  const obj = unwrapped as Record<string, unknown>;
  for (const key of [
    "tools",
    "data",
    "insights",
    "ads",
    "accounts",
    "adAccounts",
    "items",
    "results",
    "rows",
    "projects",
  ]) {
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

export interface DiscoveredConnectorHelper {
  allowedContext: AdapterContext;
  tools: ConnectorTool[];
  callTool: (
    tool: ConnectorTool,
    args: Record<string, unknown>,
    suffix: string,
  ) => Promise<unknown>;
  searchInstalled: (query: string, suffix: string) => Promise<Record<string, unknown>[]>;
  executeInstalled: (
    toolId: string,
    args: Record<string, unknown>,
    suffix: string,
  ) => Promise<unknown>;
}

export async function createConnectorHelper(ctx: RunContext): Promise<DiscoveredConnectorHelper> {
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

  const searchInstalled = async (
    query: string,
    suffix: string,
  ): Promise<Record<string, unknown>[]> => {
    const q = query.toLowerCase();
    // 1. Check directly advertised tools (e.g. OAuth MCP connections or un-wrapped installed tools)
    const directMatches: Record<string, unknown>[] = discovered
      .filter((t) => {
        if (t.name === "installed_search_tools" || t.name === "installed_execute_tool")
          return false;
        const hay =
          `${t.name} ${t.route?.toolName ?? ""} ${t.route?.catalogGroup ?? ""} ${t.description ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
      .map((t) => ({ id: t.name, name: t.name, routeToolName: t.route?.toolName ?? t.name }));

    // 2. Also query lazy installed catalog when present
    let catalogMatches: Record<string, unknown>[] = [];
    if (searchTool) {
      const res = await bestEffort("callTool", callTool(searchTool, { query }, `search-${suffix}`));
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
