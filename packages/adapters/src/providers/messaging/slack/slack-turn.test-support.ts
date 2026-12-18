import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterContext } from "@alexandria/adapter-kit";
import type { MessageBlock } from "@alexandria/contracts";
import { ReplyPresentationSchema } from "@alexandria/contracts";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { attachPresentation, presentationHandlers } from "../../../messaging/reply-presentation.js";
import type { RunContext } from "../../../runs/assembly/run-context.js";
import type { ToolCall } from "../../../runs/tools/run-tool-gate.js";
import { saveGovernedMetricDefinition } from "../../../warehouse/brand-ontology-store.js";
import { getBrandWarehouseManifest } from "../../../warehouse/brand-warehouse.js";
import {
  QUERY_BRAND_WAREHOUSE_TOOL,
  SYNC_BRAND_WAREHOUSE_TOOL,
} from "../../../warehouse/brand-warehouse.tool-definition.js";
import { brandWarehouseToolHandlers } from "../../../warehouse/brand-warehouse-tools.js";

const fixture = z.strictObject({
  brand: z.string().regex(/^[a-z0-9_-]{1,50}$/),
  question: z.string().min(1).max(500),
  daily: z
    .array(z.object({ day: z.iso.date(), conversions: z.number().int().nonnegative() }))
    .min(2)
    .max(20),
  account: z
    .array(
      z.object({
        spend: z.number().nonnegative(),
        clicks: z.number().optional(),
        impressions: z.number().optional(),
      }),
    )
    .length(1),
  expected: z.object({ spend: z.number(), conversions: z.number() }),
});
const sql =
  "SELECT CAST(day AS VARCHAR) AS day, conversions, (SELECT SUM(spend) FROM meta__account_totals) AS spend FROM posthog__conversions_daily ORDER BY day";
const rowsSchema = z.object({
  rows: z
    .array(z.object({ day: z.string(), conversions: z.coerce.number(), spend: z.coerce.number() }))
    .nonempty(),
});

export async function replayWarehouseTurn(
  surface: ChatSdkMessagingSurface,
  base: AdapterContext,
  mention: (question: string) => Request,
) {
  const options = JSON.parse(process.env.SLACK_REPLAY_INPUT ?? "{}");
  const input = JSON.parse(
    await readFile(options["replay-fixture"] ?? "scripts/slack-turn.json", "utf8"),
  );
  const data = fixture.parse({
    ...input,
    brand: options.brand ?? input.brand,
    question: options.question ?? input.question,
  });
  const dir = process.env.SLACK_REPLAY_DIR;
  const temp = await mkdtemp(join(tmpdir(), "warehouse-replay-"));
  const spaceId = data.brand;
  const context = { ...base, spaceId };
  const calls: string[] = [];
  const connector = {
    discoverTools: async () =>
      [
        "analytics_query",
        "zernio_execute_tool",
        "ad_accounts_list_ad_accounts",
        "ad_insights_query_ad_insights",
      ].map((name) =>
        name === "analytics_query" ? { name, route: { toolName: "query-run" } } : { name },
      ),
    async *execute({
      tool,
      executionId,
      args,
    }: {
      tool: string;
      executionId: string;
      args: Record<string, unknown>;
    }) {
      calls.push(executionId);
      const payload =
        tool === "analytics_query"
          ? executionId.endsWith("-daily-0")
            ? data.daily.map((row) => ({ ...row, total_groups: data.daily.length }))
            : executionId.endsWith("-utm-0")
              ? [
                  {
                    utm_source: "demo",
                    conversions: data.daily.reduce((sum, row) => sum + row.conversions, 0),
                    total_groups: 1,
                  },
                ]
              : []
          : tool === "ad_accounts_list_ad_accounts"
            ? [{ id: "account" }]
            : tool === "zernio_execute_tool" && args.name === "accounts_list_accounts"
              ? [{ id: "social" }]
              : args.level === "account"
                ? data.account
                : [];
      yield { type: "result", data: payload };
    },
  };
  const ctx = {
    context,
    state: {},
    secrets: [],
    run: { spaceId, id: "replay" },
    source: { channelId: "CTEST" },
    deps: { connector, prisma: { spacePolicy: { findUnique: async () => null } } },
  } as unknown as RunContext;
  const invoke = (name: string, args: Record<string, unknown>) =>
    (brandWarehouseToolHandlers[name] ?? presentationHandlers[name])!(ctx, {
      args,
      finish: (result: unknown) => result,
    } as ToolCall);
  let png: Buffer | undefined;
  const posts: unknown[] = [];
  vi.stubEnv("BRAND_WAREHOUSE_DIR", temp);
  vi.stubEnv("ANDRIA_BRAND_BRAIN_DIR", temp);
  vi.stubEnv("ANDRIA_POSTHOG_API_KEY", "");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "https://slack.com/api/files.getUploadURLExternal")
      return Response.json({
        ok: true,
        upload_url: "https://fixture.invalid/upload",
        file_id: "F1",
      });
    if (url === "https://fixture.invalid/upload") png = Buffer.from(init.body as Uint8Array);
    else if (url === "https://slack.com/api/chat.postMessage")
      posts.push(JSON.parse(String(init.body)));
    else if (url !== "https://slack.com/api/files.completeUploadExternal")
      throw new Error("Unexpected replay request");
    return Response.json({ ok: true, ts: "1700000000.000002" });
  });
  try {
    let threadId = "";
    let inboundText = "";
    surface.onInbound(async (event) => {
      if (event.type === "message") {
        threadId = event.threadId;
        inboundText = event.content;
        expect(inboundText.trim()).not.toBe("");
      }
    });
    expect((await surface.handleWebhook("slack", mention(data.question)))?.status).toBe(200);
    expect(threadId).toBe("slack:CTEST:1700000000.000001");
    await saveGovernedMetricDefinition(spaceId, {
      connector: "posthog",
      metricName: "Paid",
      rawAction: "checkout_complete",
      attributionWindow: "7d_click",
    });
    // An extra lookback day just after midnight keeps the start date but changes the end.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-07T23:59:00Z"));
    const initial = { sources: ["posthog"], days: 6 };
    expect(await invoke(SYNC_BRAND_WAREHOUSE_TOOL, initial)).toMatchObject({
      errors: [],
      skippedFresh: false,
    });
    expect(await invoke(SYNC_BRAND_WAREHOUSE_TOOL, initial)).toMatchObject({
      skippedFresh: true,
      metricSources: [
        {
          connector: "posthog",
          observedEvent: "checkout_complete",
          confirmedEvent: "checkout_complete",
          revenueProperties: null,
        },
      ],
    });
    vi.setSystemTime(new Date("2026-01-08T00:01:00Z"));
    const rollover = await invoke(SYNC_BRAND_WAREHOUSE_TOOL, { ...initial, days: 7 });
    expect(rollover).toMatchObject({ errors: [], skippedFresh: false, windowEnd: "2026-01-08" });
    const sync = await invoke(SYNC_BRAND_WAREHOUSE_TOOL, { force: true });
    vi.useRealTimers();
    expect(sync).toMatchObject({ errors: [], skippedFresh: false });
    const result = await invoke(QUERY_BRAND_WAREHOUSE_TOOL, { sql });
    const { rows } = rowsSchema.parse(result);
    expect(rows.map(({ day, conversions }) => ({ day, conversions }))).toEqual(
      data.daily.toSorted((a, b) => a.day.localeCompare(b.day)),
    );
    const totals = {
      conversions: rows.reduce((n, row) => n + row.conversions, 0),
      spend: rows[0]!.spend,
    };
    expect(totals).toEqual(data.expected);
    const other = await getBrandWarehouseManifest(`${spaceId}-other`);
    expect(other.tables).toEqual({});
    const chart = {
      title: "Daily conversions",
      type: "line",
      labels: rows.map((r) => r.day),
      values: rows.map((r) => r.conversions),
    };
    const actions = {
      actions: [
        {
          id: "review",
          kind: "investigate",
          label: "Review spend",
          entity: "account",
          impact: "Inspect changes",
        },
      ],
    };
    const body = [
      `Conversions: ${totals.conversions} · Spend: ${totals.spend}`,
      "| Day | Conversions |",
      "| --- | ---: |",
      ...rows.map((r) => `| ${r.day} | ${r.conversions} |`),
    ].join("\n");
    expect(await invoke("prepare_reply_chart", { chart: { ...chart, values: [] } })).toHaveProperty(
      "error",
    );
    expect(
      await invoke("prepare_reply_actions", { actions: [...actions.actions, ...actions.actions] }),
    ).toHaveProperty("error");
    const sensitive = "fixture-only-sensitive-field";
    ctx.secrets.push(sensitive);
    expect(
      await invoke("prepare_reply_chart", { chart: { ...chart, title: sensitive } }),
    ).toHaveProperty("error");
    expect(
      await invoke("prepare_reply_actions", { routine: { cadence: "daily", prompt: sensitive } }),
    ).toHaveProperty("error");
    expect(
      await invoke("prepare_reply_chart", { chart: { ...chart, values: [1] } }),
    ).toHaveProperty("error");
    const tooLarge = {
      ...chart,
      type: "bar",
      labels: Array.from({ length: 100 }, (_, i) => `${i}-${"category".repeat(12)}`),
      values: Array.from({ length: 100 }, (_, i) => i),
    };
    expect(await invoke("prepare_reply_chart", { chart: tooLarge })).toHaveProperty("error");
    expect(ctx.state.presentation).toBeUndefined();
    expect(await invoke("prepare_reply_chart", { chart })).toEqual({ prepared: true });
    expect(await invoke("prepare_reply_actions", actions)).toEqual({ prepared: true });
    const text: MessageBlock = { kind: "text", text: body };
    attachPresentation([text], ctx.state.presentation, ctx.secrets);
    const presentation = ReplyPresentationSchema.parse(
      JSON.parse(JSON.stringify(text.presentation)),
    );
    expect(presentation).toEqual({ chart, buttons: actions });
    await surface.sendToThread({ threadId, body, presentation }, context);
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts)).not.toMatch(/\[(CHART|ACTION_BUTTONS):/);
    const post = z
      .object({ blocks: z.array(z.looseObject({ type: z.string() })).max(50) })
      .parse(posts[0]);
    expect(post.blocks.find((b) => b.type === "table")?.rows).toHaveLength(rows.length + 1);
    expect(JSON.stringify(post.blocks.find((b) => b.type === "actions"))).toContain(
      "andria_governed_act:review",
    );
    expect(png?.subarray(1, 4).toString()).toBe("PNG");
    await surface.sendToThread(
      { threadId, body, broadcastToChannel: true, presentation: { chart: presentation.chart } },
      context,
    );
    expect(posts[1]).toMatchObject({
      reply_broadcast: true,
      blocks: expect.arrayContaining([expect.objectContaining({ type: "image" })]),
    });
    if (dir && png) {
      const save = (name: string, value: unknown) =>
        writeFile(join(dir, `${name}.json`), JSON.stringify(value, null, 2));
      await Promise.all([
        save("fixture", data),
        save("blocks", posts[0]),
        save("trace", {
          threadId,
          inboundText,
          calls,
          presentation,
          rollover,
          sync,
          sql,
          result,
          totals,
          otherBrandTables: other.tables,
        }),
        writeFile(join(dir, "chart.png"), png),
      ]);
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
}
