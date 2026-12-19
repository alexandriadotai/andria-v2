import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { saveGovernedMetricDefinition } from "./brand-ontology-store.js";
import {
  computeKnownUnknowns,
  readSpaceOntology,
  recordSpaceCorrection,
  resolveSpaceEntity,
  upsertSpaceEntity,
} from "./space-ontology.js";

describe("generalized space ontology (2-brand transfer & isolation)", () => {
  it("resolves aliases, detects known unknowns, captures SME gold cases, and isolates brands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "space-ont-"));
    vi.stubEnv("BRAND_WAREHOUSE_DIR", dir);
    try {
      await saveGovernedMetricDefinition("brand-alpha", {
        connector: "analytics",
        metricName: "Paid",
        rawAction: "order_paid",
        attributionWindow: "default",
      });
      await saveGovernedMetricDefinition("brand-alpha", {
        connector: "ad_network",
        metricName: "Signup",
        rawAction: "Subscription_Created",
        attributionWindow: "7d_click",
      });

      await upsertSpaceEntity("brand-alpha", {
        id: "offer-annual",
        kind: "offer",
        name: "Annual Membership",
        aliases: ["yearly plan", "annual promo"],
        owner: null,
        sourceOfTruth: null,
        attributes: { priceUsd: 199, memberOnly: false },
        updatedBy: "alice",
      });

      await upsertSpaceEntity("brand-beta", {
        id: "offer-annual",
        kind: "offer",
        name: "Beta Pro Annual",
        aliases: ["yearly plan"],
        owner: "ops-beta",
        sourceOfTruth: "stripe",
        attributes: { priceUsd: 499, memberOnly: true },
        updatedBy: "bob",
      });

      const unknownsAlpha = await computeKnownUnknowns("brand-alpha");
      expect(unknownsAlpha.map((u) => u.code)).toEqual([
        "missing_revenue_mapping",
        "missing_owner",
        "missing_source_of_truth",
      ]);

      // Brand Beta has complete owner and sourceOfTruth -> no unknowns
      expect(await computeKnownUnknowns("brand-beta")).toEqual([]);

      // SME correction on Brand Alpha updates ontology + appends gold case without touching Brand Beta
      const { goldCase } = await recordSpaceCorrection("brand-alpha", {
        caseId: "gold-offer-annual-price",
        prompt: "What is the current price and owner for the yearly plan?",
        expectedFields: { priceUsd: 179, owner: "growth-alpha" },
        entity: {
          id: "offer-annual",
          kind: "offer",
          name: "Annual Membership",
          aliases: ["yearly plan", "annual promo"],
          owner: "growth-alpha",
          sourceOfTruth: "shopify",
          freshnessHours: 24,
          attributes: { priceUsd: 179, memberOnly: false },
          updatedBy: "alice",
        },
      });
      expect(goldCase.expectedEntityId).toBe("offer-annual");

      // Fresh read resolves updated Brand Alpha alias while Brand Beta remains isolated
      const resolvedAlpha = await resolveSpaceEntity("brand-alpha", "YEARLY PLAN", "offer");
      const resolvedBeta = await resolveSpaceEntity("brand-beta", "YEARLY PLAN", "offer");
      expect(resolvedAlpha?.attributes.priceUsd).toBe(179);
      expect(resolvedAlpha?.owner).toBe("growth-alpha");
      expect(resolvedBeta?.attributes.priceUsd).toBe(499);
      expect(resolvedBeta?.owner).toBe("ops-beta");

      // Gold cases are strictly per-space
      expect((await readSpaceOntology("brand-alpha")).goldCases).toHaveLength(1);
      expect((await readSpaceOntology("brand-beta")).goldCases).toHaveLength(0);

      await upsertSpaceEntity("brand-alpha", {
        id: "funnel-quiz-diagnostics",
        kind: "funnel",
        name: "Diagnostics Quiz Funnel",
        aliases: ["/quiz/diagnostics", "biomarker quiz"],
        owner: "growth-alpha",
        sourceOfTruth: "posthog",
        attributes: { funnelTheme: "Quiz / Assessment", productLine: "Diagnostics" },
        updatedBy: "alice",
      });
      const resolvedFunnel = await resolveSpaceEntity("brand-alpha", "biomarker quiz", "funnel");
      expect(resolvedFunnel?.attributes.funnelTheme).toBe("Quiz / Assessment");

      // Owner and sourceOfTruth unknowns are cleared after SME correction
      expect((await computeKnownUnknowns("brand-alpha")).map((u) => u.code)).toEqual([
        "missing_revenue_mapping",
      ]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
