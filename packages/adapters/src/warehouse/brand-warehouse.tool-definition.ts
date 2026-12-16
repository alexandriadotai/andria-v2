import type { ConnectorTool } from "@rakazo/adapter-kit";

export const SYNC_BRAND_WAREHOUSE_TOOL = "sync_brand_warehouse";
export const QUERY_BRAND_WAREHOUSE_TOOL = "query_brand_warehouse";
export const SET_BRAND_METRIC_DEFINITION_TOOL = "set_brand_metric_definition";

export const CORRECT_CLASSIFICATION = "correct_brand_classification";
export const EXPORT_WORKBOOK = "export_workbook";
export const brandWarehouseTools: ConnectorTool[] = [
  {
    name: CORRECT_CLASSIFICATION,
    description:
      "Save the owner’s explicit correction to an existing creative in this space. Read its exact asset_key and source from the warehouse. Applies to all ads using that asset and becomes a gold example for future evals.",
    inputSchema: {
      type: "object",
      required: ["source", "asset_key", "dimension", "expected"],
      properties: {
        source: { type: "string", description: "Warehouse source prefix" },
        asset_key: { type: "string" },
        dimension: { type: "string", enum: ["angle", "format"] },
        expected: { type: "string", description: "Exact canonical label" },
      },
    },
  },
  {
    name: EXPORT_WORKBOOK,
    description:
      "Create and attach Excel. Use summary for supplied totals or counts, even on separate tabs. Null for gaps. sum_columns adds totals automatically, so omit manual total rows.",
    inputSchema: {
      type: "object",
      required: ["filename", "sheets"],
      properties: {
        filename: { type: "string", description: ".xlsx name" },
        sheets: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", maxLength: 31 },
              summary: { type: "object", additionalProperties: true },
              sql: { type: "string", description: "SELECT, max 1000 rows" },
              rows: {
                type: "array",
                items: { type: "object", additionalProperties: true },
                description: "Known records only. Never split totals into records.",
              },
              sum_columns: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    readOnly: false,
  },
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
          description:
            "Optional list of sources to sync (default: all connected sources, e.g. ['meta', 'posthog']).",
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
            "Single read-only DuckDB SQL query against synced views (e.g. meta__ad_insights, meta__creative_enrichments, meta__ad_actions, meta__account_totals, meta__daily_insights, posthog__conversions_daily, posthog__conversions_by_utm, posthog__revenue_by_utm, posthog__buyer_ltv_by_utm, posthog__landing_pages). For observed 30-day buyer LTV use only mature first-purchase cohorts with complete customer IDs and amounts. Report the cohort window and missing coverage. Revenue is observed per distinct buyer within each UTM, amount field and currency. Verify units and cohort mapping. Never sum distinct buyers across groups or call this lifetime value. Join landing_page by host/path after aggregating each side independently. In meta__ad_insights / meta__creative_enrichments, angle, hook, format, offer, creator, and aspect_ratio are strictly orthogonal columns.",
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
          description:
            "Canonical business metric name (e.g. 'Subscription_Created', 'Order_Paid').",
        },
        raw_action: {
          type: "string",
          description:
            "Exact provider raw action identifier (e.g. 'offsite_conversion.custom.<id>'). Forbidden catch-all buckets are rejected.",
        },
        attribution_window: {
          type: "string",
          description:
            "Required attribution window (e.g. '7d_click', '1d_click', '7d_click_1d_view'). Never falls back to default attribution when specified.",
        },
        account_id: {
          type: "string",
          description: "Optional ad account scope for this metric definition.",
        },
        revenue_properties: {
          type: "object",
          description:
            "Operator-confirmed purchase event properties and amount scale. For example, cents use 100 units per major unit. Never infer a monetary amount from a generic event value.",
          required: ["customer", "amount", "currency", "units_per_major"],
          properties: {
            customer: { type: "string" },
            amount: { type: "string" },
            currency: { type: "string" },
            units_per_major: { type: "integer", minimum: 1 },
          },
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
