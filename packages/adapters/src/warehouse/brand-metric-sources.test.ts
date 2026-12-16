import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { saveGovernedMetricDefinition, submitOntologyProposal } from "./brand-ontology-store.js";
import { writeBrandParquetTable } from "./brand-warehouse.js";
import { QUERY_BRAND_WAREHOUSE_TOOL } from "./brand-warehouse.tool-definition.js";
import { brandWarehouseToolHandlers } from "./brand-warehouse-tools.js";
import { syncPostHogToWarehouse } from "./warehouse-posthog.js";

function query(spaceId: string, sql: string) {
  return brandWarehouseToolHandlers[QUERY_BRAND_WAREHOUSE_TOOL]!(
    { run: { spaceId } } as RunContext,
    {
      args: { sql } as Record<string, unknown>,
      finish: async (result: unknown) => result,
    } as ToolCall,
  );
}

it("distinguishes a missing route for a configured source from an unused integration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "source-route-"));
  vi.stubEnv("BRAND_WAREHOUSE_DIR", dir);
  vi.stubEnv("ANDRIA_POSTHOG_API_KEY", "");
  try {
    const helper = {
      tools: [],
      searchInstalled: async () => [],
      callTool: vi.fn(),
      executeInstalled: vi.fn(),
    };
    const sync = () => syncPostHogToWarehouse(helper, "shop", 7, "2026-04-01", "2026-04-08");
    expect(await sync()).toEqual([]);
    await saveGovernedMetricDefinition("shop", {
      connector: "posthog",
      metricName: "Paid",
      rawAction: "purchase",
      attributionWindow: "default",
    });
    await expect(sync()).rejects.toThrow("No PostHog query route");
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("surfaces the current space's observed event on a missing view and reuses confirmed fields on later reads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metric-sources-"));
  vi.stubEnv("BRAND_WAREHOUSE_DIR", dir);
  try {
    const spaceId = "shop";
    await writeBrandParquetTable({
      spaceId,
      source: "ads",
      table: "summary",
      rows: [{ spend: 50 }],
    });
    await submitOntologyProposal(spaceId, {
      connector: "analytics",
      role: "anchor_truth",
      proposedAt: "2026-05-01",
      anchorEvent: {
        rawEvent: "paid",
        totalCount: 3,
        windowStart: "2026-04-01",
        windowEnd: "2026-04-30",
      },
    });
    const missing = "SELECT * FROM analytics__cohorts";
    expect(await query(spaceId, missing)).toMatchObject({
      error: expect.any(String),
      metricSources: [
        {
          connector: "analytics",
          observedEvent: "paid",
          confirmedEvent: null,
          revenueProperties: null,
        },
      ],
    });
    const revenueProperties = {
      customer: "buyer",
      amount: "net",
      currency: "iso",
      unitsPerMajor: 100,
    };
    const metric = {
      connector: "analytics",
      rawAction: "paid",
      metricName: "Purchases",
      attributionWindow: "default",
    };
    await saveGovernedMetricDefinition(spaceId, {
      ...metric,
      accountId: "shop-a",
      revenueProperties,
    });
    const sql = "SELECT * FROM ads__summary";
    expect(await query(spaceId, sql)).toMatchObject({
      rows: [{ spend: 50 }],
      metricSources: [{ confirmedEvent: "paid", accountId: "shop-a", revenueProperties }],
    });
    expect(await query("other", missing)).toMatchObject({ metricSources: [] });
    await saveGovernedMetricDefinition(spaceId, { ...metric, rawAction: "replacement" });
    expect(await query(spaceId, sql)).toMatchObject({
      metricSources: [{ confirmedEvent: "replacement", accountId: null, revenueProperties: null }],
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
