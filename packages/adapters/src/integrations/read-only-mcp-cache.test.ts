import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  formatMcpSelfCorrectionError,
  isTransientReadOnlyMcpError,
} from "./installed-connectors.js";
import { ReadOnlyMcpCache, stableSerializeArgs } from "./read-only-mcp-cache.js";

describe("ReadOnlyMcpCache (speed, write-invalidation, tenant isolation, LRU bound)", () => {
  it("achieves >100x speedup on warm read-only MCP calls & coalesces concurrent identical reads", async () => {
    const cache = new ReadOnlyMcpCache({ ttlMs: 60_000, maxEntries: 64 });
    let remoteCalls = 0;
    const slowRemote = async () => {
      remoteCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return { content: [{ type: "text", text: "ok" }] };
    };

    const t0 = performance.now();
    const [a, b, c] = await Promise.all([
      cache.execute({
        spaceId: "space-a",
        installId: "zernio",
        toolName: "ad_insights_query_ad_insights",
        args: { b: 2, a: 1 },
        readOnly: true,
        run: slowRemote,
      }),
      cache.execute({
        spaceId: "space-a",
        installId: "zernio",
        toolName: "ad_insights_query_ad_insights",
        args: { a: 1, b: 2 },
        readOnly: true,
        run: slowRemote,
      }),
      cache.execute({
        spaceId: "space-a",
        installId: "zernio",
        toolName: "ad_insights_query_ad_insights",
        args: { a: 1, b: 2 },
        readOnly: true,
        run: slowRemote,
      }),
    ]);
    const coldMs = performance.now() - t0;
    expect(remoteCalls).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);

    const t1 = performance.now();
    for (let i = 0; i < 50; i++) {
      await cache.execute({
        spaceId: "space-a",
        installId: "zernio",
        toolName: "ad_insights_query_ad_insights",
        args: { a: 1, b: 2 },
        readOnly: true,
        run: slowRemote,
      });
    }
    const warmPerCallMs = (performance.now() - t1) / 50;
    expect(remoteCalls).toBe(1);
    expect(coldMs / Math.max(warmPerCallMs, 0.0001)).toBeGreaterThan(100);
  });

  it("never caches mutating calls, invalidates scope on write, and isolates tenants strictly", async () => {
    const cache = new ReadOnlyMcpCache({ ttlMs: 60_000, maxEntries: 64 });
    let countA = 0;
    let countB = 0;

    const r1 = await cache.execute({
      spaceId: "brand-a",
      installId: "meta",
      toolName: "list_campaigns",
      args: {},
      readOnly: true,
      run: async () => ({ v: ++countA }),
    });
    const rB = await cache.execute({
      spaceId: "brand-b",
      installId: "meta",
      toolName: "list_campaigns",
      args: {},
      readOnly: true,
      run: async () => ({ v: ++countB }),
    });
    expect(r1).toEqual({ v: 1 });
    expect(rB).toEqual({ v: 1 });

    await cache.execute({
      spaceId: "brand-a",
      installId: "meta",
      toolName: "pause_campaign",
      args: { id: "c1" },
      readOnly: false,
      run: async () => ({ paused: true }),
    });

    const r2 = await cache.execute({
      spaceId: "brand-a",
      installId: "meta",
      toolName: "list_campaigns",
      args: {},
      readOnly: true,
      run: async () => ({ v: ++countA }),
    });
    const rB2 = await cache.execute({
      spaceId: "brand-b",
      installId: "meta",
      toolName: "list_campaigns",
      args: {},
      readOnly: true,
      run: async () => ({ v: ++countB }),
    });
    expect(r2).toEqual({ v: 2 });
    expect(rB2).toEqual({ v: 1 });
  });

  it("never caches error payloads and stays strictly bounded by maxEntries", async () => {
    let now = 1000;
    const cache = new ReadOnlyMcpCache({ ttlMs: 5000, maxEntries: 8, now: () => now });
    let errCalls = 0;
    await cache.execute({
      spaceId: "s",
      installId: "i",
      toolName: "query",
      args: { q: 1 },
      readOnly: true,
      run: async () => ({ isError: true, n: ++errCalls }),
    });
    await cache.execute({
      spaceId: "s",
      installId: "i",
      toolName: "query",
      args: { q: 1 },
      readOnly: true,
      run: async () => ({ isError: true, n: ++errCalls }),
    });
    expect(errCalls).toBe(2);

    for (let i = 0; i < 30; i++) {
      await cache.execute({
        spaceId: "s",
        installId: "i",
        toolName: "get_item",
        args: { id: i },
        readOnly: true,
        run: async () => ({ id: i }),
      });
    }
    expect(cache.stats().size).toBeLessThanOrEqual(8);

    now += 6000;
    let freshCalls = 0;
    await cache.execute({
      spaceId: "s",
      installId: "i",
      toolName: "get_item",
      args: { id: 29 },
      readOnly: true,
      run: async () => ({ id: ++freshCalls }),
    });
    expect(freshCalls).toBe(1);
    expect(stableSerializeArgs({ z: 1, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"z":1}');
  });

  it("retries transient MCP errors, skips immediate retry on rate-limit cooldowns, and appends self-correction hints on validation errors", () => {
    expect(
      isTransientReadOnlyMcpError(
        "Error: [400] Your request encountered an intermittent error, please retry",
      ),
    ).toBe(true);
    expect(isTransientReadOnlyMcpError("Error: [503] Service Unavailable")).toBe(true);
    expect(
      isTransientReadOnlyMcpError(
        "Error: [429] Meta rate limit reached. Retry in 88s. (code: rate_limited)",
      ),
    ).toBe(false);
    expect(
      isTransientReadOnlyMcpError(
        "Error: [400] objectId is required (code: missing_required_field)",
      ),
    ).toBe(false);

    const hinted = formatMcpSelfCorrectionError(
      "ad_insights_query_ad_insights",
      "Error: [400] objectId is required (field: objectId; code: missing_required_field)",
    );
    expect(hinted).toContain("Action required:");
    expect(hinted).toContain("ad_insights_query_ad_insights");
    expect(formatMcpSelfCorrectionError("get_item", "Error: [500] Internal Server Error")).toBe(
      "Error: [500] Internal Server Error",
    );
  });
});
