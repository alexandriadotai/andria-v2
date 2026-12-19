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
      "Create/attach Excel. Check sources via find_tool first; no AOV/CAC LTV proxies or unverified currency—leave gaps blank. sum_columns adds the totals row; add none. Each requested metric is a column on the table's sheet; other sheets only if asked.",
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
    description:
      "Query synced brand tables (meta__ad_insights, meta__raw_creatives, meta__creative_enrichments, meta__account_totals, posthog__landing_pages, posthog__conversions_by_utm, etc.) with read-only DuckDB SQL; inspect availableTables rather than guessing table names. Use landing_page / link_url alongside campaign/adset/ad/angle columns for funnel-theme analysis. Link ads via ad_url ([ad_name](ad_url)), never bare ad_id. Use metricSources + find_tool for missing fields. Null revenueProperties means unconfirmed buyer/amount/currency/scale: never use AOV/CAC as an LTV proxy or format unverified units as currency; leave unsupported cells blank.",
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
