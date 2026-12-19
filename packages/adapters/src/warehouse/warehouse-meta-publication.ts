import type { CreativeAssetInput, CreativeEnrichmentRecord } from "@rakazo/core";
import {
  computeCreativeAssetKey,
  computeOntologyMetricSignature,
  deriveAspectRatioFromDimensions,
  enrichCreativeAsset,
  evaluateBrandOntology,
  evaluateCreativeEnrichment,
  evaluateDataPlaneIntegrity,
  isCatchAllConversionBucket,
  resolveCreativeDeliveryIdentity,
  selectUnenrichedUniqueAssets,
} from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import { saveCanonicalAngles, submitOntologyProposal } from "./brand-ontology-store.js";
import type { BrandTableManifestEntry } from "./brand-warehouse.js";
import { getBrandWarehouseManifest, writeBrandParquetTable } from "./brand-warehouse.js";
import {
  classifyUniqueCreativesWithLlm,
  DEFAULT_CREATIVE_ENRICH_BACKGROUND_BUDGET_MS,
  DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS,
  discoverBrandCanonicalAngles,
  MAX_CREATIVE_ENRICH_SYNC_BATCH,
} from "./creative-semantics-worker.js";
import { landingPageKey } from "./observed-revenue.js";
import {
  activeCreativeBackfillSpaces,
  appendCreativeEnrichmentCheckpoint,
  loadExistingCreativeEnrichmentCache,
} from "./warehouse-checkpoints.js";
import type { DiscoveredConnectorHelper } from "./warehouse-connector.js";
import { asNumber, findRowsArray } from "./warehouse-connector.js";
import {
  computeCoverageCompleteness,
  extractMetaActionBreakdown,
  extractRawMetaActions,
} from "./warehouse-insights.js";
import { fetchMetaReport } from "./warehouse-meta-report.js";
/** Direct Meta Ads Manager deep link for an ad, or empty string if either ID is missing. */
export function metaAdManagerUrl(accountId: string, adId: string): string {
  const numericAccount = accountId.replace(/^act_/, "").trim();
  const cleanAdId = adId.trim();
  if (!numericAccount || !cleanAdId) return "";
  return `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${encodeURIComponent(numericAccount)}&selected_ad_ids=${encodeURIComponent(cleanAdId)}`;
}

export async function syncZernioMetaToWarehouse(
  helper: DiscoveredConnectorHelper,
  spaceId: string,
  windowStart: string,
  windowEnd: string,
  ctx: RunContext,
  posthogDone: Promise<unknown> = Promise.resolve(),
): Promise<BrandTableManifestEntry[]> {
  const report = await fetchMetaReport(helper, spaceId, windowStart, windowEnd);
  if (!report) return [];
  const {
    accountTotalsRaw,
    dailyRaw,
    accountId,
    adPagesFetched,
    paginationIncomplete,
    adSyncMode,
    creativeByAdId,
    accountActionRows,
    observedMetaWindows,
    accountTotalRows,
    allAdRawRows,
  } = report;

  // Incremental write-time asset-hash cache: reuse already-classified unique creative assets
  const enrichmentCache = await loadExistingCreativeEnrichmentCache(spaceId);
  const creativeInputs: CreativeAssetInput[] = allAdRawRows.map((r) => {
    const adId = String(r.ad_id ?? r.adId ?? r.id ?? "");
    const detail = creativeByAdId.get(adId);
    return {
      adId,
      adName: String(r.ad_name ?? r.adName ?? r.name ?? ""),
      campaignName: String(r.campaign_name ?? r.campaignName ?? ""),
      adsetName: String(r.adset_name ?? r.adsetName ?? ""),
      creativeId: detail?.creativeId ?? (String(r.creative_id ?? "").trim() || undefined),
      creativeTitle: detail?.creativeTitle,
      creativeBody: detail?.creativeBody,
      creativeCta: detail?.creativeCta,
      linkUrl: detail?.linkUrl,
      mediaUrl: detail?.mediaUrl,
      objectType: detail?.objectType,
      mediaWidth: detail?.mediaWidth,
      mediaHeight: detail?.mediaHeight,
      publisherId:
        detail?.publisherId ??
        (String(r.instagram_actor_id ?? r.actor_id ?? r.publisher_id ?? "").trim() || undefined),
      sponsorId:
        detail?.sponsorId ??
        (String(
          r.branded_content_sponsor_page_id ?? r.sponsor_id ?? r.partnership_code ?? "",
        ).trim() ||
          undefined),
      identityType: detail?.identityType ?? (String(r.identity_type ?? "").trim() || undefined),
      spend: asNumber(r.spend),
    };
  });

  // Skip genuinely classified assets, while allowing closed_taxonomy_fallback records to upgrade
  // if newly fetched creative copy/media becomes available for the same asset_key.
  const keysWithFreshContent = new Set<string>();
  for (const asset of creativeInputs) {
    if (
      asset.creativeTitle?.trim() ||
      asset.creativeBody?.trim() ||
      asset.creativeCta?.trim() ||
      asset.mediaUrl?.trim()
    ) {
      keysWithFreshContent.add(computeCreativeAssetKey(asset));
    }
  }
  const classifiedKeys = new Set<string>();
  for (const [k, v] of enrichmentCache.entries()) {
    const hasDeliveryIdentity = Boolean(v.deliveryIdentity && v.deliveryIdentity !== "Unknown");
    if (
      hasDeliveryIdentity &&
      v.format !== "Unknown" &&
      (v.provenance === "multimodal_llm" ||
        v.provenance === "brand_ontology_override" ||
        (v.provenance === "closed_taxonomy_fallback" &&
          (v.contentFetched || !keysWithFreshContent.has(k))))
    ) {
      classifiedKeys.add(k);
    }
  }
  const { uniqueAssets, totalAds, uniqueCount } = selectUnenrichedUniqueAssets(
    creativeInputs,
    classifiedKeys,
  );
  const nowIso = new Date().toISOString();

  // Collect all observed attribution windows across ad rows too
  for (const r of allAdRawRows) {
    for (const act of extractRawMetaActions(r)) {
      for (const wk of Object.keys(act.windows ?? {})) observedMetaWindows.add(wk);
    }
  }

  // Wait for PostHog anchor_truth proposal (already running in parallel) before reconciling Meta Ads ontology
  await bestEffort("pending work", posthogDone);
  let brandOntology = await submitOntologyProposal(spaceId, {
    connector: "meta_ads",
    role: "ad_channel",
    proposedAt: nowIso,
    accountId,
    availableAttributionWindows: [...observedMetaWindows],
    conversionCandidates: accountActionRows.map((a) => {
      const rawAction = String(a.action_type ?? "");
      let winCounts: Record<string, number> | undefined;
      try {
        const parsed = JSON.parse(String(a.windows_json ?? "{}"));
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
          winCounts = parsed as Record<string, number>;
        }
      } catch {}
      return {
        rawAction,
        totalCount: asNumber(a.value),
        ...(winCounts ? { windowCounts: winCounts } : {}),
        isCatchAllBucket: isCatchAllConversionBucket(rawAction),
      };
    }),
  });

  // One-time closed taxonomy discovery (5–8 canonical angles shared across all ad channels)
  if (brandOntology.canonicalAngles.length === 0 && creativeInputs.length > 0) {
    const topBySpend = [...creativeInputs]
      .sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0))
      .slice(0, 40);
    const discovered = await discoverBrandCanonicalAngles(ctx, topBySpend);
    if (discovered.length > 0) {
      brandOntology = await saveCanonicalAngles(spaceId, discovered);
    }
  }

  const metaMapping = brandOntology.acquisitionMappings.meta_ads;
  const metaMetricSignature = computeOntologyMetricSignature(brandOntology, "meta_ads");
  const governedMetaAction =
    metaMapping && metaMapping.status === "operator_confirmed" && metaMapping.rawAction
      ? metaMapping.rawAction
      : undefined;
  const governedMetaWindow = metaMapping?.attributionWindow?.trim().toLowerCase() ?? "";
  const hasWindowInRows = (rows: readonly Record<string, unknown>[]): boolean => {
    if (!governedMetaWindow) return false;
    if (governedMetaWindow === "default") return true;
    const wins = new Set<string>();
    for (const r of rows) {
      for (const act of extractRawMetaActions(r)) {
        for (const wk of Object.keys(act.windows ?? {})) wins.add(wk.toLowerCase());
      }
    }
    if (wins.has(governedMetaWindow)) return true;
    if (governedMetaWindow === "7d_click_1d_view" && wins.has("7d_click") && wins.has("1d_view")) {
      return true;
    }
    return false;
  };
  const accountTotalsRawRows = findRowsArray(accountTotalsRaw);
  const dailyRawRows = findRowsArray(dailyRaw);
  const accountHasWindow = hasWindowInRows(accountTotalsRawRows);
  const adsHaveWindow = hasWindowInRows(allAdRawRows);
  const dailyHasWindow = hasWindowInRows(dailyRawRows);
  const payloadHasRequestedWindow = adsHaveWindow || accountHasWindow;

  // Re-apply governed Meta metric & attribution window strictly to accountTotalRows (account-scoped!)
  for (let i = 0; i < accountTotalRows.length; i++) {
    const rawRow = accountTotalsRawRows[i];
    if (!rawRow) continue;
    const calBd = extractMetaActionBreakdown(rawRow, metaMapping, {
      payloadHasRequestedWindow: accountHasWindow,
      accountId,
    });
    const row = accountTotalRows[i]!;
    const spend = asNumber(row.spend);
    row.conversions = calBd.conversions;
    row.cac_status = calBd.cacStatus;
    row.metric_name = calBd.metricName ?? "";
    row.attribution_window = calBd.attributionWindow ?? "";
    row.primary_action_type = calBd.primaryActionType;
    row.cac =
      calBd.cacAllowed && calBd.conversions != null && calBd.conversions > 0
        ? Math.round((spend / calBd.conversions) * 100) / 100
        : null;
  }

  // Re-queue any cached classifications whose angle falls outside the brand's locked canonicalAngles taxonomy
  let batchPool = uniqueAssets;
  if (brandOntology.canonicalAngles.length > 0) {
    const allowedSet = new Set(
      brandOntology.canonicalAngles.map((a) => a.canonicalAngle.trim().toLowerCase()),
    );

    const staleKeys = new Set<string>();
    for (const [k, v] of enrichmentCache.entries()) {
      if (
        (v.provenance === "multimodal_llm" || v.provenance === "closed_taxonomy_fallback") &&
        !allowedSet.has(v.angle.trim().toLowerCase())
      ) {
        staleKeys.add(k);
        classifiedKeys.delete(k);
      }
    }
    if (staleKeys.size > 0) {
      batchPool = selectUnenrichedUniqueAssets(creativeInputs, classifiedKeys).uniqueAssets;
    }
  }
  const closedOntology = {
    primaryConversionAction: governedMetaAction,
    canonicalAngles: brandOntology.canonicalAngles,
    brandHandles: brandOntology.brandHandles,
    canonicalDeliveryIdentities: brandOntology.canonicalDeliveryIdentities,
  };
  const assetByKey = new Map<string, CreativeAssetInput>();
  for (const item of batchPool) assetByKey.set(item.assetKey, item.asset);

  // Bounded fast synchronous pass (checkpointing every completed batch to disk immediately)
  // so Slack stays fast while durable background backfill drains any remaining unseen assets to 0 pending.
  const immediateBatch = batchPool.slice(0, MAX_CREATIVE_ENRICH_SYNC_BATCH);
  const llmResults = await classifyUniqueCreativesWithLlm(
    ctx,
    immediateBatch,
    brandOntology.canonicalAngles,
    {
      budgetMs: DEFAULT_CREATIVE_ENRICH_SYNC_BUDGET_MS,
      onBatchComplete: async (batchMap) => {
        const recs: CreativeEnrichmentRecord[] = [];
        for (const [k, llm] of batchMap.entries()) {
          const asset = assetByKey.get(k);
          if (!asset) continue;
          recs.push(
            enrichCreativeAsset(asset, {
              llmClassification: llm,
              ontology: closedOntology,
              nowIso,
            }),
          );
        }
        await appendCreativeEnrichmentCheckpoint(spaceId, recs);
      },
    },
  );
  for (const { assetKey, asset } of batchPool) {
    const llm = llmResults.get(assetKey);
    const existing = enrichmentCache.get(assetKey);
    if (
      !llm &&
      existing &&
      (existing.provenance === "multimodal_llm" ||
        existing.provenance === "brand_ontology_override" ||
        existing.provenance === "closed_taxonomy_fallback")
    ) {
      // Preserve previously classified angle/hook/format while background backfill fills missing deliveryIdentity
      continue;
    }
    enrichmentCache.set(
      assetKey,
      enrichCreativeAsset(asset, {
        llmClassification: llm,
        ontology: closedOntology,
        nowIso,
      }),
    );
  }
  const remainingForBackground = batchPool.filter(({ assetKey }) => {
    const rec = enrichmentCache.get(assetKey);
    const hasDeliveryIdentity = Boolean(
      rec?.deliveryIdentity && rec.deliveryIdentity !== "Unknown",
    );
    return (
      !rec ||
      !hasDeliveryIdentity ||
      rec?.format === "Unknown" ||
      (rec.provenance !== "multimodal_llm" &&
        rec.provenance !== "brand_ontology_override" &&
        rec.provenance !== "closed_taxonomy_fallback")
    );
  });

  const evalCRecords: Array<CreativeEnrichmentRecord & { spend?: number }> = [];
  const adActionRows: Array<Record<string, unknown>> = [];
  let totalAdLevelSpend = 0;
  let totalPublishedMetaConversions = 0;
  let totalPublishedMetaCacRows = 0;
  const adRows = allAdRawRows.map((r, idx) => {
    const asset = creativeInputs[idx]!;
    const assetKey = computeCreativeAssetKey(asset);
    const cached =
      enrichmentCache.get(assetKey) ??
      enrichCreativeAsset(asset, { ontology: closedOntology, nowIso });
    const nativeAr = deriveAspectRatioFromDimensions(asset.mediaWidth, asset.mediaHeight);
    const adDelivery = resolveCreativeDeliveryIdentity(asset, {
      llmDeliveryIdentity: cached.deliveryIdentity,
      ontology: closedOntology,
    });
    const enriched: CreativeEnrichmentRecord = {
      ...cached,
      adId: asset.adId,
      aspectRatio: nativeAr !== "Unknown" ? nativeAr : cached.aspectRatio,
      deliveryIdentity:
        adDelivery.deliveryIdentity !== "Unknown"
          ? adDelivery.deliveryIdentity
          : cached.deliveryIdentity,
      deliveryIdentityProvenance:
        adDelivery.deliveryIdentity !== "Unknown"
          ? adDelivery.deliveryIdentityProvenance
          : cached.deliveryIdentityProvenance,
    };
    const bd = extractMetaActionBreakdown(r, metaMapping, {
      payloadHasRequestedWindow: adsHaveWindow && !r.__windowFallback,
      accountId,
    });
    if (bd.conversions != null) totalPublishedMetaConversions += bd.conversions;
    const spend = Math.round(asNumber(r.spend) * 100) / 100;
    const cac =
      bd.cacAllowed && bd.conversions != null && bd.conversions > 0
        ? Math.round((spend / bd.conversions) * 100) / 100
        : null;
    if (cac != null) totalPublishedMetaCacRows += 1;
    totalAdLevelSpend += spend;
    evalCRecords.push({ ...enriched, spend });

    for (const act of bd.actions) {
      adActionRows.push({
        ad_id: asset.adId,
        ad_name: asset.adName,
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
      ad_id: asset.adId,
      ad_url: metaAdManagerUrl(accountId, asset.adId),
      asset_key: assetKey,
      landing_page: landingPageKey(asset.linkUrl),
      link_url: asset.linkUrl ?? "",
      campaign_id: String(r.campaign_id ?? r.campaignId ?? ""),
      adset_id: String(r.adset_id ?? r.adsetId ?? ""),
      ad_name: asset.adName,
      campaign_name: asset.campaignName ?? "",
      adset_name: asset.adsetName ?? "",
      date_start: String(r.date_start ?? r.dateStart ?? ""),
      date_stop: String(r.date_stop ?? r.dateStop ?? ""),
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
      cac,
      zero_conv_waste: !bd.cacAllowed ? null : bd.conversions === 0 && spend > 0 ? spend : 0,
      angle: enriched.angle,
      hook: enriched.hook,
      format: enriched.format,
      offer: enriched.offer,
      creator: enriched.creator,
      aspect_ratio: enriched.aspectRatio,
      delivery_identity: enriched.deliveryIdentity ?? "Unknown",
      delivery_identity_provenance: enriched.deliveryIdentityProvenance ?? "unclassified",
      angle_source: enriched.provenance,
      angle_confidence: enriched.confidence,
      evidence_quote: enriched.evidenceQuote,
      content_fetched: enriched.contentFetched,
    };
  });

  const accountSpendTotal = accountTotalRows.reduce((s, r) => s + asNumber(r.spend), 0);
  const evalD = evaluateDataPlaneIntegrity({
    accountSpend: accountSpendTotal,
    adLevelSpend: totalAdLevelSpend,
    adRowCount: adRows.length,
    adActionsCount: adActionRows.length,
    rawCreativesFetched: creativeByAdId.size,
    spendingAdsCount: adRows.filter((r) => r.spend > 0).length,
    pagesFetched: adPagesFetched,
  });
  const accountGovernedConversions = accountTotalRows.reduce<number | null>((acc, r) => {
    const c = (r as Record<string, unknown>).conversions;
    if (typeof c !== "number" || !Number.isFinite(c)) return acc;
    return (acc ?? 0) + c;
  }, null);
  const adLevelGovernedConversions = adRows.reduce<number | null>((acc, r) => {
    const c = r.conversions;
    if (typeof c !== "number" || !Number.isFinite(c)) return acc;
    return (acc ?? 0) + c;
  }, null);
  const completeness = computeCoverageCompleteness({
    accountSpend: accountSpendTotal,
    adLevelSpend: totalAdLevelSpend,
    accountConversions: accountGovernedConversions,
    adLevelConversions: adLevelGovernedConversions,
    paginationIncomplete,
  });
  for (const row of accountTotalRows) {
    (row as Record<string, unknown>).ad_level_spend_captured =
      Math.round(totalAdLevelSpend * 100) / 100;
    (row as Record<string, unknown>).spend_coverage_ratio = completeness.spendCoverageRatio;
    (row as Record<string, unknown>).ad_level_conversions_captured = adLevelGovernedConversions;
    (row as Record<string, unknown>).conversion_coverage_ratio =
      completeness.conversionCoverageRatio;
    (row as Record<string, unknown>).coverage_complete = completeness.coverageComplete;
    (row as Record<string, unknown>).pagination_incomplete = paginationIncomplete;
    (row as Record<string, unknown>).sync_mode = adSyncMode;
  }
  getLogger().info("brand_warehouse.eval_d", {
    spaceId,
    passed: evalD.passed,
    spendCoverageRatio: evalD.spendCoverageRatio,
    accountSpend: evalD.accountSpend,
    adLevelSpend: evalD.adLevelSpend,
    adRowCount: evalD.adRowCount,
    pagesFetched: evalD.pagesFetched,
    rawCreativesFetched: creativeByAdId.size,
    hardFails: evalD.hardFails,
  });

  const evalC = evaluateCreativeEnrichment(evalCRecords, {
    minEnrichedSpendPct: 1,
    requireZeroPending: true,
    requireZeroNewCandidate: brandOntology.canonicalAngles.length > 0,
    requireZeroUnclassifiedDeliveryIdentity: true,
    requireZeroUnknownFormat: true,
  });
  getLogger().info("brand_warehouse.eval_c", {
    spaceId,
    totalAds,
    uniqueAssets: uniqueCount,
    newlyClassifiedLlm: llmResults.size,
    pendingAdsCount: evalC.pendingAdsCount,
    pendingSpendPct: evalC.pendingSpendPct,
    newCandidateAdsCount: evalC.newCandidateAdsCount,
    unknownFormatCount: evalC.unknownFormatCount,
    unclassifiedDeliveryIdentityCount: evalC.unclassifiedDeliveryIdentityCount,
    passed: evalC.passed,
    evidenceGroundingRate: evalC.evidenceGroundingRate,
    contentCoverageRate: evalC.contentCoverageRate,
    enrichedSpendPct: evalC.enrichedSpendPct,
    hardFails: evalC.hardFails,
  });

  const enrichmentTableRows = [...enrichmentCache.values()].map((e) => ({
    asset_key: e.assetKey,
    ad_id: e.adId,
    creative_id: e.creativeId,
    angle: e.angle,
    hook: e.hook,
    format: e.format,
    offer: e.offer,
    creator: e.creator,
    aspect_ratio: e.aspectRatio,
    delivery_identity: e.deliveryIdentity ?? "Unknown",
    delivery_identity_provenance: e.deliveryIdentityProvenance ?? "unclassified",
    provenance: e.provenance,
    confidence: e.confidence,
    evidence_quote: e.evidenceQuote,
    content_fetched: e.contentFetched,
    creative_title: e.creativeTitle,
    creative_body: e.creativeBody,
    enriched_at: e.enrichedAt,
  }));

  const dailyRows = dailyRawRows.map((r) => {
    const bd = extractMetaActionBreakdown(r, metaMapping, {
      payloadHasRequestedWindow: dailyHasWindow,
      accountId,
    });
    const spend = Math.round(asNumber(r.spend) * 100) / 100;
    return {
      date_start: String(r.date_start ?? ""),
      date_stop: String(r.date_stop ?? ""),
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
  });

  const writes: Promise<BrandTableManifestEntry>[] = [];
  if (accountTotalRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "account_totals",
        rows: accountTotalRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (adRows.length > 0) {
    const campaigns = new Map<string, Record<string, unknown>>();
    const adsets = new Map<string, Record<string, unknown>>();
    for (const [index, ad] of adRows.entries()) {
      const raw = allAdRawRows[index]!;
      if (ad.campaign_id)
        campaigns.set(ad.campaign_id, {
          account_id: accountId,
          campaign_id: ad.campaign_id,
          campaign_name: ad.campaign_name,
          daily_budget: raw.campaign_daily_budget ?? null,
          objective: raw.objective ?? null,
        });
      if (ad.adset_id)
        adsets.set(ad.adset_id, {
          account_id: accountId,
          campaign_id: ad.campaign_id,
          adset_id: ad.adset_id,
          adset_name: ad.adset_name,
          daily_budget: raw.adset_daily_budget ?? null,
          optimization_goal: raw.optimization_goal ?? null,
          learning_status: raw.learning_status ?? null,
        });
    }
    for (const [table, rows] of [
      ["campaign_structure", campaigns],
      ["adset_structure", adsets],
    ] as const) {
      writes.push(
        writeBrandParquetTable({
          spaceId,
          source: "meta",
          table,
          rows: [...rows.values()],
          windowStart,
          windowEnd,
          ontologyMetricSignature: metaMetricSignature,
        }),
      );
    }
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "ad_insights",
        rows: adRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (enrichmentTableRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "creative_enrichments",
        rows: enrichmentTableRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (accountActionRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "account_actions",
        rows: accountActionRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (adActionRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "ad_actions",
        rows: adActionRows,
        windowStart,
        windowEnd,
      }),
    );
  }
  if (creativeByAdId.size > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "raw_creatives",
        rows: [...creativeByAdId.entries()].map(([ad_id, c]) => ({
          ad_id,
          creative_id: c.creativeId ?? "",
          title: c.creativeTitle ?? "",
          body: c.creativeBody ?? "",
          call_to_action: c.creativeCta ?? "",
          link_url: c.linkUrl ?? "",
          media_url: c.mediaUrl ?? "",
          object_type: c.objectType ?? "",
          width: c.mediaWidth ?? null,
          height: c.mediaHeight ?? null,
        })),
        windowStart,
        windowEnd,
      }),
    );
  }
  const evalO = evaluateBrandOntology({
    ontology: brandOntology,
    publishedChannelConversions: { meta_ads: totalPublishedMetaConversions },
    publishedChannelCacRows: { meta_ads: totalPublishedMetaCacRows },
    publishedAttributionWindows: {
      meta_ads: payloadHasRequestedWindow ? (metaMapping?.attributionWindow ?? null) : null,
    },
    manifestSignatures: { meta_ads: metaMetricSignature },
    assignedAngles: evalCRecords.map((r) => r.angle),
  });
  getLogger().info("brand_warehouse.eval_o", {
    spaceId,
    passed: evalO.passed,
    governedConnectors: evalO.governedConnectors,
    uncalibratedConnectors: evalO.uncalibratedConnectors,
    canonicalAngleCount: evalO.canonicalAngleCount,
    metaMetric: metaMapping?.metricName ?? "uncalibrated",
    metaAction: governedMetaAction ?? "uncalibrated",
    metaAttributionWindow: metaMapping?.attributionWindow ?? "none",
    metaStatus: metaMapping?.status ?? "uncalibrated",
    payloadHasRequestedWindow,
    observedMetaWindows: [...observedMetaWindows],
    anchorConnector: brandOntology.anchorTruth?.connector ?? "none",
    anchorEvent: brandOntology.anchorTruth?.rawEvent ?? "none",
    anchorCount: brandOntology.anchorTruth?.lastObservedCount ?? 0,
    hardFails: evalO.hardFails,
  });

  const ontologyRows = Object.values(brandOntology.acquisitionMappings).map((m) => ({
    connector: m.connector,
    metric_name: m.metricName ?? "",
    raw_action: m.rawAction ?? "",
    attribution_window: m.attributionWindow ?? "",
    account_id: m.scope?.accountId ?? "",
    status: m.status,
    defined_by: m.definedBy ?? "",
    definition_version: m.definitionVersion ?? "",
    reason: m.reason ?? "",
    observed_windows: (
      brandOntology.proposals[m.connector]?.availableAttributionWindows ?? []
    ).join(","),
    anchor_connector: brandOntology.anchorTruth?.connector ?? "",
    anchor_event: brandOntology.anchorTruth?.rawEvent ?? "",
    anchor_count: brandOntology.anchorTruth?.lastObservedCount ?? 0,
    canonical_angles: brandOntology.canonicalAngles.map((a) => a.canonicalAngle).join(" | "),
    updated_at: brandOntology.updatedAt,
  }));
  if (ontologyRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "brand",
        table: "ontology",
        rows: ontologyRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  if (dailyRows.length > 0) {
    writes.push(
      writeBrandParquetTable({
        spaceId,
        source: "meta",
        table: "daily_insights",
        rows: dailyRows,
        windowStart,
        windowEnd,
        ontologyMetricSignature: metaMetricSignature,
      }),
    );
  }
  const written = await Promise.all(writes);
  const initialAdInsightsEntry = written.find(
    (entry) => entry.source === "meta" && entry.table === "ad_insights",
  );
  const initialAdSyncedAt = initialAdInsightsEntry?.syncedAt;

  // Durable background drain: if the bounded synchronous pass left pending assets, keep classifying
  // in bounded continuation passes with per-batch JSONL checkpointing until pending reaches 0 or no progress is made.
  if (remainingForBackground.length > 0 && !activeCreativeBackfillSpaces.has(spaceId)) {
    activeCreativeBackfillSpaces.add(spaceId);
    const bgAssetByKey = new Map(assetByKey);
    const bgCache = new Map(enrichmentCache);
    const bgAdRows = adRows.map((row) => ({ ...row }));
    const bgCanonicalAngles = [...brandOntology.canonicalAngles];
    void (async () => {
      try {
        let pendingQueue = [...remainingForBackground];
        let totalClassified = 0;
        for (let pass = 0; pass < 3 && pendingQueue.length > 0; pass++) {
          const passResults = await classifyUniqueCreativesWithLlm(
            ctx,
            pendingQueue,
            bgCanonicalAngles,
            {
              budgetMs: DEFAULT_CREATIVE_ENRICH_BACKGROUND_BUDGET_MS,
              onBatchComplete: async (batchMap) => {
                const recs: CreativeEnrichmentRecord[] = [];
                const batchIso = new Date().toISOString();
                for (const [k, llm] of batchMap.entries()) {
                  const asset = bgAssetByKey.get(k);
                  if (!asset) continue;
                  const rec = enrichCreativeAsset(asset, {
                    llmClassification: llm,
                    ontology: closedOntology,
                    nowIso: batchIso,
                  });
                  bgCache.set(k, rec);
                  recs.push(rec);
                }
                await appendCreativeEnrichmentCheckpoint(spaceId, recs);
              },
            },
          );
          if (passResults.size === 0) break;
          totalClassified += passResults.size;
          const passIso = new Date().toISOString();
          for (const { assetKey, asset } of pendingQueue) {
            const llm = passResults.get(assetKey);
            if (!llm) continue;
            bgCache.set(
              assetKey,
              enrichCreativeAsset(asset, {
                llmClassification: llm,
                ontology: closedOntology,
                nowIso: passIso,
              }),
            );
          }
          for (const row of bgAdRows) {
            const rec = bgCache.get(String(row.asset_key ?? ""));
            if (!rec) continue;
            row.angle = rec.angle;
            row.hook = rec.hook;
            row.format = rec.format;
            row.offer = rec.offer;
            row.creator = rec.creator;
            if (row.aspect_ratio === "Unknown" && rec.aspectRatio !== "Unknown") {
              row.aspect_ratio = rec.aspectRatio;
            }
            row.delivery_identity = rec.deliveryIdentity ?? "Unknown";
            row.delivery_identity_provenance = rec.deliveryIdentityProvenance ?? "unclassified";
            row.angle_source = rec.provenance;
            row.angle_confidence = rec.confidence;
            row.evidence_quote = rec.evidenceQuote;
          }
          const updatedEnrichRows = [...bgCache.values()].map((e) => ({
            asset_key: e.assetKey,
            ad_id: e.adId,
            creative_id: e.creativeId,
            angle: e.angle,
            hook: e.hook,
            format: e.format,
            offer: e.offer,
            creator: e.creator,
            aspect_ratio: e.aspectRatio,
            delivery_identity: e.deliveryIdentity ?? "Unknown",
            delivery_identity_provenance: e.deliveryIdentityProvenance ?? "unclassified",
            provenance: e.provenance,
            confidence: e.confidence,
            evidence_quote: e.evidenceQuote,
            content_fetched: e.contentFetched,
            creative_title: e.creativeTitle,
            creative_body: e.creativeBody,
            enriched_at: e.enrichedAt,
          }));
          // Only update meta__ad_insights if no newer Meta sync replaced it, and preserve original syncedAt TTL
          const currentManifest = await getBrandWarehouseManifest(spaceId);
          const currentAdEntry = currentManifest.tables["meta__ad_insights"];
          const adTableUnchanged =
            Boolean(initialAdSyncedAt) &&
            currentAdEntry?.syncedAt === initialAdSyncedAt &&
            currentAdEntry?.windowStart === windowStart &&
            currentAdEntry?.windowEnd === windowEnd;
          const bgWrites: Promise<BrandTableManifestEntry>[] = [
            writeBrandParquetTable({
              spaceId,
              source: "meta",
              table: "creative_enrichments",
              rows: updatedEnrichRows,
              windowStart,
              windowEnd,
              ...(initialAdSyncedAt ? { syncedAt: initialAdSyncedAt } : {}),
            }),
          ];
          if (adTableUnchanged) {
            bgWrites.push(
              writeBrandParquetTable({
                spaceId,
                source: "meta",
                table: "ad_insights",
                rows: bgAdRows,
                windowStart,
                windowEnd,
                ontologyMetricSignature: metaMetricSignature,
                syncedAt: initialAdSyncedAt,
              }),
            );
          }
          await Promise.all(bgWrites);
          pendingQueue = pendingQueue.filter(({ assetKey }) => {
            const rec = bgCache.get(assetKey);
            const hasDeliveryIdentity = Boolean(
              rec?.deliveryIdentity && rec.deliveryIdentity !== "Unknown",
            );
            return (
              !rec ||
              !hasDeliveryIdentity ||
              rec?.format === "Unknown" ||
              (rec.provenance !== "multimodal_llm" &&
                rec.provenance !== "brand_ontology_override" &&
                rec.provenance !== "closed_taxonomy_fallback")
            );
          });
        }
        getLogger().info("brand_warehouse.creative_backfill_completed", {
          spaceId,
          requested: remainingForBackground.length,
          classified: totalClassified,
          remainingPending: pendingQueue.length,
        });
      } catch (err) {
        getLogger().warn("brand_warehouse.creative_backfill_failed", {
          spaceId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        activeCreativeBackfillSpaces.delete(spaceId);
      }
    })();
  }

  return written;
}
