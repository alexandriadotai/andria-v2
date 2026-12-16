import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SYNC_BRAND_WAREHOUSE_TOOL = "sync_brand_warehouse";
export const QUERY_BRAND_WAREHOUSE_TOOL = "query_brand_warehouse";
export const SET_BRAND_METRIC_DEFINITION_TOOL = "set_brand_metric_definition";

export const brandWarehouseTools: ConnectorTool[] = [
  {
    name: SYNC_BRAND_WAREHOUSE_TOOL,
    description:
      "Deterministically sync connected analytics sources (e.g. Meta Ads via Zernio, PostHog conversions) in parallel into this brand's isolated embedded DuckDB + Parquet warehouse. Instant (<10ms) when already fresh within 15 minutes; otherwise pulls all sources in parallel without LLM pagination.",
    inputSchema: {
      type: "object",
      properties: {
        sources: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of sources to sync (default: all connected sources, e.g. ['meta', 'posthog']).",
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
    description:
      "Execute a read-only DuckDB SQL query (SELECT / WITH / DESCRIBE / SHOW) against this brand's physically isolated Parquet tables in milliseconds. Returns exact SQL aggregations, row counts, and table freshness metadata.",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: {
          type: "string",
          description:
            "Single read-only DuckDB SQL query against synced views (e.g. meta__ad_insights, meta__creative_enrichments, meta__ad_actions, meta__account_totals, meta__daily_insights, posthog__conversions_daily, posthog__conversions_by_utm). In meta__ad_insights / meta__creative_enrichments, angle, hook, format, offer, creator, and aspect_ratio are strictly orthogonal columns.",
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
    description:
      "Persist a scoped, governed acquisition metric definition (connector, canonical metric name, exact raw provider action ID, and required attribution window such as '7d_click') into this brand's Brand Ontology and immediately invalidate stale cached warehouse tables.",
    inputSchema: {
      type: "object",
      required: ["connector", "metric_name", "raw_action", "attribution_window"],
      properties: {
        connector: {
          type: "string",
          description: "Connector identifier (e.g. 'meta_ads', 'google_ads', 'tiktok_ads').",
        },
        metric_name: {
          type: "string",
          description: "Canonical business metric name (e.g. 'Subscription_Created', 'Order_Paid').",
        },
        raw_action: {
          type: "string",
          description: "Exact provider raw action identifier (e.g. 'offsite_conversion.custom.<id>'). Forbidden catch-all buckets are rejected.",
        },
        attribution_window: {
          type: "string",
          description: "Required attribution window (e.g. '7d_click', '1d_click', '7d_click_1d_view'). Never falls back to default attribution when specified.",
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
