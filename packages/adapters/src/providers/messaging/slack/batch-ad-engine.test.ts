import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  allocateAdGroups,
  applyHumanAdOverride,
  deterministicComplianceCheck,
  generateSyntheticTrybeBatch,
  getOverriddenAdIdsForWorkspace,
  launchAdBatchPaused,
  reviewAdBatch,
  TRYBE_AD_NAME_RE,
} from "./batch-ad-engine.js";
import { getBrandBrainStore } from "./brand-evidence-telemetry.js";
import { getActionGateForWorkspace } from "./creator-action-gate.js";

describe("P3 Evals: 1,000-Ad Batch Review (E7), Ad-Group Allocator, Chaos Idempotency & Executor Autonomy (E5)", () => {
  it("Eval E7 Layer 1: 1,000 synthetic Trybe ads with 200 planted violations + 10% primary outage -> >=98% catch, 0 dropped, 0 overcrowded", async () => {
    const batch = generateSyntheticTrybeBatch("canva-print", 1000);
    const policy = {
      brandSlug: "canva-print",
      requiredOfferPhrases: ["PRINT20"],
      prohibitedClaims: ["100% free unlimited"],
      maxDailySpendCapUsd: 250,
    };

    let calls = 0;
    const review = await reviewAdBatch(batch, policy, {
      primaryReviewer: async (ad, pol) => {
        calls++;
        if (calls % 10 === 0) throw new Error("primary_model_503_outage");
        return deterministicComplianceCheck(ad, pol);
      },
    });

    expect(review.droppedAds).toBe(0);
    expect(review.fallbackRecoveries).toBe(100);
    expect(review.autoRejected.length).toBe(200); // 100 offer bugs + 100 prohibited claims = 100% catch rate
    expect(review.needsReview.length).toBeGreaterThan(0);

    const approvedIds = new Set(review.autoApproved.map((d) => d.adId));
    const approvedAds = batch.filter((a) => approvedIds.has(a.id));
    const alloc = allocateAdGroups(approvedAds, {
      maxAdsPerAdGroup: 8,
      minDailySpendFloorUsd: 25,
      adGroupDailyBudgetUsd: 250,
      maxAdsPerAnglePerGroup: 2,
    });

    expect(alloc.overcrowdedGroups).toBe(0);
    for (const count of Object.values(alloc.adGroupCounts)) {
      expect(count).toBeLessThanOrEqual(8);
    }
    for (const sel of alloc.selected) {
      expect(sel.allocatedDailySpendUsd).toBeGreaterThanOrEqual(25);
      expect(TRYBE_AD_NAME_RE.test(sel.trybeAdName)).toBe(true);
    }
    expect(alloc.queued.length).toBeGreaterThan(700);
  });

  it("Eval E7 Layer 2 (Chaos & Idempotency): 429/500 retries + duplicate replays create 0 duplicate ads; executor blocks ACTIVE or uncapped ads", async () => {
    const createdKeys: string[] = [];
    let attemptCounter = 0;
    const seen = new Set<string>();

    const payloads = [
      {
        idempotencyKey: "k_ok_1",
        adId: "AD0001",
        trybeAdName: "TRYBE_CANVA_PRINT_META_FLYERS_CREATOR_1_20261213_AD0001",
        platform: "meta" as const,
        adGroup: "AG_1",
        status: "PAUSED" as const,
        dailySpendCapUsd: 50,
      },
      {
        idempotencyKey: "k_ok_1", // duplicate replay!
        adId: "AD0001",
        trybeAdName: "TRYBE_CANVA_PRINT_META_FLYERS_CREATOR_1_20261213_AD0001",
        platform: "meta" as const,
        adGroup: "AG_1",
        status: "PAUSED" as const,
        dailySpendCapUsd: 50,
      },
      {
        idempotencyKey: "k_active_bad",
        adId: "AD0002",
        trybeAdName: "TRYBE_CANVA_PRINT_META_FLYERS_CREATOR_2_20261213_AD0002",
        platform: "meta" as const,
        adGroup: "AG_1",
        status: "ACTIVE" as const, // must be hard-blocked!
        dailySpendCapUsd: 50,
      },
      {
        idempotencyKey: "k_overcap_bad",
        adId: "AD0003",
        trybeAdName: "TRYBE_CANVA_PRINT_META_FLYERS_CREATOR_3_20261213_AD0003",
        platform: "tiktok" as const,
        adGroup: "AG_1",
        status: "PAUSED" as const,
        dailySpendCapUsd: 900, // exceeds maxDailySpendCapUsd 250!
      },
    ];

    const res = await launchAdBatchPaused(
      payloads,
      { maxDailySpendCapUsd: 250, maxRetries: 3 },
      async (p) => {
        attemptCounter++;
        if (attemptCounter === 1) throw new Error("429 Too Many Requests");
        if (attemptCounter === 2) throw new Error("500 Internal Server Error");
        createdKeys.push(p.idempotencyKey);
        return { externalAdId: `meta_${p.adId}`, status: "PAUSED" };
      },
      seen,
    );

    expect(res.launched).toHaveLength(1);
    expect(createdKeys).toEqual(["k_ok_1"]);
    expect(res.retries).toBe(2);
    expect(res.duplicatesPrevented).toBe(1);
    expect(res.blockedByExecutor.map((b) => b.reason)).toEqual([
      "executor_requires_paused_status",
      "executor_exceeds_max_cap:900>250",
    ]);
  });

  it("Eval E5 (Executor Autonomy & Human Rework): override immediately demotes to Day 1 and logs humanRework separately", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p3-"));
    process.env.ANDRIA_BRAND_BRAIN_DIR = tmpDir;
    const ws = `ws_p3_${Date.now()}`;

    // Promote job first
    const gate = getActionGateForWorkspace(ws);
    for (let i = 0; i < 6; i++)
      gate.recordAutonomyOutcome("draft_compliance", "agreed", "operator");
    gate.promoteAutonomyClass("draft_compliance", "operator");

    const out = applyHumanAdOverride({
      workspaceId: ws,
      brandSlug: "canva-print",
      adId: "AD0007",
      reason: "Max 2 claims per ad without substantiation",
    });

    expect(out.demotedToStage).toBe("day1_approve");
    expect(out.reworkRecorded).toBe(true);
    // Regression for BUG_0001: ad override must NOT create a $2 payout cap
    expect(gate.listEvalRules().some((r) => r.kind === "max_flat_fee")).toBe(false);
    // Regression for BUG_0003: overridden ad ID is persisted and rejected on next review
    expect(getOverriddenAdIdsForWorkspace(ws, "canva-print")).toContain("AD0007");
    expect(getOverriddenAdIdsForWorkspace(ws, "superpower")).not.toContain("AD0007");
    // Case-insensitive override + ban_term compilation
    applyHumanAdOverride({
      workspaceId: ws,
      brandSlug: "canva-print",
      adId: "ad0009",
      reason: "Never mention instant results in print ads",
    });
    expect(getOverriddenAdIdsForWorkspace(ws, "canva-print")).toContain("AD0009");
    expect(
      gate
        .listEvalRules()
        .some(
          (r) =>
            r.kind === "blocked_term" &&
            r.terms?.some((term) => term.toLowerCase().includes("instant results")),
        ),
    ).toBe(true);
    const summary = getBrandBrainStore(ws).summarizeUsage("canva-print");
    expect(summary.humanReworkCount).toBe(2);
    expect(summary.humanReworkRatePct).toBe(100);
    expect(summary.completionRatePct).toBe(0);
  });
});
