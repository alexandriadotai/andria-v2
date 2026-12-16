type DataRow = Record<string, unknown>;
export type AnalyticsQuery = (sql: string, label: string) => Promise<DataRow[]>;

// Preserve the host: two sites can have an identically named checkout.
export function landingPageKey(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.host + url.pathname;
}

export async function readAggregatePages(query: AnalyticsQuery, sql: string, label: string) {
  const rows: DataRow[] = [];
  // Demand a window count. A transport that silently clips a page must not
  // produce a table that appears complete.
  let expected: number | undefined;
  const seen = new Set<string>();
  do {
    const page = await query(sql + " LIMIT 500 OFFSET " + rows.length, label + "-" + rows.length);
    if (!page.length && expected === undefined) return rows;
    const count = Number(page[0]?.total_groups);
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      (expected !== undefined && count !== expected) ||
      rows.length + page.length > count
    ) {
      throw new Error("Incomplete or changing analytics result. Refresh the source.");
    }
    for (const row of page) {
      const key = JSON.stringify(row);
      if (seen.has(key) || Number(row.total_groups) !== count)
        throw new Error("Duplicate or inconsistent analytics page.");
      seen.add(key);
    }
    expected = count;
    rows.push(...page);
  } while (rows.length < expected);
  return rows;
}

const currencies = new Set(Intl.supportedValuesOf("currency"));

export function observedRevenue(row: DataRow) {
  const orders = Number(row.orders);
  const buyers = Number(row.buyers);
  const total = Number(row.amount_sum);
  const complete =
    Number.isFinite(total) &&
    row.amount_sum != null &&
    row.amount_sum !== "" &&
    Number.isSafeInteger(orders) &&
    orders > 0 &&
    Number(row.priced_orders) === orders &&
    typeof row.currency === "string" &&
    currencies.has(row.currency);
  return {
    ...row,
    revenue: complete ? total : null,
    observed_revenue_per_buyer:
      complete &&
      Number.isSafeInteger(buyers) &&
      buyers > 0 &&
      buyers <= orders &&
      Number(row.identified_orders) === orders
        ? total / buyers
        : null,
  };
}

export function landingPage(row: DataRow) {
  const sessions = Number(row.sessions);
  const converted = Number(row.converting_sessions);
  return {
    ...row,
    landing_page: landingPageKey(row.entry_url),
    session_cvr:
      row.converting_sessions != null &&
      row.converting_sessions !== "" &&
      Number.isSafeInteger(sessions) &&
      sessions > 0 &&
      Number.isSafeInteger(converted) &&
      converted >= 0 &&
      converted <= sessions
        ? converted / sessions
        : null,
  };
}
