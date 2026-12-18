import type {
  ConnectorMetricMapping,
  GovernedCacStatus,
  RawActionWithWindows,
} from "@alexandria/core";
import { resolveGovernedActionValue, retry } from "@alexandria/core";
import { asNumber, findRowsArray } from "./warehouse-connector.js";

const KNOWN_ATTRIBUTION_WINDOWS = [
  "7d_click",
  "1d_click",
  "28d_click",
  "1d_view",
  "7d_view",
  "28d_view",
  "7d_click_1d_view",
  "dda",
  "inline",
] as const;

export interface MetaActionBreakdown {
  conversions: number | null;
  cacAllowed: boolean;
  cacStatus: GovernedCacStatus;
  metricName: string | null;
  attributionWindow: string | null;
  conversionsPurchase: number;
  conversionsSubscribe: number;
  conversionsCustom: number;
  primaryActionType: string;
  actions: RawActionWithWindows[];
}

export function extractRawMetaActions(row: Record<string, unknown>): RawActionWithWindows[] {
  const rawActions = Array.isArray(row.actions) ? row.actions : [];
  const actions: RawActionWithWindows[] = [];
  for (const a of rawActions) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    const rawType = String(rec.action_type ?? rec.type ?? "").trim();
    if (!rawType) continue;
    const val = asNumber(rec.value ?? rec.count);
    const windows: Record<string, number> = {};
    for (const [k, v] of Object.entries(rec)) {
      const kl = k.trim().toLowerCase();
      if (kl === "action_type" || kl === "type" || kl === "value" || kl === "count") {
        continue;
      }
      if (
        (KNOWN_ATTRIBUTION_WINDOWS as readonly string[]).includes(kl) ||
        /^\d+d_(?:click|view)$/i.test(kl)
      ) {
        const num = Number(v);
        if (Number.isFinite(num)) windows[kl] = num;
      }
    }
    if (val > 0 || Object.keys(windows).length > 0) {
      actions.push({
        action_type: rawType,
        value: val,
        ...(Object.keys(windows).length > 0 ? { windows } : {}),
      });
    }
  }
  return actions;
}

export function extractMetaActionBreakdown(
  row: Record<string, unknown>,
  mapping?: ConnectorMetricMapping,
  options: { payloadHasRequestedWindow?: boolean; accountId?: string | null } = {},
): MetaActionBreakdown {
  const actions = extractRawMetaActions(row);
  let purchaseTotal = 0;
  let subscribeTotal = 0;
  let customTotal = 0;

  for (const act of actions) {
    const type = act.action_type.toLowerCase();
    if (
      type === "purchase" ||
      type === "omni_purchase" ||
      type === "offsite_conversion.fb_pixel_purchase"
    ) {
      purchaseTotal = Math.max(purchaseTotal, act.value);
    } else if (
      type.includes("subscription_created") ||
      type === "subscribe" ||
      type === "subscribe_total" ||
      type === "offsite_conversion.fb_pixel_subscribe"
    ) {
      subscribeTotal = Math.max(subscribeTotal, act.value);
    } else if (
      type === "offsite_conversion.fb_pixel_custom" ||
      type.startsWith("offsite_conversion.custom.")
    ) {
      customTotal = Math.max(customTotal, act.value);
    }
  }

  // Strictly resolve governed acquisition conversions from BrandOntology (rawAction + attributionWindow).
  // ZERO guessing from counts, ZERO fallback to default attribution, ZERO fb_pixel_custom fallback.
  const governed = resolveGovernedActionValue(actions, mapping, options);
  const primaryActionType = governed.supported
    ? "governed:" + governed.rawAction + "@" + governed.attributionWindow
    : governed.status;

  return {
    conversions: governed.conversions,
    cacAllowed: governed.cacAllowed,
    cacStatus: governed.status,
    metricName: governed.metricName,
    attributionWindow: governed.attributionWindow,
    conversionsPurchase: purchaseTotal,
    conversionsSubscribe: subscribeTotal,
    conversionsCustom: customTotal,
    primaryActionType,
    actions,
  };
}

export interface CreativeDetailSnapshot {
  creativeId?: string;
  creativeTitle?: string;
  creativeBody?: string;
  creativeCta?: string;
  linkUrl?: string;
  mediaUrl?: string;
  objectType?: string;
  mediaWidth?: number;
  mediaHeight?: number;
  publisherId?: string;
  sponsorId?: string;
  identityType?: string;
}

export const ZERNIO_DEFAULT_ATTRIBUTION_WINDOWS = [
  "7d_click",
  "1d_view",
  "1d_click",
  "28d_click",
] as const;

/**
 * Request only the governed attribution window(s) when configured so Meta/Zernio
 * ad-level payloads stay lean and avoid size/timeout truncation on large accounts.
 */
export function resolveRequestedAttributionWindows(mapping?: ConnectorMetricMapping): string[] {
  if (mapping?.status === "operator_confirmed" && mapping.attributionWindow) {
    const win = mapping.attributionWindow.trim().toLowerCase();
    if (win === "default") return [];
    if (win === "7d_click_1d_view") return ["7d_click", "1d_view"];
    if (win.length > 0) return [win];
  }
  return ["7d_click", "1d_view"];
}

/**
 * Zernio GET /v1/ads/insights expects `actionAttributionWindows` as a camelCase
 * comma-separated string (never snake_case or an array).
 */
export function buildZernioInsightsQueryArgs(
  args: Record<string, unknown>,
  windows: readonly string[] = ZERNIO_DEFAULT_ATTRIBUTION_WINDOWS,
): Record<string, unknown> {
  const cleaned = windows.map((w) => w.trim()).filter(Boolean);
  if (cleaned.length === 0) return { ...args };
  return {
    ...args,
    actionAttributionWindows: cleaned.join(","),
  };
}

/**
 * Zernio MCP ad_insights_create_ad_insights_report expects snake_case parameters
 * with `action_attribution_windows` as a string array.
 */
export function buildZernioAsyncReportArgs(options: {
  socialAccountId: string;
  objectId: string;
  level: "ad" | "adset" | "campaign" | "account";
  fields: string;
  datePreset?: string;
  fromDate?: string;
  toDate?: string;
  windows?: readonly string[];
}): Record<string, unknown> {
  const cleaned = (options.windows ?? []).map((w) => w.trim()).filter(Boolean);
  return {
    account_id: options.socialAccountId,
    object_id: options.objectId,
    level: options.level,
    fields: options.fields,
    ...(options.datePreset ? { date_preset: options.datePreset } : {}),
    ...(options.fromDate ? { from_date: options.fromDate } : {}),
    ...(options.toDate ? { to_date: options.toDate } : {}),
    ...(cleaned.length > 0 ? { action_attribution_windows: cleaned } : {}),
  };
}

export interface CoverageCompleteness {
  spendCoverageRatio: number;
  conversionCoverageRatio: number | null;
  coverageComplete: boolean;
}

/**
 * Require BOTH spend coverage >= 98% AND governed conversion coverage >= 98%
 * (when account conversions > 0) before marking ad-level coverage complete.
 */
export function computeCoverageCompleteness(input: {
  accountSpend: number;
  adLevelSpend: number;
  accountConversions: number | null;
  adLevelConversions: number | null;
  paginationIncomplete: boolean;
}): CoverageCompleteness {
  const spendCoverageRatio = input.accountSpend > 0 ? input.adLevelSpend / input.accountSpend : 1;
  const hasPositiveAccountConversions =
    input.accountConversions != null && input.accountConversions > 0;
  const conversionCoverageRatio =
    hasPositiveAccountConversions && input.adLevelConversions != null
      ? input.adLevelConversions / input.accountConversions!
      : null;
  // Allow summation noise in decimal totals, not the much larger display rounding interval.
  const meetsThreshold = (ratio: number) => ratio >= 0.98 - 1e-12;
  const spendOk = meetsThreshold(spendCoverageRatio);
  const convOk = hasPositiveAccountConversions
    ? conversionCoverageRatio !== null && meetsThreshold(conversionCoverageRatio)
    : true;
  const coverageComplete = spendOk && convOk && !input.paginationIncomplete;
  return {
    spendCoverageRatio: Math.round(spendCoverageRatio * 1000) / 1000,
    conversionCoverageRatio:
      conversionCoverageRatio === null ? null : Math.round(conversionCoverageRatio * 1000) / 1000,
    coverageComplete,
  };
}

export interface PaginateZernioResult {
  rows: Record<string, unknown>[];
  pagesFetched: number;
  incomplete: boolean;
  repeatedCursor: boolean;
  hitPageCap: boolean;
  errors: string[];
}

/**
 * Resilient cursor paginator for Zernio GET /v1/ads/insights:
 * - Never swallows page errors as EOF; retries with backoff and halved page limit.
 * - Detects repeated cursors and page caps explicitly so partial results cannot masquerade as full.
 */
export async function paginateZernioInsights(options: {
  fetchPage: (limit: number, after: string | undefined, page: number) => Promise<unknown>;
  initialLimit?: number;
  minLimit?: number;
  maxPages?: number;
  maxRetriesPerPage?: number;
  retryDelayMs?: number;
  keyFn?: (row: Record<string, unknown>, idx: number) => string;
}): Promise<PaginateZernioResult> {
  const initialLimit = options.initialLimit ?? 100;
  const minLimit = options.minLimit ?? 25;
  const maxPages = options.maxPages ?? 80;
  const maxRetries = options.maxRetriesPerPage ?? 3;
  const baseDelay = options.retryDelayMs ?? 300;
  const keyFn =
    options.keyFn ??
    ((r, idx) => String(r.ad_id ?? r.adId ?? r.id ?? r.adset_id ?? r.campaign_id ?? `row_${idx}`));

  const byKey = new Map<string, Record<string, unknown>>();
  const seenCursors = new Set<string>();
  const errors: string[] = [];
  let after: string | undefined;
  let currentLimit = initialLimit;
  let pagesFetched = 0;
  let incomplete = false;
  let repeatedCursor = false;
  let hitPageCap = false;

  for (let page = 1; page <= maxPages; page++) {
    let pageRaw: unknown = null;
    try {
      pageRaw = await retry(() => options.fetchPage(currentLimit, after, page), {
        attempts: maxRetries,
        retryable: () => true,
        delayMs: (index) => baseDelay * (index + 1),
        onRetry: () => {
          currentLimit = Math.max(minLimit, Math.floor(currentLimit / 2));
        },
      });
    } catch (error) {
      const lastErr = error instanceof Error ? error.message : String(error);
      incomplete = true;
      errors.push(
        `page ${page} failed after ${maxRetries} attempts (limit=${currentLimit}): ${lastErr}`,
      );
      break;
    }

    pagesFetched = page;
    const rows = findRowsArray(pageRaw);
    let addedNew = 0;
    for (const r of rows) {
      const k = keyFn(r, byKey.size);
      if (!byKey.has(k)) addedNew++;
      byKey.set(k, r);
    }

    const nextCursor = extractNextCursor(pageRaw);
    if (rows.length === 0 || !nextCursor) break;
    if (seenCursors.has(nextCursor) || nextCursor === after) {
      repeatedCursor = true;
      incomplete = true;
      errors.push(`page ${page} returned repeated cursor "${nextCursor}"`);
      break;
    }
    if (addedNew === 0) {
      // Cursor advanced without new unique rows — guard against infinite loops
      repeatedCursor = true;
      incomplete = true;
      errors.push(`page ${page} returned 0 new rows with cursor "${nextCursor}"`);
      break;
    }
    seenCursors.add(nextCursor);
    after = nextCursor;
    if (page === maxPages) {
      hitPageCap = true;
      incomplete = true;
      errors.push(`reached maxPages=${maxPages} with remaining cursor`);
    }
  }

  return {
    rows: [...byKey.values()],
    pagesFetched,
    incomplete,
    repeatedCursor,
    hitPageCap,
    errors,
  };
}

export function extractNextCursor(raw: unknown): string {
  const queue: unknown[] = [raw];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const obj = cur as Record<string, unknown>;
    const paging =
      obj.paging && typeof obj.paging === "object" ? (obj.paging as Record<string, unknown>) : null;
    if (typeof paging?.after === "string" && paging.after.trim()) return paging.after.trim();
    const cursors =
      paging?.cursors && typeof paging.cursors === "object"
        ? (paging.cursors as Record<string, unknown>)
        : null;
    if (typeof cursors?.after === "string" && cursors.after.trim()) return cursors.after.trim();
    if (typeof paging?.next === "string" && paging.next.includes("after=")) {
      const m = paging.next.match(/[?&]after=([^&]+)/);
      if (m?.[1]) return decodeURIComponent(m[1]);
    }
    if (typeof obj.nextCursor === "string" && obj.nextCursor.trim()) return obj.nextCursor.trim();
    if (typeof obj.next_cursor === "string" && obj.next_cursor.trim())
      return obj.next_cursor.trim();
    if (typeof obj.after === "string" && obj.after.trim()) return obj.after.trim();
    if (obj.data && typeof obj.data === "object") queue.push(obj.data);
    if (obj.result && typeof obj.result === "object") queue.push(obj.result);
    if (obj.pagination && typeof obj.pagination === "object") queue.push(obj.pagination);
  }
  return "";
}
