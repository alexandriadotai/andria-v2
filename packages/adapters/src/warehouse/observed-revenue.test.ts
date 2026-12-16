import { expect, it } from "vitest";
import {
  landingPage,
  landingPageKey,
  observedRevenue,
  readAggregatePages,
} from "./observed-revenue.js";
import { buyerCohorts, posthogAggregates } from "./posthog-aggregates.js";

it("reconciles order totals, reports observed buyer revenue, and counts converting sessions once", async () => {
  const data = await posthogAggregates(
    async (_, label) => {
      if (label === "daily-0" || label === "utm-0") return [{ conversions: 3, total_groups: 1 }];
      if (label === "pages-0")
        return [
          {
            total_groups: 1,
            entry_url: "https://shop.test/offer",
            sessions: 10,
            converting_sessions: 2,
            orders: 3,
          },
        ];
      return [
        {
          total_groups: 1,
          orders: 3,
          priced_orders: 3,
          identified_orders: 3,
          buyers: 2,
          amount_sum: 120,
          amount_field: "revenue",
          missing_customer_ids: 0,
          currency: "CAD",
        },
      ];
    },
    7,
    "purchase",
  );
  expect(data.revenue_by_utm[0]?.observed_revenue_per_buyer).toBe(60);
  expect(data.buyer_ltv_by_utm[0]?.observed_buyer_ltv).toBe(60);
  expect(data.landing_pages[0]?.session_cvr).toBe(0.2);
  expect(data.landing_pages[0]?.landing_page).toBe(
    landingPageKey("https://SHOP.test/offer?utm_campaign=test#top"),
  );
  expect(landingPage({ sessions: 0, converting_sessions: 0 }).session_cvr).toBeNull();
});

it("withholds incomplete revenue, identity and currency coverage", () => {
  const row = {
    orders: 3,
    priced_orders: 3,
    identified_orders: 3,
    buyers: 2,
    amount_sum: 120,
    currency: "EUR",
  };
  for (const gap of [
    { priced_orders: 2 },
    { identified_orders: 2 },
    { currency: null },
    { currency: "ZZZ" },
    { buyers: 0 },
  ]) {
    expect(observedRevenue({ ...row, ...gap }).observed_revenue_per_buyer).toBeNull();
  }
  expect(observedRevenue({ ...row, amount_sum: 0 }).observed_revenue_per_buyer).toBe(0);
});

it("paginates a clipped response and refuses a missing page", async () => {
  const first = { total_groups: 2, id: 1 };
  const last = { total_groups: 2, id: 2 };
  expect(
    await readAggregatePages(
      async (sql) => [sql.endsWith("OFFSET 0") ? first : last],
      "SELECT 1",
      "orders",
    ),
  ).toEqual([first, last]);
  await expect(
    readAggregatePages(
      async (sql) => (sql.endsWith("OFFSET 0") ? [first] : []),
      "SELECT 1",
      "orders",
    ),
  ).rejects.toThrow();
});

it("requires mature buyer cohorts with complete identities in one unit and currency", () => {
  const row = {
    cohort_date: "2026-01-01",
    utm_campaign: "alpha",
    orders: 4,
    priced_orders: 4,
    buyers: 2,
    amount_sum: 120,
    amount_field: "revenue",
    currency: "CAD",
    missing_customer_ids: 0,
  };
  expect(buyerCohorts([row])[0]?.observed_buyer_ltv).toBe(60);
  for (const gap of [
    { missing_customer_ids: 1 },
    { priced_orders: 3 },
    { currency: null },
    { buyers: 0 },
  ]) {
    expect(buyerCohorts([{ ...row, ...gap }])[0]?.observed_buyer_ltv).toBeNull();
  }
  expect(buyerCohorts([row, { ...row, currency: "USD" }]).map((r) => r.observed_buyer_ltv)).toEqual(
    [null, null],
  );
  expect(landingPage({ sessions: 4, converting_sessions: null }).session_cvr).toBeNull();
});
