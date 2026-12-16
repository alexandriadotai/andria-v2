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
    async (sql, label) => {
      if (label === "revenue-0" || label === "cohorts-0") {
        expect(sql).toContain("properties.member_id");
        expect(sql).toContain("properties.iso");
        expect(sql).toContain("toFloat64OrNull(toString(properties.net_cents)) / 100");
      }
      if (label === "daily-0" || label === "utm-0") return [{ conversions: 3, total_groups: 1 }];
      if (label === "pages-0") {
        // A page viewed at midnight in an existing session must not become a new entry.
        expect(sql).toContain("GROUP BY sid HAVING minIf(timestamp, event='$pageview') >=");
        expect(sql).toContain(
          "FROM events WHERE (event='$pageview' OR event = 'purchase') AND timestamp <",
        );
        return [
          {
            total_groups: 1,
            entry_url: "https://shop.test/offer",
            sessions: 10,
            converting_sessions: 2,
            orders: 3,
          },
        ];
      }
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
    { customer: "member_id", amount: "net_cents", currency: "iso", unitsPerMajor: 100 },
  );
  expect(data.revenue_by_utm[0]?.observed_revenue_per_buyer).toBe(60);
  expect(data.buyer_ltv_by_utm[0]?.observed_buyer_ltv).toBe(60);
  expect(data.landing_pages[0]?.session_cvr).toBe(0.2);
  expect(data.landing_pages[0]?.landing_page).toBe(
    landingPageKey("https://SHOP.test/offer?utm_campaign=test#top"),
  );
  expect(landingPage({ sessions: 0, converting_sessions: 0 }).session_cvr).toBeNull();
});

it("retains conversion coverage without inferring revenue properties from an anchor event", async () => {
  const data = await posthogAggregates(
    async (sql, label) => {
      if (label === "pages-0") return [];
      expect(["daily-0", "utm-0"]).toContain(label);
      expect(sql).toContain("NULL AS unique_buyers");
      return [{ conversions: 3, total_groups: 1 }];
    },
    7,
    "signup",
  );
  expect(data.conversions_daily[0]?.conversions).toBe(3);
  expect(data.revenue_by_utm).toEqual([]);
  expect(data.buyer_ltv_by_utm).toEqual([]);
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
