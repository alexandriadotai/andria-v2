import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { queryBrandWarehouseSql } from "./brand-warehouse.js";
import { syncBrandWarehouse } from "./brand-warehouse-sync.js";
import {
  QUERY_BRAND_WAREHOUSE_TOOL,
  SYNC_BRAND_WAREHOUSE_TOOL,
} from "./brand-warehouse.tool-definition.js";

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
};
