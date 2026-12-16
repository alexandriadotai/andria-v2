import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { saveGovernedMetricDefinition } from "./brand-ontology-store.js";
import { syncPostHogToWarehouse } from "./warehouse-posthog.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("queries only the pinned project in the matching space", async ({ onTestFinished }) => {
  const base = await mkdtemp(join(tmpdir(), "analytics-"));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  vi.stubEnv("BRAND_WAREHOUSE_DIR", base);
  await saveGovernedMetricDefinition("alpha", {
    connector: "posthog",
    metricName: "Paid",
    rawAction: "checkout_complete",
    attributionWindow: "7d_click",
  });
  vi.stubEnv("ANDRIA_POSTHOG_SPACE_ID", "alpha");
  vi.stubEnv("ANDRIA_POSTHOG_API_KEY", "fixture");
  vi.stubEnv("ANDRIA_POSTHOG_PROJECT_ID", "42");
  vi.stubEnv("ANDRIA_POSTHOG_HOST", "https://analytics.example.test");
  const fetch = vi.fn(async (_url: string) => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const sync = (space: string) =>
    syncPostHogToWarehouse(
      { tools: [], searchInstalled: async () => [], callTool: vi.fn(), executeInstalled: vi.fn() },
      space,
      2,
      "2026-01-01",
      "2026-01-02",
    );
  expect(await sync("beta")).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  await expect(sync("alpha")).rejects.toThrow("HogQL HTTP 503");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    Array(3).fill("https://analytics.example.test/api/projects/42/query/"),
  );
});
