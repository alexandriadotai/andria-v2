const READ_ONLY_VERBS = new Set([
  "get", "list", "search", "find", "fetch", "query", "read",
  "analytics", "insights", "summary", "stats", "status", "tree", "describe", "inspect",
]);

const MUTATING_VERBS = new Set([
  "create", "update", "delete", "remove", "pause", "resume", "send", "post",
  "publish", "launch", "edit", "set", "add", "write", "upload", "cancel",
  "approve", "pay", "sync", "archive", "move", "copy", "share", "invite",
  "revoke", "disconnect", "run", "execute", "trigger", "start", "stop",
  "patch", "put", "modify", "bulk",
]);

/** Infer read-only status when an MCP server omits annotations.readOnlyHint. */
export function inferReadOnlyFromToolName(toolName: string): boolean | undefined {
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
