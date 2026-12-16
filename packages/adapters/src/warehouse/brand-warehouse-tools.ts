import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { saveGovernedMetricDefinition } from "./brand-ontology-store.js";
import { queryBrandWarehouseSql } from "./brand-warehouse.js";
import {
  QUERY_BRAND_WAREHOUSE_TOOL,
  SET_BRAND_METRIC_DEFINITION_TOOL,
  SYNC_BRAND_WAREHOUSE_TOOL,
} from "./brand-warehouse.tool-definition.js";
import { syncBrandWarehouse } from "./brand-warehouse-sync.js";

export const brandWarehouseToolHandlers: ToolHandlers = {
  async [SYNC_BRAND_WAREHOUSE_TOOL](ctx, call) {
    const args = call.args ?? {};
    const sources = Array.isArray(args.sources)
      ? args.sources.map((s) => String(s)).filter(Boolean)
      : undefined;
    const days = typeof args.days === "number" ? args.days : undefined;
    const force = Boolean(args.force);
    try {
      const result = await syncBrandWarehouse(ctx, { sources, days, force });
      return call.finish(result);
    } catch (err) {
      return call.finish({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  async [QUERY_BRAND_WAREHOUSE_TOOL](ctx, call) {
    const args = call.args ?? {};
    const sql = typeof args.sql === "string" ? args.sql : "";
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    try {
      const result = await queryBrandWarehouseSql({
        spaceId: ctx.run.spaceId,
        sql,
        limit,
      });
      return call.finish(result);
    } catch (err) {
      return call.finish({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  async [SET_BRAND_METRIC_DEFINITION_TOOL](ctx, call) {
    if (ctx.source.channelId) {
      return call.finish({
        error:
          "set_brand_metric_definition is restricted to direct operator runs (not shared channels).",
      });
    }
    const args = call.args ?? {};
    try {
      const saved = await saveGovernedMetricDefinition(ctx.run.spaceId, {
        connector: String(args.connector ?? ""),
        metricName: String(args.metric_name ?? ""),
        rawAction: String(args.raw_action ?? ""),
        attributionWindow: String(args.attribution_window ?? ""),
        accountId: typeof args.account_id === "string" ? args.account_id : undefined,
        definedBy: typeof args.defined_by === "string" ? args.defined_by : "operator_tool",
      });
      return call.finish({
        saved: true,
        mapping:
          saved.ontology.acquisitionMappings[
            String(args.connector ?? "")
              .trim()
              .toLowerCase()
          ],
        invalidatedTables: saved.invalidatedTables,
      });
    } catch (err) {
      return call.finish({ error: err instanceof Error ? err.message : String(err) });
    }
  },
};
