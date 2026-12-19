import { abortableDelay } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { readBrandOntology } from "./brand-ontology-store.js";
import type { DiscoveredConnectorHelper } from "./warehouse-connector.js";
import { asNumber, findRowsArray } from "./warehouse-connector.js";
import type { CreativeDetailSnapshot } from "./warehouse-insights.js";
import {
  buildZernioAsyncReportArgs,
  buildZernioInsightsQueryArgs,
  extractMetaActionBreakdown,
  extractNextCursor,
  paginateZernioInsights,
  resolveRequestedAttributionWindows,
} from "./warehouse-insights.js";

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function firstArrayField(arr: unknown, field?: string): string | undefined {
  if (!Array.isArray(arr)) return undefined;
  for (const entry of arr) {
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    const obj = asObject(entry);
    if (obj && field) {
      const value = firstNonEmptyString(obj[field]);
      if (value) return value;
    }
  }
  return undefined;
}

/**
 * Extract destination URL, copy, CTA, and delivery identity across flat Zernio/Meta fields,
 * nested `object_story_spec` (`link_data`, `video_data`, `template_data`), and `asset_feed_spec`.
 */
export function extractMetaCreativeSnapshot(item: Record<string, unknown>): CreativeDetailSnapshot {
  const creative = asObject(item.creative) ?? item;
  const storySpec = asObject(creative.object_story_spec);
  const linkData = asObject(storySpec?.link_data);
  const videoData = asObject(storySpec?.video_data);
  const templateData = asObject(storySpec?.template_data);
  const linkCta = asObject(linkData?.call_to_action);
  const linkCtaValue = asObject(linkCta?.value);
  const videoCta = asObject(videoData?.call_to_action);
  const videoCtaValue = asObject(videoCta?.value);
  const templateCta = asObject(templateData?.call_to_action);
  const templateCtaValue = asObject(templateCta?.value);
  const assetFeed = asObject(creative.asset_feed_spec);
  const childAttachments = Array.isArray(linkData?.child_attachments)
    ? asObject(linkData.child_attachments[0])
    : undefined;

  return {
    creativeId: firstNonEmptyString(creative.creative_id, creative.id, item.creative_id),
    creativeTitle: firstNonEmptyString(
      creative.title,
      creative.headline,
      item.title,
      linkData?.name,
      videoData?.title,
      templateData?.name,
      firstArrayField(assetFeed?.titles, "text"),
      childAttachments?.name,
    ),
    creativeBody: firstNonEmptyString(
      creative.body,
      creative.primary_text,
      item.body,
      linkData?.message,
      videoData?.message,
      templateData?.message,
      firstArrayField(assetFeed?.bodies, "text"),
      linkData?.description,
    ),
    creativeCta: firstNonEmptyString(
      creative.call_to_action_type,
      creative.cta,
      linkCta?.type,
      videoCta?.type,
      templateCta?.type,
      firstArrayField(assetFeed?.call_to_action_types),
    ),
    linkUrl: firstNonEmptyString(
      creative.link_url,
      creative.url,
      creative.destination_url,
      creative.website_url,
      item.link_url,
      item.destination_url,
      item.website_url,
      linkData?.link,
      linkCtaValue?.link,
      videoCtaValue?.link,
      templateData?.link,
      templateCtaValue?.link,
      firstArrayField(assetFeed?.link_urls, "website_url"),
      childAttachments?.link,
    ),
    mediaUrl: firstNonEmptyString(
      creative.thumbnail_url,
      creative.image_url,
      creative.video_id,
      videoData?.image_url,
      linkData?.picture,
    ),
    objectType: firstNonEmptyString(creative.object_type, item.object_type),
    mediaWidth: asNumber(creative.width ?? item.width) || undefined,
    mediaHeight: asNumber(creative.height ?? item.height) || undefined,
    publisherId: firstNonEmptyString(
      creative.instagram_actor_id,
      creative.actor_id,
      storySpec?.instagram_actor_id,
      storySpec?.page_id,
      item.instagram_actor_id,
      item.actor_id,
    ),
    sponsorId: firstNonEmptyString(
      creative.branded_content_sponsor_page_id,
      creative.branded_content_sponsor_id,
      creative.partnership_code,
      item.branded_content_sponsor_page_id,
      item.partnership_code,
    ),
    identityType: firstNonEmptyString(
      creative.identity_type,
      item.identity_type,
      creative.branded_content_sponsor_page_id || item.branded_content_sponsor_page_id
        ? "branded_content"
        : undefined,
    ),
  };
}

export async function fetchMetaReport(
  helper: DiscoveredConnectorHelper,
  spaceId: string,
  windowStart: string,
  windowEnd: string,
) {
  const [acctSearch, insightsSearch, dynamicExecSearch, zernioServerSearch] = await Promise.all([
    helper.searchInstalled("ad_accounts_list_ad_accounts", "zernio-acct"),
    helper.searchInstalled("ad_insights_query_ad_insights", "zernio-insights"),
    helper.searchInstalled("execute_tool", "zernio-dynamic"),
    helper.searchInstalled("zernio", "zernio-server"),
  ]);
  const allExecCandidates = [...zernioServerSearch, ...dynamicExecSearch];
  const resolveId = (list: Record<string, unknown>[], needle: string): string => {
    const match = list.find((t) =>
      `${t.id ?? ""} ${t.name ?? ""} ${t.routeToolName ?? ""}`
        .toLowerCase()
        .includes(needle.toLowerCase()),
    );
    return String(match?.id ?? match?.name ?? "");
  };
  const allZernio = [...acctSearch, ...insightsSearch, ...allExecCandidates];
  const directAcctId =
    resolveId(allZernio, "ad_accounts_list_ad_accounts") ||
    resolveId(allZernio, "list_ad_accounts") ||
    resolveId(allZernio, "ad_accounts");
  const directInsightsId =
    resolveId(allZernio, "ad_insights_query_ad_insights") ||
    resolveId(allZernio, "query_ad_insights") ||
    resolveId(allZernio, "ad_insights");
  const zernioExecEntry = allExecCandidates.find((t) => {
    const text =
      `${t.id ?? ""} ${t.name ?? ""} ${t.group ?? ""} ${t.summary ?? ""} ${t.description ?? ""}`.toLowerCase();
    return (
      (text.includes("execute_tool") || text.includes("call_tool") || text.includes("run_tool")) &&
      !text.includes("installed_execute_tool") &&
      !text.includes("composio") &&
      !text.includes("multi_execute")
    );
  });
  const zernioExecId = String(zernioExecEntry?.id ?? zernioExecEntry?.name ?? "");

  const callZernioOp = async (
    opName: string,
    directId: string,
    args: Record<string, unknown>,
    suffix: string,
  ): Promise<unknown> => {
    if (directId) return helper.executeInstalled(directId, args, suffix);
    if (!zernioExecId) throw new Error(`Zernio tool ${opName} unavailable`);
    return helper.executeInstalled(zernioExecId, { name: opName, arguments: args }, suffix);
  };

  getLogger().info("brand_warehouse.zernio_diag", {
    "space.id": spaceId,
    directAcctId: directAcctId || null,
    directInsightsId: directInsightsId || null,
    zernioExecId: zernioExecId || null,
    candidateCount: allExecCandidates.length,
    candidateIds: allExecCandidates.slice(0, 15).map((t) => String(t.id ?? t.name ?? "")),
  });
  if (!directAcctId && !zernioExecId) return null;

  // 1a. Fetch connected Zernio social accounts to obtain account_id required by ad_accounts_list_ad_accounts
  let socialPayload: unknown = null;
  for (const op of ["accounts_list_accounts", "accounts_list", "profiles_list_profiles"]) {
    socialPayload = await bestEffort("callZernioOp", callZernioOp(op, "", {}, `zernio-${op}`));
    if (findRowsArray(socialPayload).length > 0) break;
  }
  if (findRowsArray(socialPayload).length === 0) {
    const healthId = resolveId(allZernio, "show_account_health");
    if (healthId) {
      socialPayload = await bestEffort(
        "executeInstalled",
        helper.executeInstalled(healthId, {}, "zernio-health"),
      );
    }
  }
  const socialAccounts = findRowsArray(socialPayload);
  const fbFirst = socialAccounts.filter((a) =>
    /facebook|meta/i.test(String(a.platform ?? a.provider ?? "")),
  );
  const igNext = socialAccounts.filter(
    (a) => /instagram/i.test(String(a.platform ?? a.provider ?? "")) && !fbFirst.includes(a),
  );
  const orderedSocial = [
    ...fbFirst,
    ...igNext,
    ...socialAccounts.filter((a) => !fbFirst.includes(a) && !igNext.includes(a)),
  ];

  // 1b. Fetch Meta ad accounts by trying eligible social accounts (facebook/meta before instagram) until one returns ad accounts
  let socialAccountId = "";
  let accounts: Record<string, unknown>[] = [];
  let lastAcctErr: unknown = null;
  for (const candidate of orderedSocial.slice(0, 6)) {
    const cid = String(
      candidate._id ?? candidate.id ?? candidate.accountId ?? candidate.account_id ?? "",
    );
    if (!cid) continue;
    try {
      const payload = await callZernioOp(
        "ad_accounts_list_ad_accounts",
        directAcctId,
        { account_id: cid },
        "zernio-accounts",
      );
      const rows = findRowsArray(payload);
      if (rows.length > 0) {
        socialAccountId = cid;
        accounts = rows;
        break;
      }
    } catch (err) {
      lastAcctErr = err;
    }
  }
  if (accounts.length === 0 && lastAcctErr) {
    throw lastAcctErr instanceof Error ? lastAcctErr : new Error(String(lastAcctErr));
  }
  const isActiveAccount = (a: Record<string, unknown>) => {
    const st = String(a.account_status ?? a.status ?? "").toLowerCase();
    return st === "1" || st === "active" || st === "";
  };
  const rankedAccounts = [...accounts].sort((a, b) => {
    const activeDiff = Number(isActiveAccount(b)) - Number(isActiveAccount(a));
    if (activeDiff !== 0) return activeDiff;
    const spentB = Number(b.amount_spent ?? b.spend ?? 0) || 0;
    const spentA = Number(a.amount_spent ?? a.spend ?? 0) || 0;
    return spentB - spentA;
  });
  const windowDays = Math.max(
    1,
    Math.round(
      (Date.parse(`${windowEnd}T00:00:00Z`) - Date.parse(`${windowStart}T00:00:00Z`)) / 86_400_000,
    ),
  );
  const datePreset =
    windowDays <= 7
      ? "last_7d"
      : windowDays <= 14
        ? "last_14d"
        : windowDays <= 30
          ? "last_30d"
          : "last_90d";
  const rangeArgs: Record<string, unknown> = {
    date_preset: datePreset,
  };
  const candidateAccountIds = rankedAccounts
    .map((a) => String(a.id ?? a.accountId ?? a._id ?? ""))
    .filter(Boolean)
    .slice(0, 12);
  if (candidateAccountIds.length === 0) return null;

  // Probe account-level totals in parallel across active ad accounts so multi-account spaces
  // automatically pick the ad account with real spend in the requested window.
  let accountId = candidateAccountIds[0]!;
  let preFetchedTotalRows: Record<string, unknown>[] | null = null;
  if (candidateAccountIds.length > 1) {
    const probes = await Promise.all(
      candidateAccountIds.map(async (id) => {
        const res = await bestEffort(
          "callZernioOp",
          callZernioOp(
            "ad_insights_query_ad_insights",
            directInsightsId,
            {
              ...(socialAccountId ? { account_id: socialAccountId } : {}),
              objectId: id,
              level: "account",
              ...rangeArgs,
              fields: "spend,impressions,clicks,actions,action_values,cpm,cpc,ctr",
              limit: 50,
            },
            "zernio-probe",
          ),
        );
        const rows = findRowsArray(res);
        const spend = rows.reduce((s, r) => s + (Number(r.spend ?? 0) || 0), 0);
        return { id, rows, spend };
      }),
    );
    const configuredOnt = await readBrandOntology(spaceId);
    const scopedMetaAccountId =
      configuredOnt.acquisitionMappings.meta_ads?.scope?.accountId?.trim().toLowerCase() ?? "";
    const scopedProbe = scopedMetaAccountId
      ? probes.find((p) => p.id.trim().toLowerCase() === scopedMetaAccountId)
      : undefined;
    probes.sort((a, b) => b.spend - a.spend);
    const chosen = scopedProbe ?? probes[0];
    if (chosen && (chosen.spend > 0 || chosen.rows.length > 0 || Boolean(scopedProbe))) {
      accountId = chosen.id;
      preFetchedTotalRows = chosen.rows;
    }
  }
  getLogger().info("brand_warehouse.zernio_accounts", {
    "space.id": spaceId,
    socialAccountId: socialAccountId || null,
    adAccountId: accountId || null,
    adAccountCount: accounts.length,
    probedSpend: preFetchedTotalRows
      ? preFetchedTotalRows.reduce((s, r) => s + (Number(r.spend ?? 0) || 0), 0)
      : null,
  });

  const preSyncOntology = await readBrandOntology(spaceId);
  const requestedWindows = resolveRequestedAttributionWindows(
    preSyncOntology.acquisitionMappings.meta_ads,
  );
  let adPagesFetched = 0;
  let paginationIncomplete = false;
  const paginationErrors: string[] = [];

  const queryZernioInsights = async (
    args: Record<string, unknown>,
    label: string,
    windows: readonly string[] = requestedWindows,
  ): Promise<unknown> => {
    const outbound = buildZernioInsightsQueryArgs(args, windows);
    try {
      return await callZernioOp("ad_insights_query_ad_insights", directInsightsId, outbound, label);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (windows.length > 0 && /attribution|invalid.*param|400/i.test(msg)) {
        const fallbackRes = await callZernioOp(
          "ad_insights_query_ad_insights",
          directInsightsId,
          args,
          label,
        );
        for (const r of findRowsArray(fallbackRes)) {
          r.__windowFallback = true;
        }
        return fallbackRes;
      }
      throw err;
    }
  };

  const adFields =
    "ad_id,ad_name,campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,cpm,cpc,ctr";
  let adSyncMode: "async_report" | "sync_get" = "sync_get";
  const fetchAdsViaAsyncReport = async (): Promise<Record<string, unknown>[] | null> => {
    if (!socialAccountId) return null;
    try {
      const createArgs = buildZernioAsyncReportArgs({
        socialAccountId,
        objectId: accountId,
        level: "ad",
        fields: adFields,
        datePreset:
          typeof rangeArgs.datePreset === "string"
            ? rangeArgs.datePreset
            : typeof (rangeArgs as Record<string, unknown>).date_preset === "string"
              ? String((rangeArgs as Record<string, unknown>).date_preset)
              : undefined,
        fromDate:
          typeof rangeArgs.fromDate === "string"
            ? rangeArgs.fromDate
            : typeof (rangeArgs as Record<string, unknown>).from_date === "string"
              ? String((rangeArgs as Record<string, unknown>).from_date)
              : undefined,
        toDate:
          typeof rangeArgs.toDate === "string"
            ? rangeArgs.toDate
            : typeof (rangeArgs as Record<string, unknown>).to_date === "string"
              ? String((rangeArgs as Record<string, unknown>).to_date)
              : undefined,
        windows: requestedWindows,
      });
      const created = await callZernioOp(
        "ad_insights_create_ad_insights_report",
        "",
        createArgs,
        "zernio-async-create",
      );
      const findReportId = (v: unknown): string => {
        if (!v || typeof v !== "object") return "";
        const o = v as Record<string, unknown>;
        const direct = o.reportRunId ?? o.report_run_id;
        if (typeof direct === "string" && direct.trim()) return direct.trim();
        for (const child of Object.values(o)) {
          if (child && typeof child === "object") {
            const nested = findReportId(child);
            if (nested) return nested;
          }
        }
        return "";
      };
      const reportRunId = findReportId(created);
      if (!reportRunId) {
        getLogger().warn("brand_warehouse.zernio_async_no_run_id", {
          "space.id": spaceId,
          adAccountId: accountId,
        });
        return null;
      }

      // Poll until Job Completed (up to 75s)
      let firstCompletedPage: unknown = null;
      for (let poll = 0; poll < 30; poll++) {
        if (poll > 0) await abortableDelay(2500, helper.allowedContext.signal);
        const res = await callZernioOp(
          "ad_insights_get_ad_insights_report",
          "",
          {
            report_run_id: reportRunId,
            account_id: socialAccountId,
            limit: 100,
          },
          `zernio-async-poll-${poll}`,
        );
        const findStatus = (v: unknown): string => {
          if (!v || typeof v !== "object") return "";
          const o = v as Record<string, unknown>;
          if (typeof o.status === "string" && o.status.trim()) return o.status.trim();
          for (const child of Object.values(o)) {
            if (child && typeof child === "object") {
              const nested = findStatus(child);
              if (nested) return nested;
            }
          }
          return "";
        };
        const st = findStatus(res);
        if (st === "Job Completed") {
          firstCompletedPage = res;
          break;
        }
        if (st === "Job Failed" || st === "Job Skipped") {
          getLogger().warn("brand_warehouse.zernio_async_failed", {
            "space.id": spaceId,
            adAccountId: accountId,
            reportRunId,
            status: st,
          });
          return null;
        }
      }
      if (!firstCompletedPage) {
        getLogger().warn("brand_warehouse.zernio_async_timeout", {
          "space.id": spaceId,
          adAccountId: accountId,
          reportRunId,
        });
        return null;
      }

      // Paginate every page of the completed async report using paginateZernioInsights!
      const paged = await paginateZernioInsights({
        initialLimit: 100,
        minLimit: 25,
        maxPages: 120,
        maxRetriesPerPage: 3,
        retryDelayMs: 350,
        fetchPage: async (limit, after, page) => {
          if (page === 1 && !after) return firstCompletedPage;
          return callZernioOp(
            "ad_insights_get_ad_insights_report",
            "",
            {
              report_run_id: reportRunId,
              account_id: socialAccountId,
              limit,
              ...(after ? { after } : {}),
            },
            `zernio-async-p${page}`,
          );
        },
      });
      adPagesFetched = paged.pagesFetched;
      adSyncMode = "async_report";
      if (paged.incomplete) {
        paginationIncomplete = true;
        paginationErrors.push(...paged.errors);
      }
      getLogger().info("brand_warehouse.zernio_async_completed", {
        "space.id": spaceId,
        adAccountId: accountId,
        reportRunId,
        rowsFetched: paged.rows.length,
        pagesFetched: paged.pagesFetched,
        incomplete: paged.incomplete,
      });
      return paged.rows;
    } catch (err) {
      getLogger().warn("brand_warehouse.zernio_async_err", {
        "space.id": spaceId,
        adAccountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  const fetchAllAdPages = async (): Promise<Record<string, unknown>[]> => {
    const asyncRows = await fetchAdsViaAsyncReport();
    if (asyncRows && asyncRows.length > 0) return asyncRows;
    const paged = await paginateZernioInsights({
      initialLimit: 100,
      minLimit: 25,
      maxPages: 80,
      maxRetriesPerPage: 3,
      retryDelayMs: 350,
      fetchPage: (limit, after, page) =>
        queryZernioInsights(
          {
            ...(socialAccountId ? { account_id: socialAccountId } : {}),
            objectId: accountId,
            level: "ad",
            ...rangeArgs,
            fields: adFields,
            limit,
            ...(after ? { after } : {}),
          },
          `zernio-ads-p${page}`,
        ),
    });
    adPagesFetched = paged.pagesFetched;
    if (paged.incomplete) {
      paginationIncomplete = true;
      paginationErrors.push(...paged.errors);
      getLogger().warn("brand_warehouse.zernio_ad_pagination_incomplete", {
        "space.id": spaceId,
        adAccountId: accountId,
        rowsFetched: paged.rows.length,
        pagesFetched: paged.pagesFetched,
        repeatedCursor: paged.repeatedCursor,
        hitPageCap: paged.hitPageCap,
        errors: paged.errors.slice(0, 5),
      });
    }
    return paged.rows;
  };

  const [accountTotalsRaw, adRawRows, dailyRaw] = await Promise.all([
    queryZernioInsights(
      {
        ...(socialAccountId ? { account_id: socialAccountId } : {}),
        objectId: accountId,
        level: "account",
        ...rangeArgs,
        fields: "spend,impressions,clicks,actions,action_values,cpm,cpc,ctr",
        limit: 50,
      },
      "zernio-acct-totals",
    ).catch((err) => {
      getLogger().warn("brand_warehouse.zernio_insights_err", {
        "space.id": spaceId,
        adAccountId: accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return preFetchedTotalRows ?? null;
    }),
    fetchAllAdPages(),
    bestEffort(
      "queryZernioInsights",
      queryZernioInsights(
        {
          ...(socialAccountId ? { account_id: socialAccountId } : {}),
          objectId: accountId,
          level: "account",
          ...rangeArgs,
          timeIncrement: "1",
          fields: "spend,impressions,clicks,actions,date_start,date_stop",
          limit: 100,
        },
        "zernio-acct-daily",
      ),
    ),
  ]);

  // Fetch raw creative payloads (copy, headline, CTA, media URL, native dimensions) dynamically via Zernio
  const creativeByAdId = new Map<string, CreativeDetailSnapshot>();
  try {
    const adsListTools = await helper.searchInstalled("ads_list", "zernio-ads-list");
    const adsListToolId =
      resolveId(adsListTools, "ads_list_ads") ||
      resolveId(adsListTools, "ad_campaigns_list_ads") ||
      resolveId(allZernio, "ads_list_ads") ||
      "";
    const creativeOps = adsListToolId
      ? ["ads_list_ads"]
      : ["ads_list_ads", "ad_campaigns_list_ads"];
    for (const opName of creativeOps) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const adsListRaw = await bestEffort(
          "callZernioOp",
          callZernioOp(
            opName,
            adsListToolId,
            {
              ...(socialAccountId ? { account_id: socialAccountId } : {}),
              objectId: accountId,
              adAccountId: accountId,
              limit: 200,
              ...(cursor ? { after: cursor } : {}),
            },
            "zernio-ads-meta-" + seen.size,
          ),
        );
        const items = findRowsArray(adsListRaw);
        for (const item of items) {
          const aid = String(item.ad_id ?? item.id ?? "").trim();
          if (!aid) continue;
          creativeByAdId.set(aid, extractMetaCreativeSnapshot(item));
        }
        cursor = extractNextCursor(adsListRaw);
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (creativeByAdId.size > 0) break;
    }
  } catch {
    // Graceful fallback: creative payload tool unavailable in this Space
  }

  const accountActionRows: Array<Record<string, unknown>> = [];
  const observedMetaWindows = new Set<string>();
  const accountTotalRows: Array<Record<string, unknown>> = findRowsArray(accountTotalsRaw).map(
    (r) => {
      const bd = extractMetaActionBreakdown(r);
      const spend = Math.round(asNumber(r.spend) * 100) / 100;
      for (const act of bd.actions) {
        for (const wk of Object.keys(act.windows ?? {})) observedMetaWindows.add(wk);
        accountActionRows.push({
          account_id: accountId,
          window_start: windowStart,
          window_end: windowEnd,
          action_type: act.action_type,
          value: act.value,
          value_7d_click: act.windows?.["7d_click"] ?? null,
          value_1d_view: act.windows?.["1d_view"] ?? null,
          value_1d_click: act.windows?.["1d_click"] ?? null,
          value_28d_click: act.windows?.["28d_click"] ?? null,
          windows_json: JSON.stringify(act.windows ?? {}),
        });
      }
      return {
        account_id: accountId,
        window_start: windowStart,
        window_end: windowEnd,
        spend,
        impressions: asNumber(r.impressions),
        clicks: asNumber(r.clicks),
        conversions: bd.conversions,
        cac_status: bd.cacStatus,
        metric_name: bd.metricName ?? "",
        attribution_window: bd.attributionWindow ?? "",
        conversions_purchase: bd.conversionsPurchase,
        conversions_subscribe: bd.conversionsSubscribe,
        conversions_custom: bd.conversionsCustom,
        primary_action_type: bd.primaryActionType,
        cac:
          bd.cacAllowed && bd.conversions != null && bd.conversions > 0
            ? Math.round((spend / bd.conversions) * 100) / 100
            : null,
      };
    },
  );

  // Coverage recovery: if single-account level="ad" returned <95% of account spend,
  // paginate level="campaign" and paginate level="ad" per spending campaign in parallel!
  const acctSpendCheck = accountTotalRows.reduce((s, r) => s + asNumber(r.spend), 0);
  const initialAdSpend = adRawRows.reduce((s, r) => s + asNumber(r.spend), 0);
  let allAdRawRows = adRawRows;
  if (paginationIncomplete || (acctSpendCheck > 0 && initialAdSpend / acctSpendCheck < 0.98)) {
    const campMap = new Map<string, { id: string; spend: number }>();
    let campCursor: string | undefined;
    for (let cp = 0; cp < 10; cp++) {
      const campRaw = await bestEffort(
        "callZernioOp",
        callZernioOp(
          "ad_insights_query_ad_insights",
          directInsightsId,
          {
            ...(socialAccountId ? { account_id: socialAccountId } : {}),
            objectId: accountId,
            level: "campaign",
            ...rangeArgs,
            fields: "campaign_id,campaign_name,spend",
            limit: 100,
            ...(campCursor ? { after: campCursor } : {}),
          },
          `zernio-campaigns-p${cp}`,
        ),
      );
      const cRows = findRowsArray(campRaw);
      if (cRows.length === 0) break;
      for (const c of cRows) {
        const id = String(c.campaign_id ?? c.id ?? "").trim();
        const spend = asNumber(c.spend);
        if (id && spend > 0) campMap.set(id, { id, spend });
      }
      const nextC = extractNextCursor(campRaw);
      if (!nextC || nextC === campCursor) break;
      campCursor = nextC;
    }
    const topCampaigns = [...campMap.values()].sort((a, b) => b.spend - a.spend).slice(0, 40);
    if (topCampaigns.length > 0) {
      const merged = new Map<string, Record<string, unknown>>();
      for (const r of adRawRows) {
        merged.set(String(r.ad_id ?? r.adId ?? r.id ?? `init_${merged.size}`), r);
      }
      const fetchCampaignAdPages = async (
        campId: string,
      ): Promise<{ rows: Record<string, unknown>[]; pages: number }> => {
        const collected: Record<string, unknown>[] = [];
        let cursor: string | undefined;
        let pages = 0;
        for (let page = 0; page < 10; page++) {
          const res = await bestEffort(
            "queryZernioInsights",
            queryZernioInsights(
              {
                ...(socialAccountId ? { account_id: socialAccountId } : {}),
                objectId: campId,
                level: "ad",
                ...rangeArgs,
                fields: adFields,
                limit: 100,
                ...(cursor ? { after: cursor } : {}),
              },
              `zernio-camp-${campId}-p${page}`,
            ),
          );
          pages += 1;
          const rows = findRowsArray(res);
          if (rows.length === 0) break;
          collected.push(...rows);
          const next = extractNextCursor(res);
          if (!next || next === cursor) break;
          cursor = next;
        }
        return { rows: collected, pages };
      };
      const campResults: Array<{ rows: Record<string, unknown>[]; pages: number }> = [];
      const CONCURRENCY = 4;
      for (let i = 0; i < topCampaigns.length; i += CONCURRENCY) {
        const chunk = topCampaigns.slice(i, i + CONCURRENCY);
        const batch = await Promise.all(
          chunk.map(async (c) => {
            const first = await fetchCampaignAdPages(c.id);
            if (first.rows.length > 0) return first;
            await abortableDelay(350, helper.allowedContext.signal);
            return fetchCampaignAdPages(c.id);
          }),
        );
        campResults.push(...batch);
      }
      for (const { rows, pages } of campResults) {
        adPagesFetched += pages;
        for (const r of rows) {
          const key = String(r.ad_id ?? r.adId ?? r.id ?? `camp_${merged.size}`);
          const prior = merged.get(key);
          merged.set(key, {
            ...r,
            campaign_id: r.campaign_id ?? r.campaignId ?? prior?.campaign_id ?? prior?.campaignId,
            adset_id: r.adset_id ?? r.adsetId ?? prior?.adset_id ?? prior?.adsetId,
          });
        }
      }
      allAdRawRows = [...merged.values()];
    }
  }

  return {
    dailyRaw,
    accountTotalsRaw,
    accountId,
    adPagesFetched,
    paginationIncomplete,
    adSyncMode,
    creativeByAdId,
    accountActionRows,
    observedMetaWindows,
    accountTotalRows,
    allAdRawRows,
  };
}
