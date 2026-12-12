import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { composioMcpToolFields } from "../providers/integration/composio/composio-batch.js";
import { executorApprovalFields } from "../providers/integration/executor/executor-approval.js";
import { inferReadOnlyFromToolName } from "./read-only-tool-name.js";

export { inferReadOnlyFromToolName } from "./read-only-tool-name.js";

/** Combine protocol hints with metadata contributed by the integration adapters. */
export function mcpToolFields(
  tool: Tool,
  endpoint?: string | null,
  options?: { peer?: string; approval?: Parameters<typeof executorApprovalFields>[2] },
): Pick<ConnectorTool, "inputSchema" | "readOnly" | "batch" | "outgoingDraft"> {
  const explicitReadOnly =
    tool.annotations?.readOnlyHint ??
    (tool.annotations?.destructiveHint === true ? false : undefined);
  const inferredReadOnly =
    explicitReadOnly === undefined
      ? inferReadOnlyFromToolName(tool.name, endpoint)
      : undefined;
  return {
    inputSchema: tool.inputSchema,
    readOnly: explicitReadOnly ?? inferredReadOnly,
    ...composioMcpToolFields(tool.name, endpoint),
    ...executorApprovalFields(options?.peer, tool, options?.approval),
  };
}
