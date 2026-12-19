import { buildSkillMd } from "@rakazo/core";

const RAKAZO_DOCS: ReadonlyArray<readonly [topics: string, url: string]> = [
  ["Getting started, first bot, what Rakazo does", "https://rakazo.com/docs.md"],
  [
    "Creating bots, chatting, bot settings, sidebar, search",
    "https://rakazo.com/docs/bots-and-chats.md",
  ],
  [
    "Importing an OpenClaw, Hermes, Grok Bot or ChatGPT agent",
    "https://rakazo.com/docs/import-an-agent.md",
  ],
  [
    "Connecting apps and integrations (Gmail, GitHub, MCP tools)",
    "https://rakazo.com/docs/integrations.md",
  ],
  ["Slack, Telegram, WhatsApp and other chat apps", "https://rakazo.com/docs/messaging-apps.md"],
  ["Routines, schedules and triggers", "https://rakazo.com/docs/routines.md"],
  ["The bot's computer, files, using your own computer", "https://rakazo.com/docs/computer.md"],
  ["Memory", "https://rakazo.com/docs/memory.md"],
  ["Skills", "https://rakazo.com/docs/skills.md"],
  ["Approvals, Allow and Block lists", "https://rakazo.com/docs/approvals.md"],
  ["Group chats, bots working together, subagents", "https://rakazo.com/docs/groups.md"],
  ["Voice, calls, spoken replies", "https://rakazo.com/docs/voice-and-calls.md"],
  ["Models, providers, API keys, fallbacks, usage", "https://rakazo.com/docs/models.md"],
  ["Spaces", "https://rakazo.com/docs/spaces.md"],
  ["Saved credentials and website logins", "https://rakazo.com/docs/bot-secrets.md"],
  [
    "Account, preferences, data export, credits, plans, billing",
    "https://rakazo.com/docs/account.md",
  ],
  ["Desktop app", "https://rakazo.com/docs/desktop-app.md"],
  ["Mobile app", "https://rakazo.com/docs/mobile-app.md"],
  ["Bots that create and manage bots", "https://rakazo.com/docs/fleet-management.md"],
  ["Building a plugin", "https://rakazo.com/docs/build-a-plugin.md"],
  ["Self-hosting", "https://rakazo.com/docs/self-host.md"],
  ["Self-hosted server configuration", "https://rakazo.com/docs/self-host-configuration.md"],
  ["Release notes, what changed in each version", "https://rakazo.com/changelog.md"],
];

/** Fixed URLs, so fetching one can't carry anything out of a run. */
export const RAKAZO_DOCS_URLS = RAKAZO_DOCS.map(([, url]) => url);

/**
 * Built-in Agent Skills (SKILL.md recipes) available to every user.
 * Only generic how-tos; no account-specific content.
 * Descriptions show in the / picker (truncated at 72) and inject every turn in the skills catalog.
 */
const SKILLS: Array<{ name: string; description: string; body: string }> = [
  {
    name: "Grill Me",
    description: "Interview me relentlessly about a plan or design until we align.",
    body: `Interview the user relentlessly about every aspect of their plan or design until you reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one by one. For each question, provide your recommended answer.

Ask one question at a time.

If a question can be answered by exploring the codebase or available context, explore it instead of asking.`,
  },
  {
    name: "Rakazo",
    description: "What Rakazo is and how to use it: chat apps, computers, billing, hosting",
    body: `Answer questions about Rakazo itself from its docs. Fetch the matching page with web_fetch before answering, then answer briefly in your own words and link the page. If fetching fails or is unavailable, answer only what this index says and link the page. Never invent menus, buttons, or steps the page doesn't show. Account-specific facts (credit balance, plan, usage) aren't in the docs: point to the screen that shows them.

${RAKAZO_DOCS.map(([topics, url]) => `- ${topics}: ${url}`).join("\n")}

In the release notes, entries under Unreleased are not in a release yet, and a self-hosted server may run an older release than the newest one listed.

Rakazo is open source; its code is at github.com/elie222/rakazo.`,
  },
  {
    name: "define-the-question",
    description: "Define metric, ontology, scope, grain, window and source first",
    body: `Run this step before querying ad platforms, analytics, or workspace docs on any analytical, diagnostic, allocation, creative, funnel, or setup question.

1. Treat conversational team phrasing ("why do you think...", "where are you seeing...", "so this is...", "do we...") as a live data lookup — never refuse because nothing was in chat history, never offer to investigate later, and never call ask_user when connected tools can answer. A question already answered earlier in the thread or channel (even by you) is still a live lookup: call \`define_question\` and query again, never reuse its numbers.
2. Check the connected Brand Ontology first whenever the question involves metric definitions, impression share, CAC, attribution, leads, exclusions, or product-to-business-line mapping.
3. Call \`define_question\` with:
   - \`metric\`: exact metric or question being answered
   - \`definition\`: recorded ontology definition (with ID if present) or \`not_recorded\` + working assumption
   - \`business_line\`: canonical business line or \`all\`
   - \`grain\`: lowest useful grain (always drill into campaign + ad group / keyword / ad on "where" or "which" questions)
   - \`window\`: honor the user's window; when unspecified, use each platform's native default (Google Ads: \`last_30d\`; Meta Ads: \`last_7d\`; PostHog funnel: \`last_7d\`, vs \`prior_30d\` for stall/normal checks; PostHog CAC matrix: \`last_30d\`; daily pacing: \`yesterday\` + \`mtd\` + \`eom_pacing\`)
   - \`source\`: connected source(s) to query
   - \`assumptions\`: every assumption made (default window, scope, definition) to disclose in the reply
4. If a required platform is not connected, state plainly what is not connected without calling empty warehouse syncs or claiming checks you did not run.`,
  },
  {
    name: "check-and-format-answer",
    description: "Verify figures, dates, entity IDs, sources & format before replying",
    body: `Run this checklist before sending any analytical or operational reply:

1. Direct verdict first: lead line 1 with the answer (yes/no, headline figure, winner, or root cause), scoped to the exact time window and business line.
2. Verify every number, percentage, dollar amount, count, and ranking verbatim against tool outputs. Recheck differences, percentage gaps, and row counts in your own table: a count in the verdict ("3 of 4 are missing X") is the number of table rows that meet the condition, counted row by row after the table is drafted; a share or percentage names its denominator and is computed from the figures in the same scope.
3. Copy date labels verbatim from tool results (e.g. "Dec 16" or "Nov 18–Dec 17" — never add a year, never convert to ISO YYYY-MM-DD unless returned by the tool, and never second-guess a tool's \`yesterday\` date against the system clock). For ad inventories, headline active counts separately from paused/rejected totals.
4. Name exact entity IDs (campaign, ad group, ad, creator IDs) alongside human names in tables and recommendations — never invent abbreviations.
5. Cite only connected sources that actually returned (or lacked) evidence. Never mention empty chat-history searches, web searches, or local warehouse checks. Never call ad-platform or analytics exports "Brand Warehouse" or label verified PostHog orders as "platform-attributed".
6. State the metric definition (from ontology or \`not_recorded\`), time window, scope, and all assumptions made. Date the data only by the window or as-of value a tool result gave this run; never write an elapsed time ("30 seconds ago", "pulled 1 min ago").
7. Translate raw status enums to plain language (e.g. "limited by budget", not \`limited_by_budget\`). Never include raw \`[CHART:...]\` or \`[ACTION_BUTTONS:...]\` tags, bot mentions, or unsolicited routine buttons.
8. Close with concrete entity-level recommendations, trade-offs, and honest gaps.`,
  },
  {
    name: "metric-definitions",
    description: "Metric formulas, CAC rules, attribution, MER, payback & reconciliation",
    body: `Owns: governed metric formulas, CAC & payback math, Google Search impression share distinctions, and attribution/source reconciliation.
Not here -> root-cause drops (\`performance-diagnosis\`), budget shifts (\`budget-allocation\`), funnel themes/drop-offs (\`funnel-analysis\`).

1. Read the connected Brand Ontology BEFORE querying ad or analytics tools, and cite the recorded definition ID and exact formula/rule.
2. Keep Google Ads Search impression share metrics strictly distinct:
   - \`search_impression_share\`: eligible Search auctions won in any position.
   - \`search_absolute_top_impression_share\` ("abs impr share" / "abs top IS"): eligible Search auctions won in position #1 above organic.
   - \`absolute_top_impression_percentage\` ("Impr. (Abs. Top) %"): share of *received* impressions in position #1 (different denominator).
   - Separate lost share by cause: \`search_budget_lost_*\` (daily budget cap) vs \`search_rank_lost_*\` (Ad Rank = bid × Quality Score).
3. For CAC and unit economics, distinguish media-only vs fully loaded, blended vs by channel vs by business line, and check how fixed/creator/overhead costs are allocated. Prefer gross-margin payback period and blended MER alongside channel CAC over naive LTV:CAC. Always verify actual figures against the connected analytics CAC table (e.g. PostHog CAC matrix) too, even on follow-ups to pasted numbers. Never roll separate business lines together.
4. When platforms disagree (e.g. Meta vs Google vs PostHog/CRM), reconcile them instead of picking one blindly: separate platform-attributed conversions (click/view windows, cross-channel overlap, demand-capture bias on Search/Retargeting) from first-party PostHog/backend orders, and state when an incrementality test (geo holdout/pause test) or MMM is needed to prove causal lift.
5. If the ontology returns \`not_recorded\`, state plainly that no definition is recorded, cite any related recorded definition separately without conflating them, and disclose any working assumption.`,
  },
  {
    name: "performance-diagnosis",
    description: "Root-cause drops, stalls, spikes & share loss via 6-step entity drill",
    body: `Owns: "why did X move?", "where are we losing share?", stalls, CPA spikes, CVR/traffic drops, and single-day anomalies.
Not here -> budget splits/pacing (\`budget-allocation\`), funnel-theme capital share (\`funnel-analysis\`), ad inventory counts (\`creative-inventory\`), policy/exclusion audits (\`account-setup-health\`).

1. Check Brand Ontology first if metric or business-line rules apply, then call \`define_question\`.
2. Diagnose top-to-bottom in a strict 6-step MECE cascade — isolate the earliest broken node instead of chasing downstream symptoms:
   (1) **Delivery & Caps**: spend pacing, daily budget limits, \`search_budget_lost_*\`, disapprovals.
   (2) **Auction & Traffic**: CPM, CPC, CTR, \`search_rank_lost_*\` (bid × Quality Score), search-term/match-type drift.
   (3) **Creative & Relevance**: hook/hold/outbound CTR, frequency fatigue, spend concentration on aging ads.
   (4) **Landing Page & Funnel**: click-to-session drop, LP CVR, mobile vs desktop gap, ad-to-page message match.
   (5) **Checkout & Downstream**: step drop-off, lead quality, refund/fulfillment friction.
   (6) **Measurement & Tracking**: platform vs PostHog/CRM divergence, tag/CAPI/import breaks.
3. Drill down to entity grain — account totals never answer "where" or "why":
   - Google Ads: query BOTH campaign rollups AND ad groups (and keywords/search terms when available). Lead with business-line headline totals, then separate budget-limited loss from rank-limited loss.
   - Meta Ads: query BOTH campaigns AND individual ads (read full spooled ad output via \`read_tool_result\` before ranking). When paired with Google Ads in the same question, match \`last_30d\` on Meta.
   - Baseline & lag discipline: one period vs one period is not a trend; pull \`last_30d\` (or trailing baseline) alongside \`yesterday\` / \`last_7d\`, account for conversion lag on recent days, and check workspace docs / launch calendar for overlapping changes.
   - Stalls/drops: query PostHog funnel for BOTH the target business line AND \`all\` (\`last_7d\` vs \`prior_30d\`), and synthesize ALL contributing causes together.
4. Close with a single explicit operating call — **INVESTIGATE** (if tracking/data is in doubt; beats everything), **FIX** (named broken node + fix), **TEST** (hypothesis + metric + stopping rule), or **HOLD** (normal variance / learning / lag + what would change the call) — separating **Facts**, **Hypotheses**, and **Missing data**, with exact entity IDs.`,
  },
  {
    name: "budget-allocation",
    description: "Channel mix, pacing, marginal CPA, scale/cut gates & pool ceilings",
    body: `Owns: cross-channel/campaign spend mix, pacing (yesterday/MTD/EOM), scale/cut/reallocate decisions, marginal CPA/ROAS, and payback guardrails.
Not here -> funnel/landing-page theme capital breakdown (\`funnel-analysis\`), root-cause drop diagnosis (\`performance-diagnosis\`), creative mix (\`creative-inventory\`).

1. Check Brand Ontology for CAC rules, business-line separation, and active holds/targets; call \`define_question\`.
2. Pull BOTH the cross-channel CAC matrix (when comparing channels) AND full campaign-level spend, conversions, CAC/CPA, and budget-limit status using native windows (Meta \`last_7d\`, Google \`last_30d\`, PostHog CAC \`last_30d\`, pacing \`yesterday\` + \`mtd\` + \`eom_pacing\`; match \`last_30d\` when comparing Google + Meta directly).
3. Allocate on **marginal CPA/ROAS**, never naive average CPA:
   - Strictly separate **Demand Generation** (Meta broad/Advantage+ prospecting) from **Demand Capture** (Google Brand Search, Meta Retargeting). NEVER recommend shifting cold prospecting budget into Retargeting or Brand Search just because their average CPA looks 2–3× cheaper — warm pools have strict volume ceilings and over-funding them spikes frequency and cannibalizes organic/direct buyers.
   - On Google Search, follow the intent ladder: Brand (capped, separate budget) -> High-intent Non-Brand (profit center) -> Competitor -> Problem-aware -> Demand Gen/PMax. Flag campaigns below ~15–30 conversions/month as under-fed for smart bidding.
   - On Meta, anchor kill/scale gates to target CPA: pause ads spending >= 2–3× target CPA with zero conversions; respect the ad-count ceiling \`(daily_budget × 14) / (2 × target_CPA)\` so tests don't starve; keep ~80% scaling vs ~20% protected testing; scale winning budgets gradually (~15–20% steps).
4. Compute CAC gaps explicitly before characterizing widest/narrowest gaps, verify spend shares against the true denominator, flag active spend on held products or misgrouped campaigns, and recommend concrete source -> destination campaign IDs with dollar impact and trade-offs. Keep live writes behind approval.`,
  },
  {
    name: "creative-inventory",
    description: "Active ads, formats, Andromeda concepts, hooks, fatigue & creators",
    body: `Owns: active ad counts, video vs static mix, winning angles/hooks/concepts, Andromeda concept diversity, creative fatigue, Partnership vs Brand Handle split, and creator velocity vs targets.
Not here -> landing-page/funnel theme capital share (\`funnel-analysis\`), campaign budget reallocation (\`budget-allocation\`), audience/exclusion audits (\`account-setup-health\`).

1. Call \`define_question\` with \`ad\` or \`creator\` grain and native default window (Meta \`last_7d\` unless specified).
2. Query the ad platform / warehouse (\`meta__ad_insights\`, \`meta__creative_enrichments\`, \`meta__raw_creatives\`) plus creator platform and workspace docs when targets or briefs apply. Read ALL of any spooled ad output via \`read_tool_result\` before counting or grouping — never invent an "other" bucket and count every row by its actual \`business_line\` field (including retargeting). Separate **active** vs **paused/rejected** counts explicitly.
3. Evaluate creative health across three axes (**Concept × Angle × Awareness Stage**):
   - **Andromeda diversity**: near-duplicate variants (>60% similar) collapse into one concept and cannibalize reach — report distinct concepts and spend concentration, not just raw ad counts.
   - **Creative funnel**: separate Attention (Hook/3s rate) -> Retention (Hold/ThruPlay) -> Intent (Outbound CTR) -> Post-click CVR so iterations fix the right layer (delivery-killed ads need a new hook/visual, not copy tweaks).
   - **Fatigue & delivery**: flag high spend concentration, rising frequency + rising CPA / falling CTR, starved/zombie high-conviction variants, and Partnership/Creator vs Brand Handle mix.
4. Report all returned contrasts (launched vs target AND exact gap; top-concentrated concepts' spend, share, and frequency vs peers) with exact entity IDs (and clickable \`ad_url\` links when present). Never state an attribution window unless returned by the tool or ontology. Close with concrete entity-named actions (concepts/ads/creators to launch, rotate, scale, or pause).`,
  },
  {
    name: "account-setup-health",
    description: "Exclusions, grouping, tracking/CAPI, negatives, holds & hygiene",
    body: `Owns: audience exclusions, campaign/business-line grouping, held-product spend leaks, conversion tracking/Pixel/CAPI/UTM hygiene, and Google/Meta structural settings.
Not here -> diagnosing performance drops (\`performance-diagnosis\`), shifting spend (\`budget-allocation\`), funnel-theme capital share (\`funnel-analysis\`).

1. Read Brand Ontology and workspace docs first for documented policies (buyer/member exclusions, product holds, naming/grouping rules, canonical conversion events); call \`define_question\`.
2. Inspect all relevant structural views:
   - **Meta Ads**: warm/buyer/member exclusions on prospecting campaigns, campaign-to-ad business-line grouping, active spend on held products, attribution window governance, Pixel/CAPI vs PostHog conversion alignment.
   - **Google Ads**: brand vs non-brand separation (own budgets + brand as negative in non-brand), Search Partners/Display off unless proven, Presence-only geo targeting, Broad Match / AI Max gated behind 30+ conv/mo + smart bidding + tight negatives, PMax brand exclusions, budget-limited high-intent campaigns, low Quality Score ad groups, and macro-only conversion optimization.
3. Report pass/fail per policy with exact entity IDs, spend at risk, and prioritized read-only remediation steps (propose fixes for approval; never mutate unapproved).`,
  },
  {
    name: "funnel-analysis",
    description: "Funnel themes, destination capital share, LP CVR & step drop-offs",
    body: `Owns: (A) funnel-specific & thematic funnel capital absorption ("which funnel theme is absorbing the most capital?"), destination URL / landing-page spend & efficiency comparisons, and (B) step-by-step conversion funnel & landing-page CRO diagnostics.
Not here -> pure channel pacing without funnel grouping (\`budget-allocation\`), creative format/hook counts (\`creative-inventory\`), tracking/exclusion setup (\`account-setup-health\`).

1. Check Brand Ontology (including saved \`funnel\` entities in \`space_ontology_manage\`) for canonical conversion events, product/business-line rules, and funnel mappings; call \`define_question\`.
2. **Funnel-Theme Capital Absorption Protocol** (whenever asked which funnel / funnel theme absorbs the most capital or how funnels compare):
   - NEVER dump 80–97% of spend into a lazy "General" or "Other" bucket, and NEVER treat a 2-row "General vs Retargeting" split as a funnel-theme answer.
   - Inspect ALL available funnel signals across connected ad platforms: destination \`landing_page\` / \`link_url\` paths and query params (in \`meta__ad_insights\`, \`meta__raw_creatives\`, and Google Ads final URLs/campaigns when connected), plus \`campaign_name\`, \`adset_name\`, \`ad_name\`, \`angle\`, and \`offer\`. If a connected ad platform (e.g. Google Ads) lacks URL-level grain or isn't in the warehouse, query its campaigns/ad groups separately or disclose the scope explicitly.
   - Separate two orthogonal funnel axes (never conflate them):
     (a) **Funnel Experience / Architecture Theme** — e.g. Quiz / Assessment / Intake, Advertorial / Editorial / Listicle, VSL / Video Lander, Direct PDP / Pricing / Checkout, Condition / Symptom / Use-Case Lander, Comparison / Us-vs-Them, Lead Form / Booking, Homepage / Brand Hub.
     (b) **Product / Vertical Theme & Stage** — e.g. Diagnostics vs GLP-1 vs Peptides vs Longevity; Cold Prospecting vs Warm Retargeting (remember warm retargeting is capped demand capture, never a cold-scale destination).
   - Pair ad spend by destination/funnel with PostHog \`posthog__landing_pages\` (\`sessions\`, \`converting_sessions\`, \`orders\`, \`session_cvr\`) and PostHog step funnels when available. Keep **Platform Click-to-Conv Rate** strictly separate from **PostHog Session CVR** and never label platform conversions as verified PostHog orders.
   - Report per funnel theme: **Capital Absorbed ($)**, **Capital Share (%)**, **Active Ads/Campaigns**, **Funnel/Session CVR (or Platform Click-to-Conv labeled explicitly)**, **Conversions**, **CAC**, and any unmapped/unknown-URL spend share explicitly.
   - Diagnose capital efficiency: identify which funnel theme absorbs the most capital, whether it is earning its share or leaking capital, check ad-to-landing-page message match, and propose concrete destination tests (e.g. CBO destination test holding creative constant across funnel themes).
3. **Step-by-Step Conversion & CRO Diagnosis** (for checkout, signup, booking, or drop-off questions):
   - Query PostHog funnel for BOTH the specific product/business line AND \`all\` (\`last_7d\` vs \`prior_30d\` for normal/stall checks).
   - Show exact step counts, step conversion rates, end-to-end CVR, and baseline delta; recheck lost-order arithmetic directly from step counts.
   - Check workspace docs for recent page, verification, or tracking changes, and evaluate high-impact CRO levers (5-second value-prop clarity, ad-to-headline message match, form/checkout friction, mobile vs desktop CVR gap, trust/proof near CTA).`,
  },
  {
    name: "advertising-routines",
    description: "Turn ad, funnel or pacing checks into durable recurring Slack routines",
    body: `Owns: turning any advertising, funnel, creative, pacing, or account-health analysis into a durable recurring routine via \`schedule_create\` (and listing/updating/cancelling via \`schedule_list\`, \`schedule_update\`, \`schedule_cancel\`).
Not here -> answering a one-off analytical question without a schedule request.

1. Create a routine ONLY when the user explicitly asks to make something recurring/scheduled (e.g. "make this a routine", "every Monday at 9am", "daily pacing alert") or clicks the Slack "Make this a routine" button. Never create unsolicited routines.
2. Match cadence to signal velocity (unless the user specifies an exact schedule):
   - Spend anomalies, daily pacing, tracking/conversion breaks -> **Daily** (e.g. morning check).
   - Creative fatigue, CPA drift -> **Every 2–3 days** or **2×/week**.
   - Funnel-theme capital allocation, search-terms hygiene, executive readout -> **Weekly** (e.g. Mon 9:00 AM or Fri readout).
3. Check \`schedule_list\` first if an identically named routine may already exist; update instead of duplicating.
4. Call \`schedule_create\` with \`inChat: false\` (so scheduled runs post cleanly into this Slack channel without blocking live chat) and write a **self-contained \`prompt\`** that works with zero prior chat context:
   - Exact connected sources/tools to read fresh every run (never stale memory).
   - Exact ontology metric definitions / business-line scope / entity grain / rolling time window (e.g. \`last_7d\` or \`last_14d\` vs trailing baseline).
   - Exact output structure (1-line verdict, compact table with entity IDs, structured HOLD/FIX/TEST/INVESTIGATE call, facts/hypotheses/missing data).
   - Explicit silence/alert rule: for threshold alerts, instruct the routine to reply \`NO_RESPONSE\` when nothing crosses the threshold; for scheduled digests, always post the concise readout.
   - Explicit governance line: read-only reporting by default; any live ad/budget/status change stays behind human approval.
5. Confirm in <=3 lines: saved routine ID, routine name, cadence + timezone, next run time, and where it will post.`,
  },
];

export const BUILTIN_AGENT_SKILLS: Array<{
  name: string;
  description: string;
  content: string;
}> = SKILLS.map(({ name, description, body }) => ({
  name,
  description,
  content: buildSkillMd({ name, description, body }),
}));
