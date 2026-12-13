import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTrybeManifestCsv,
  createConfiguredAdTransport,
  createDurableUploadBatch,
  executeResumableBatchUpload,
  formatDurableBatchSlackMarkdown,
  getDurableBatchJob,
  parseAdBatchCsv,
} from "./batch-upload-pipeline.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

describe("1,000-Ads/Week Bulk Upload Pipeline", () => {
  it("parses real operator CSV, deduplicates duplicate rows, and rejects invalid URLs/platforms", () => {
    const csv = [
      "ad_id,creator_handle,angle,transcript,offer_text,platform,ad_group,daily_spend,creative_url",
      'AD0001,creator_anna,Flyers,"Print fast, save big",PRINT20,meta,AG_META_1,40,https://cdn.trybe.co/v1.mp4',
      'AD0002,creator_anna,Flyers,"Print fast, save big",PRINT20,meta,AG_META_1,40,https://cdn.trybe.co/v1.mp4', // duplicate!
      "AD0003,creator_bob,Posters,Great posters,PRINT20,snapchat,AG_1,30,https://cdn.trybe.co/v3.mp4", // invalid platform
      "AD0004,creator_cara,Cards,Business cards,PRINT20,tiktok,AG_TT_1,35,http://insecure.example/v4.mp4", // http not https
      "AD0005,creator_dan,Posters,Clean print quality,PRINT20,tiktok,AG_TT_1,35,https://cdn.trybe.co/v5.mp4",
    ].join("\n");

    const parsed = parseAdBatchCsv(csv, "canva-print");
    expect(parsed.submissions).toHaveLength(2);
    expect(parsed.duplicateRowsSkipped).toBe(1);
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.submissions[0]?.id).toBe("AD0001");
    expect(parsed.submissions[1]?.id).toBe("AD0005");
  });

  it("ingests 1,000 ads, persists durable checkpoints, resumes after transient failures with 0 duplicates, and verifies PAUSED read-back", async () => {
    process.env.ANDRIA_BRAND_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "andria-bulk-"));
    const ws = "ws_bulk_" + Date.now();

    const { job } = await createDurableUploadBatch({
      workspaceId: ws,
      brandSlug: "canva-print",
      syntheticCount: 1000,
    });
    expect(job.totalRows).toBe(1000);
    expect(job.overcrowdedGroups).toBe(0);
    expect(job.status).toBe("awaiting_approval");
    expect(getDurableBatchJob(ws, job.batchId)?.batchId).toBe(job.batchId);

    // First upload attempt: fail first 3 ads persistently to trigger partial_retry_needed
    const seenExternal = new Set<string>();
    let failFirstThree = true;
    const flakyTransport = {
      mode: "dry_run_canary" as const,
      launch: async (p: { idempotencyKey: string; adId: string; status: "PAUSED" | "ACTIVE" }) => {
        expect(p.status).toBe("PAUSED");
        if (failFirstThree && Number(p.adId.replace(/\D/g, "")) <= 10) {
          const err = new Error("Meta 429 rate limit") as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        expect(seenExternal.has(p.idempotencyKey)).toBe(false);
        seenExternal.add(p.idempotencyKey);
        return { externalAdId: "ext_" + p.adId, status: "PAUSED" as const };
      },
      verifyPaused: async () => ({ verifiedPaused: true, effectiveStatus: "PAUSED", spentUsd: 0 }),
    };

    const firstRun = await executeResumableBatchUpload({
      workspaceId: ws,
      batchId: job.batchId,
      transport: flakyTransport,
      chunkSize: 5,
    });
    expect(firstRun.status).toBe("partial_retry_needed");
    const failedBeforeResume = firstRun.ads.filter((a) => a.status === "failed_retryable").length;
    expect(failedBeforeResume).toBeGreaterThan(0);

    // Resume: already-uploaded ads MUST NOT be re-sent (0 duplicates), remaining ads succeed!
    failFirstThree = false;
    const resumed = await executeResumableBatchUpload({
      workspaceId: ws,
      batchId: job.batchId,
      transport: flakyTransport,
      chunkSize: 5,
    });
    expect(resumed.status).toBe("verified_paused");
    expect(resumed.ads.every((a) => a.status === "verified_paused")).toBe(true);
    expect(seenExternal.size).toBe(resumed.ads.length);

    // Verify Slack native table + CSV manifest generation
    const md = formatDurableBatchSlackMarkdown(resumed);
    expect(buildSlackChartMessageBlocks(md).some((b) => b.type === "table")).toBe(true);
    const csvManifest = buildTrybeManifestCsv(resumed);
    expect(csvManifest.split("\n").length).toBe(resumed.ads.length + 1);
  });

  it("wires live Meta Marketing API v21.0 PAUSED transport + read-back verification when configured", async () => {
    const calls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      calls.push(String(url));
      if (String(url).includes("/ads")) {
        return new Response(JSON.stringify({ id: "238500001" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "PAUSED", effective_status: "PAUSED" }), { status: 200 });
    }) as typeof fetch;

    const transport = createConfiguredAdTransport(
      { META_ADS_ACCESS_TOKEN: "tok_test", META_AD_ACCOUNT_ID: "123456" },
      mockFetch,
    );
    expect(transport.mode).toBe("meta_live");
    const launched = await transport.launch({
      idempotencyKey: "k1",
      adId: "AD0001",
      trybeAdName: "TRYBE_CANVA_META_FLYERS_C1_20261213_AD0001",
      platform: "meta",
      adGroup: "adset_99",
      status: "PAUSED",
      dailySpendCapUsd: 25,
    });
    expect(launched.externalAdId).toBe("238500001");
    const verify = await transport.verifyPaused("238500001");
    expect(verify.verifiedPaused).toBe(true);
    expect(verify.spentUsd).toBe(0);
    expect(calls).toHaveLength(2);
  });
});
