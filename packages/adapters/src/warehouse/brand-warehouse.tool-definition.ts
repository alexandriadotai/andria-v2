import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SYNC_BRAND_WAREHOUSE_TOOL = "sync_brand_warehouse";
export const QUERY_BRAND_WAREHOUSE_TOOL = "query_brand_warehouse";
export const SET_BRAND_METRIC_DEFINITION_TOOL = "set_brand_metric_definition";

export const brandWarehouseTools: ConnectorTool[] = [
  {
    name: SYNC_BRAND_WAREHOUSE_TOOL,
    description:
      "Sync connected analytics sources into isolated brand tables. Reuse data under 15 minutes old.",
    inputSchema: {
      type: "object",
      properties: {
        sources: {
          type: "array",
          items: { type: "string" },
          description: "Defaults to all connected sources.",
        },
        days: {
          type: "integer",
          description: "Lookback window in days (default: 7, max: 90).",
        },
        force: {
          type: "boolean",
          description: "Set true to bypass the 15-minute freshness cache and force a live refresh.",
        },
      },
    },
    readOnly: true,
  },
  {
    name: QUERY_BRAND_WAREHOUSE_TOOL,
    description: "Query this brand’s synced tables with read-only DuckDB SQL.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: {
          type: "string",
          description: "One SELECT, WITH, DESCRIBE or SHOW statement.",
        },
        limit: {
          type: "integer",
          description: "Maximum rows to return (default: 200, max: 1000).",
        },
      },
    },
    readOnly: true,
  },
  {
    name: SET_BRAND_METRIC_DEFINITION_TOOL,
    description: "Save a governed brand metric and invalidate affected tables.",
    inputSchema: {
      type: "object",
      required: ["connector", "metric_name", "raw_action", "attribution_window"],
      properties: {
        connector: {
          type: "string",
          description: "Connector ID.",
        },
        metric_name: {
          type: "string",
          description: "Canonical metric.",
        },
        raw_action: {
          type: "string",
          description: "Exact action ID, not a catch-all.",
        },
        attribution_window: {
          type: "string",
          description: "Exact attribution window, e.g. 7d_click.",
        },
        account_id: {
          type: "string",
          description: "Optional ad account scope for this metric definition.",
        },
        defined_by: {
          type: "string",
          description: "Optional governance source reference (e.g. ontology doc path or operator).",
        },
      },
    },
    readOnly: false,
  },
];
