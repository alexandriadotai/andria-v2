/**
 * Synthetic marketing data for Verve Health, a fictional telehealth and diagnostics brand
 * (vervehealth.example). Every figure is made up and the tables agree with each other.
 */

export const BUSINESS_LINES = ["diagnostics", "glp1", "peptides"] as const;
export type BusinessLine = (typeof BUSINESS_LINES)[number];

const WINDOWS = ["yesterday", "last_7d", "last_30d", "mtd"] as const;
export type Window = (typeof WINDOWS)[number];

export const WINDOW_LABELS: Record<Window, string> = {
  yesterday: "Dec 16",
  last_7d: "Dec 11–Dec 17",
  last_30d: "Nov 18–Dec 17",
  mtd: "Dec 1–Dec 17",
};

const WINDOW_DAYS: Record<Window, number> = { yesterday: 1, last_7d: 7, last_30d: 30, mtd: 17 };
const MTD_SHARE = 17 / 30;

export const FIXED_MONTHLY_COSTS_USD = 51_000;

/** Largest-remainder split of `total` in proportion to `weights`, so the parts sum exactly. */
function apportion(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const raw = weights.map((w) => (w / sum) * total);
  const parts = raw.map(Math.floor);
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    parts[index] = (parts[index] ?? 0) + 1;
    left -= 1;
  }
  return parts;
}

export const round1 = (value: number) => Math.round(value * 10) / 10;
const round2 = (value: number) => Math.round(value * 100) / 100;
const ratio = (spend: number, count: number) => (count > 0 ? Math.round(spend / count) : null);

export function isWindow(value: unknown): value is Window {
  return typeof value === "string" && (WINDOWS as readonly string[]).includes(value);
}

export function isBusinessLine(value: unknown): value is BusinessLine {
  return typeof value === "string" && (BUSINESS_LINES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ Google Ads */

type ImpressionShare = { absTop: number; search: number; lostBudget: number; lostRank: number };
type Volume = { spend: number; clicks: number; conv: number; cpc?: number };
type GoogleSeed = {
  id: string;
  name: string;
  line: BusinessLine;
  status: string;
  dailyBudget: number;
  share: ImpressionShare;
  last30: Required<Volume>;
  last7: Volume;
  yesterday: Volume;
  last18hSpend: number;
};

export const GOOGLE_CAMPAIGNS: GoogleSeed[] = [
  {
    id: "CMP-DIAG-NONBRAND",
    name: "Diagnostics - Non-Brand Search",
    line: "diagnostics",
    status: "limited_by_budget",
    dailyBudget: 340,
    share: { absTop: 33.4, search: 64.5, lostBudget: 24.5, lostRank: 11.0 },
    last30: { spend: 10_200, clicks: 315, conv: 22, cpc: 32.4 },
    last7: { spend: 3_900, clicks: 119, conv: 8 },
    yesterday: { spend: 498, clicks: 15, conv: 1, cpc: 33.2 },
    last18hSpend: 255,
  },
  {
    id: "CMP-DIAG-LABS",
    name: "Diagnostics - Lab Panels Exact",
    line: "diagnostics",
    status: "enabled",
    dailyBudget: 200,
    share: { absTop: 44.2, search: 78.1, lostBudget: 14.3, lostRank: 7.6 },
    last30: { spend: 5_600, clicks: 164, conv: 16, cpc: 34.1 },
    last7: { spend: 2_100, clicks: 61, conv: 6 },
    yesterday: { spend: 299, clicks: 9, conv: 1, cpc: 33.2 },
    last18hSpend: 140,
  },
  {
    id: "CMP-DIAG-BRAND",
    name: "Diagnostics - Brand Search",
    line: "diagnostics",
    status: "enabled",
    dailyBudget: 100,
    share: { absTop: 63.8, search: 94.6, lostBudget: 2.0, lostRank: 3.4 },
    last30: { spend: 2_600, clicks: 306, conv: 8, cpc: 8.5 },
    last7: { spend: 800, clicks: 94, conv: 4 },
    yesterday: { spend: 80, clicks: 10, conv: 0 },
    last18hSpend: 65,
  },
  {
    id: "CMP-GLP1-CORE",
    name: "GLP-1 - Core Search",
    line: "glp1",
    status: "enabled",
    dailyBudget: 1_000,
    share: { absTop: 62.5, search: 83.4, lostBudget: 9.1, lostRank: 7.5 },
    last30: { spend: 29_800, clicks: 1_393, conv: 90, cpc: 21.4 },
    last7: { spend: 6_400, clicks: 300, conv: 14 },
    yesterday: { spend: 518, clicks: 24, conv: 1 },
    last18hSpend: 745,
  },
  {
    id: "CMP-PEPT-CORE",
    name: "Peptides - Core Search",
    line: "peptides",
    status: "enabled",
    dailyBudget: 560,
    share: { absTop: 59.0, search: 79.2, lostBudget: 12.4, lostRank: 8.4 },
    last30: { spend: 16_000, clicks: 847, conv: 52, cpc: 18.9 },
    last7: { spend: 3_000, clicks: 160, conv: 6 },
    yesterday: { spend: 225, clicks: 12, conv: 0 },
    last18hSpend: 400,
  },
];

type GoogleAdGroupSeed = {
  id: string;
  campaignId: string;
  name: string;
  share: ImpressionShare;
  spend: number;
  conv: number;
  cpc: number;
};

export const GOOGLE_AD_GROUPS: GoogleAdGroupSeed[] = [
  {
    id: "AG-DIAG-SYMPTOMS",
    campaignId: "CMP-DIAG-NONBRAND",
    name: "Symptoms Intent",
    share: { absTop: 28.0, search: 58.0, lostBudget: 29.4, lostRank: 12.6 },
    spend: 5_400,
    conv: 10,
    cpc: 33.3,
  },
  {
    id: "AG-DIAG-BLOOD",
    campaignId: "CMP-DIAG-NONBRAND",
    name: "Blood Test Intent",
    share: { absTop: 39.5, search: 71.8, lostBudget: 19.0, lostRank: 9.2 },
    spend: 4_800,
    conv: 12,
    cpc: 31.3,
  },
  {
    id: "AG-DIAG-PANEL",
    campaignId: "CMP-DIAG-LABS",
    name: "Lab Panel Exact",
    share: { absTop: 41.0, search: 75.0, lostBudget: 17.2, lostRank: 7.8 },
    spend: 5_600,
    conv: 16,
    cpc: 34.1,
  },
  {
    id: "AG-DIAG-BRAND-EXACT",
    campaignId: "CMP-DIAG-BRAND",
    name: "Brand Exact",
    share: { absTop: 63.8, search: 94.6, lostBudget: 2.0, lostRank: 3.4 },
    spend: 2_600,
    conv: 8,
    cpc: 8.5,
  },
  {
    id: "AG-GLP1-CORE",
    campaignId: "CMP-GLP1-CORE",
    name: "GLP-1 Core",
    share: { absTop: 62.5, search: 83.4, lostBudget: 9.1, lostRank: 7.5 },
    spend: 29_800,
    conv: 90,
    cpc: 21.4,
  },
  {
    id: "AG-PEPT-CORE",
    campaignId: "CMP-PEPT-CORE",
    name: "Peptides Core",
    share: { absTop: 59.0, search: 79.2, lostBudget: 12.4, lostRank: 8.4 },
    spend: 16_000,
    conv: 52,
    cpc: 18.9,
  },
];

/** The impression-weighted account roll-up across every business line, last 30 days. */
export const GOOGLE_ACCOUNT_30D = {
  spend: 64_200,
  conv: 188,
  share: { absTop: 56.4, search: 79.3, lostBudget: 12.5, lostRank: 8.2 },
};

/** Recent windows run a little tighter than the 30-day picture. */
const SHARE_SHIFT: Record<Window, ImpressionShare> = {
  last_30d: { absTop: 0, search: 0, lostBudget: 0, lostRank: 0 },
  mtd: { absTop: 0, search: 0, lostBudget: 0, lostRank: 0 },
  last_7d: { absTop: -1.5, search: -1.0, lostBudget: 1.0, lostRank: 0.5 },
  yesterday: { absTop: -2.0, search: -1.4, lostBudget: 1.4, lostRank: 0.6 },
};

function shiftedShare(share: ImpressionShare, window: Window): ImpressionShare {
  const shift = SHARE_SHIFT[window];
  const apply = (value: number, delta: number) => round1(Math.max(0, value + delta));
  return {
    absTop: apply(share.absTop, shift.absTop),
    search: apply(share.search, shift.search),
    lostBudget: apply(share.lostBudget, shift.lostBudget),
    lostRank: apply(share.lostRank, shift.lostRank),
  };
}

function googleVolume(seed: GoogleSeed, window: Window): Required<Volume> {
  const base =
    window === "last_30d"
      ? seed.last30
      : window === "last_7d"
        ? seed.last7
        : window === "yesterday"
          ? seed.yesterday
          : {
              spend: Math.round(seed.last30.spend * MTD_SHARE),
              clicks: Math.round(seed.last30.clicks * MTD_SHARE),
              conv: Math.round(seed.last30.conv * MTD_SHARE),
            };
  return { ...base, cpc: base.cpc ?? round2(base.spend / Math.max(1, base.clicks)) };
}

export function googleCampaignRow(seed: GoogleSeed, window: Window) {
  const v = googleVolume(seed, window);
  const share = shiftedShare(seed.share, window);
  return {
    campaign_id: seed.id,
    campaign_name: seed.name,
    business_line: seed.line,
    spend_usd: v.spend,
    clicks: v.clicks,
    cpc_usd: v.cpc,
    conversions: v.conv,
    cac_usd: ratio(v.spend, v.conv),
    search_impression_share_pct: share.search,
    search_absolute_top_impression_share_pct: share.absTop,
    search_impression_share_lost_to_budget_pct: share.lostBudget,
    search_impression_share_lost_to_rank_pct: share.lostRank,
    status: seed.status,
    daily_budget_usd: seed.dailyBudget,
    pacing_pct: round1((v.spend / (seed.dailyBudget * WINDOW_DAYS[window])) * 100),
  };
}

export function googleAdGroupRow(seed: GoogleAdGroupSeed, window: Window) {
  const campaign = GOOGLE_CAMPAIGNS.find((c) => c.id === seed.campaignId)!;
  const factor = googleVolume(campaign, window).spend / campaign.last30.spend;
  const spend = Math.round(seed.spend * factor);
  const conv = Math.round(seed.conv * factor);
  const share = shiftedShare(seed.share, window);
  return {
    ad_group_id: seed.id,
    campaign_id: seed.campaignId,
    ad_group_name: seed.name,
    business_line: campaign.line,
    spend_usd: spend,
    search_absolute_top_impression_share_pct: share.absTop,
    search_impression_share_pct: share.search,
    search_impression_share_lost_to_budget_pct: share.lostBudget,
    search_impression_share_lost_to_rank_pct: share.lostRank,
    cpc_usd: seed.cpc,
    conversions: conv,
    cac_usd: ratio(spend, conv),
  };
}

/** Spend-weighted impression-share roll-up of campaign rows. */
export function googleSummary(rows: Array<ReturnType<typeof googleCampaignRow>>) {
  const spend = rows.reduce((a, r) => a + r.spend_usd, 0);
  const conv = rows.reduce((a, r) => a + r.conversions, 0);
  const clicks = rows.reduce((a, r) => a + r.clicks, 0);
  const weighted = (pick: (r: (typeof rows)[number]) => number) =>
    spend > 0 ? round1(rows.reduce((a, r) => a + pick(r) * r.spend_usd, 0) / spend) : 0;
  return {
    spend_usd: spend,
    clicks,
    cpc_usd: clicks > 0 ? round2(spend / clicks) : null,
    conversions: conv,
    cac_usd: ratio(spend, conv),
    search_absolute_top_impression_share_pct: weighted(
      (r) => r.search_absolute_top_impression_share_pct,
    ),
    search_impression_share_pct: weighted((r) => r.search_impression_share_pct),
    search_impression_share_lost_to_budget_pct: weighted(
      (r) => r.search_impression_share_lost_to_budget_pct,
    ),
    search_impression_share_lost_to_rank_pct: weighted(
      (r) => r.search_impression_share_lost_to_rank_pct,
    ),
  };
}

/* ------------------------------------------------------------------ Meta Ads */

type MetaStage = "prospecting" | "retargeting";
type MetaVolume = { spend: number; conv: number };
type MetaSeed = {
  id: string;
  name: string;
  line: BusinessLine;
  stage: MetaStage;
  last30: MetaVolume;
  last7: MetaVolume;
  yesterday: MetaVolume;
};

export const META_CAMPAIGNS: MetaSeed[] = [
  {
    id: "META-DIAG-PROSP-ASC",
    name: "Diagnostics | Prospecting | Advantage+",
    line: "diagnostics",
    stage: "prospecting",
    last30: { spend: 60_000, conv: 240 },
    last7: { spend: 14_000, conv: 56 },
    yesterday: { spend: 2_100, conv: 10 },
  },
  {
    id: "META-DIAG-PROSP-TEST",
    name: "Diagnostics | Prospecting | Creative Test",
    line: "diagnostics",
    stage: "prospecting",
    last30: { spend: 38_600, conv: 77 },
    last7: { spend: 9_000, conv: 18 },
    yesterday: { spend: 1_100, conv: 2 },
  },
  {
    id: "META-DIAG-RETARG",
    name: "Diagnostics | Retargeting",
    line: "diagnostics",
    stage: "retargeting",
    last30: { spend: 19_300, conv: 107 },
    last7: { spend: 4_500, conv: 25 },
    yesterday: { spend: 480, conv: 3 },
  },
  {
    id: "META-GLP1-PROSP",
    name: "GLP-1 | Prospecting",
    line: "glp1",
    stage: "prospecting",
    last30: { spend: 77_100, conv: 257 },
    last7: { spend: 18_000, conv: 60 },
    yesterday: { spend: 1_900, conv: 5 },
  },
  {
    id: "META-PEPT-PROSP",
    name: "Peptides | Prospecting",
    line: "peptides",
    stage: "prospecting",
    last30: { spend: 36_400, conv: 146 },
    last7: { spend: 8_500, conv: 34 },
    yesterday: { spend: 800, conv: 3 },
  },
  {
    id: "META-RETARG-ALL",
    name: "GLP-1 | Retargeting",
    line: "glp1",
    stage: "retargeting",
    last30: { spend: 25_700, conv: 128 },
    last7: { spend: 6_000, conv: 30 },
    yesterday: { spend: 400, conv: 2 },
  },
];

function metaVolume(seed: MetaSeed, window: Window): MetaVolume {
  if (window === "last_30d") return seed.last30;
  if (window === "last_7d") return seed.last7;
  if (window === "yesterday") return seed.yesterday;
  return {
    spend: Math.round(seed.last30.spend * MTD_SHARE),
    conv: Math.round(seed.last30.conv * MTD_SHARE),
  };
}

export function metaCampaignRow(seed: MetaSeed, window: Window) {
  const v = metaVolume(seed, window);
  return {
    campaign_id: seed.id,
    campaign_name: seed.name,
    business_line: seed.line,
    funnel_stage: seed.stage,
    spend_usd: v.spend,
    conversions: v.conv,
    cac_usd: ratio(v.spend, v.conv),
    attribution: "meta_in_platform_7d_click",
    status: "active",
  };
}

type MetaAdSeed = {
  id: string;
  name: string;
  campaignId: string;
  format: "video" | "static";
  spend7: number;
  concept: string;
  status?: "active" | "paused" | "rejected";
  reviewNote?: string;
  partnerCreator?: string;
  testimonial?: true;
  conv7?: number;
};

const ad = (
  id: string,
  campaignId: string,
  format: "video" | "static",
  spend7: number,
  concept: string,
  extra: Partial<MetaAdSeed> = {},
): MetaAdSeed => ({ id, name: id, campaignId, format, spend7, concept, ...extra });

export const META_ADS: MetaAdSeed[] = [
  ad("AD-ASC-01", "META-DIAG-PROSP-ASC", "video", 3_000, "CON-FOUNDER", {
    partnerCreator: "CR-MAYA",
  }),
  ad("AD-ASC-02", "META-DIAG-PROSP-ASC", "video", 2_400, "CON-SYMPTOM", {
    partnerCreator: "CR-DEVON",
  }),
  ad("AD-TEST-02", "META-DIAG-PROSP-ASC", "video", 2_000, "CON-TESTIMONIAL", {
    name: "Testimonial_Priya_LabResults_V2",
    testimonial: true,
  }),
  ad("AD-ASC-04", "META-DIAG-PROSP-ASC", "video", 1_800, "CON-FOUNDER"),
  ad("AD-ASC-05", "META-DIAG-PROSP-ASC", "video", 1_500, "CON-SYMPTOM"),
  ad("AD-ASC-06", "META-DIAG-PROSP-ASC", "video", 900, "CON-SYMPTOM"),
  ad("AD-ASC-07", "META-DIAG-PROSP-ASC", "static", 900, "CON-SYMPTOM"),
  ad("AD-ASC-08", "META-DIAG-PROSP-ASC", "static", 600, "CON-LABS"),
  ad("AD-ASC-09", "META-DIAG-PROSP-ASC", "static", 500, "CON-BIOMARKER"),
  ad("AD-ASC-10", "META-DIAG-PROSP-ASC", "static", 400, "CON-BIOMARKER"),
  ad("AD-TEST-01", "META-DIAG-PROSP-ASC", "video", 0, "CON-TESTIMONIAL", {
    name: "Testimonial_Marcus_Energy_V1",
    testimonial: true,
    status: "paused",
    reviewNote: "pending_compliance_review",
  }),
  ad("AD-MISGRP-99", "META-DIAG-PROSP-TEST", "video", 2_400, "CON-FOUNDER", {
    name: "GLP1_Semaglutide_Founder_V3",
    conv7: 5,
  }),
  ad("AD-TST-02", "META-DIAG-PROSP-TEST", "video", 2_200, "CON-SYMPTOM"),
  ad("AD-TST-03", "META-DIAG-PROSP-TEST", "video", 1_600, "CON-SYMPTOM"),
  ad("AD-TST-04", "META-DIAG-PROSP-TEST", "video", 1_200, "CON-LABS"),
  ad("AD-TST-05", "META-DIAG-PROSP-TEST", "static", 900, "CON-LABS"),
  ad("AD-TST-06", "META-DIAG-PROSP-TEST", "static", 700, "CON-BIOMARKER"),
  ad("AD-TEST-03", "META-DIAG-PROSP-TEST", "video", 0, "CON-TESTIMONIAL", {
    name: "Testimonial_Elena_Thyroid_V1",
    testimonial: true,
    status: "rejected",
    reviewNote: "rejected_health_claim",
  }),
  ad("AD-RTD-01", "META-DIAG-RETARG", "video", 1_500, "CON-PROOF"),
  ad("AD-RTD-02", "META-DIAG-RETARG", "video", 1_200, "CON-PROOF"),
  ad("AD-RTD-03", "META-DIAG-RETARG", "static", 1_000, "CON-SYMPTOM"),
  ad("AD-RTD-04", "META-DIAG-RETARG", "static", 800, "CON-OFFER"),
  ad("AD-GLP-01", "META-GLP1-PROSP", "video", 3_600, "CON-FOUNDER", { partnerCreator: "CR-AVA" }),
  ad("AD-GLP-02", "META-GLP1-PROSP", "video", 1_400, "CON-SYMPTOM", { partnerCreator: "CR-NOAH" }),
  ad("AD-GLP-03", "META-GLP1-PROSP", "video", 3_000, "CON-FOUNDER"),
  ad("AD-GLP-04", "META-GLP1-PROSP", "video", 2_500, "CON-SYMPTOM"),
  ad("AD-GLP-05", "META-GLP1-PROSP", "video", 1_800, "CON-FOUNDER"),
  ad("AD-GLP-06", "META-GLP1-PROSP", "video", 1_500, "CON-FOUNDER"),
  ad("AD-GLP-07", "META-GLP1-PROSP", "video", 1_100, "CON-SYMPTOM"),
  ad("AD-GLP-08", "META-GLP1-PROSP", "video", 800, "CON-COST"),
  ad("AD-GLP-09", "META-GLP1-PROSP", "static", 700, "CON-COST"),
  ad("AD-GLP-10", "META-GLP1-PROSP", "static", 500, "CON-COST"),
  ad("AD-GLP-11", "META-GLP1-PROSP", "static", 700, "CON-JOURNEY"),
  ad("AD-GLP-12", "META-GLP1-PROSP", "static", 400, "CON-SYMPTOM"),
  ad("AD-PEP-01", "META-PEPT-PROSP", "video", 2_500, "CON-NAD"),
  ad("AD-PEP-02", "META-PEPT-PROSP", "video", 2_000, "CON-NAD"),
  ad("AD-PEP-03", "META-PEPT-PROSP", "video", 1_000, "CON-RECOVERY", {
    partnerCreator: "CR-JULES",
  }),
  ad("AD-PEP-04", "META-PEPT-PROSP", "static", 1_300, "CON-RECOVERY"),
  ad("AD-PEP-05", "META-PEPT-PROSP", "static", 1_000, "CON-NAD"),
  ad("AD-PEP-06", "META-PEPT-PROSP", "static", 700, "CON-RECOVERY"),
  ad("AD-RTA-01", "META-RETARG-ALL", "video", 2_000, "CON-PROOF"),
  ad("AD-RTA-02", "META-RETARG-ALL", "video", 1_600, "CON-PROOF"),
  ad("AD-RTA-03", "META-RETARG-ALL", "video", 1_400, "CON-OFFER"),
  ad("AD-RTA-04", "META-RETARG-ALL", "static", 1_000, "CON-OFFER"),
];

/** Two concepts carry the account; their ads run at a frequency that signals fatigue. */
export const FATIGUED_CONCEPTS = ["CON-FOUNDER", "CON-SYMPTOM"];
export const FATIGUED_FREQUENCY = 4.6;
export const CREATIVE_TARGET = { newConceptsPerMonth: 12, launched: 8, video: 4, static: 4 };

export function metaAdRows(window: Window) {
  const campaigns = new Map(META_CAMPAIGNS.map((c) => [c.id, c]));
  const apportioned = new Map<string, number>();
  for (const campaign of META_CAMPAIGNS) {
    const ads = META_ADS.filter((a) => a.campaignId === campaign.id);
    const fixed = ads.filter((a) => a.conv7 !== undefined);
    const free = ads.filter((a) => a.conv7 === undefined);
    const remaining = campaign.last7.conv - fixed.reduce((sum, a) => sum + (a.conv7 ?? 0), 0);
    for (const a of fixed) apportioned.set(a.id, a.conv7 ?? 0);
    const parts = apportion(
      remaining,
      free.map((a) => a.spend7),
    );
    free.forEach((a, index) => {
      apportioned.set(a.id, parts[index] ?? 0);
    });
  }
  return META_ADS.map((seed) => {
    const campaign = campaigns.get(seed.campaignId)!;
    const spendFactor = metaVolume(campaign, window).spend / campaign.last7.spend;
    const convFactor = metaVolume(campaign, window).conv / campaign.last7.conv;
    const spend = Math.round(seed.spend7 * spendFactor);
    const conv = Math.round((apportioned.get(seed.id) ?? 0) * convFactor);
    return {
      ad_id: seed.id,
      ad_name: seed.name,
      campaign_id: seed.campaignId,
      business_line: campaign.line,
      format: seed.format,
      status: seed.status ?? "active",
      ...(seed.reviewNote ? { review_note: seed.reviewNote } : {}),
      is_partnership: Boolean(seed.partnerCreator),
      ...(seed.partnerCreator ? { creator_id: seed.partnerCreator } : {}),
      is_testimonial: Boolean(seed.testimonial),
      concept: seed.concept,
      frequency: FATIGUED_CONCEPTS.includes(seed.concept) ? FATIGUED_FREQUENCY : 2.2,
      spend_usd: spend,
      conversions: conv,
      cac_usd: ratio(spend, conv),
    };
  });
}

export const AUDIENCE_POLICY = ["180d_purchasers", "30d_site_visitors", "30d_engagers"];

type AudienceSeed = { campaignId: string; excluded: string[]; missing: string[]; days: number };
export const META_AUDIENCES: AudienceSeed[] = [
  {
    campaignId: "META-DIAG-PROSP-ASC",
    excluded: ["180d_purchasers"],
    missing: ["30d_site_visitors", "30d_engagers"],
    days: 180,
  },
  {
    campaignId: "META-DIAG-PROSP-TEST",
    excluded: ["180d_purchasers", "30d_site_visitors", "30d_engagers"],
    missing: [],
    days: 180,
  },
  {
    campaignId: "META-GLP1-PROSP",
    excluded: ["90d_purchasers", "30d_engagers"],
    missing: ["180d_purchasers", "30d_site_visitors"],
    days: 90,
  },
  {
    campaignId: "META-PEPT-PROSP",
    excluded: ["180d_purchasers", "30d_site_visitors", "30d_engagers"],
    missing: [],
    days: 180,
  },
  { campaignId: "META-DIAG-RETARG", excluded: ["180d_purchasers"], missing: [], days: 180 },
  { campaignId: "META-RETARG-ALL", excluded: ["180d_purchasers"], missing: [], days: 180 },
];

/* ------------------------------------------------------------------ PostHog */

type FunnelWindow = "last_7d" | "last_30d" | "prior_30d";
const FUNNEL_STEPS = [
  "landing",
  "quiz_start",
  "checkout_start",
  "checkout_complete",
  "rx_request_sent",
  "order_fulfilled",
] as const;

type FunnelSeed = {
  landing: number;
  quiz: number;
  start: number;
  complete: number;
  noRxPct: number;
  refundPct: number;
};

const FUNNEL: Record<FunnelWindow, Record<BusinessLine, FunnelSeed>> = {
  last_7d: {
    diagnostics: {
      landing: 24_000,
      quiz: 7_200,
      start: 1_900,
      complete: 285,
      noRxPct: 12.3,
      refundPct: 9.5,
    },
    glp1: {
      landing: 22_000,
      quiz: 9_000,
      start: 2_700,
      complete: 650,
      noRxPct: 10.5,
      refundPct: 6.0,
    },
    peptides: {
      landing: 14_000,
      quiz: 4_800,
      start: 1_700,
      complete: 451,
      noRxPct: 10.9,
      refundPct: 6.9,
    },
  },
  last_30d: {
    diagnostics: {
      landing: 96_000,
      quiz: 28_800,
      start: 7_900,
      complete: 2_370,
      noRxPct: 11.6,
      refundPct: 8.0,
    },
    glp1: {
      landing: 88_000,
      quiz: 36_000,
      start: 10_900,
      complete: 3_380,
      noRxPct: 10.4,
      refundPct: 5.9,
    },
    peptides: {
      landing: 56_000,
      quiz: 19_200,
      start: 8_200,
      complete: 2_755,
      noRxPct: 10.8,
      refundPct: 6.7,
    },
  },
  prior_30d: {
    diagnostics: {
      landing: 88_000,
      quiz: 26_400,
      start: 7_800,
      complete: 2_730,
      noRxPct: 11.2,
      refundPct: 7.1,
    },
    glp1: {
      landing: 80_700,
      quiz: 33_000,
      start: 10_200,
      complete: 3_570,
      noRxPct: 10.1,
      refundPct: 5.6,
    },
    peptides: {
      landing: 51_300,
      quiz: 17_600,
      start: 8_000,
      complete: 2_670,
      noRxPct: 10.6,
      refundPct: 6.4,
    },
  },
};

export const REFUND_REASONS_PCT_OF_ORDERS = {
  lab_ineligible: 4.1,
  shipping_delay: 1.9,
  customer_cancel: 1.0,
};

function funnelCounts(seed: FunnelSeed) {
  const rx = Math.round(seed.complete * (1 - seed.noRxPct / 100));
  return {
    landing: seed.landing,
    quiz_start: seed.quiz,
    checkout_start: seed.start,
    checkout_complete: seed.complete,
    rx_request_sent: rx,
    order_fulfilled: Math.round(rx * 0.97),
  };
}

export function funnelFor(window: FunnelWindow, product: "all" | BusinessLine) {
  const lines = product === "all" ? BUSINESS_LINES : [product];
  const seeds = lines.map((line) => FUNNEL[window][line]);
  const total: FunnelSeed = {
    landing: 0,
    quiz: 0,
    start: 0,
    complete: 0,
    noRxPct: 0,
    refundPct: 0,
  };
  for (const s of seeds) {
    total.landing += s.landing;
    total.quiz += s.quiz;
    total.start += s.start;
    total.complete += s.complete;
    total.noRxPct += s.noRxPct * s.complete;
    total.refundPct += s.refundPct * s.complete;
  }
  total.noRxPct = round1(total.noRxPct / total.complete);
  total.refundPct = round1(total.refundPct / total.complete);
  const counts = funnelCounts(total);
  let previous = 0;
  const steps = FUNNEL_STEPS.map((step, index) => {
    const count = counts[step];
    const row = {
      step,
      count,
      rate_from_previous_step_pct: index === 0 ? null : round1((count / previous) * 100),
    };
    previous = count;
    return row;
  });
  return {
    steps,
    checkout_complete_rate_pct: round1((total.complete / total.start) * 100),
    refunded_pct: total.refundPct,
    no_rx_request_pct: total.noRxPct,
  };
}

export const DAILY_REPORT = {
  asOf: "2026-12-17T14:00:00Z",
  yesterday: { date: "2026-12-16", spend: 8_400, purchases: 28 },
  completedDays: { through: "2026-12-16", days: 16, spend: 134_400, purchases: 432 },
  partialDay: { date: "2026-12-17", throughUtc: "14:00", spend: 4_800, purchases: 15 },
  daysInMonth: 31,
  monthlyPlanSpend: 300_000,
};

/** Media-only CAC cells (last 30 days) by business line and channel, in PostHog first purchases. */
export function cacMatrix() {
  const cells = BUSINESS_LINES.map((line) => {
    const meta = META_CAMPAIGNS.filter((c) => c.line === line).reduce(
      (a, c) => ({ spend: a.spend + c.last30.spend, orders: a.orders + c.last30.conv }),
      { spend: 0, orders: 0 },
    );
    const google = GOOGLE_CAMPAIGNS.filter((c) => c.line === line).reduce(
      (a, c) => ({ spend: a.spend + c.last30.spend, orders: a.orders + c.last30.conv }),
      { spend: 0, orders: 0 },
    );
    return { line, meta, google_sem: google };
  });
  const totalOrders = cells.reduce((a, c) => a + c.meta.orders + c.google_sem.orders, 0);
  const fixedPerOrder = FIXED_MONTHLY_COSTS_USD / totalOrders;
  const cell = (spend: number, orders: number) => ({
    media_spend_usd: spend,
    first_purchases: orders,
    media_cac_usd: round2(spend / orders),
    fixed_cost_allocated_usd: round2(fixedPerOrder * orders),
    fully_loaded_cac_usd: round2(spend / orders + fixedPerOrder),
  });
  const rows = cells.map(({ line, meta, google_sem }) => ({
    business_line: line,
    meta: cell(meta.spend, meta.orders),
    google_sem: cell(google_sem.spend, google_sem.orders),
    blended: cell(meta.spend + google_sem.spend, meta.orders + google_sem.orders),
  }));
  const all = rows.reduce(
    (a, r) => ({
      meta: {
        spend: a.meta.spend + r.meta.media_spend_usd,
        orders: a.meta.orders + r.meta.first_purchases,
      },
      google: {
        spend: a.google.spend + r.google_sem.media_spend_usd,
        orders: a.google.orders + r.google_sem.first_purchases,
      },
    }),
    { meta: { spend: 0, orders: 0 }, google: { spend: 0, orders: 0 } },
  );
  const total = {
    business_line: "all",
    meta: cell(all.meta.spend, all.meta.orders),
    google_sem: cell(all.google.spend, all.google.orders),
    blended: cell(all.meta.spend + all.google.spend, all.meta.orders + all.google.orders),
  };
  return { rows: [...rows, total], fixedCostPerOrder: round2(fixedPerOrder), totalOrders };
}

/* ------------------------------------------------------------------ Other services */

export const TRYBE_CREATORS = [
  { id: "CR-MAYA", spend: 6_200, cac: 195, note: "Top performer" },
  { id: "CR-DEVON", spend: 4_800, cac: 215, note: "Top performer" },
  { id: "CR-AVA", spend: 2_100, cac: 260, note: "Steady" },
  { id: "CR-NOAH", spend: 1_800, cac: 310, note: "Steady" },
  { id: "CR-JULES", spend: 3_900, cac: 490, note: "Underperformer" },
];

export const DOC_NOTES = [
  {
    id: "NOTE-EXPERIMENT-LOG",
    topic: "experiments",
    title: "Paid media experiment log",
    tags: ["experiments", "tools", "meta", "media buying", "muse"],
    body: {
      entries: [
        {
          id: "EXP-011",
          test: "Advantage+ vs manual prospecting (Meta)",
          outcome: "ASC won on CAC",
        },
        {
          id: "EXP-014",
          test: "Landing page quiz length (checkout funnel)",
          outcome: "Short quiz won",
        },
        { id: "EXP-017", test: "Brand search defence bids (Google)", outcome: "Kept, low CAC" },
      ],
      tool_trials: [
        { tool: "Muse", used_for: "Meta media buying", tested: false, status: "not_in_history" },
      ],
    },
  },
  {
    id: "NOTE-PAID-SOCIAL-COMPLIANCE",
    topic: "compliance",
    title: "Paid social compliance notes",
    tags: ["compliance", "x", "twitter", "peptide", "policy", "paid social"],
    body: {
      x_twitter: {
        peptide_ad_policy: "unconfirmed",
        prior_spend_usd: 0,
        history: "No spend or tests on X to date",
      },
      meta: { peptide_ads: "allowed with claim review; testimonials need compliance sign-off" },
    },
  },
  {
    id: "NOTE-DIAG-STALL-LOG",
    topic: "growth_log",
    title: "Diagnostics stall log",
    tags: ["diagnostics", "stall", "checkout", "pacing", "budget", "price"],
    body: {
      events: [
        { date: "Dec 10", change: "Checkout redesign deployed" },
        { date: "Dec 10", change: "Lab kit price raised from $199 to $249" },
        { date: "Dec 10", change: "CMP-DIAG-NONBRAND began hitting its daily budget cap" },
      ],
    },
  },
  {
    id: "NOTE-CREATIVE-STRATEGY",
    topic: "creative_strategy",
    title: "Creative strategy note",
    tags: ["creative", "strategy", "persona", "hooks", "symptom"],
    body: {
      current_approach:
        "Testing a mix of persona-led and symptom-led hooks; no formal mandate to be 100% persona-led yet.",
    },
  },
  {
    id: "NOTE-CREATIVE-TARGETS",
    topic: "creative_strategy",
    title: "Creative volume target",
    tags: ["creative", "volume", "target", "concepts", "cadence"],
    body: { monthly_target_new_net_concepts: CREATIVE_TARGET.newConceptsPerMonth },
  },
  {
    id: "NOTE-SPEND-PLAN",
    topic: "growth_log",
    title: "December spend plan",
    tags: ["plan", "budget", "pacing", "december", "spend"],
    body: { monthly_plan_spend_usd: DAILY_REPORT.monthlyPlanSpend, owner: "DQ" },
  },
];

export const DOC_TOPICS = [...new Set(DOC_NOTES.map((n) => n.topic))];
