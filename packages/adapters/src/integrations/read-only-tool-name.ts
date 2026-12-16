const TRUSTED_READ_ONLY_INFERENCE_HOSTS = new Set([
  "mcp.zernio.com",
  "mcp.posthog.com",
  "mcp.composio.dev",
  "backend.composio.dev",
  "connect.composio.dev",
  "app.composio.dev",
]);

const READ_ONLY_VERBS = new Set([
  "get",
  "list",
  "search",
  "find",
  "fetch",
  "query",
  "read",
  "download",
  "export",
  "retrieve",
  "lookup",
  "analytics",
  "insights",
  "summary",
  "stats",
  "status",
  "report",
  "metrics",
  "tree",
  "describe",
  "inspect",
  "overview",
  "dashboard",
  "breakdown",
  "view",
  "show",
  "count",
  "schema",
  "info",
  "details",
  "check",
  "history",
  "preview",
  "catalog",
]);

const MUTATING_VERBS = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "pause",
  "resume",
  "send",
  "post",
  "publish",
  "launch",
  "edit",
  "set",
  "add",
  "write",
  "upload",
  "cancel",
  "approve",
  "pay",
  "sync",
  "archive",
  "move",
  "copy",
  "share",
  "invite",
  "revoke",
  "disconnect",
  "run",
  "execute",
  "trigger",
  "start",
  "stop",
  "patch",
  "put",
  "modify",
  "bulk",
]);

export function isTrustedReadOnlyInferenceEndpoint(endpoint?: string | null): boolean {
  if (!endpoint) return false;
  try {
    const parsed = new URL(endpoint);
    return (
      parsed.protocol === "https:" &&
      TRUSTED_READ_ONLY_INFERENCE_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** Infer read-only status only for allowlisted first-party MCP hosts that omit annotations.readOnlyHint. */
export function inferReadOnlyFromToolName(
  toolName: string,
  endpoint?: string | null,
): boolean | undefined {
  if (!isTrustedReadOnlyInferenceEndpoint(endpoint)) return undefined;
  const tokens = toolName
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  if (tokens.some((t) => MUTATING_VERBS.has(t))) return false;
  if (tokens.some((t) => READ_ONLY_VERBS.has(t))) return true;
  return undefined;
}
