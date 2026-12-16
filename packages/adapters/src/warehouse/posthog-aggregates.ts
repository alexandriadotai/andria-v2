import type { MultiConnectorBrandOntology, RevenueProperties } from "@rakazo/core";
import type { AnalyticsQuery } from "./observed-revenue.js";
import { landingPage, observedRevenue, readAggregatePages } from "./observed-revenue.js";

const standardProperties = {
  customer: "customer_id",
  amount: "$revenue",
  currency: "$currency",
  unitsPerMajor: 1,
};

export function posthogDefinition(ontology: MultiConnectorBrandOntology) {
  const mapping = ontology.acquisitionMappings?.posthog;
  const confirmed = mapping?.status === "operator_confirmed" ? mapping : undefined;
  const anchor = ontology.anchorTruth;
  const event =
    confirmed?.rawAction ?? (anchor?.connector === "posthog" ? anchor.rawEvent : undefined);
  if (!event) return undefined;
  const properties = confirmed?.revenueProperties ?? standardProperties;
  const signature = JSON.stringify([
    event,
    properties.customer,
    properties.amount,
    properties.currency,
    properties.unitsPerMajor,
  ]);
  return { event, properties, signature };
}

export async function posthogAggregates(
  query: AnalyticsQuery,
  days: number,
  event: string,
  properties: RevenueProperties = standardProperties,
) {
  if (!/^[a-zA-Z0-9_.$ -]+$/.test(event)) throw new Error("Unsupported event identifier");
  const paid = "event = '" + event + "'";
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("Invalid reporting window");
  const cutoff = "toDateTime(" + Math.floor(Date.now() / 1000) + ")";
  const period =
    "timestamp >= " + cutoff + " - INTERVAL " + days + " DAY AND timestamp < " + cutoff;
  const utms = ["utm_source", "utm_campaign", "utm_content"]
    .map((name) => "coalesce(nullIf(properties." + name + ", ''), '(none)') AS " + name)
    .join(", ");
  const { customer, currency, amount, unitsPerMajor } = properties;
  if (
    ![customer, currency, amount].every((field) => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(field)) ||
    !Number.isSafeInteger(unitsPerMajor) ||
    unitsPerMajor < 1
  )
    throw new Error("Invalid purchase event properties");
  const buyerId = `nullIf(trim(toString(properties.${customer})),'')`;
  const buyerCount = `if(countIf(${buyerId} IS NULL) = 0, count(DISTINCT ${buyerId}), NULL) AS unique_buyers`;
  const amountColumns = `nullIf(upper(trim(toString(properties.${currency}))), '') AS currency,
          '${amount}' AS amount_field, ${unitsPerMajor} AS units_per_major,
          toFloat64OrNull(toString(properties.${amount})) / ${unitsPerMajor} AS amount`;
  const [daily, utm, revenue, pages] = await Promise.all([
    readAggregatePages(
      query,
      `SELECT toDate(timestamp) AS day, count() AS conversions,
      count() OVER () AS total_groups,
      ${buyerCount},
      countIf(coalesce(properties.utm_source, '') = '') AS missing_utm_source
      FROM events WHERE ${paid} AND ${period} GROUP BY day ORDER BY day ASC`,
      "daily",
    ),
    readAggregatePages(
      query,
      `SELECT ${utms}, count() AS conversions,
      ${buyerCount}, count() OVER () AS total_groups
      FROM events WHERE ${paid} AND ${period}
      GROUP BY utm_source,utm_campaign,utm_content ORDER BY utm_source,utm_campaign,utm_content`,
      "utm",
    ),
    readAggregatePages(
      query,
      `SELECT utm_source,utm_campaign,utm_content,currency,amount_field,units_per_major,
      count() AS orders,count(amount) AS priced_orders,sum(amount) AS amount_sum,
      countIf(customer IS NOT NULL) AS identified_orders, count(DISTINCT customer) AS buyers,
      count() OVER () AS total_groups FROM (
        SELECT ${utms},${buyerId} AS customer,
          ${amountColumns}
        FROM events WHERE ${paid} AND ${period})
      GROUP BY utm_source,utm_campaign,utm_content,currency,amount_field,units_per_major
      ORDER BY utm_source,utm_campaign,utm_content,currency,amount_field,units_per_major`,
      "revenue",
    ),
    readAggregatePages(
      query,
      `SELECT entry_url,count() AS sessions,
      countIf(orders>0) AS converting_sessions,sum(orders) AS orders,count() OVER () AS total_groups
      FROM (
        SELECT properties.$session_id AS sid,
          argMinIf(concat('https://',domain(properties.$current_url),path(properties.$current_url)), timestamp, event='$pageview') AS entry_url,
          countIf(${paid}) AS orders
        FROM events WHERE (event='$pageview' OR ${paid}) AND ${period}
          AND coalesce(properties.$session_id,'')!=''
        GROUP BY sid HAVING countIf(event='$pageview')>0)
      GROUP BY entry_url ORDER BY entry_url`,
      "pages",
    ),
  ]);
  function sumCounts(rows: Record<string, unknown>[], field: string) {
    return rows.reduce((n, row) => {
      const count = Number(row[field]);
      if (!Number.isSafeInteger(count) || count < 1)
        throw new Error("Missing or invalid aggregate count");
      return n + count;
    }, 0);
  }
  const total = sumCounts(daily, "conversions");
  if (
    !Number.isSafeInteger(total) ||
    total !== sumCounts(utm, "conversions") ||
    total !== sumCounts(revenue, "orders")
  )
    throw new Error("Analytics order coverage does not reconcile");
  // Count a customer once, under their first observed purchase. Only cohorts whose
  // entire 30-day window ended in the reporting interval are eligible. A device
  // distinct_id is insufficient and never enters the customer denominator.
  // A cohort can mature without any new orders in the current period.
  const cohorts = await readAggregatePages(
    query,
    `SELECT first_source AS utm_source,first_campaign AS utm_campaign,first_content AS utm_content,
      toDate(first_paid) AS cohort_date,currency,amount_field,units_per_major,
      count(DISTINCT customer) AS buyers,count() AS orders,count(amount) AS priced_orders,
      sum(amount) AS amount_sum,max(missing_ids) AS missing_customer_ids,
      count() OVER () AS total_groups FROM (
        SELECT *, min(timestamp) OVER (PARTITION BY customer) AS first_paid,
          first_value(utm_source) OVER (PARTITION BY customer ORDER BY timestamp,uuid) AS first_source,
          first_value(utm_campaign) OVER (PARTITION BY customer ORDER BY timestamp,uuid) AS first_campaign,
          first_value(utm_content) OVER (PARTITION BY customer ORDER BY timestamp,uuid) AS first_content,
          countIf(customer IS NULL) OVER () AS missing_ids
        FROM (
          SELECT timestamp,uuid,${utms},${buyerId} AS customer,${amountColumns}
          FROM events WHERE ${paid} AND timestamp < ${cutoff}
        )
      ) WHERE customer IS NOT NULL AND timestamp < first_paid + INTERVAL 30 DAY
        AND first_paid + INTERVAL 30 DAY <= ${cutoff}
        AND first_paid + INTERVAL 30 DAY > ${cutoff} - INTERVAL ${days} DAY
      GROUP BY first_source,first_campaign,first_content,cohort_date,currency,amount_field,units_per_major
      ORDER BY first_source,first_campaign,first_content,cohort_date,currency,amount_field,units_per_major`,
    "cohorts",
  );
  return {
    buyer_ltv_by_utm: buyerCohorts(cohorts),
    conversions_daily: daily,
    conversions_by_utm: utm,
    revenue_by_utm: revenue.map(observedRevenue),
    landing_pages: pages.map(landingPage),
  };
}

function cohortKey(row: Record<string, unknown>) {
  return JSON.stringify([row.cohort_date, row.utm_source, row.utm_campaign, row.utm_content]);
}

export function buyerCohorts(rows: Record<string, unknown>[]) {
  const groupCounts = new Map<string, number>();
  for (const row of rows) {
    const key = cohortKey(row);
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }
  return rows.map((row) => {
    const complete =
      groupCounts.get(cohortKey(row)) === 1 &&
      row.missing_customer_ids != null &&
      Number(row.missing_customer_ids) === 0 &&
      Boolean(row.amount_field) &&
      row.amount_field !== "missing";
    const observed = observedRevenue({ ...row, identified_orders: row.orders });
    return {
      ...row,
      horizon_days: 30,
      observed_buyer_ltv: complete ? observed.observed_revenue_per_buyer : null,
    };
  });
}
