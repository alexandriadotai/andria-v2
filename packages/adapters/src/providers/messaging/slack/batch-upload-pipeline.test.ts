import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTrybeManifestCsv,
  createConfiguredAdTransport,
  createDurableUploadBatch,
  executeResumableBatchUpload,
  extractGoogleDriveFileId,
  formatDurableBatchSlackMarkdown,
  getDurableBatchJob,
  listDurableBatchJobs,
  parseGoogleFormExport,
} from "./batch-upload-pipeline.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

describe("1,000-Ads/Week Google Forms + Drive Bulk Upload Pipeline", () => {
  it("extracts Google Drive file IDs, deduplicates Form responses by Drive fileId, and rejects invalid rows", () => {
    expect(extractGoogleDriveFileId("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp")).toBe("1AbCdEfGhIjKlMnOp");
    expect(extractGoogleDriveFileId("https://drive.google.com/file/d/1XyZ9876543210abcd/view?usp=sharing")).toBe("1XyZ9876543210abcd");

    const formExport = [
      "Timestamp,Creator Handle,Upload Video (Google Drive Link),Creative Angle,Transcript,Offer / Promo Code,Platform,Ad Group,Daily Spend",
      '2026-12-13 10:00,creator_maya,https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp,Flyers,"Crisp print quality in 48h",PRINT20,meta,AG_META_1,40',
      '2026-12-13 10:05,creator_maya,https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view,Flyers,"Same file re-submitted",PRINT20,meta,AG_META_1,40',
      "2026-12-13 10:10,creator_bob,https://drive.google.com/open?id=1BobFile123456789,Posters,Great posters,PRINT20,snapchat,AG_1,30",
      "2026-12-13 10:15,creator_zoe,https://drive.google.com/file/d/1ZoeCard987654321/view,Cards,Matte business cards,PRINT20,tiktok,AG_TT_1,35",
    ].join("\n");

    const parsed = parseGoogleFormExport(formExport, "canva-print");
    expect(parsed.submissions).toHaveLength(2);
    expect(parsed.duplicateRowsSkipped).toBe(1);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.driveFileIdsByAdId[parsed.submissions[0]!.id]).toBe("1AbCdEfGhIjKlMnOp");
    expect(parsed.driveFileIdsByAdId[parsed.submissions[1]!.id]).toBe("1ZoeCard987654321");
  });

  it("ingests 1,000 ads with isolated per-batch checkpoints, resumes after 429 failures with 0 duplicates, and verifies PAUSED read-back", async () => {
    process.env.ANDRIA_BRAND_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "andria-bulk-"));
    const ws = "ws_bulk_" + Date.now();

    const [{ job }, { job: concurrentJob }] = await Promise.all([
      createDurableUploadBatch({ workspaceId: ws, brandSlug: "canva-print", syntheticCount: 1000 }),
      createDurableUploadBatch({ workspaceId: ws, brandSlug: "superpower", syntheticCount: 20 }),
    ]);
    expect(job.totalRows).toBe(1000);
    expect(job.overcrowdedGroups).toBe(0);
    expect(listDurableBatchJobs(ws)).toHaveLength(2);

    const seenExternal = new Set<string>();
    const failedOnce = new Set<string>();
    const flakyTransport = {
      mode: "dry_run_canary" as const,
      launch: async (p: { idempotencyKey: string; adId: string; status: "PAUSED" | "ACTIVE" }) => {
        expect(p.status).toBe("PAUSED");
        if (failedOnce.size < 3 && !failedOnce.has(p.adId)) {
          failedOnce.add(p.adId);
          throw new Error("Meta 429 rate limit");
        }
        if (failedOnce.has(p.adId)) {
          throw new Error("Meta 429 still cooling down");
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
    expect(firstRun.ads.filter((a) => a.status === "failed_retryable")).toHaveLength(3);

    // Concurrent job MUST remain untouched on disk!
    expect(getDurableBatchJob(ws, concurrentJob.batchId)?.batchId).toBe(concurrentJob.batchId);

    // Resume: clear transient failure -> only the 3 failed ads upload, 0 duplicates!
    failedOnce.clear();
    const cleanResumeTransport = {
      mode: "dry_run_canary" as const,
      launch: async (p: { idempotencyKey: string; adId: string; status: "PAUSED" | "ACTIVE" }) => {
        expect(seenExternal.has(p.idempotencyKey)).toBe(false);
        seenExternal.add(p.idempotencyKey);
        return { externalAdId: "ext_" + p.adId, status: "PAUSED" as const };
      },
      verifyPaused: async () => ({ verifiedPaused: true, effectiveStatus: "PAUSED", spentUsd: 0 }),
    };
    const resumed = await executeResumableBatchUpload({
      workspaceId: ws,
      batchId: job.batchId,
      transport: cleanResumeTransport,
      chunkSize: 5,
    });
    expect(resumed.status).toBe("verified_paused");
    expect(resumed.ads.every((a) => a.status === "verified_paused")).toBe(true);
    expect(seenExternal.size).toBe(resumed.ads.length);

    const md = formatDurableBatchSlackMarkdown(resumed);
    expect(buildSlackChartMessageBlocks(md).map((b) => b.type)).toContain("table");
    expect(buildTrybeManifestCsv(resumed).split("\n").length).toBe(resumed.ads.length + 1);
  });

  it("sends Meta Bearer auth headers (never token in URL), attaches per-row Drive creative, and deduplicates existing live ads by Trybe name", async () => {
    const requests: Array<{ url: string; method: string; auth?: string; body?: string }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      // Security invariant: token MUST NEVER appear in URL!
      expect(u).not.toContain("tok_secret_meta");
      requests.push({ url: u, method: init?.method ?? "GET", auth: headers.Authorization, body: String(init?.body ?? "") });

      if (u.includes("filtering=")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.includes("/adcreatives")) return new Response(JSON.stringify({ id: "cr_999" }), { status: 200 });
      if (u.includes("/ads")) return new Response(JSON.stringify({ id: "238500001" }), { status: 200 });
      return new Response(JSON.stringify({ status: "PAUSED", effective_status: "PAUSED" }), { status: 200 });
    }) as typeof fetch;

    const transport = createConfiguredAdTransport(
      { accessToken: "tok_secret_meta", adAccountId: "123456", pageId: "pg_1" },
      mockFetch,
    );
    const launched = await transport.launch({
      idempotencyKey: "k1",
      adId: "GF0001",
      trybeAdName: "TRYBE_CANVA_META_FLYERS_C1_20261213_GF0001",
      platform: "meta",
      adGroup: "adset_99",
      status: "PAUSED",
      dailySpendCapUsd: 25,
      creativeUrl: "https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOp",
    });
    expect(launched.externalAdId).toBe("238500001");
    expect(requests.find((r) => r.url.includes("/adcreatives"))?.body).toContain("1AbCdEfGhIjKlMnOp");
    expect(requests.every((r) => r.auth === "Bearer tok_secret_meta")).toBe(true);

    const verify = await transport.verifyPaused("238500001");
    expect(verify.verifiedPaused).toBe(true);
  });

  it("does not treat Upload Video as submissionId, reads body/claim_list/URL/quality_score headers", () => {
    const csv = [
      "Creator Handle,URL,body,claim_list,Platform,Ad Group,Daily Spend,quality_score",
      "creator_a,https://drive.google.com/open?id=1HeaderTestA123456,Crisp posters,fast shipping,meta,AG_1,40,95",
      "creator_b,https://drive.google.com/open?id=1HeaderTestB123456,Guaranteed miracle cure,100% free,meta,AG_1,40,80",
    ].join("\n");
    const parsed = parseGoogleFormExport(csv, "canva-print");
    expect(parsed.submissions).toHaveLength(2);
    expect(parsed.submissions[0]!.id).not.toContain("drive.google.com");
    expect(parsed.submissions[0]!.qualityScore).toBe(95);
    expect(parsed.submissions[1]!.transcript).toContain("miracle");
    expect(parsed.submissions[1]!.claims).toContain("100% free");
  });
});
