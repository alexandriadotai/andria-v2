import { afterEach, expect, it, vi } from "vitest";
import { syncPostHogToWarehouse } from "./warehouse-posthog.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("queries only the pinned project in the matching space", async () => {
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
    Array(2).fill("https://analytics.example.test/api/projects/42/query/"),
  );
});
