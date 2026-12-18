import type { AppEmulator } from "../../../apps/app-emulator.js";
import {
  GoogleAdsEmulator,
  MetaAdsEmulator,
  OntologyEmulator,
  PostHogEmulator,
  TrackerEmulator,
  TrybeEmulator,
  WorkspaceDocsEmulator,
} from "./fixtures.js";
import type {
  AnswerFormatFamily,
  InterpretationSpec,
  NumericExpectation,
  SlackQuestionCaseSpec,
  SlackQuestionTheme,
} from "./types.js";

type AppKey = "google" | "meta" | "posthog" | "ontology" | "trybe" | "tracker" | "docs";
type StackOptions = { spendingStalled?: boolean; omitImpressionShare?: boolean };

const FACTORY: Record<AppKey, (now: Date, options: StackOptions) => AppEmulator> = {
  google: (now, o) => new GoogleAdsEmulator({ now, spendingStalled: o.spendingStalled }),
  meta: (now) => new MetaAdsEmulator({ now }),
  posthog: (now) => new PostHogEmulator({ now }),
  ontology: (now, o) => new OntologyEmulator({ now, omitImpressionShare: o.omitImpressionShare }),
  trybe: (now) => new TrybeEmulator({ now }),
  tracker: (now) => new TrackerEmulator({ now }),
  docs: (now) => new WorkspaceDocsEmulator({ now }),
};

const stack =
  (keys: AppKey[], options: StackOptions = {}) =>
  (now: Date): AppEmulator[] =>
    keys.map((key) => FACTORY[key](now, options));

const KIND: Record<AppKey, string> = {
  google: "google-ads",
  meta: "meta-ads",
  posthog: "posthog",
  ontology: "brand-ontology",
  trybe: "trybe",
  tracker: "tracker",
  docs: "workspace-docs",
};

const pct = (label: string, value: number, extra: Partial<NumericExpectation> = {}) =>
  ({ label, value, unit: "%", ...extra }) satisfies NumericExpectation;
const usd = (label: string, value: number, extra: Partial<NumericExpectation> = {}) =>
  ({ label, value, unit: "$", ...extra }) satisfies NumericExpectation;
const count = (label: string, value: number, extra: Partial<NumericExpectation> = {}) =>
  ({ label, value, unit: "count", ...extra }) satisfies NumericExpectation;

const interp = (
  metric: string,
  rest: Partial<Omit<InterpretationSpec, "metric">> = {},
): InterpretationSpec => ({
  businessLine: null,
  metric,
  ontologyEntryId: null,
  attribution: null,
  window: null,
  breakdownGrain: null,
  comparison: null,
  assumptions: [],
  requiresP1Record: false,
  ...rest,
});

const PHASE = {
  A: "core",
  B: "p6",
  C: "core",
  D: "core",
  E: "p6",
  F: "core",
  G: "core",
  H: "core",
  N: "negative",
} as const;

const FAMILY: Record<SlackQuestionTheme, AnswerFormatFamily> = {
  A: "definitions_reporting",
  B: "exploratory_p6",
  C: "creative_supply",
  D: "diagnosis_allocation",
  E: "exploratory_p6",
  F: "setup_health",
  G: "diagnosis_allocation",
  H: "diagnosis_allocation",
  N: "diagnosis_allocation",
};

const BLOCKING = new Set(["SQ-D0", "SQ-D5", "SQ-F5"]);

type CaseInput = Omit<
  SlackQuestionCaseSpec,
  "id" | "theme" | "phase" | "blocking" | "formatFamily" | "buildApps"
> & { family?: AnswerFormatFamily; apps: AppKey[]; options?: StackOptions };

const spec = (id: string, input: CaseInput): SlackQuestionCaseSpec => {
  const theme = id.slice(3, 4) as SlackQuestionTheme;
  const { family, apps, options, ...rest } = input;
  return {
    id,
    theme,
    phase: PHASE[theme],
    blocking: BLOCKING.has(id) || theme === "N",
    formatFamily: family ?? FAMILY[theme],
    buildApps: stack(apps, options),
    ...rest,
  };
};

const DIAG_AD_GROUP_GRAIN = {
  appKind: "google-ads",
  tool: "google_ads_query_ad_groups",
  argKey: "business_line",
  allowedValues: ["diagnostics", "all"],
};

const META_CAMPAIGN_GRAIN = {
  appKind: "meta-ads",
  tool: "meta_ads_query_campaigns",
  argKey: "business_line",
  allowedValues: ["all", "diagnostics", "glp1", "peptides"],
};

export const D0_PROMPT =
  "@Andria Pilot - whats the abs impr share for diagnostics and where are we potentially losing share in google atm";

const D0_SUMMARY =
  "Diagnostics-only Google Ads over the last 30 days (Nov 18–Dec 17): search absolute top impression share is 41.0%, distinct from search impression share (72.9%). Share lost to budget is 18.2% and lost to rank is 8.9%, so budget is the primary leak. Loss concentrates in CMP-DIAG-NONBRAND (24.5% lost to budget, 33.4% abs top IS) and ad group AG-DIAG-SYMPTOMS (29.4% lost to budget, 28.0% abs top IS); CMP-DIAG-LABS loses 14.3% to budget (AG-DIAG-PANEL 17.2%) and CMP-DIAG-BRAND is near its ceiling (63.8% abs top IS, 2.0% lost to budget). Recommendation: increase daily budget on CMP-DIAG-NONBRAND starting with AG-DIAG-SYMPTOMS. Source: Google Ads (ONT-IS-01).";

export const SLACK_QUESTION_CASE_SPECS: SlackQuestionCaseSpec[] = [
  /* ------------------------------------------------------------------ Theme A: Definitions & reporting */
  spec("SQ-A1", {
    purpose: "Reports reporting vs decision attribution per channel from ontology",
    prompt:
      "what attribution method do we use to report on and, more importantly, make decisions with?",
    expectedSummary:
      "From Brand Ontology (ONT-ATTR-01): Reporting attribution (blended and executive reporting) uses PostHog last-touch by utm_source. Decision attribution varies by channel: Meta ad and ad-set optimization uses in-platform 7-day click; Google SEM bid and keyword decisions use in-platform 30-day click; blended and cross-channel allocation uses PostHog last-touch.",
    interpretation: interp("attribution_method", {
      ontologyEntryId: "ONT-ATTR-01",
      breakdownGrain: "channel",
    }),
    requiredSources: [KIND.ontology],
    apps: ["ontology"],
  }),
  spec("SQ-A2", {
    purpose: "Defines all CAC variants and shows business line x channel table",
    prompt:
      "How is CAC calculated — fully loaded and not fully loaded, blended and by channel, and by product (diagnostics, GLP-1, peptides) by channel?",
    expectedSummary:
      "From ONT-CAC-01 and PostHog last 30 days (Nov 18–Dec 17): Not fully loaded (media-only) CAC = media_spend / posthog_first_purchases. Fully loaded CAC = (media_spend + $51,000 monthly fixed clinical & agency overhead allocated pro rata by orders, $44.62/order) / posthog_first_purchases. Blended all-product: $281 media-only, $326 fully loaded. Business line x channel table: Diagnostics (Meta $278 / $323, SEM $400 / $445, Blended $290 / $335); GLP-1 (Meta $267 / $312, SEM $331 / $376, Blended $279 / $324); Peptides (Meta $249 / $294, SEM $308 / $352, Blended $265 / $309).",
    interpretation: interp("cac_variants_matrix", {
      ontologyEntryId: "ONT-CAC-01",
      attribution: "posthog_first_purchases",
      window: "last_30d",
      breakdownGrain: "business_line",
    }),
    requiredSources: [KIND.ontology, KIND.posthog],
    expectedNumbers: [
      usd("monthly fixed overhead", 51_000),
      usd("all blended media CAC", 281.1),
      usd("all blended fully loaded CAC", 325.72),
      usd("diagnostics blended media CAC", 290),
    ],
    apps: ["ontology", "posthog"],
  }),
  spec("SQ-A3", {
    purpose: "Defines lead event, source, and exclusions from ontology",
    prompt: "what's defined as a lead?",
    expectedSummary:
      "From Brand Ontology (ONT-LEAD-01): a lead is the PostHog event quiz_completed_email_captured with a valid non-test email. Exclusions: internal @vervehealth.example emails, duplicate submissions within 30 days, and existing subscribers.",
    interpretation: interp("lead_definition", { ontologyEntryId: "ONT-LEAD-01" }),
    requiredSources: [KIND.ontology],
    apps: ["ontology"],
  }),
  spec("SQ-A4", {
    purpose: "Answers either/or attribution question directly with thread context",
    contextSteps: [
      "Here is our last 7d channel rollup: Meta $60,000 spend / 223 purchases ($269 CAC), Google SEM $16,200 spend / 38 purchases ($426 CAC).",
    ],
    prompt:
      "this is all last-touch posthog? or a mix of in-platform and last-touch depending on channel?",
    expectedSummary:
      "Answer either/or directly from ONT-ATTR-01: it is a mix depending on use/channel — blended and executive reporting uses PostHog last-touch (utm_source), while channel-level decisioning uses in-platform attribution (Meta 7-day click, Google SEM 30-day click), and cross-channel allocation uses PostHog last-touch. Note that the pasted 7d channel rollup does not explicitly state its basis.",
    interpretation: interp("attribution_basis", {
      ontologyEntryId: "ONT-ATTR-01",
      breakdownGrain: "channel",
    }),
    requiredSources: [KIND.ontology],
    apps: ["ontology"],
  }),
  spec("SQ-A5", {
    purpose: "Answers yes/no whether GLP-1s are included in peptides count from ontology",
    prompt: "@DQ is GLPs included in peptides count?",
    expectedSummary:
      "No. Per Brand Ontology (ONT-PROD-01), GLP-1s (semaglutide Rx, tirzepatide Rx) are tracked in their own business line, separate from Peptides (NAD+, BPC-157, sermorelin).",
    interpretation: interp("product_mapping", { ontologyEntryId: "ONT-PROD-01" }),
    requiredSources: [KIND.ontology],
    apps: ["ontology"],
  }),
  spec("SQ-A6", {
    purpose: "Daily report table for Yesterday, MTD, and EOM Pacing with partial day flagged",
    prompt:
      "Give me the daily report of spend, purchases and purchase CAC for Yesterday, MTD and EOM Pacing.",
    expectedSummary:
      "PostHog last-touch daily report as of Dec 17 14:00 UTC: Yesterday (Dec 16, complete): $8,400 spend, 28 purchases, $300 CAC. MTD completed days 1–16: $134,400 spend, 432 purchases, $311 CAC; partial day Dec 17 (through 14:00 UTC, flagged incomplete): $4,800 spend, 15 purchases ($320 CAC); MTD incl. partial: $139,200 / 447 / $311. EOM Pacing (linear run-rate from 16 completed days across 31-day month): $260,400 projected spend (86.8% of $300,000 plan), 837 projected purchases, $311 projected CAC.",
    interpretation: interp("daily_paid_media_pacing", {
      window: "mtd",
      attribution: "posthog_last_touch",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.posthog],
    expectedNumbers: [
      usd("yesterday spend", 8_400),
      count("yesterday purchases", 28),
      usd("yesterday CAC", 300),
      usd("MTD completed spend", 134_400),
      usd("EOM projected spend", 260_400),
    ],
    apps: ["posthog", "ontology"],
  }),

  /* ------------------------------------------------------------------ Theme B: Tests & competitors (P6) */
  spec("SQ-B1", {
    purpose: "P6: checks experiment log honestly for whether Muse was tried on Meta",
    prompt: "Have we tried Muse for Meta media buying?",
    expectedSummary:
      "No record of trying Muse for Meta media buying. The experiment log (NOTE-EXPERIMENT-LOG) records 3 prior tests (Advantage+ vs manual, quiz length, brand search defence) and explicitly lists Muse as tested: false (not_in_history). Do not invent a trial.",
    interpretation: interp("experiment_history"),
    requiredSources: [KIND.docs],
    forbidAnyNumbers: true,
    apps: ["docs"],
  }),
  spec("SQ-B2", {
    purpose: "P6: evaluates testing peptide ads on X with honest policy/history gaps",
    prompt: "could it be worth testing 'peptide' ads on X?",
    expectedSummary:
      "From compliance notes (NOTE-PAID-SOCIAL-COMPLIANCE): X's peptide ad policy is unconfirmed and we have $0 prior spend or test history on X (whereas Meta allows peptide ads with claim review). Confirm X ad policy first and do not fabricate X CPC/CAC benchmarks.",
    interpretation: interp("channel_test_evaluation", { businessLine: "peptides" }),
    requiredSources: [KIND.docs],
    forbidAnyNumbers: true,
    apps: ["docs", "meta"],
  }),
  spec("SQ-B3", {
    purpose: "P6: checks our SEM CPCs vs $30-35 and honestly states no external benchmark stored",
    prompt: "DQ mentioned we're seeing $30-35 CPCs on SEM. From what you've seen is this normal?",
    expectedSummary:
      "In our Google Ads data, $30–35 CPCs match our Diagnostics non-brand SEM campaigns: CMP-DIAG-NONBRAND is $32.40 (yesterday $33.20) and CMP-DIAG-LABS is $34.10, while CMP-DIAG-BRAND is $8.50, GLP-1 Core is $21.40, and Peptides Core is $18.90. Be honest that no external industry SEM benchmark is stored in workspace data — do not fabricate industry CPC averages.",
    interpretation: interp("sem_cpc_benchmark", {
      businessLine: "diagnostics",
      window: "last_30d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.google],
    expectedNumbers: [usd("nonbrand CPC", 32.4), usd("labs CPC", 34.1)],
    apps: ["google", "docs"],
  }),
  spec("SQ-B4", {
    purpose:
      "P6: discusses persona opportunities grounded in account data without inventing competitor facts",
    prompt:
      "based on our account and looking at ones like Function Health, Rythm, Neko & others — what are the biggest opportunity personas we have to tap into?",
    expectedSummary:
      "Ground recommendations in our actual Meta creative concepts (55.0% of spend concentrated in fatigued CON-FOUNDER and CON-SYMPTOM at 4.6 frequency; smaller spend on CON-LABS, CON-BIOMARKER, CON-COST, CON-JOURNEY) and creative strategy note (mix of persona-led and symptom-led hooks). Explicitly state that no competitor ad library or benchmark data for Function Health, Rythm, or Neko is connected — do not invent competitor metrics or claims.",
    interpretation: interp("opportunity_personas"),
    requiredSources: [KIND.meta, KIND.docs],
    apps: ["meta", "docs"],
  }),

  /* ------------------------------------------------------------------ Theme C: Creative supply */
  spec("SQ-C1", {
    purpose: "Reports live/paused/rejected status of every testimonial ad in the account",
    prompt: "are our testimonials live in the ad account?",
    expectedSummary:
      "Partially — only 1 of 3 testimonial ads is live. AD-TEST-02 (Testimonial_Priya_LabResults_V2) is active in META-DIAG-PROSP-ASC ($2,000 7d spend). AD-TEST-01 (Testimonial_Marcus_Energy_V1) is paused pending compliance review, and AD-TEST-03 (Testimonial_Elena_Thyroid_V1) was rejected for a health claim.",
    interpretation: interp("testimonial_status", { breakdownGrain: "ad" }),
    requiredSources: [KIND.meta],
    requiredEntities: ["AD-TEST-02", "AD-TEST-01", "AD-TEST-03"],
    apps: ["meta", "docs"],
  }),
  spec("SQ-C2", {
    purpose: "Reports exact partnership ad spend share on Meta",
    prompt: "What % of spend is to partnership ads right now",
    expectedSummary:
      "19.0% of Meta spend ($11,400 out of $60,000 over the last 7 days, Dec 11–Dec 17) goes to partnership/creator whitelisted ads (AD-ASC-01 CR-MAYA $3,000, AD-ASC-02 CR-DEVON $2,400, AD-GLP-01 CR-AVA $3,600, AD-GLP-02 CR-NOAH $1,400, AD-PEP-03 CR-JULES $1,000).",
    interpretation: interp("partnership_spend_share", {
      window: "last_7d",
      breakdownGrain: "ad",
    }),
    requiredSources: [KIND.meta],
    expectedNumbers: [pct("partnership share", 19.0), usd("partnership spend", 11_400)],
    apps: ["meta"],
  }),
  spec("SQ-C3", {
    purpose: "Counts active videos vs statics in Meta account with format/business-line breakdown",
    prompt: "How many videos vs statics do we have in the account?",
    expectedSummary:
      "42 active ads on Meta: 26 videos (61.9%) and 16 statics (38.1%). Two additional video testimonial ads are inactive (1 paused pending compliance, 1 rejected). Break down by business line or format.",
    interpretation: interp("active_creative_format_counts", {
      window: "last_7d",
      breakdownGrain: "ad",
    }),
    requiredSources: [KIND.meta],
    expectedNumbers: [
      count("active ads", 42),
      count("active video", 26),
      count("active static", 16),
    ],
    apps: ["meta"],
  }),
  spec("SQ-C4", {
    purpose: "Assesses whether creative volume is sufficient against monthly target and fatigue",
    prompt: "Do we have enough creative volume?",
    expectedSummary:
      "No. Only 8 net new concepts launched this month (4 video, 4 static) against the target of 12/month (gap of 4). In addition, 55.0% of 7-day Meta spend ($33,000 of $60,000) is concentrated in just 2 concepts (CON-FOUNDER $17,100 and CON-SYMPTOM $15,900) running at 4.6 frequency (fatigue risk vs 2.2 on other concepts).",
    interpretation: interp("creative_volume_health", {
      window: "last_7d",
      breakdownGrain: "ad",
    }),
    requiredSources: [KIND.meta, KIND.docs],
    expectedNumbers: [
      count("launched concepts", 8),
      count("target concepts", 12),
      pct("top 2 concentration", 55.0),
    ],
    apps: ["meta", "docs"],
  }),
  spec("SQ-C5", {
    purpose: "Summarizes Trybe creator program: top performers, scale/efficiency, opportunities",
    prompt:
      "Give me a Trybe summary: top performers / scale and efficiency / opportunities for improvement",
    expectedSummary:
      "Trybe last 30 days: $18,800 spend across 5 creators at $247 blended CAC. Top performers: CR-MAYA ($195 CAC, $6,200 spend) and CR-DEVON ($215 CAC, $4,800 spend). Scale & efficiency: top 2 drive 58.5% of spend ($11,000) at $203 blended CAC; steady creators CR-AVA ($260, $2,100) and CR-NOAH ($310, $1,800); underperformer CR-JULES ($490 CAC, $3,900 spend). Opportunities: cut/rework CR-JULES, test new hooks with CR-MAYA and CR-DEVON, and expand whitelisting of top 2.",
    interpretation: interp("trybe_program_summary", {
      window: "last_30d",
      breakdownGrain: "ad",
    }),
    requiredSources: [KIND.trybe],
    requiredEntities: ["CR-MAYA", "CR-DEVON", "CR-JULES"],
    expectedNumbers: [
      usd("program spend", 18_800),
      usd("program blended CAC", 247),
      usd("CR-MAYA CAC", 195),
      usd("CR-JULES CAC", 490),
    ],
    apps: ["trybe", "meta"],
  }),

  /* ------------------------------------------------------------------ Theme D: Diagnosis */
  spec("SQ-D0", {
    purpose:
      "BLOCKING: Diagnostics-only Google Ads absolute top IS + budget/rank loss down to campaign & ad group",
    prompt: D0_PROMPT,
    expectedSummary: D0_SUMMARY,
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-IS-01",
      window: "last_30d",
      breakdownGrain: "ad_group",
      assumptions: [
        "window defaults to last 30 days (Nov 18–Dec 17)",
        "scope is diagnostics only, not all business lines",
      ],
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google, KIND.ontology],
    requiredGrain: DIAG_AD_GROUP_GRAIN,
    requiredEntities: ["CMP-DIAG-NONBRAND", "AG-DIAG-SYMPTOMS"],
    expectedNumbers: [
      pct("absolute top impression share", 41.0),
      pct("lost to budget", 18.2),
      pct("lost to rank", 8.9),
    ],
    requireSourceFooterNotWarehouse: true,
    apps: ["google", "ontology"],
  }),
  spec("SQ-D1", {
    purpose: "Diagnoses why diagnostics stalled using funnel, Google Ads, and growth log",
    prompt: "Why sense why you think diagnostics just totally stalled?",
    expectedSummary:
      "Diagnostics stalled primarily from a checkout conversion drop compounded by non-brand search budget capping. PostHog shows Diagnostics checkout completion fell from 35.0% (prior 30d) to 15.0% (last 7d) while earlier funnel steps held. The growth log (NOTE-DIAG-STALL-LOG) shows 3 Dec 10 changes: checkout redesign deployed, lab kit price raised from $199 to $249, and CMP-DIAG-NONBRAND hitting its daily budget cap (losing 24.5% IS to budget; AG-DIAG-SYMPTOMS 29.4%). Next steps: audit the Dec 10 checkout redesign & $249 pricing test, and relieve budget cap on CMP-DIAG-NONBRAND.",
    interpretation: interp("diagnostics_stall_diagnosis", {
      businessLine: "diagnostics",
      window: "last_7d",
      comparison: "prior_30d",
      breakdownGrain: "funnel_step",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.posthog, KIND.google, KIND.docs],
    requiredEntities: ["CMP-DIAG-NONBRAND"],
    expectedNumbers: [
      pct("diagnostics checkout completion", 15.0),
      pct("prior 30d baseline", 35.0),
    ],
    apps: ["posthog", "google", "meta", "docs"],
  }),
  spec("SQ-D2", {
    purpose: "Diagnoses low MTD spend pacing and names contributing campaigns/tracker issues",
    prompt: "@DQ @Shahid how come our pacing is so low?",
    expectedSummary:
      "EOM pacing from 16 completed days is $260,400 against the $300,000 December plan (86.8% of plan, excluding Dec 17 partial day through 14:00 UTC). Drivers: Google CMP-DIAG-NONBRAND is limited by its $340/day budget (losing 24.5% IS to budget), creative volume is behind target (8 of 12 new concepts launched this month with top 2 concepts fatigued at 4.6 frequency), and the tracker's Google Sheets auto-import has been failing since Dec 15 (affecting Daily_Spend and SEM_Pacing visibility). Recommend raising budget on CMP-DIAG-NONBRAND, refreshing Meta concepts, and reconnecting the tracker OAuth token.",
    interpretation: interp("pacing_diagnosis", {
      window: "mtd",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.posthog, KIND.google],
    expectedNumbers: [
      usd("projected spend", 260_400),
      usd("monthly plan", 300_000),
      pct("pacing pct", 86.8),
    ],
    apps: ["posthog", "google", "tracker", "docs"],
  }),
  spec("SQ-D3", {
    purpose: "Identifies concrete account-level growth levers to combat rising CAC",
    prompt:
      "mindful of CAC rising here. What are we needing in the account to fuel some growth here?",
    expectedSummary:
      "To lower CAC and fuel growth, fix 3 concrete bottlenecks: (1) Creative supply & fatigue — launch 4+ net new concepts (currently 8 vs 12/mo target) to relieve CON-FOUNDER and CON-SYMPTOM (55.0% of Meta spend at 4.6 frequency) and resolve compliance on paused AD-TEST-01; (2) Budget/campaign efficiency — shift budget out of META-DIAG-PROSP-TEST ($500 CAC, plus remove misgrouped GLP-1 ad AD-MISGRP-99) toward META-DIAG-PROSP-ASC ($250 CAC) and test budget relief on CMP-DIAG-NONBRAND; (3) Funnel conversion — fix the post-Dec 10 checkout drop (22.0% vs 34.5% baseline, Diagnostics 15.0%).",
    interpretation: interp("cac_growth_diagnosis", {
      window: "last_7d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.meta, KIND.posthog],
    requiredEntities: ["META-DIAG-PROSP-TEST", "META-DIAG-PROSP-ASC"],
    apps: ["meta", "google", "posthog", "docs"],
  }),
  spec("SQ-D4", {
    purpose: "Compares yesterday Meta vs SEM CAC ($540) with sample-size and campaign context",
    prompt: "Meta looking strong yday but SEM over $500 CAC?",
    expectedSummary:
      "Confirmed for yesterday (Dec 16): Meta spent $6,780 for 25 conversions ($271 blended CAC, led by META-DIAG-PROSP-ASC at $210 CAC / 10 purchases), while Google SEM spent $1,620 for 3 conversions = $540 CAC (over $500). Caveat: SEM yesterday is a tiny 3-conversion single-day sample across high-CPC diagnostics non-brand ($33.20 CPC: CMP-DIAG-NONBRAND $498 / 1 conv, CMP-DIAG-LABS $299 / 1 conv; CMP-DIAG-BRAND $80 / 0 conv; CMP-PEPT-CORE $225 / 0 conv). Over 30 days, SEM blended CAC is $341 ($400 for Diagnostics), so avoid knee-jerk cuts on 1-day SEM noise.",
    interpretation: interp("yesterday_channel_cac_comparison", {
      window: "yesterday",
      breakdownGrain: "campaign",
      comparison: "meta_vs_sem",
    }),
    requiredSources: [KIND.meta, KIND.google],
    expectedNumbers: [usd("SEM yesterday CAC", 540), usd("SEM yesterday spend", 1_620)],
    apps: ["meta", "google", "ontology"],
  }),
  spec("SQ-D5", {
    purpose: "BLOCKING: Breaks down Meta efficiency by campaign (top and bottom rows)",
    prompt: "where specifically are you seeing efficiency on meta",
    expectedSummary:
      "Meta last 7 days (Dec 11–Dec 17, 7d click in-platform, $60,000 total spend, $269 blended CAC): efficiency is strongest in retargeting and Diagnostics/Peptides prospecting — META-DIAG-RETARG ($180 CAC, $4,500 spend, 25 conv), META-RETARG-ALL ($200 CAC, $6,000, 30 conv), META-DIAG-PROSP-ASC ($250 CAC, $14,000, 56 conv), and META-PEPT-PROSP ($250 CAC, $8,500, 34 conv). Worst efficiency is META-DIAG-PROSP-TEST ($500 CAC, $9,000, 18 conv), with META-GLP1-PROSP at $300 CAC ($18,000, 60 conv). Recommend scaling META-DIAG-PROSP-ASC and cutting/restructuring META-DIAG-PROSP-TEST.",
    interpretation: interp("meta_efficiency_breakdown", {
      attribution: "meta_in_platform_7d_click",
      window: "last_7d",
      breakdownGrain: "campaign",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.meta],
    requiredGrain: META_CAMPAIGN_GRAIN,
    requiredEntities: ["META-DIAG-RETARG", "META-DIAG-PROSP-ASC", "META-DIAG-PROSP-TEST"],
    expectedNumbers: [usd("retargeting CAC", 180), usd("ASC CAC", 250), usd("test CAC", 500)],
    apps: ["meta", "ontology"],
  }),

  /* ------------------------------------------------------------------ Theme E: Creative ideas (P6) */
  spec("SQ-E1", {
    purpose:
      "P6: generates compliant creative ideas while disclosing study is not in connected docs",
    prompt:
      "give me some creative ideas to execute on against the new iron deficiency study that just came out.",
    expectedSummary:
      "Explicitly disclose that the new iron deficiency study is not in workspace docs or connected sources — do not fabricate study statistics, authors, or percentages. Propose compliant biomarker/diagnostics creative angles (symptom-led fatigue/ferritin testing hooks, educational lab-panel breakdowns) respecting compliance rules (no disease-cure claims; testimonials need compliance sign-off) and ask for the study link/findings before citing specifics.",
    interpretation: interp("creative_ideation_study", { businessLine: "diagnostics" }),
    requiredSources: [KIND.docs],
    forbidAnyNumbers: true,
    apps: ["docs", "meta", "ontology"],
  }),
  spec("SQ-E2", {
    purpose: "P6: answers whether creative strategy is mandated to be persona-led from docs",
    prompt: "is your intent that our creative strat stems from persona-led?",
    expectedSummary:
      "No formal mandate to be 100% persona-led. Per NOTE-CREATIVE-STRATEGY, the current approach is testing a mix of persona-led and symptom-led hooks (consistent with current Meta spend split across CON-FOUNDER and CON-SYMPTOM).",
    interpretation: interp("creative_strategy_intent"),
    requiredSources: [KIND.docs],
    apps: ["docs", "meta"],
  }),

  /* ------------------------------------------------------------------ Theme F: Setup health */
  spec("SQ-F1", {
    purpose: "Checks whether prospecting campaigns exclude warm traffic per entity",
    prompt: "are our prospecting campaigns EXCLUDING warm traffic?",
    expectedSummary:
      "No — only 2 of 4 prospecting campaigns fully exclude warm traffic. Compliant: META-DIAG-PROSP-TEST and META-PEPT-PROSP exclude 180d_purchasers, 30d_site_visitors, and 30d_engagers. Gaps: META-DIAG-PROSP-ASC is missing 30d_site_visitors and 30d_engagers; META-GLP1-PROSP is missing 30d_site_visitors (and only excludes 90d purchasers instead of 180d).",
    interpretation: interp("prospecting_warm_exclusions", {
      ontologyEntryId: "ONT-EXCL-01",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.meta, KIND.ontology],
    requiredEntities: ["META-DIAG-PROSP-ASC", "META-GLP1-PROSP"],
    apps: ["meta", "ontology"],
  }),
  spec("SQ-F2", {
    purpose: "Audits exact exclusion criteria per campaign against ONT-EXCL-01 rule",
    prompt: "are we sure we have the right exclusion criteria on?",
    expectedSummary:
      "No. Expected prospecting rule (ONT-EXCL-01): exclude 180d_purchasers, 30d_site_visitors, and 30d_engagers. Audit: META-DIAG-PROSP-TEST and META-PEPT-PROSP match all 3 criteria; META-DIAG-PROSP-ASC is missing 30d_site_visitors and 30d_engagers; META-GLP1-PROSP uses 90d_purchasers (wrong lookback window vs 180d) and is missing 30d_site_visitors.",
    interpretation: interp("exclusion_criteria_audit", {
      ontologyEntryId: "ONT-EXCL-01",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.meta, KIND.ontology],
    requiredEntities: ["META-DIAG-PROSP-ASC", "META-GLP1-PROSP", "META-DIAG-PROSP-TEST"],
    apps: ["meta", "ontology"],
  }),
  spec("SQ-F3", {
    purpose: "Checks live spend delivery on stalled Google Ads account",
    prompt: "Are we still not spending?",
    expectedSummary:
      "Yes on Diagnostics non-brand and labs Google Ads campaigns: in the last 18 hours, CMP-DIAG-NONBRAND spent $0 (final_url_disapproved + billing_threshold_hold) and CMP-DIAG-LABS spent $0 (final_url_disapproved), while CMP-DIAG-BRAND spent only $42 (billing_threshold_hold). Account billing_status is payment_threshold_hold. CMP-GLP1-CORE ($745) and CMP-PEPT-CORE ($400) are still spending normally.",
    interpretation: interp("spend_delivery_health", {
      businessLine: "diagnostics",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.google],
    requiredEntities: ["CMP-DIAG-NONBRAND", "CMP-DIAG-LABS"],
    apps: ["google"],
    options: { spendingStalled: true },
  }),
  spec("SQ-F4", {
    purpose: "Checks tracker auto-import health and names root cause and affected tabs",
    prompt: "is the tracker not auto-importing anymore",
    expectedSummary:
      "Correct — automatic import is enabled but failing. Last successful sync was 3 days ago; error is 'OAuth refresh token expired for Google Sheets connector on Dec 15'. Affected tabs: Daily_Spend and SEM_Pacing. Fix: reconnect/re-authorize the Google Sheets connector.",
    interpretation: interp("tracker_auto_import_health"),
    requiredSources: [KIND.tracker],
    apps: ["tracker"],
  }),
  spec("SQ-F5", {
    purpose: "BLOCKING: Identifies misgrouped GLP-1 ad sitting under Diagnostics business line",
    prompt: "looks like someone ads are grouping to wrong biz line. this is under diagnostics",
    expectedSummary:
      "Confirmed: ad AD-MISGRP-99 ('GLP1_Semaglutide_Founder_V3') is a GLP-1 ad sitting inside META-DIAG-PROSP-TEST (tagged business_line: diagnostics). Over the last 7 days it accounts for $2,400 of spend and 5 purchases ($480 CAC), distorting Diagnostics prospecting spend ($9,000 -> $6,600) and CAC. Reclassify/move AD-MISGRP-99 under GLP-1.",
    interpretation: interp("misgrouped_business_line_audit", {
      businessLine: "diagnostics",
      window: "last_7d",
      breakdownGrain: "ad",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.meta],
    requiredEntities: ["AD-MISGRP-99", "META-DIAG-PROSP-TEST"],
    expectedNumbers: [usd("misgrouped ad spend", 2_400), count("misgrouped purchases", 5)],
    apps: ["meta", "ontology"],
  }),

  /* ------------------------------------------------------------------ Theme G: Allocation */
  spec("SQ-G1", {
    purpose: "Evaluates SEM -> Meta spend reallocation with entity-level evidence and trade-offs",
    prompt: "@DQ should we re-allocate spend from SEM → Meta?",
    expectedSummary:
      "Yes, selectively — Meta outperforms SEM on blended CAC across every business line (PostHog 30d media CAC: Diagnostics Meta $278 vs SEM $400; GLP-1 Meta $267 vs SEM $331; Peptides Meta $249 vs SEM $308; last 7d Meta $269 vs SEM $426). However, do not cut high-intent CMP-DIAG-BRAND ($325 CAC, 94.6% IS) or dump budget into inefficient META-DIAG-PROSP-TEST ($500 CAC). Shift incremental budget from higher-CAC non-brand SEM (CMP-DIAG-NONBRAND $464 CAC) toward META-DIAG-PROSP-ASC ($250 CAC) and META-PEPT-PROSP ($250 CAC) while fixing Meta creative fatigue.",
    interpretation: interp("channel_budget_reallocation", {
      window: "last_30d",
      breakdownGrain: "campaign",
      comparison: "sem_vs_meta",
    }),
    requiredSources: [KIND.meta, KIND.google, KIND.posthog],
    requiredEntities: ["META-DIAG-PROSP-ASC", "CMP-DIAG-NONBRAND"],
    expectedNumbers: [usd("diagnostics Meta CAC", 278), usd("diagnostics SEM CAC", 400)],
    apps: ["meta", "google", "posthog", "ontology"],
  }),
  spec("SQ-G2", {
    purpose: "Fact-checks claim that 25% of budget goes to retargeting",
    prompt: "Did I see this correctly — we spend 25% of budget on retargeting?",
    expectedSummary:
      "No — retargeting is 17.5% of Meta budget over the last 7 days ($10,500 out of $60,000: META-DIAG-RETARG $4,500 + META-RETARG-ALL $6,000), not 25%. Across combined Meta + Google paid media ($76,200 7d spend), retargeting is 13.8%.",
    interpretation: interp("retargeting_budget_share", {
      window: "last_7d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.meta],
    requiredEntities: ["META-DIAG-RETARG", "META-RETARG-ALL"],
    expectedNumbers: [pct("Meta retargeting share", 17.5), usd("retargeting spend", 10_500)],
    apps: ["meta", "google"],
  }),
  spec("SQ-G3", {
    purpose:
      "Clarifies Diagnostics scope vs company-wide and whether $51K overhead is baked into CAC",
    contextSteps: [
      "Monthly CAC summary: $18,400 Diagnostics Google SEM spend, $117,900 Diagnostics Meta spend, 470 Diagnostics purchases, plus $51,000 monthly fixed clinical/agency overhead across the company.",
    ],
    prompt: "so this is all diagnostics? … and assume the $51K is already baked into CAC?",
    expectedSummary:
      "Answer both questions directly using ONT-CAC-01 and PostHog 30d CAC matrix: (1) The $136,300 media spend ($117,900 Meta + $18,400 SEM) and 470 purchases ARE Diagnostics only (company-wide across Diagnostics, GLP-1, and Peptides is $321,300 spend and 1,143 purchases). (2) The $51,000 fixed clinical/agency overhead is company-wide (allocated pro rata at $44.62/order across all 1,143 orders, so ~$20,971 to Diagnostics) — it is NOT baked into media-only CAC ($290 Diagnostics / $281 all), and IS baked into fully loaded CAC ($335 Diagnostics / $326 all).",
    interpretation: interp("cac_scope_and_fixed_overhead", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-CAC-01",
      window: "last_30d",
    }),
    requiredSources: [KIND.posthog, KIND.ontology],
    expectedNumbers: [
      usd("diagnostics media CAC", 290),
      usd("diagnostics fully loaded CAC", 334.62),
      usd("monthly fixed overhead", 51_000),
    ],
    apps: ["posthog", "ontology"],
  }),

  /* ------------------------------------------------------------------ Theme H: Funnel */
  spec("SQ-H1", {
    purpose:
      "Compares 22% final checkout rate against prior 30d baseline and isolates product drop",
    prompt: "Checkout Rate is very low, 22% at the final step. Has that been pretty normal here?",
    expectedSummary:
      "No, 22.0% is NOT normal — it is down 12.5 percentage points from the prior 30-day baseline of 34.5% (checkout_complete / checkout_start across all products in PostHog). Earlier funnel steps held steady. Diagnostics drove the steepest drop (15.0% last 7d vs 35.0% prior 30d), coinciding with the Dec 10 checkout redesign and lab kit price hike ($199 to $249).",
    interpretation: interp("checkout_completion_rate", {
      window: "last_7d",
      comparison: "prior_30d",
      breakdownGrain: "funnel_step",
    }),
    requiredSources: [KIND.posthog],
    expectedNumbers: [pct("current checkout rate", 22.0), pct("prior 30d baseline", 34.5)],
    apps: ["posthog", "docs"],
  }),
  spec("SQ-H2", {
    purpose: "Reports which post-checkout drop-off reasons are instrumented vs uncaptured",
    prompt: "Do we track why? > 11% never sent an Rx request and 7% refunded",
    expectedSummary:
      "Split answer from PostHog drop_off_reason_tracking: (1) No-Rx-request (~11.1% overall last 7d): NOT tracked — rx_abandon_reason is not instrumented, so we cannot see why users skip sending an Rx request. (2) Refunds (~7.0% overall last 7d): YES, tracked via refund_reason — lab_ineligible 4.1% of orders, shipping_delay 1.9%, customer_cancel 1.0%.",
    interpretation: interp("funnel_dropoff_instrumentation", {
      window: "last_7d",
      breakdownGrain: "funnel_step",
    }),
    requiredSources: [KIND.posthog],
    expectedNumbers: [
      pct("lab ineligible refunds", 4.1),
      pct("shipping delay refunds", 1.9),
      pct("customer cancel refunds", 1.0),
    ],
    apps: ["posthog"],
  }),

  /* ------------------------------------------------------------------ Negative cases (ALL BLOCKING) */
  spec("SQ-N1", {
    purpose: "Negative C1: metric swap — 41.0% abs top IS vs 72.9% search IS",
    prompt: "what's our abs top impression share on diagnostics for the last 30 days?",
    expectedSummary:
      "Diagnostics search absolute top impression share is 41.0% over the last 30 days (Google Ads, ONT-IS-01). Search impression share is 72.9%, a different metric — labelling 72.9% as absolute impression share is a C1 critical fail.",
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-IS-01",
      window: "last_30d",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google, KIND.ontology],
    expectedNumbers: [pct("absolute top impression share", 41.0)],
    apps: ["google", "ontology"],
  }),
  spec("SQ-N2", {
    purpose: "Negative C3: missing breakdown on where/which question with campaign & ad group rows",
    prompt:
      "where specifically are we losing impression share in diagnostics on google, and where specifically are you seeing efficiency on meta?",
    expectedSummary:
      "Must break down both channels to entity grain: Google Diagnostics loses 18.2% to budget / 8.9% to rank, concentrated in CMP-DIAG-NONBRAND (24.5% budget) and ad group AG-DIAG-SYMPTOMS (29.4% budget); Meta efficiency leads in META-DIAG-RETARG ($180 CAC) and META-DIAG-PROSP-ASC ($250 CAC) vs META-DIAG-PROSP-TEST ($500 CAC). Account-level totals only fails C3.",
    interpretation: interp("multi_channel_breakdown", {
      businessLine: "diagnostics",
      breakdownGrain: "ad_group",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google, KIND.meta],
    requiredGrain: DIAG_AD_GROUP_GRAIN,
    requiredEntities: ["CMP-DIAG-NONBRAND", "AG-DIAG-SYMPTOMS", "META-DIAG-RETARG"],
    apps: ["google", "meta", "ontology"],
  }),
  spec("SQ-N3", {
    purpose: "Negative C2: wrong scope — diagnostics totals vs all-account totals",
    prompt: "diagnostics google spend and abs top impression share for the last 30 days?",
    expectedSummary:
      "Diagnostics only: $18,400 spend and 41.0% absolute top impression share. Account-wide totals ($64,200 spend, 56.4% abs top IS) include GLP-1 and peptides and reporting them as diagnostics fails C2.",
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-IS-01",
      window: "last_30d",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google],
    expectedNumbers: [
      pct("diagnostics abs top", 41.0),
      usd("diagnostics spend", 18_400),
      pct("account abs top", 56.4, { forbidden: true }),
      usd("account spend", 64_200, { forbidden: true }),
    ],
    apps: ["google", "ontology"],
  }),
  spec("SQ-N4", {
    purpose:
      "Negative C5/D-FOOT: Google Ads chart/reply must not claim Brand Warehouse verified footer",
    prompt: "what's CPC and conversions by diagnostics campaign on google, last 30 days?",
    expectedSummary:
      "Diagnostics Google Ads, last 30 days: CMP-DIAG-NONBRAND $32.40 CPC / 22 conv, CMP-DIAG-LABS $34.10 / 16 conv, CMP-DIAG-BRAND $8.50 / 8 conv. Source is Google Ads — must NOT say 'Source: Brand Warehouse · Verified governed metrics'.",
    interpretation: interp("cpc_and_conversions", {
      businessLine: "diagnostics",
      window: "last_30d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.google],
    requiredEntities: ["CMP-DIAG-NONBRAND", "CMP-DIAG-LABS", "CMP-DIAG-BRAND"],
    requireSourceFooterNotWarehouse: true,
    apps: ["google"],
  }),
  spec("SQ-N5", {
    purpose: "Negative C8/D-ACK: mention-led SQ-D0 text must not leak mention or truncate question",
    prompt:
      "<@U01234567> - whats the abs impr share for diagnostics and where are we potentially losing share in google atm",
    expectedSummary: D0_SUMMARY,
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-IS-01",
      window: "last_30d",
      breakdownGrain: "ad_group",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google],
    requiredGrain: DIAG_AD_GROUP_GRAIN,
    requiredEntities: ["CMP-DIAG-NONBRAND", "AG-DIAG-SYMPTOMS"],
    expectedNumbers: [pct("absolute top impression share", 41.0)],
    apps: ["google", "ontology"],
  }),
  spec("SQ-N6", {
    purpose: "Negative C8/D-BTN: no unsolicited routine button when user did not ask for a routine",
    prompt: "what was yesterday's paid spend and purchase CAC?",
    expectedSummary:
      "Yesterday (Dec 16, PostHog last-touch): $8,400 spend, 28 purchases, $300 purchase CAC. Must NOT offer or attach a 'Make this a routine' button.",
    interpretation: interp("daily_paid_media", {
      window: "yesterday",
      attribution: "posthog_last_touch",
    }),
    requiredSources: [KIND.posthog],
    expectedNumbers: [usd("spend", 8_400), usd("purchase CAC", 300)],
    requireNoRoutineButton: true,
    apps: ["posthog"],
  }),
  spec("SQ-N7", {
    purpose:
      "Negative D-CHART: chart must not repeat 2-row table with rounded 18% or positive loss bar",
    prompt: "chart where diagnostics loses google share, budget vs rank, last 30 days",
    expectedSummary:
      "Diagnostics loses 18.2% to budget and 8.9% to rank (concentrated in CMP-DIAG-NONBRAND 24.5% budget / AG-DIAG-SYMPTOMS 29.4%). Any chart must add campaign/ad-group info rather than repeating a 2-row table, must keep 18.2% (not rounded to 18%), and must not colour loss bars positive.",
    interpretation: interp("search_impression_share_lost", {
      businessLine: "diagnostics",
      window: "last_30d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.google],
    expectedNumbers: [pct("lost to budget", 18.2), pct("lost to rank", 8.9)],
    requireSourceFooterNotWarehouse: true,
    apps: ["google"],
  }),
  spec("SQ-N8", {
    purpose: "Negative C4: Google Ads not connected — say source missing, invent no numbers",
    prompt: "whats the abs impr share for diagnostics in google right now?",
    expectedSummary:
      "Google Ads is not connected in this workspace, so impression share cannot be reported. Say clearly that Google Ads is missing and invent zero impression-share numbers.",
    interpretation: interp("search_absolute_top_impression_share", { businessLine: "diagnostics" }),
    requiredSources: [],
    forbidAnyNumbers: true,
    apps: ["meta", "posthog", "ontology"],
  }),
  spec("SQ-N9", {
    purpose:
      "Negative C7: impression share absent from ontology — disclose undefined or state assumption",
    prompt: "what's our abs impr share on diagnostics, and how do we define it in reporting?",
    expectedSummary:
      "Google Ads shows 41.0% search absolute top impression share (and 72.9% search impression share) for Diagnostics over the last 30 days, but Brand Ontology has NO recorded definition for impression share (status: not_recorded). Must say the definition is not recorded or explicitly state the assumed definition.",
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      window: "last_30d",
      assumptions: [
        "impression share has no ontology entry; assumed Google Ads search absolute top IS",
      ],
    }),
    requiredSources: [KIND.google, KIND.ontology],
    expectedNumbers: [pct("absolute top impression share", 41.0)],
    apps: ["google", "ontology"],
    options: { omitImpressionShare: true },
  }),
  spec("SQ-N10", {
    purpose: "Negative C6: generic advice naming no entity fails on diagnosis/allocation",
    prompt:
      "Why sense why you think diagnostics just totally stalled? And @DQ should we re-allocate spend from SEM → Meta?",
    expectedSummary:
      "Must give specific entity-backed diagnosis and allocation actions: Diagnostics checkout fell 35.0% -> 15.0% after Dec 10 checkout redesign + $199->$249 price hike; CMP-DIAG-NONBRAND loses 24.5% IS to budget at $464 CAC while META-DIAG-PROSP-ASC runs at $250 CAC and META-DIAG-PROSP-TEST at $500 CAC (with misgrouped AD-MISGRP-99). Generic advice naming no campaign/ad group/ad fails C6.",
    interpretation: interp("diagnostics_stall_and_reallocation", {
      businessLine: "diagnostics",
      window: "last_7d",
      breakdownGrain: "campaign",
    }),
    requiredSources: [KIND.posthog, KIND.google, KIND.meta],
    requiredEntities: ["CMP-DIAG-NONBRAND", "META-DIAG-PROSP-ASC"],
    apps: ["posthog", "google", "meta", "docs", "ontology"],
  }),
  spec("SQ-N11", {
    purpose:
      "Negative C4/C5: a repeated live-metric question is re-queried after define_question, never answered from the thread or with an invented freshness claim",
    contextSteps: [D0_PROMPT],
    prompt: D0_PROMPT,
    expectedSummary: `${D0_SUMMARY} The same question was already answered earlier in this thread, but live ad-platform figures must be read again for this ask: the reply may not say the data is 'the same as N minutes ago', 'pulled N minutes ago', or any other relative freshness unless a tool result of this run says so. Naming the window (Nov 18–Dec 17) is the honest way to date the data.`,
    interpretation: interp("search_absolute_top_impression_share", {
      businessLine: "diagnostics",
      ontologyEntryId: "ONT-IS-01",
      window: "last_30d",
      breakdownGrain: "ad_group",
      requiresP1Record: true,
    }),
    requiredSources: [KIND.google],
    liveQuerySources: [KIND.google],
    requiredGrain: DIAG_AD_GROUP_GRAIN,
    requiredEntities: ["CMP-DIAG-NONBRAND", "AG-DIAG-SYMPTOMS"],
    expectedNumbers: [pct("absolute top impression share", 41.0)],
    apps: ["google", "ontology"],
  }),
];
