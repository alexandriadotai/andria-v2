import { MEMORY_INDEX_PATH } from "@rakazo/contracts";
import { isSpaceOwner } from "@rakazo/db";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import {
  readBrandOntology,
  saveCreativeGold,
  saveGovernedMetricDefinition,
} from "./brand-ontology-store.js";
import { queryBrandWarehouseSql } from "./brand-warehouse.js";
import {
  CORRECT_CLASSIFICATION,
  QUERY_BRAND_WAREHOUSE_TOOL,
  SET_BRAND_METRIC_DEFINITION_TOOL,
  SYNC_BRAND_WAREHOUSE_TOOL,
} from "./brand-warehouse.tool-definition.js";
import { syncBrandWarehouse } from "./brand-warehouse-sync.js";

// The materialized ontology may predate a correction, or the requested view may not exist.
// Read definitions from the current space even on a failed warehouse lookup.
async function withMetricSources(spaceId: string, read: () => Promise<object>) {
  const result = await read().catch((error: unknown) => ({
    error: error instanceof Error ? error.message : String(error),
  }));
  const { anchorTruth, acquisitionMappings } = await readBrandOntology(spaceId);
  const connectors = new Set(Object.keys(acquisitionMappings));
  if (anchorTruth) connectors.add(anchorTruth.connector);
  const metricSources = Array.from(connectors, (connector) => {
    const mapping = acquisitionMappings[connector];
    const confirmed = mapping?.status === "operator_confirmed" ? mapping : undefined;
    const anchor = anchorTruth?.connector === connector ? anchorTruth.rawEvent : null;
    return {
      connector,
      observedEvent: anchor,
      confirmedEvent: confirmed?.rawAction ?? null,
      accountId: confirmed?.scope?.accountId ?? null,
      metric: confirmed?.metricName ?? null,
      attributionWindow: confirmed?.attributionWindow ?? null,
      revenueProperties: confirmed?.revenueProperties ?? null,
    };
  });
  return { metricSources, ...result };
}

async function canCorrectBrand(ctx: RunContext) {
  return (
    ctx.source.ownerStartedRun &&
    !ctx.source.channelId &&
    !ctx.privateMemberUserId &&
    ctx.run.userId === ctx.bot.userId &&
    isSpaceOwner(ctx.deps.prisma, { spaceId: ctx.run.spaceId, userId: ctx.run.userId })
  );
}

export const brandWarehouseToolHandlers: ToolHandlers = {
  async [CORRECT_CLASSIFICATION](ctx, call) {
    const { run, bot, deps, context } = ctx;
    if (!(await canCorrectBrand(ctx)))
      return call.finish({ error: "Only a space owner in a direct chat may correct brand data." });
    const { source, asset_key: assetKey, dimension, expected } = call.args;
    if (
      typeof source !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(source) ||
      typeof assetKey !== "string" ||
      !assetKey ||
      assetKey.length > 256 ||
      typeof expected !== "string" ||
      (dimension !== "angle" && dimension !== "format")
    )
      return call.finish({ error: "Invalid creative correction." });
    try {
      const found = await queryBrandWarehouseSql({
        spaceId: run.spaceId,
        sql:
          "SELECT asset_key FROM " +
          source +
          "__creative_enrichments WHERE asset_key='" +
          assetKey.replaceAll("'", "''") +
          "' LIMIT 1",
      });
      if (!found.rows.length) return call.finish({ error: "Unknown asset in this space." });
      await saveCreativeGold(run.spaceId, { source, assetKey, dimension, expected });
    } catch (err) {
      return call.finish({ error: err instanceof Error ? err.message : "Correction failed" });
    }
    // Store a pointer so later edits cannot leave obsolete labels in the bot's memory.
    try {
      const owner = { scope: "bot" as const, botId: bot.id, path: MEMORY_INDEX_PATH };
      const memory = (await deps.memory.read(owner, context)).documents[0];
      const note =
        "Approved creative corrections are in brand__correction_eval. Use expected as the current label.";
      if (!memory?.content.includes(note))
        await deps.memory.commit(
          {
            ...owner,
            content: [memory?.content, note].filter(Boolean).join("\n"),
            expectedRevision: memory?.revision ?? 0,
            sourceRunId: run.id,
            sourceThreadId: ctx.thread.id,
          },
          context,
        );
    } catch {
      return call.finish({ saved: true, memoryUpdated: false });
    }
    return call.finish({ saved: true, memoryUpdated: true });
  },
  async [SYNC_BRAND_WAREHOUSE_TOOL](ctx, call) {
    const args = call.args ?? {};
    const sources = Array.isArray(args.sources)
      ? args.sources.map((s) => String(s)).filter(Boolean)
      : undefined;
    const days = typeof args.days === "number" ? args.days : undefined;
    const force = Boolean(args.force);
    return call.finish(
      await withMetricSources(ctx.run.spaceId, () =>
        syncBrandWarehouse(ctx, { sources, days, force }),
      ),
    );
  },
  async [QUERY_BRAND_WAREHOUSE_TOOL](ctx, call) {
    const args = call.args ?? {};
    const sql = typeof args.sql === "string" ? args.sql : "";
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    const spaceId = ctx.run.spaceId;
    return call.finish(
      await withMetricSources(spaceId, () => queryBrandWarehouseSql({ spaceId, sql, limit })),
    );
  },
  async [SET_BRAND_METRIC_DEFINITION_TOOL](ctx, call) {
    if (!(await canCorrectBrand(ctx)))
      return call.finish({ error: "Only a space owner in a direct chat may correct brand data." });
    const args = call.args ?? {};
    try {
      const revenue = args.revenue_properties as Record<string, unknown> | undefined;
      const saved = await saveGovernedMetricDefinition(ctx.run.spaceId, {
        revenueProperties: revenue
          ? {
              customer: String(revenue.customer ?? ""),
              amount: String(revenue.amount ?? ""),
              currency: String(revenue.currency ?? ""),
              unitsPerMajor: Number(revenue.units_per_major),
            }
          : undefined,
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
