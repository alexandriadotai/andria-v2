import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { TrybeAdSubmission } from "./batch-ad-engine.js";
import {
  allocateAdGroups,
  applyHumanAdOverride,
  getOverriddenAdIdsForWorkspace,
  launchAdBatchPaused,
  TRYBE_AD_NAME_RE,
} from "./batch-ad-engine.js";
import { BrandBrainStore, buildPostHogCapturePayload } from "./brand-evidence-telemetry.js";
import { assertNoSecretsInFiles } from "./brand-repo-provisioner.js";
import { getActionGateForWorkspace } from "./creator-action-gate.js";
import { gradeDecisionOutcomes } from "./outcome-hill-climber.js";
import {
  buildQuickChartUrl,
  buildSlackChartMessageBlocks,
  computePacingSummary,
} from "./slack-charts.js";

// Deterministic seeded PRNG so property tests are 100% reproducible offline
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("P6 Property Tests (Every Fixed Bug) & Formal State-Machine Invariants", () => {
  it("Regression Property #1 (Escaped Pipes & Slack Table Limits): arbitrary escaped pipes never break column alignment", () => {
    const rng = mulberry32(101);
    for (let trial = 0; trial < 100; trial++) {
      const val = `Hook ${trial} | Variant ${Math.floor(rng() * 999)}`;
      const md = [
        "| Angle | Spend | CAC |",
        "| :--- | ---: | ---: |",
        `| ${val} | $1,200 | $240 |`,
      ].join("\n");
      const blocks = buildSlackChartMessageBlocks(md);
      const tbl = blocks.find((b) => b.type === "table") as { rows?: unknown[][] } | undefined;
      expect(tbl).toBeDefined();
      expect(tbl!.rows![0]).toHaveLength(3);
      expect(tbl!.rows![1]).toHaveLength(3);
    }
  });

  it("Regression Property #2 (QuickChart URL <=3000 chars + stretch label preserved): holds across 100 random pacing specs", () => {
    const rng = mulberry32(202);
    for (let trial = 0; trial < 100; trial++) {
      const n = 2 + Math.floor(rng() * 10);
      const labels = Array.from({ length: n }, (_, i) => `Week ${i + 1} Campaign Cohort`);
      const values = Array.from({ length: n }, () => Math.round(rng() * 50000));
      const url = buildQuickChartUrl({
        type: "bar",
        title: "Pacing " + trial,
        subtitle: "Spend vs Plan",
        labels,
        values,
        targetValue: 25000,
        targetLabel: "Committed Plan",
        stretchGoalValue: 40000,
        stretchGoalLabel: "October target",
        partialDayIndex: n - 1,
      });
      expect(url.length).toBeLessThanOrEqual(3000);
      expect(decodeURIComponent(url).toLowerCase()).toContain("stretch");
    }
  });

  it("Regression Property #3 (Brand-Scoped Case-Insensitive Overrides + Zero Accidental Payout Caps): 50 random brands/reasons", () => {
    process.env.ANDRIA_BRAND_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p6-ovr-"));
    const ws = "ws_p6_ovr_" + Date.now();
    const gate = getActionGateForWorkspace(ws);
    for (let i = 0; i < 50; i++) {
      const brand = `brand-${i % 5}`;
      const otherBrand = `brand-${(i + 1) % 5}`;
      const adId = `ad${String(i).padStart(4, "0")}`;
      applyHumanAdOverride({
        workspaceId: ws,
        brandSlug: brand,
        adId,
        reason: `Max ${i + 1} claims per ad — never mention miracle cure ${i}`,
      });
      expect(getOverriddenAdIdsForWorkspace(ws, brand)).toContain(adId.toUpperCase());
      expect(getOverriddenAdIdsForWorkspace(ws, otherBrand)).not.toContain(adId.toUpperCase());
    }
    // Invariant: NO ad override may EVER create a max_flat_fee payout cap
    expect(gate.listEvalRules().some((r) => r.kind === "max_flat_fee")).toBe(false);
  });

  it("Regression Property #4 (Idempotent Batch Billing & Secret Scrubber): duplicate keys never double-count; PostHog/GitHub/Slack keys always rejected", () => {
    process.env.ANDRIA_BRAND_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p6-bill-"));
    const store = new BrandBrainStore("ws_p6_bill");
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: "idem_" + (i % 25), // 4x duplicate replay!
      brandSlug: "superpower",
      kind: "analytics_query" as const,
      model: "deterministic",
      routingTier: "deterministic" as const,
      inputTokens: 100,
      outputTokens: 50,
      computeCostUsd: 0.01,
      adsReviewed: 1,
      adsLaunched: 0,
      completed: true,
      humanRework: false,
      durationMs: 5,
    }));
    store.recordUsageBatch(items);
    const summary = store.summarizeUsage("superpower");
    expect(summary.totalRuns).toBe(25);
    expect(summary.totalComputeCostUsd).toBeCloseTo(0.25, 4);

    // PostHog group tag invariant
    const payload = buildPostHogCapturePayload(
      { ...items[0]!, timestamp: new Date().toISOString(), workspaceId: "ws_p6_bill" },
      "phc_test_key_placeholder",
    );
    expect((payload.properties as Record<string, unknown>).$groups).toEqual({
      brand: "superpower",
    });

    // Secret scrubber invariant
    for (const secret of [
      "phc_1234567890abcdefghijklmnop",
      "phx_1234567890abcdefghijklmnop",
      "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      "xoxb-1234567890-abcdefghijkl",
    ]) {
      expect(() => assertNoSecretsInFiles([{ path: "README.md", content: secret }])).toThrow();
    }
  });

  it("Formal Invariant #1 (Autonomy Ladder Monotonicity): across 200 random event sequences, an override ALWAYS forces stage === day1_approve", () => {
    const rng = mulberry32(303);
    const ws = "ws_p6_mono_" + Date.now();
    const gate = getActionGateForWorkspace(ws);
    for (let step = 0; step < 200; step++) {
      const op = rng();
      if (op < 0.65) {
        gate.recordAutonomyOutcome("draft_compliance", "agreed", "op");
      } else if (op < 0.85) {
        gate.promoteAutonomyClass("draft_compliance", "op");
      } else {
        const rec = gate.recordAutonomyOutcome("draft_compliance", "overridden", "op");
        expect(rec.stage).toBe("day1_approve");
      }
    }
  });

  it("Formal Invariant #2 (Ad-Group Crowding & Spend Floor): across 100 random batches/budgets, overcrowdedGroups === 0 and all launched ads meet spend floor & Trybe schema", () => {
    const rng = mulberry32(404);
    for (let trial = 0; trial < 100; trial++) {
      const budget = 50 + Math.floor(rng() * 500);
      const floor = 10 + Math.floor(rng() * 40);
      const maxAds = 2 + Math.floor(rng() * 12);
      const count = 10 + Math.floor(rng() * 80);
      const ads: TrybeAdSubmission[] = Array.from({ length: count }, (_, i) => ({
        id: `AD${i}`,
        brandSlug: "canva-print",
        creatorHandle: `creator_${i}`,
        angle: `Angle_${i % 6}`,
        transcript: "ok",
        offerText: "PRINT20",
        claims: [],
        targetPlatform: i % 2 === 0 ? "meta" : "tiktok",
        targetAdGroup: `AG_${i % 3}`,
        estimatedDailySpendUsd: floor,
        qualityScore: Math.floor(rng() * 100),
      }));
      const alloc = allocateAdGroups(ads, {
        maxAdsPerAdGroup: maxAds,
        minDailySpendFloorUsd: floor,
        adGroupDailyBudgetUsd: budget,
      });
      expect(alloc.overcrowdedGroups).toBe(0);
      for (const s of alloc.selected) {
        expect(s.allocatedDailySpendUsd).toBeGreaterThanOrEqual(floor);
        expect(TRYBE_AD_NAME_RE.test(s.trybeAdName)).toBe(true);
      }
    }
  });

  it("Formal Invariant #3 (Executor Hard-Cap & PAUSED-Only): across 150 random launch payloads, transport NEVER receives ACTIVE, over-cap, zero-cap, or duplicate keys", async () => {
    const rng = mulberry32(505);
    const maxCap = 200;
    const seen = new Set<string>();
    const transportedKeys = new Set<string>();
    const payloads = Array.from({ length: 150 }, (_, i) => ({
      idempotencyKey: "k_" + (i % 60),
      adId: "AD" + i,
      trybeAdName: `TRYBE_CANVA_META_FLYERS_C${i}_20261213_AD${i}`,
      platform: "meta" as const,
      adGroup: "AG1",
      status: (rng() < 0.3 ? "ACTIVE" : "PAUSED") as "PAUSED" | "ACTIVE",
      dailySpendCapUsd: rng() < 0.2 ? 0 : rng() < 0.5 ? 350 : 75,
    }));

    await launchAdBatchPaused(
      payloads,
      { maxDailySpendCapUsd: maxCap },
      async (p) => {
        expect(p.status).toBe("PAUSED");
        expect(p.dailySpendCapUsd).toBeGreaterThan(0);
        expect(p.dailySpendCapUsd).toBeLessThanOrEqual(maxCap);
        expect(transportedKeys.has(p.idempotencyKey)).toBe(false);
        transportedKeys.add(p.idempotencyKey);
        return { externalAdId: "ext_" + p.adId, status: "PAUSED" };
      },
      seen,
    );
  });

  it("Formal Invariant #4 (Pacing Honesty & Hill-Climb Denominator): partial data ALWAYS yields undetermined; unobserved NEVER inflates accuracy", () => {
    const rng = mulberry32(606);
    for (let i = 0; i < 100; i++) {
      const spend = Math.round(rng() * 100000);
      const missingPlan = computePacingSummary({ spendActualUsd: spend });
      expect(missingPlan.overallPaceStatus).toBe("undetermined");
      const missingAcct = computePacingSummary({
        spendActualUsd: spend,
        spendPlanUsd: 50000,
        missingAccounts: ["tiktok"],
      });
      expect(missingAcct.overallPaceStatus).toBe("undetermined");
    }

    const hc = gradeDecisionOutcomes(
      "superpower",
      [
        { decisionId: "u1", entityKey: "Pending", priorCall: "Hold" },
        { decisionId: "o1", entityKey: "Override", priorCall: "Approve", humanOverridden: true },
      ],
      20, // 20 total workspace runs -> 1/20 = 5% rework, NOT 100%!
    );
    expect(hc.reworkRatePct).toBe(5);
    expect(hc.observedDecisions).toBe(1);
    expect(hc.accuracyPct).toBe(0);
  });
});
