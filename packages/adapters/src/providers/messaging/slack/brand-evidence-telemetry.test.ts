import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BrandBrainStore,
  buildPostHogCapturePayload,
  formatBrandBrainContextForWorkspace,
  formatBrandOntologySlackMarkdown,
  formatBrandUsageSlackMarkdown,
  formatReconciliationSlackMarkdown,
} from "./brand-evidence-telemetry.js";
import { assertNoSecretsInFiles, buildBrandRepoTemplateFiles } from "./brand-repo-provisioner.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

describe("P1: Living Brand Brain, Evidence Reconciliation (E4/E6) & Per-Brand Metering", () => {
  it("generates Living Brand Brain template with evidence, events, decisions, E6 eval, and billing policies without secrets", () => {
    const files = buildBrandRepoTemplateFiles("superpower", "Superpower");
    const paths = files.map((f) => f.path);
    expect(paths).toContain("ontology/evidence.jsonl");
    expect(paths).toContain("ontology/events.jsonl");
    expect(paths).toContain("decisions/index.jsonl");
    expect(paths).toContain("evals/E6-causal-confound.json");
    expect(paths).toContain("policies/billing.json");
    expect(() =>
      assertNoSecretsInFiles([{ path: "bad.txt", content: "key=phc_1234567890abcdefghijklmno" }]),
    ).toThrow(/Secret pattern detected/);
  });

  it("Eval E4: catches Meta false winner when Supabase refund spike connects and preserves all metric definitions + Notion confound", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p1-"));
    process.env.ANDRIA_BRAND_BRAIN_DIR = tmpDir;
    const store = new BrandBrainStore("ws_eval_e4");

    store.recordEvidence({
      brandSlug: "superpower",
      source: "meta_zernio",
      sourceAccount: "act_1722306531654884",
      recordId: "ad_angle_a",
      entityKey: "Angle A",
      metric: "attributed_trials",
      value: 142,
      unit: "count",
      effectiveAt: "2026-10-05",
      metricDefinitionVersion: "meta_7d_click_v1",
      coverage: "complete",
    });
    store.recordEvidence({
      brandSlug: "superpower",
      source: "notion",
      sourceAccount: "notion_growth",
      recordId: "brief_angle_a",
      entityKey: "Angle A",
      metric: "brief_changes",
      value: 2,
      unit: "count",
      effectiveAt: "2026-10-01",
      metricDefinitionVersion: "brief_v1",
      coverage: "complete",
      notes: "Changed both hook and price offer together",
    });
    store.recordEvidence({
      brandSlug: "superpower",
      source: "posthog",
      sourceAccount: "ph_195693",
      recordId: "cohort_angle_a",
      entityKey: "Angle A",
      metric: "verified_trials",
      value: 118,
      unit: "count",
      effectiveAt: "2026-10-12",
      metricDefinitionVersion: "posthog_unique_v1",
      coverage: "complete",
    });
    store.recordEvidence({
      brandSlug: "superpower",
      source: "supabase",
      sourceAccount: "sb_orders",
      recordId: "refunds_angle_a",
      entityKey: "Angle A",
      metric: "refund_rate_pct",
      value: 24.5,
      unit: "pct",
      effectiveAt: "2026-10-28",
      metricDefinitionVersion: "net_refund_30d_v1",
      coverage: "complete",
    });

    const diffs = store.reconcileEvidence("superpower");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.newCall).toContain("false winner");
    expect(diffs[0]?.preservedMetrics).toHaveLength(4);
    expect(diffs[0]?.openConfounds[0]).toContain("Hook and price/offer changed together");

    const md = formatReconciliationSlackMarkdown("superpower", diffs);
    const blocks = buildSlackChartMessageBlocks(md) as Array<{ type: string }>;
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });

  it("Eval E6 foundation: indexes Sep–Oct price change and surfaces confound before crediting creative", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p1-e6-"));
    process.env.ANDRIA_BRAND_BRAIN_DIR = tmpDir;
    const store = new BrandBrainStore("ws_eval_e6");

    store.recordBusinessEvent({
      brandSlug: "superpower",
      eventType: "price_change",
      effectiveAt: "2026-09-18",
      title: "Membership price drop",
      summary: "Dropped annual membership price from $499 to $199, driving Sep-Oct volume surge",
      source: "notion",
      sourceRef: "pricing-changelog-2026-09",
    });
    store.recordEvidence({
      brandSlug: "superpower",
      source: "meta_zernio",
      sourceAccount: "act_1722306531654884",
      recordId: "oct_vol",
      entityKey: "Sep-Oct Volume",
      metric: "attributed_subs",
      value: 1850,
      unit: "count",
      effectiveAt: "2026-10-15",
      metricDefinitionVersion: "meta_7d_click_v1",
      coverage: "complete",
    });

    const sepOctEvents = store.getBusinessEvents("superpower", "2026-09-01", "2026-10-31");
    expect(sepOctEvents).toHaveLength(1);
    expect(sepOctEvents[0]?.eventType).toBe("price_change");

    const diffs = store.reconcileEvidence("superpower");
    expect(diffs[0]?.newCall).toContain("structural confound present");
    expect(diffs[0]?.whyChanged).toContain("Membership price drop");
  });

  it("meters per-brand usage, rework, cost per ad/decision, and builds multi-brand PostHog group payloads", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-p1-use-"));
    process.env.ANDRIA_BRAND_BRAIN_DIR = tmpDir;
    const store = new BrandBrainStore("ws_billing");

    const ev1 = store.recordUsage({
      brandSlug: "canva-print",
      kind: "batch_ad_review",
      model: "claude-haiku-4.5",
      routingTier: "fast",
      inputTokens: 45_000,
      outputTokens: 6_000,
      computeCostUsd: 0.12,
      adsReviewed: 100,
      adsLaunched: 0,
      completed: true,
      humanRework: false,
      durationMs: 3200,
    });
    store.recordUsage({
      brandSlug: "canva-print",
      kind: "ad_launch",
      model: "claude-sonnet-4.6",
      routingTier: "frontier",
      inputTokens: 12_000,
      outputTokens: 2_000,
      computeCostUsd: 0.08,
      adsReviewed: 0,
      adsLaunched: 20,
      completed: true,
      humanRework: true,
      durationMs: 2100,
    });
    // Separate brand stays isolated
    store.recordUsage({
      brandSlug: "superpower",
      kind: "analytics_query",
      model: "claude-sonnet-4.6",
      routingTier: "frontier",
      inputTokens: 10_000,
      outputTokens: 1_500,
      computeCostUsd: 0.06,
      adsReviewed: 0,
      adsLaunched: 0,
      completed: true,
      humanRework: false,
      durationMs: 1800,
    });

    const summary = store.summarizeUsage("canva-print");
    expect(summary.totalRuns).toBe(2);
    expect(summary.decisionsCompleted).toBe(2);
    expect(summary.humanReworkCount).toBe(1);
    expect(summary.humanReworkRatePct).toBe(50);
    expect(summary.adsReviewed).toBe(100);
    expect(summary.adsLaunched).toBe(20);
    expect(summary.totalComputeCostUsd).toBe(0.2);

    const payload = buildPostHogCapturePayload(ev1, "phc_test_key") as {
      event: string;
      properties: { $groups: { brand: string }; $ai_total_cost_usd: number };
    };
    expect(payload.event).toBe("$ai_generation");
    expect(payload.properties.$groups.brand).toBe("canva-print");
    expect(payload.properties.$ai_total_cost_usd).toBe(0.12);

    const md = formatBrandUsageSlackMarkdown(summary);
    const blocks = buildSlackChartMessageBlocks(md) as Array<{ type: string }>;
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });

  it("persists per-brand ontology with strict brand isolation and formats workspace prompt context", () => {
    const store = new BrandBrainStore("ws_ontology_iso");
    const rx = store.upsertBrandOntology({
      brandSlug: "northstar-rx",
      productType: "Clinician-prescribed Rx telehealth membership",
      primaryMetric: "7d-click custom conversion CAC",
      targetCacUsd: 300,
      angleTaxonomy: ["clinical-comparison", "symptom-relief"],
      attributionRule: "PostHog net new members primary; Meta pixel separate",
      complianceRules: [
        "Never describe Rx GLP-1s as a supplement",
        "No first-person publisher copy",
      ],
    });
    expect(rx.brandSlug).toBe("northstar-rx");
    expect(store.getBrandOntology("brightpress-print")).toBeUndefined();

    const reloaded = new BrandBrainStore("ws_ontology_iso");
    expect(reloaded.getBrandOntology("northstar-rx")?.productType).toBe(
      "Clinician-prescribed Rx telehealth membership",
    );

    expect(formatBrandBrainContextForWorkspace("ws_without_ontology")).toBeNull();
    const ctx = formatBrandBrainContextForWorkspace("ws_ontology_iso");
    expect(ctx).toContain("BRAND ONTOLOGY & GROUND TRUTH");
    expect(ctx).toContain("[northstar-rx]");
    expect(ctx).toContain("Never describe Rx GLP-1s as a supplement");
    expect(ctx).not.toContain("brightpress-print");

    const cleared = store.upsertBrandOntology({
      brandSlug: "northstar-rx",
      productType: "",
      angleTaxonomy: [],
      complianceRules: [],
    });
    expect(cleared.angleTaxonomy).toEqual([]);
    expect(cleared.complianceRules).toEqual([]);
    expect(cleared.productType).toBe("Clinician-prescribed Rx telehealth membership");

    const md = formatBrandOntologySlackMarkdown(rx);
    const blocks = buildSlackChartMessageBlocks(md) as Array<{ type: string }>;
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });
});
