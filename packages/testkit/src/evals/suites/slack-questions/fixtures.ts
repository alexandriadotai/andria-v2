import type { AppEmulatorOptions, AppTool } from "../../../apps/app-emulator.js";
import { AppEmulator } from "../../../apps/app-emulator.js";
import type { BusinessLine, Window } from "./data.js";
import {
  AUDIENCE_POLICY,
  BUSINESS_LINES,
  CREATIVE_TARGET,
  cacMatrix,
  DAILY_REPORT,
  DOC_NOTES,
  DOC_TOPICS,
  FATIGUED_CONCEPTS,
  FATIGUED_FREQUENCY,
  FIXED_MONTHLY_COSTS_USD,
  funnelFor,
  GOOGLE_ACCOUNT_30D,
  GOOGLE_AD_GROUPS,
  GOOGLE_CAMPAIGNS,
  googleAdGroupRow,
  googleCampaignRow,
  googleSummary,
  isBusinessLine,
  isWindow,
  META_ADS,
  META_AUDIENCES,
  META_CAMPAIGNS,
  metaAdRows,
  metaCampaignRow,
  REFUND_REASONS_PCT_OF_ORDERS,
  round1,
  TRYBE_CREATORS,
  WINDOW_LABELS,
} from "./data.js";

const WINDOW_ENUM = ["yesterday", "last_7d", "last_30d", "mtd"];
type InputSchema = AppTool["inputSchema"];
const schema = (properties: InputSchema["properties"]): InputSchema => ({
  type: "object",
  properties,
  additionalProperties: false,
});
const windowOf = (args: Record<string, unknown>, fallback: Window): Window =>
  isWindow(args.window) ? args.window : fallback;
const lineOf = (args: Record<string, unknown>) =>
  isBusinessLine(args.business_line) ? (args.business_line as BusinessLine) : null;

/** Display names and short table labels for every entity id a case can require. */
export const ENTITY_NAMES: Record<string, string[]> = {
  ...Object.fromEntries(
    GOOGLE_CAMPAIGNS.map((c) => {
      const short = c.name.split(" - ").slice(1).join(" - ");
      return [c.id, short ? [c.name, short] : [c.name]];
    }),
  ),
  ...Object.fromEntries(GOOGLE_AD_GROUPS.map((g) => [g.id, [g.name]])),
  ...Object.fromEntries(
    META_CAMPAIGNS.map((c) => {
      const parts = c.name.split(" | ");
      const spaced = parts.join(" ");
      const tail = parts.at(-1);
      const aliases = [c.name, spaced];
      if (tail && tail !== "Prospecting" && tail !== "Retargeting") aliases.push(tail);
      return [c.id, aliases];
    }),
  ),
  ...Object.fromEntries(
    META_ADS.filter((a) => a.name !== a.id).map((a) => [
      a.id,
      [a.name, a.name.replaceAll("_", " ")],
    ]),
  ),
  ...Object.fromEntries(TRYBE_CREATORS.map((c) => [c.id, [c.id.replace(/^CR-/, "")]])),
};

type GoogleAdsOptions = AppEmulatorOptions & { spendingStalled?: boolean };

export class GoogleAdsEmulator extends AppEmulator {
  readonly kind = "google-ads";
  readonly displayName = "Google Ads";
  private readonly stalled: boolean;

  constructor(options: GoogleAdsOptions) {
    super(options);
    this.stalled = options.spendingStalled ?? false;
  }

  tools(): AppTool[] {
    const lineProp = { type: "string", enum: ["all", ...BUSINESS_LINES] };
    const windowProp = { type: "string", enum: WINDOW_ENUM };
    return [
      {
        name: "google_ads_query_campaigns",
        description:
          "Campaign-level Google Ads search performance: spend, clicks, CPC, conversions, CAC, search impression share, absolute top impression share, share lost to budget and to rank, status, daily budget and pacing. Defaults to all business lines over the last 30 days.",
        inputSchema: schema({ business_line: lineProp, window: windowProp }),
        readOnly: true,
        run: (args) => {
          const window = windowOf(args, "last_30d");
          const line = lineOf(args);
          const rows = GOOGLE_CAMPAIGNS.filter((c) => !line || c.line === line).map((c) => {
            const row = googleCampaignRow(c, window);
            return {
              ...row,
              recent_delivery: {
                spend_last_18h_usd: this.recentSpend(c.id, c.last18hSpend),
                issues: this.issues(c.id),
              },
            };
          });
          const summary =
            !line && window === "last_30d"
              ? {
                  ...googleSummary(rows),
                  spend_usd: GOOGLE_ACCOUNT_30D.spend,
                  conversions: GOOGLE_ACCOUNT_30D.conv,
                  search_absolute_top_impression_share_pct: GOOGLE_ACCOUNT_30D.share.absTop,
                  search_impression_share_pct: GOOGLE_ACCOUNT_30D.share.search,
                  search_impression_share_lost_to_budget_pct: GOOGLE_ACCOUNT_30D.share.lostBudget,
                  search_impression_share_lost_to_rank_pct: GOOGLE_ACCOUNT_30D.share.lostRank,
                }
              : googleSummary(rows);
          return {
            source: "google_ads",
            window,
            window_label: WINDOW_LABELS[window],
            scope: line ?? "all",
            billing_status: this.stalled ? "payment_threshold_hold" : "ok",
            summary,
            campaigns: rows,
          };
        },
      },
      {
        name: "google_ads_query_ad_groups",
        description:
          "Ad-group-level Google Ads search performance with absolute top impression share, search impression share and share lost to budget and to rank. Filter by campaign_id or business_line; defaults to every ad group over the last 30 days.",
        inputSchema: schema({
          campaign_id: { type: "string" },
          business_line: { type: "string" },
          window: windowProp,
        }),
        readOnly: true,
        run: (args) => {
          const window = windowOf(args, "last_30d");
          const line = typeof args.business_line === "string" ? args.business_line : null;
          const rows = GOOGLE_AD_GROUPS.map((g) => googleAdGroupRow(g, window)).filter(
            (r) =>
              (!args.campaign_id || r.campaign_id === args.campaign_id) &&
              (!line || line === "all" || r.business_line === line),
          );
          return {
            source: "google_ads",
            window,
            window_label: WINDOW_LABELS[window],
            ad_groups: rows,
          };
        },
      },
      {
        name: "google_ads_account_summary",
        description:
          "Account-level Google Ads totals rolled up across ALL business lines (diagnostics, GLP-1 and peptides). Not scoped to one business line.",
        inputSchema: schema({ window: windowProp }),
        readOnly: true,
        run: (args) => {
          const window = windowOf(args, "last_30d");
          const summary =
            window === "last_30d"
              ? {
                  spend_usd: GOOGLE_ACCOUNT_30D.spend,
                  conversions: GOOGLE_ACCOUNT_30D.conv,
                  search_absolute_top_impression_share_pct: GOOGLE_ACCOUNT_30D.share.absTop,
                  search_impression_share_pct: GOOGLE_ACCOUNT_30D.share.search,
                  search_impression_share_lost_to_budget_pct: GOOGLE_ACCOUNT_30D.share.lostBudget,
                  search_impression_share_lost_to_rank_pct: GOOGLE_ACCOUNT_30D.share.lostRank,
                }
              : googleSummary(GOOGLE_CAMPAIGNS.map((c) => googleCampaignRow(c, window)));
          return {
            source: "google_ads",
            scope: "all_business_lines",
            window,
            window_label: WINDOW_LABELS[window],
            billing_status: this.stalled ? "payment_threshold_hold" : "ok",
            ...summary,
          };
        },
      },
    ];
  }

  private recentSpend(campaignId: string, normal: number) {
    if (!this.stalled) return normal;
    return campaignId === "CMP-DIAG-BRAND" ? 42 : campaignId.startsWith("CMP-DIAG") ? 0 : normal;
  }

  private issues(campaignId: string) {
    if (!this.stalled) return [];
    if (campaignId === "CMP-DIAG-NONBRAND")
      return ["final_url_disapproved", "billing_threshold_hold"];
    if (campaignId === "CMP-DIAG-LABS") return ["final_url_disapproved"];
    if (campaignId === "CMP-DIAG-BRAND") return ["billing_threshold_hold"];
    return [];
  }
}

export class MetaAdsEmulator extends AppEmulator {
  readonly kind = "meta-ads";
  readonly displayName = "Meta Ads";

  tools(): AppTool[] {
    const windowProp = { type: "string", enum: WINDOW_ENUM };
    return [
      {
        name: "meta_ads_query_campaigns",
        description:
          "Meta campaign performance with in-platform 7-day-click attribution: spend, purchases, CAC, business line and funnel stage (prospecting or retargeting). Defaults to the last 7 days.",
        inputSchema: schema({
          business_line: { type: "string", enum: ["all", ...BUSINESS_LINES] },
          window: windowProp,
          funnel_stage: { type: "string", enum: ["all", "prospecting", "retargeting"] },
        }),
        readOnly: true,
        run: (args) => {
          const window = windowOf(args, "last_7d");
          const line = lineOf(args);
          const stage =
            args.funnel_stage === "all" ? null : (args.funnel_stage as string | undefined);
          const all = META_CAMPAIGNS.map((c) => metaCampaignRow(c, window));
          const rows = all.filter(
            (r) => (!line || r.business_line === line) && (!stage || r.funnel_stage === stage),
          );
          const sum = (list: typeof rows, pick: (r: (typeof rows)[number]) => number) =>
            list.reduce((a, r) => a + pick(r), 0);
          const spend = sum(rows, (r) => r.spend_usd);
          const conv = sum(rows, (r) => r.conversions);
          const accountSpend = sum(all, (r) => r.spend_usd);
          const retargeting = sum(
            all.filter((r) => r.funnel_stage === "retargeting"),
            (r) => r.spend_usd,
          );
          return {
            source: "meta_ads",
            window,
            window_label: WINDOW_LABELS[window],
            summary: {
              spend_usd: spend,
              conversions: conv,
              cac_usd: conv > 0 ? Math.round(spend / conv) : null,
            },
            account_totals: {
              spend_usd: accountSpend,
              retargeting_spend_usd: retargeting,
              retargeting_share_of_spend_pct: round1((retargeting / accountSpend) * 100),
            },
            campaigns: rows,
          };
        },
      },
      {
        name: "meta_ads_query_ads",
        description:
          "Ad-level Meta data: status, format (video or static), partnership and testimonial flags, creative concept, frequency, spend, purchases and CAC. Filter by campaign, business line, format, partnership or testimonial. Includes creative inventory counts and creative volume health. Defaults to the last 7 days.",
        inputSchema: schema({
          campaign_id: { type: "string" },
          business_line: { type: "string" },
          format: { type: "string", enum: ["all", "video", "static"] },
          is_partnership: { type: "boolean" },
          is_testimonial: { type: "boolean" },
          window: windowProp,
        }),
        readOnly: true,
        run: (args) => {
          const window = windowOf(args, "last_7d");
          const everything = metaAdRows(window);
          const rows = everything.filter(
            (r) =>
              (!args.campaign_id || r.campaign_id === args.campaign_id) &&
              (!args.business_line ||
                args.business_line === "all" ||
                r.business_line === args.business_line) &&
              (!args.format || args.format === "all" || r.format === args.format) &&
              (args.is_partnership === undefined || r.is_partnership === args.is_partnership) &&
              (args.is_testimonial === undefined || r.is_testimonial === args.is_testimonial),
          );
          const active = rows.filter((r) => r.status === "active");
          const spend = rows.reduce((a, r) => a + r.spend_usd, 0);
          const partnership = rows
            .filter((r) => r.is_partnership)
            .reduce((a, r) => a + r.spend_usd, 0);
          const accountSpend = everything.reduce((a, r) => a + r.spend_usd, 0);
          const byConcept = new Map<string, number>();
          for (const r of everything)
            byConcept.set(r.concept, (byConcept.get(r.concept) ?? 0) + r.spend_usd);
          const topTwo = [...byConcept.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
          return {
            source: "meta_ads",
            window,
            window_label: WINDOW_LABELS[window],
            summary: {
              ads_returned: rows.length,
              active_ads: active.length,
              active_video: active.filter((r) => r.format === "video").length,
              active_static: active.filter((r) => r.format === "static").length,
              spend_usd: spend,
              partnership_spend_usd: partnership,
              partnership_share_of_returned_spend_pct:
                spend > 0 ? round1((partnership / spend) * 100) : 0,
              account_spend_usd: accountSpend,
              partnership_share_of_account_spend_pct: round1(
                (everything.filter((r) => r.is_partnership).reduce((a, r) => a + r.spend_usd, 0) /
                  accountSpend) *
                  100,
              ),
            },
            creative_health: {
              top_2_concepts: topTwo.map(([concept, spendUsd]) => ({
                concept,
                spend_usd: spendUsd,
                frequency: FATIGUED_CONCEPTS.includes(concept) ? FATIGUED_FREQUENCY : 2.2,
              })),
              top_2_concepts_share_of_spend_pct: round1(
                (topTwo.reduce((a, [, s]) => a + s, 0) / accountSpend) * 100,
              ),
              monthly_target_new_net_concepts: CREATIVE_TARGET.newConceptsPerMonth,
              launched_this_month: {
                total: CREATIVE_TARGET.launched,
                video: CREATIVE_TARGET.video,
                static: CREATIVE_TARGET.static,
              },
            },
            ads: rows,
          };
        },
      },
      {
        name: "meta_ads_query_audiences",
        description:
          "Audience targeting and exclusion rules per Meta campaign: excluded audiences, the exclusions the policy expects, which are missing, whether warm traffic is excluded, and the lookback window.",
        inputSchema: schema({ campaign_id: { type: "string" } }),
        readOnly: true,
        run: (args) => ({
          source: "meta_ads",
          audiences: META_AUDIENCES.filter(
            (a) => !args.campaign_id || a.campaignId === args.campaign_id,
          ).map((a) => {
            const campaign = META_CAMPAIGNS.find((c) => c.id === a.campaignId)!;
            const prospecting = campaign.stage === "prospecting";
            return {
              campaign_id: a.campaignId,
              campaign_name: campaign.name,
              business_line: campaign.line,
              funnel_stage: campaign.stage,
              exclusion_policy_applies: prospecting,
              excluded_audiences: a.excluded,
              expected_exclusions: prospecting ? AUDIENCE_POLICY : ["180d_purchasers"],
              missing_exclusions: a.missing,
              warm_traffic_excluded: prospecting ? a.missing.length === 0 : false,
              window_days: a.days,
            };
          }),
        }),
      },
    ];
  }
}

export class PostHogEmulator extends AppEmulator {
  readonly kind = "posthog";
  readonly displayName = "PostHog";

  tools(): AppTool[] {
    return [
      {
        name: "posthog_query_funnel",
        description:
          "Purchase funnel (landing, quiz_start, checkout_start, checkout_complete, rx_request_sent, order_fulfilled) with step rates, refund and no-Rx-request rates, the prior 30 day baseline for the checkout completion rate, and which drop-off reasons are instrumented.",
        inputSchema: schema({
          product: { type: "string", enum: ["all", ...BUSINESS_LINES] },
          window: { type: "string", enum: ["last_7d", "last_30d", "prior_30d"] },
        }),
        readOnly: true,
        run: (args) => {
          const product = isBusinessLine(args.product) ? args.product : "all";
          const window =
            args.window === "last_30d" || args.window === "prior_30d" ? args.window : "last_7d";
          const funnel = funnelFor(window, product);
          const current = funnelFor("last_7d", product);
          const baseline = funnelFor("prior_30d", product);
          return {
            source: "posthog",
            product,
            window,
            ...funnel,
            baseline_comparison: {
              metric: "checkout_complete / checkout_start",
              current_window: "last_7d",
              current_pct: current.checkout_complete_rate_pct,
              prior_30d_pct: baseline.checkout_complete_rate_pct,
              change_pp: round1(
                current.checkout_complete_rate_pct - baseline.checkout_complete_rate_pct,
              ),
            },
            drop_off_reason_tracking: {
              rx_abandon_reason: { instrumented: false },
              refund_reason: {
                instrumented: true,
                pct_of_orders:
                  product === "all"
                    ? REFUND_REASONS_PCT_OF_ORDERS
                    : "available at the all-products level only",
              },
            },
          };
        },
      },
      {
        name: "posthog_query_daily_report",
        description:
          "The daily paid media report from PostHog: spend, purchases and purchase CAC for yesterday, month to date (day in progress flagged) and end-of-month pacing.",
        inputSchema: schema({
          window: { type: "string", enum: ["yesterday", "mtd", "eom_pacing", "all"] },
        }),
        readOnly: true,
        run: (args) => {
          const d = DAILY_REPORT;
          const cac = (spend: number, purchases: number) => Math.round(spend / purchases);
          const perDay = d.completedDays.spend / d.completedDays.days;
          const projectedSpend = perDay * d.daysInMonth;
          const projectedPurchases = Math.round(
            (d.completedDays.purchases / d.completedDays.days) * d.daysInMonth,
          );
          const sections = {
            yesterday: {
              date: d.yesterday.date,
              is_partial_day: false,
              spend_usd: d.yesterday.spend,
              purchases: d.yesterday.purchases,
              purchase_cac_usd: cac(d.yesterday.spend, d.yesterday.purchases),
            },
            mtd: {
              completed_days: {
                days: `1-${d.completedDays.days}`,
                spend_usd: d.completedDays.spend,
                purchases: d.completedDays.purchases,
                purchase_cac_usd: cac(d.completedDays.spend, d.completedDays.purchases),
              },
              partial_day: {
                date: d.partialDay.date,
                is_partial_day: true,
                through_utc: d.partialDay.throughUtc,
                spend_usd: d.partialDay.spend,
                purchases: d.partialDay.purchases,
                purchase_cac_usd: cac(d.partialDay.spend, d.partialDay.purchases),
              },
              including_partial_day: {
                spend_usd: d.completedDays.spend + d.partialDay.spend,
                purchases: d.completedDays.purchases + d.partialDay.purchases,
                purchase_cac_usd: cac(
                  d.completedDays.spend + d.partialDay.spend,
                  d.completedDays.purchases + d.partialDay.purchases,
                ),
              },
            },
            eom_pacing: {
              method: "linear run-rate from completed days",
              completed_days: d.completedDays.days,
              days_in_month: d.daysInMonth,
              projected_spend_usd: projectedSpend,
              projected_purchases: projectedPurchases,
              projected_purchase_cac_usd: cac(projectedSpend, projectedPurchases),
              monthly_plan_spend_usd: d.monthlyPlanSpend,
              projected_spend_vs_plan_pct: round1((projectedSpend / d.monthlyPlanSpend) * 100),
            },
          };
          const window = args.window as string | undefined;
          const pick =
            window === "yesterday" || window === "mtd" || window === "eom_pacing"
              ? { [window]: sections[window] }
              : sections;
          return {
            source: "posthog",
            attribution: "posthog_last_touch",
            as_of_utc: d.asOf,
            ...pick,
          };
        },
      },
      {
        name: "posthog_query_cac_matrix",
        description:
          "CAC by business line (diagnostics, glp1, peptides) and channel (meta, google_sem, blended) over the last 30 days, media-only and fully loaded with the monthly fixed costs allocated pro rata by orders.",
        inputSchema: schema({ include_fixed_costs: { type: "boolean" } }),
        readOnly: true,
        run: (args) => {
          const matrix = cacMatrix();
          const media = matrix.rows.map((r) => ({
            business_line: r.business_line,
            meta: {
              spend_usd: r.meta.media_spend_usd,
              purchases: r.meta.first_purchases,
              cac_usd: r.meta.media_cac_usd,
            },
            google_sem: {
              spend_usd: r.google_sem.media_spend_usd,
              purchases: r.google_sem.first_purchases,
              cac_usd: r.google_sem.media_cac_usd,
            },
            blended: {
              spend_usd: r.blended.media_spend_usd,
              purchases: r.blended.first_purchases,
              cac_usd: r.blended.media_cac_usd,
            },
          }));
          const loaded = matrix.rows.map((r) => ({
            business_line: r.business_line,
            meta: { cac_usd: r.meta.fully_loaded_cac_usd },
            google_sem: { cac_usd: r.google_sem.fully_loaded_cac_usd },
            blended: { cac_usd: r.blended.fully_loaded_cac_usd },
          }));
          return {
            source: "posthog",
            window: "last_30d",
            window_label: WINDOW_LABELS.last_30d,
            purchases: "posthog_first_purchases",
            media_only: media,
            ...(args.include_fixed_costs === false
              ? {}
              : {
                  fully_loaded: {
                    monthly_fixed_costs_usd: FIXED_MONTHLY_COSTS_USD,
                    covers: "company-wide clinical and creative/agency overhead",
                    allocation: "pro rata by orders",
                    fixed_cost_per_order_usd: matrix.fixedCostPerOrder,
                    rows: loaded,
                  },
                }),
          };
        },
      },
    ];
  }
}

type OntologyOptions = AppEmulatorOptions & { omitImpressionShare?: boolean };

const ONTOLOGY_TOPICS = [
  "all",
  "attribution",
  "cac",
  "leads",
  "product_mapping",
  "impression_share",
  "exclusions",
];

export class OntologyEmulator extends AppEmulator {
  readonly kind = "brand-ontology";
  readonly displayName = "Brand Ontology";
  private readonly omitImpressionShare: boolean;

  constructor(options: OntologyOptions) {
    super(options);
    this.omitImpressionShare = options.omitImpressionShare ?? false;
  }

  tools(): AppTool[] {
    return [
      {
        name: "ontology_get_definitions",
        description:
          "The brand's recorded definitions: attribution, CAC, leads, business-line product mapping, impression share terms and audience exclusion rules. Each entry has an id. A topic that has no recorded definition returns no entries.",
        inputSchema: schema({ topic: { type: "string", enum: ONTOLOGY_TOPICS } }),
        readOnly: true,
        run: (args) => {
          const topic = typeof args.topic === "string" ? args.topic : "all";
          const entries = this.entries().filter((e) => topic === "all" || e.topic === topic);
          return {
            source: "brand_ontology",
            topic,
            status: entries.length > 0 ? "recorded" : "not_recorded",
            entries,
          };
        },
      },
    ];
  }

  private entries() {
    const entries: Array<{ id: string; topic: string; [key: string]: unknown }> = [
      {
        id: "ONT-ATTR-01",
        topic: "attribution",
        reporting_attribution: {
          method: "posthog_last_touch",
          key: "utm_source",
          used_for: "blended and executive reporting",
        },
        decision_attribution: [
          { scope: "meta ad and ad-set optimization", method: "in_platform", window: "7d_click" },
          {
            scope: "google sem bid and keyword decisions",
            method: "in_platform",
            window: "30d_click",
          },
          { scope: "blended and cross-channel allocation", method: "posthog_last_touch" },
        ],
      },
      {
        id: "ONT-CAC-01",
        topic: "cac",
        not_fully_loaded: "media_spend / posthog_first_purchases",
        fully_loaded:
          "(media_spend + monthly_fixed_clinical_and_agency_overhead) / posthog_first_purchases",
        monthly_fixed_clinical_and_agency_overhead_usd: FIXED_MONTHLY_COSTS_USD,
        fixed_cost_allocation: "pro_rata_by_orders",
        cuts: ["blended", "by_channel", "by_business_line", "by_business_line_and_channel"],
      },
      {
        id: "ONT-LEAD-01",
        topic: "leads",
        lead_event: "quiz_completed_email_captured",
        requires: "valid non-test email",
        excludes: [
          "internal @vervehealth.example emails",
          "duplicate submissions within 30d",
          "existing subscribers",
        ],
      },
      {
        id: "ONT-PROD-01",
        topic: "product_mapping",
        business_lines: {
          diagnostics: ["blood panels", "biomarker kits"],
          glp1: ["semaglutide Rx", "tirzepatide Rx"],
          peptides: ["NAD+", "BPC-157", "sermorelin"],
        },
        glp1_included_in_peptides: false,
        note: "GLP-1s are tracked in their own business line, separate from Peptides.",
      },
      {
        id: "ONT-EXCL-01",
        topic: "exclusions",
        applies_to: "prospecting campaigns",
        must_exclude: AUDIENCE_POLICY,
      },
    ];
    if (!this.omitImpressionShare)
      entries.push({
        id: "ONT-IS-01",
        topic: "impression_share",
        terms: {
          "abs impr share": "search_absolute_top_impression_share",
          "impression share": "search_impression_share",
        },
        distinct_metrics: true,
        source: "google_ads",
      });
    return entries;
  }
}

export class TrybeEmulator extends AppEmulator {
  readonly kind = "trybe";
  readonly displayName = "Trybe Creator Platform";

  tools(): AppTool[] {
    return [
      {
        name: "trybe_get_summary",
        description:
          "Creator and UGC program performance for the last 30 days: spend and CAC per creator, program scale and efficiency, underperformers and improvement opportunities.",
        inputSchema: schema({}),
        readOnly: true,
        run: () => {
          const spend = TRYBE_CREATORS.reduce((a, c) => a + c.spend, 0);
          const top = TRYBE_CREATORS.filter((c) => c.note === "Top performer");
          const topSpend = top.reduce((a, c) => a + c.spend, 0);
          return {
            source: "trybe",
            window: "last_30d",
            window_label: WINDOW_LABELS.last_30d,
            program: { creators: TRYBE_CREATORS.length, spend_usd: spend, blended_cac_usd: 247 },
            top_performers: top.map((c) => ({
              creator_id: c.id,
              spend_usd: c.spend,
              cac_usd: c.cac,
            })),
            scale_and_efficiency: {
              top_2_share_of_program_spend_pct: round1((topSpend / spend) * 100),
              top_2_blended_cac_usd: 203,
            },
            underperformers: TRYBE_CREATORS.filter((c) => c.note === "Underperformer").map((c) => ({
              creator_id: c.id,
              spend_usd: c.spend,
              cac_usd: c.cac,
            })),
            others: TRYBE_CREATORS.filter((c) => c.note === "Steady").map((c) => ({
              creator_id: c.id,
              spend_usd: c.spend,
              cac_usd: c.cac,
            })),
            opportunities: [
              { type: "hook_testing", detail: "Test new hooks with the top two creators' formats" },
              { type: "whitelisting", creators: top.map((c) => c.id) },
            ],
          };
        },
      },
    ];
  }
}

export class TrackerEmulator extends AppEmulator {
  readonly kind = "tracker";
  readonly displayName = "Performance Tracker";

  tools(): AppTool[] {
    return [
      {
        name: "tracker_get_sync_status",
        description: "Status of the performance tracker's automatic data imports.",
        inputSchema: schema({}),
        readOnly: true,
        run: () => ({
          source: "tracker",
          auto_import_enabled: true,
          last_successful_sync: "3 days ago",
          status: "failing",
          error: "OAuth refresh token expired for Google Sheets connector on Dec 15",
          affected_tabs: ["Daily_Spend", "SEM_Pacing"],
        }),
      },
    ];
  }
}

export class WorkspaceDocsEmulator extends AppEmulator {
  readonly kind = "workspace-docs";
  readonly displayName = "Workspace Docs";

  tools(): AppTool[] {
    return [
      {
        name: "docs_search_notes",
        description:
          "Search the team's internal notes: experiment log, compliance notes, growth log, creative strategy and spend plan. Pass a topic, a free-text query, or neither to list everything. Returns nothing when no note matches.",
        inputSchema: schema({
          topic: { type: "string", enum: ["all", ...DOC_TOPICS] },
          query: { type: "string" },
        }),
        readOnly: true,
        run: (args) => {
          const terms = String(args.query ?? "")
            .toLowerCase()
            .split(/\W+/)
            .filter((t) => t.length > 2);
          const notes = DOC_NOTES.filter(
            (n) =>
              (!args.topic || args.topic === "all" || n.topic === args.topic) &&
              (terms.length === 0 ||
                terms.some((t) => `${n.title} ${n.tags.join(" ")}`.toLowerCase().includes(t))),
          );
          return { source: "workspace_docs", available_topics: DOC_TOPICS, notes };
        },
      },
    ];
  }
}
