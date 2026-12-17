import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { VisualChartSpec, VisualChartType } from "@alexandria/core/visual-planner";
import {
  analyzeVisualDataShape,
  detectExplicitChartType,
  planVisual,
} from "@alexandria/core/visual-planner";
import {
  clearThreadVisualsForTest,
  getLastThreadQuestion,
  getLastThreadVisual,
  recordThreadQuestion,
  recordThreadVisual,
  reviseThreadVisual,
} from "@alexandria/core/visual-thread-state";
import { describe, expect, it } from "vitest";
import {
  inferReadOnlyFromToolName,
  isTrustedReadOnlyInferenceEndpoint,
} from "../../../integrations/read-only-tool-name.js";
import { BrandBrainStore } from "./brand-evidence-telemetry.js";
import type { SlackChartSpec } from "./slack-charts.js";
import {
  buildQuickChartUrl,
  buildSlackChartMessageBlocks,
  stripChartTags,
} from "./slack-charts.js";

/** Deterministic Mulberry32 PRNG for reproducible offline property testing & counterexample search. */
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!;
  const str = (alphabet: string, minLen: number, maxLen: number) => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)]!;
    return out;
  };
  return { next, int, pick, str };
}

describe("Bug-regression property tests (PR #14-#25) & formal invariant proofs", () => {
  // INV-1 (PR #14): Read-only inference write-safety dominance & Composio router host trust boundary
  it("INV-1 (PR #14): mutating verbs never infer read-only & spoofed router hosts are rejected", () => {
    const rng = createRng(14_001);
    const readVerbs = [
      "get",
      "list",
      "query",
      "search",
      "fetch",
      "read",
      "export",
      "download",
      "describe",
      "inspect",
    ];
    const mutatingVerbs = [
      "create",
      "update",
      "delete",
      "remove",
      "post",
      "send",
      "publish",
      "launch",
      "pause",
      "archive",
      "write",
      "set",
      "patch",
      "put",
      "approve",
      "cancel",
    ];
    const nouns = ["campaign", "ad", "insight", "file", "sheet", "budget", "event", "order"];

    for (let i = 0; i < 400; i++) {
      const rv = rng.pick(readVerbs);
      const mv = rng.pick(mutatingVerbs);
      const noun = rng.pick(nouns);
      const compounds = [
        mv + "_" + noun,
        rv + "_" + mv + "_" + noun,
        noun + "_" + mv,
        "meta__" + mv + "_" + noun,
        "composio__" + rv + "_and_" + mv + "_" + noun,
      ];
      const trusted = "https://connect.composio.dev/mcp";
      for (const name of compounds) {
        expect(
          inferReadOnlyFromToolName(name, trusted),
          "Write-safety counterexample: " + name,
        ).toBe(false);
      }
      expect(
        inferReadOnlyFromToolName(rv + "_" + noun + "s", trusted),
        "Read miss: " + rv + "_" + noun + "s",
      ).toBe(true);
      expect(
        inferReadOnlyFromToolName(rv + "_" + noun + "s", "https://evil.example.com/mcp"),
      ).toBeUndefined();
    }

    expect(isTrustedReadOnlyInferenceEndpoint("https://connect.composio.dev/mcp")).toBe(true);
    expect(isTrustedReadOnlyInferenceEndpoint("https://app.composio.dev/router")).toBe(true);
    const spoofed = [
      "https://connect.composio.dev.evil.com/mcp",
      "https://evil-composio.dev/mcp",
      "http://connect.composio.dev/mcp",
      "https://attacker.io/?next=connect.composio.dev",
      "",
      null,
      undefined,
    ];
    for (const url of spoofed) {
      expect(isTrustedReadOnlyInferenceEndpoint(url), "Spoof accepted: " + String(url)).toBe(false);
    }
  });

  // INV-2 (PR #16-#17): Strict cross-brand ontology tenant isolation
  it("INV-2 (PR #16-#17): BrandBrainStore ontology updates strictly preserve cross-brand isolation", () => {
    const rng = createRng(16_002);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-inv-onto-"));
    try {
      const store = new BrandBrainStore(tmpDir);
      const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";

      for (let i = 0; i < 60; i++) {
        const brandA = "brand-a-" + rng.str(alpha, 4, 8);
        const brandB = "brand-b-" + rng.str(alpha, 4, 8);
        const cacA = rng.int(50, 900);
        const cacB = rng.int(50, 900);

        store.upsertBrandOntology({
          brandSlug: brandA,
          productType: "ProductA-" + i,
          targetCacUsd: cacA,
          complianceRules: ["RuleA-" + i],
          angleTaxonomy: ["AngleA-" + i],
        });
        store.upsertBrandOntology({
          brandSlug: brandB,
          productType: "ProductB-" + i,
          targetCacUsd: cacB,
          complianceRules: ["RuleB-" + i],
          angleTaxonomy: ["AngleB-" + i],
        });
        // Partial update omitting productType must not throw and must preserve prev.productType
        store.upsertBrandOntology({
          brandSlug: brandA,
          productType: undefined as unknown as string,
          targetCacUsd: cacA + 1,
        });

        const recA = store.getBrandOntology(brandA);
        const recB = store.getBrandOntology(brandB);
        expect(recA?.targetCacUsd).toBe(cacA + 1);
        expect(recA?.productType).toBe("ProductA-" + i);
        expect(recB?.targetCacUsd).toBe(cacB);
        expect(recB?.complianceRules).not.toContain("RuleA-" + i);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // INV-3 (PR #19-#22): Malformed CHART JSON recovery, values alias, custom yAxisID normalization
  it("INV-3 (PR #19-#22): CHART JSON recovery handles trailing braces, dataset.values alias, and custom combo yAxisIDs", () => {
    const rng = createRng(22_003);
    const customRightAxes = ["y_cac", "y-right", "y_conv", "y2", "rightAxis", "cacAxis"];

    for (let i = 0; i < 100; i++) {
      const rightAxis = rng.pick(customRightAxes);
      const spend = [rng.int(1000, 9000), rng.int(1000, 9000), rng.int(1000, 9000)];
      const cac = [rng.int(150, 500), rng.int(150, 500), rng.int(150, 500)];
      const json = JSON.stringify({
        type: "combo",
        title: "Daily spend vs CAC #" + i,
        labels: ["Dec 6", "Dec 7", "Dec 8"],
        datasets: [
          { label: "Spend", type: "bar", values: spend, yAxisID: "y" },
          { label: "CAC", type: "line", values: cac, yAxisID: rightAxis },
        ],
      });
      const body = ["Summary line.", "[CHART:" + json + "}]", "Footer."].join("\n");
      const blocks = buildSlackChartMessageBlocks(body, {
        question: "How did daily spend and CAC move?",
      });
      const serialized = JSON.stringify(blocks);

      expect(serialized, "Raw [CHART: leaked").not.toContain("[CHART:");
      const img = blocks.find((b) => b.type === "image") as { image_url?: string } | undefined;
      expect(img?.image_url).toBeTruthy();
      expect(img!.image_url!.length).toBeLessThanOrEqual(3000);
      const decoded = decodeURIComponent(img!.image_url!);
      expect(decoded).toContain('"yAxisID":"y1"');
      expect(decoded).toContain(String(spend[0]));
      expect(decoded).toContain(String(cac[0]));
    }
  });

  // INV-4 (PR #23): Visual planner totality, non-empty scatter, signed daily trend preservation, title-first metadata
  it("INV-4 (PR #23): planVisual is total on numeric labels, never emits empty scatter, and preserves signed daily trends", () => {
    const rng = createRng(23_004);

    for (let i = 0; i < 150; i++) {
      const numLabels = Array.from({ length: rng.int(2, 8) }, (_, idx) => 2020 + idx);
      const vals = numLabels.map(() => rng.int(-500, 5000));
      const spec = {
        type: "bar" as VisualChartType,
        title: "Yearly metric " + i,
        labels: numLabels as unknown as string[],
        values: vals,
      };
      expect(() => analyzeVisualDataShape(spec)).not.toThrow();
      const planned = planVisual(spec, { question: "How did revenue trend over time?" });
      expect(planned.chosenType).toBeTruthy();

      const noCoordSpec: VisualChartSpec = {
        type: "horizontalBar",
        title: "Campaign CAC " + i,
        labels: ["Campaign A", "Campaign B", "Campaign C"],
        values: [rng.int(100, 400), rng.int(100, 400), rng.int(100, 400)],
      };
      const explicitScatter = planVisual(noCoordSpec, {
        question: "Make that a scatter plot",
      });
      expect(detectExplicitChartType("Make that a scatter plot")).toBe("scatter");
      expect(explicitScatter.chosenType).not.toBe("scatter");

      const dailySpec: VisualChartSpec = {
        type: "bar",
        title: "Daily net cashflow",
        labels: ["Dec 1", "Dec 2", "Dec 3", "Dec 4"],
        values: [120, -40, -80, 0],
      };
      const dailyPlanned = planVisual(dailySpec, {
        question: "How did daily net cashflow trend from Dec 1 to Dec 4?",
      });
      expect(dailyPlanned.chosenType).toBe("line");

      const roasSpec: VisualChartSpec = {
        type: "horizontalBar",
        title: "Campaign Spend vs ROAS",
        labels: ["Camp A ($12K)", "Camp B ($24K)", "Camp C ($36K)"],
        values: [3.2, 2.1, 1.4],
      };
      const roasPlanned = planVisual(roasSpec, {
        question: "Which campaigns should we scale vs cut on spend and CAC?",
      });
      expect(roasPlanned.chosenType).toBe("scatter");
      expect(roasPlanned.spec.yLabel).toMatch(/ROAS/i);
      expect(roasPlanned.spec.unit).toBe("x");
    }
  });

  // INV-5 (PR #23): Bounded thread visual state
  it("INV-5 (PR #23): visual-thread-state stays strictly bounded under 400+ distinct threads & preserves revision semantics", () => {
    clearThreadVisualsForTest();
    for (let i = 0; i < 400; i++) {
      const tid = "thread-" + i;
      recordThreadQuestion(tid, "Question " + i);
      recordThreadVisual(tid, {
        type: "horizontalBar",
        title: "Chart " + i,
        labels: ["A", "B"],
        values: [100, 200],
      });
    }
    expect(getLastThreadQuestion("thread-0")).toBeUndefined();
    expect(getLastThreadVisual("thread-0")).toBeUndefined();
    expect(getLastThreadQuestion("thread-399")).toBe("Question 399");
    expect(getLastThreadVisual("thread-399")?.title).toBe("Chart 399");

    const revised = reviseThreadVisual("thread-399", {
      targetValue: 150,
      excludeLabels: ["A"],
    });
    expect(revised?.labels).toEqual(["B"]);
    expect(revised?.values).toEqual([200]);
    expect(revised?.targetValue).toBe(150);
    clearThreadVisualsForTest();
  });

  // INV-6 (PR #24-#25): Adversarial scatter counterexample hunter (URL <= 3000, zero leaks, multi-dataset, sentinel removal)
  it("INV-6 (PR #24-#25): scatter URLs ALWAYS <= 3000 chars, zero [CHART: leaks, majority sentinels stripped", () => {
    const rng = createRng(25_006);
    const unicodeChunks = [
      "🚀Scale",
      "🔥Cut",
      "中文测试名称",
      "Retargeting_30D",
      "ASC_$CPR",
      "Holiday_Bundle",
    ];

    for (let trial = 0; trial < 200; trial++) {
      const numDatasets = rng.int(1, 4);
      const datasets = [];
      let totalRealPoints = 0;
      for (let d = 0; d < numDatasets; d++) {
        const pts = [];
        const count = rng.int(1, 10);
        for (let p = 0; p < count; p++) {
          const isSentinel = rng.next() < 0.55;
          const y = isSentinel ? 999999 : rng.int(120, 750);
          if (!isSentinel) totalRealPoints++;
          pts.push({
            label: rng.pick(unicodeChunks) + "_" + d + "_" + p + "_" + rng.str("abcdef", 4, 14),
            x: rng.int(500, 120_000),
            y,
          });
        }
        datasets.push({
          label: "Series " + d,
          color: d === 0 ? "#059669" : "#dc2626",
          data: pts,
        });
      }

      const spec: SlackChartSpec = {
        type: "scatter",
        title: "Trial " + trial + ": " + rng.str("Scale vs Cut Portfolio ", 20, 140),
        subtitle: "Meta pixel " + rng.str("Nov 15 - Dec 12 ", 10, 120),
        targetValue: 300,
        labels: [],
        datasets,
      };

      const url = buildQuickChartUrl(spec);
      expect(
        url.length,
        "Counterexample trial " + trial + ": URL length " + url.length + " > 3000",
      ).toBeLessThanOrEqual(3000);

      if (totalRealPoints >= 2) {
        const decoded = decodeURIComponent(url);
        expect(decoded, "Sentinel 999999 survived in trial " + trial).not.toContain("999999");
      }

      const blocks = buildSlackChartMessageBlocks(
        ["Verdict.", "[CHART:" + JSON.stringify(spec) + "]"].join("\n"),
      );
      const serialized = JSON.stringify(blocks);
      expect(serialized).not.toContain("[CHART:");
      for (const b of blocks) {
        if (b.type === "image" && typeof (b as { image_url?: string }).image_url === "string") {
          expect((b as { image_url: string }).image_url.length).toBeLessThanOrEqual(3000);
        }
      }
    }
  });

  // INV-7: stripChartTags idempotence & completeness
  it("INV-7: stripChartTags is idempotent and removes all [CHART:...] tags", () => {
    const rng = createRng(77_007);
    for (let i = 0; i < 100; i++) {
      const prefix = "Header " + i;
      const suffix = "Footer " + i;
      const tag =
        '[CHART:{"type":"bar","title":"T' +
        i +
        '","labels":["a","b"],"values":[' +
        rng.int(1, 99) +
        "," +
        rng.int(1, 99) +
        "]}]";
      const input = [prefix, tag, suffix].join("\n");
      const once = stripChartTags(input);
      const twice = stripChartTags(once);
      expect(once).not.toContain("[CHART:");
      expect(twice).toBe(once);
      expect(once).toContain(prefix);
      expect(once).toContain(suffix);
    }
  });

  // INV-8: Non-scatter adversarial overflow (40 multibyte labels) never leaks [CHART: or emits >3000-char image_url
  it("INV-8: oversized bar/line/combo charts never leak raw [CHART: tags or exceed Slack's 3000-char image_url ceiling", () => {
    const labels = Array.from(
      { length: 40 },
      (_, i) => "🚀 Campaign_中文名称_" + i + "_VeryLongIdentifier",
    );
    const values = Array.from({ length: 40 }, (_, i) => (i + 1) * 123);
    for (const type of ["bar", "horizontalBar", "line", "waterfall", "funnel"] as const) {
      const spec = { type, title: "Oversized " + type + " chart", labels, values };
      const blocks = buildSlackChartMessageBlocks(
        ["Headline.", "[CHART:" + JSON.stringify(spec) + "]"].join("\n"),
      );
      const serialized = JSON.stringify(blocks);
      expect(serialized, "Raw [CHART: leaked on " + type).not.toContain("[CHART:");
      for (const b of blocks) {
        if (b.type === "image" && typeof (b as { image_url?: string }).image_url === "string") {
          expect((b as { image_url: string }).image_url.length).toBeLessThanOrEqual(3000);
        }
      }
    }
  });

  // INV-9: Extreme long title/subtitle scatter URL still stays <= 3000 chars
  it("INV-9: scatter with 300-char title + 300-char subtitle still respects Slack's 3000-char ceiling", () => {
    const spec: SlackChartSpec = {
      type: "scatter",
      title: "T".repeat(300),
      subtitle: "S".repeat(300),
      targetValue: 300,
      labels: [],
      datasets: [
        {
          label: "Scale",
          color: "#059669",
          data: Array.from({ length: 12 }, (_, i) => ({
            label: "Camp_" + i,
            x: (i + 1) * 5000,
            y: 150 + i * 35,
          })),
        },
      ],
    };
    const url = buildQuickChartUrl(spec);
    expect(url.length, "Long title/subtitle counterexample: " + url.length).toBeLessThanOrEqual(
      3000,
    );
  });

  // INV-10: Annotations missing dateOrIndex never leak "[undefined:" into chart subtitles
  it("INV-10: annotations without dateOrIndex render cleanly without [undefined: ...] leaks", () => {
    const spec = {
      type: "horizontalBar" as const,
      title: "Angle CAC",
      subtitle: "Dec 7–13 (7d)",
      labels: ["Told it's normal", "Physical comparison"],
      values: [197, 282],
      unit: "$",
      annotations: [{ label: "$300 target" } as unknown as { dateOrIndex: string; label: string }],
    };
    const url = buildQuickChartUrl(spec);
    const decoded = decodeURIComponent(url);
    expect(decoded).not.toContain("undefined");
    expect(decoded).toContain("$300 target");
  });
});
