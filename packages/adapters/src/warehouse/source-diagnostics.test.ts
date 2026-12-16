import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpReauthorizationRequiredError } from "../mcp/mcp-oauth-errors.js";
import { saveGovernedMetricDefinition, submitOntologyProposal } from "./brand-ontology-store.js";
import { classifySourceError, readSpaceMetricSources } from "./source-diagnostics.js";
import { buildVerifiedXlsxWorkbook } from "./workbook-xlsx.js";

describe("source diagnostics", () => {
  it("classifies auth, permission, route, mapping and transient source failures", () => {
    expect(classifySourceError(new McpReauthorizationRequiredError("expired"))).toEqual({
      code: "auth_expired",
      retryable: false,
      requiresUserReconnect: true,
    });
    expect(classifySourceError(new Error("PostHog HogQL HTTP 401"))).toEqual({
      code: "auth_expired",
      retryable: false,
      requiresUserReconnect: false,
    });
    expect(classifySourceError(new Error("PostHog HogQL HTTP 403 permission_denied"))).toEqual({
      code: "permission_denied",
      retryable: false,
      requiresUserReconnect: false,
    });
    expect(
      classifySourceError(new Error("No PostHog query route available for this space.")),
    ).toEqual({ code: "missing_route", retryable: false, requiresUserReconnect: false });
    expect(
      classifySourceError(
        new Error("Select the conversion event for this space using the brand metric definition."),
      ),
    ).toEqual({ code: "missing_mapping", retryable: false, requiresUserReconnect: false });
    expect(classifySourceError(new Error("Upstream HTTP 429 rate limit exceeded"))).toEqual({
      code: "transient",
      retryable: true,
      requiresUserReconnect: false,
    });
  });

  it("reports ontology readiness per connector and isolates spaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "source-diag-"));
    vi.stubEnv("BRAND_WAREHOUSE_DIR", dir);
    try {
      await submitOntologyProposal("brand-a", {
        connector: "analytics",
        role: "anchor_truth",
        proposedAt: "2026-05-01",
        anchorEvent: {
          rawEvent: "order_paid",
          totalCount: 10,
          windowStart: "2026-04-01",
          windowEnd: "2026-04-30",
        },
      });
      expect(await readSpaceMetricSources("brand-a")).toMatchObject([
        { connector: "analytics", observedEvent: "order_paid", status: "unconfirmed_event" },
      ]);
      await saveGovernedMetricDefinition("brand-a", {
        connector: "analytics",
        metricName: "Paid",
        rawAction: "order_paid",
        attributionWindow: "default",
      });
      expect(await readSpaceMetricSources("brand-a")).toMatchObject([
        { connector: "analytics", confirmedEvent: "order_paid", status: "missing_revenue_mapping" },
      ]);
      await saveGovernedMetricDefinition("brand-a", {
        connector: "analytics",
        metricName: "Paid",
        rawAction: "order_paid",
        attributionWindow: "default",
        revenueProperties: {
          customer: "customer_id",
          amount: "value",
          currency: "currency",
          unitsPerMajor: 100,
        },
      });
      expect(await readSpaceMetricSources("brand-a")).toMatchObject([
        { connector: "analytics", status: "ready" },
      ]);
      expect(await readSpaceMetricSources("brand-b")).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports completely blank workbook columns without flagging populated ones", async () => {
    const { verification } = await buildVerifiedXlsxWorkbook("brand-a", [
      {
        name: "Angles",
        rows: [
          { angle: "A", spend: 100, ltv: null, notes: "  " },
          { angle: "B", spend: 200, ltv: null, notes: "" },
        ],
      },
      {
        name: "Empty",
        rows: [],
      },
      {
        name: "Summary",
        summary: { orders: 5, total: 150, ltv: null },
      },
    ]);
    expect(verification).toEqual({
      sheetCount: 3,
      totalRows: 3,
      blankColumns: [
        { sheet: "Angles", column: "ltv" },
        { sheet: "Angles", column: "notes" },
        { sheet: "Summary", column: "ltv" },
      ],
    });
  });
});
