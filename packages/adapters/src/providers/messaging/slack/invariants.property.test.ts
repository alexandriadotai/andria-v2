import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inferReadOnlyFromToolName } from "../../../integrations/read-only-tool-name.js";
import {
  assertNoSecretsInFiles,
  buildBrandRepoTemplateFiles,
  provisionBrandRepo,
  sanitizeBrandSlug,
} from "./brand-repo-provisioner.js";
import {
  AUTONOMY_CLASS_DEFAULTS,
  buildAutonomyScoreboardCard,
  compileSlackCorrectionToEval,
  DurableActionGateStore,
  evaluateCreatorQuote,
  evaluateDraftEvals,
  evaluatePayoutEvals,
  prepareMetaShipperLaunch,
  sanitizeWorkspaceId,
  TenantActionGateRegistry,
} from "./creator-action-gate.js";

/** Deterministic Mulberry32 PRNG for reproducible offline property testing. */
function createRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const double = (min: number, max: number) => min + next() * (max - min);
  const pick = <T>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!;
  const str = (alphabet: string, minLen: number, maxLen: number) => {
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)]!;
    return out;
  };
  return { next, int, double, pick, str };
}

function tmpStore(prefix: string): DurableActionGateStore {
  return new DurableActionGateStore(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), "gate.json"),
  );
}

describe("Andria v2 Formal Invariants (seeded property tests)", () => {
  it("Invariant 1 (Tenant Isolation): operations in Workspace A never leak into Workspace B and path traversal is neutralized", () => {
    const rng = createRng(101);
    const chaosAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_./\\ ..";
    for (let i = 0; i < 60; i++) {
      const rawA = rng.str(chaosAlphabet, 2, 24);
      const rawB = rng.str(chaosAlphabet, 2, 24);
      if (sanitizeWorkspaceId(rawA) === sanitizeWorkspaceId(rawB)) continue;
      const capUsd = rng.int(100, 50_000);
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-iso-"));
      const registry = new TenantActionGateRegistry(baseDir);
      const storeA = registry.forWorkspace(rawA);
      const storeB = registry.forWorkspace(rawB);
      compileSlackCorrectionToEval("never pay over $" + capUsd + " flat", "tester", storeA);
      storeA.freezeLane("tester");
      expect(storeB.listEvalRules()).toHaveLength(0);
      expect(storeB.isFrozen()).toBe(false);
      expect(evaluatePayoutEvals(capUsd + 1000, storeB).allowed).toBe(true);
    }
  });

  it("Invariant 2 (Frozen Lane = Zero Writes): MetaShipper always blocks while lane is frozen", () => {
    const rng = createRng(202);
    const handleChars = "abcdefghijklmnopqrstuvwxyz0123456789._";
    const textChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_!?.";
    for (let i = 0; i < 60; i++) {
      const store = tmpStore("andria-freeze-");
      store.freezeLane("operator");
      const res = prepareMetaShipperLaunch(
        {
          handle: rng.str(handleChars, 2, 16),
          theme: rng.str(textChars, 1, 32),
          hook: rng.str(textChars, 1, 48),
          actor: "operator",
        },
        store,
      );
      expect(res.ok).toBe(false);
    }
  });

  it("Invariant 3 (Eval Monotonicity): adding a payout cap never weakens an existing gate", () => {
    const rng = createRng(303);
    for (let i = 0; i < 100; i++) {
      const cap1 = rng.int(500, 20_000);
      const cap2 = rng.int(500, 20_000);
      const amount = rng.int(100, 25_000);
      const store = tmpStore("andria-mono-");
      compileSlackCorrectionToEval("never pay over $" + cap1 + " flat", "op", store);
      const before = evaluatePayoutEvals(amount, store).allowed;
      compileSlackCorrectionToEval("never pay over $" + cap2 + " flat", "op", store);
      const after = evaluatePayoutEvals(amount, store).allowed;
      if (!before) expect(after).toBe(false);
    }
  });

  it("Invariant 4 (Regex Safety): arbitrary metacharacter terms never crash evaluateDraftEvals", () => {
    const rng = createRng(404);
    const regexChars = "abcXYZ012.*+?^$()|[]\\{}/@# ";
    for (let i = 0; i < 100; i++) {
      const term = rng.str(regexChars, 1, 20);
      const draft = rng.str(regexChars, 0, 80);
      const store = tmpStore("andria-regex-");
      store.addEvalRule({
        kind: "blocked_term",
        gate: "Draft Compliance",
        sourceText: "never mention " + term,
        createdBy: "op",
        createdAt: new Date().toISOString(),
        terms: [term],
      });
      expect(() => evaluateDraftEvals(draft, store)).not.toThrow();
    }
  });

  it("Invariant 5 (Quote Counter CAC Ceiling): accept never exceeds target CAC and maxFlatFeeUsd never rounds up", () => {
    const rng = createRng(505);
    for (let i = 0; i < 150; i++) {
      const feeUsd = rng.int(1, 500_000);
      const expectedViews = i % 15 === 0 ? 0 : rng.int(1, 5_000_000);
      const ctr = rng.double(0.001, 0.2);
      const cvr = rng.double(0.001, 0.2);
      const targetCacUsd = rng.int(25, 2000);
      const store = tmpStore("andria-quote-prop-");
      const res = evaluateCreatorQuote(
        { handle: "@creator", feeUsd, expectedViews, ctr, cvr, targetCacUsd },
        store,
      );
      const exactConversions = expectedViews * ctr * cvr;
      expect(res.maxFlatFeeUsd).toBeLessThanOrEqual(exactConversions * targetCacUsd + 1e-9);
      if (expectedViews === 0) {
        expect(res.verdict).toBe("pass");
        expect(res.maxFlatFeeUsd).toBe(0);
      }
      if (res.verdict === "accept") {
        expect(exactConversions).toBeGreaterThan(0);
        expect(feeUsd / exactConversions).toBeLessThanOrEqual(targetCacUsd + 1e-9);
      }
    }
  });

  it("Invariant 6 (Read-Only MCP Safety): mutating verbs or untrusted hosts NEVER infer readOnly=true", () => {
    const rng = createRng(606);
    const mutating = [
      "create",
      "update",
      "delete",
      "remove",
      "pause",
      "send",
      "post",
      "launch",
      "pay",
      "write",
    ] as const;
    const hosts = [
      "https://mcp.zernio.com/mcp",
      "https://mcp.posthog.com/mcp",
      "https://evil.example.com/mcp",
      undefined,
    ] as const;
    const alnum = "abcdefghijklmnopqrstuvwxyz0123456789";
    for (let i = 0; i < 120; i++) {
      const verb = rng.pick(mutating);
      const suffix = rng.str(alnum, 1, 10);
      const endpoint = rng.pick(hosts);
      expect(inferReadOnlyFromToolName("get_" + verb + "_" + suffix, endpoint)).not.toBe(true);
    }
  });

  it("Invariant 7 (Brand Repo Secret Isolation & Safe Slugs): templates never leak secrets or traverse paths", async () => {
    const rng = createRng(707);
    const slugChaos = "abcXYZ0123456789-_ /\\..@!#$";
    for (let i = 0; i < 30; i++) {
      const rawSlug = rng.str(slugChaos, 1, 45);
      const slug = sanitizeBrandSlug(rawSlug);
      expect(slug).toMatch(/^[a-z0-9-]+$/);
      const files = buildBrandRepoTemplateFiles(rawSlug, rawSlug);
      expect(() => assertNoSecretsInFiles(files)).not.toThrow();
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-brand-"));
      const res = await provisionBrandRepo({ slug: rawSlug, localBaseDir: baseDir });
      expect(res.repoName).toBe("brand-" + slug);
      expect(res.filesCreated.length).toBeGreaterThanOrEqual(5);
    }
    expect(() =>
      assertNoSecretsInFiles([
        { path: "leak.md", content: "token=ghp_1234567890abcdefghij1234567890" },
      ]),
    ).toThrow(/Secret pattern detected/);
  });
});

describe("Invariant 8: Earned Autonomy Monotonic Safety", () => {
  it("never promotes below threshold or while frozen, and always auto-demotes to Day 1 on any override (100 trials)", () => {
    const rng = createRng(808);
    const classes = AUTONOMY_CLASS_DEFAULTS.map((d) => d.actionClass);
    for (let t = 0; t < 100; t++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-autonomy-"));
      const reg = new TenantActionGateRegistry(dir);
      const gateA = reg.forWorkspace("wsA-" + t);
      const gateB = reg.forWorkspace("wsB-" + t);
      const cls = rng.pick(classes);
      const def = AUTONOMY_CLASS_DEFAULTS.find((d) => d.actionClass === cls)!;

      const belowCount = rng.int(0, def.minSamplesToPromote - 1);
      for (let i = 0; i < belowCount; i++) {
        gateA.recordAutonomyOutcome(cls, "agreed", "op");
      }
      expect(gateA.promoteAutonomyClass(cls, "op").ok).toBe(false);

      for (let i = belowCount; i < def.minSamplesToPromote; i++) {
        gateA.recordAutonomyOutcome(cls, "agreed", "op");
      }

      gateA.freezeLane("op");
      expect(gateA.promoteAutonomyClass(cls, "op").ok).toBe(false);
      gateA.resumeLane();

      const promoted = gateA.promoteAutonomyClass(cls, "op");
      expect(promoted.ok).toBe(true);
      const reloadedReg = new TenantActionGateRegistry(dir);
      const reloadedRec = reloadedReg
        .forWorkspace("wsA-" + t)
        .getAutonomyScoreboard()
        .find((r) => r.actionClass === cls)!;
      expect(reloadedRec.stage).toBe("week2_hold");
      expect(reloadedRec.agreements).toBe(def.minSamplesToPromote);
      expect(promoted.record.stage).toBe("week2_hold");
      const bRec = gateB.getAutonomyScoreboard().find((r) => r.actionClass === cls)!;
      expect(bRec.stage).toBe("day1_approve");
      expect(bRec.agreements).toBe(0);

      const afterOverride = gateA.recordAutonomyOutcome(cls, "overridden", "op");
      expect(afterOverride.stage).toBe("day1_approve");

      const card = buildAutonomyScoreboardCard(gateA);
      expect(card.blocks.length).toBeGreaterThanOrEqual(7);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
