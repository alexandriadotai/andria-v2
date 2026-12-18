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
    description: "Look up governed CAC, impression share, attribution & line rules",
    body: `Use this when a question asks how a metric is defined, calculated, attributed, or mapped to business lines.

1. Read the connected Brand Ontology BEFORE querying ad or analytics tools, and cite the recorded definition ID and exact formula/rule.
2. Keep Google Ads Search impression share metrics strictly distinct:
   - \`search_impression_share\`: eligible Search auctions won in any position.
   - \`search_absolute_top_impression_share\` ("abs impr share" / "abs top IS"): eligible Search auctions won in position #1 above organic.
   - \`absolute_top_impression_percentage\` ("Impr. (Abs. Top) %"): share of *received* impressions in position #1 (different denominator).
   - Separate lost share by cause: \`search_budget_lost_*\` (daily budget cap) vs \`search_rank_lost_*\` (Ad Rank = bid × Quality Score).
3. For CAC, distinguish media-only vs fully loaded, blended vs by channel vs by business line, and check how fixed/creator/overhead costs are allocated. Always verify actual figures against the connected analytics CAC table (e.g. PostHog CAC matrix) too, even on follow-ups to pasted numbers. Never roll separate business lines together.
4. If the ontology returns \`not_recorded\`, state plainly that no definition is recorded, cite any related recorded definition separately without conflating them, and disclose any working assumption.`,
  },
  {
    name: "performance-diagnosis",
    description: "Diagnose stalls, share loss and efficiency shifts down to entity grain",
    body: `Use this for "why", "where", stall, drop, share-loss, or efficiency questions.

1. Check Brand Ontology first if metric or business-line rules apply, then call \`define_question\`.
2. Drill down to entity grain — account totals never answer "where" or "why":
   - Google Ads: query BOTH campaign rollups AND ad groups (and keywords when available). Lead with business-line headline totals, then separate budget-limited loss (\`search_budget_lost_*\`, budget cap status) from rank-limited loss (\`search_rank_lost_*\`, bid/Quality Score/CPC).
   - Meta Ads: query BOTH campaigns AND individual ads (read the full spooled ad list via \`read_tool_result\` before ranking). When compared alongside Google Ads in the same question, match \`last_30d\` on Meta.
   - Single-day anomalies (\`yesterday\`): also pull the 30-day baseline (\`last_30d\`) to distinguish small-sample noise from a real shift.
   - Stalls/drops: query PostHog funnel for BOTH the target business line AND \`all\` (\`last_7d\` vs \`prior_30d\`), ALWAYS check connected workspace docs / launch calendar, and synthesize ALL contributing causes (never dismiss a budget-capped acquisition campaign that compounds a funnel drop, and never cite all-account spend as single-line evidence).
3. Quantify exact deltas, verify every superlative/comparison against the table, distinguish observed correlation from proven cause, and close with concrete entity-named actions.`,
  },
  {
    name: "budget-allocation",
    description: "Evaluate spend mix, pacing, CAC efficiency and scale/cut trade-offs",
    body: `Use this for scale/cut, budget shift, spend-share, or daily pacing questions.

1. Check Brand Ontology for CAC rules, business-line separation, and active holds/targets; call \`define_question\`.
2. Pull BOTH the cross-channel CAC matrix (when comparing channels) AND full campaign-level spend, conversions, CAC/CPA, and budget-limit status using native windows (Meta \`last_7d\`, Google \`last_30d\`, PostHog CAC \`last_30d\`, pacing \`yesterday\` + \`mtd\` + \`eom_pacing\`; match \`last_30d\` when comparing Google + Meta directly).
3. Compute CAC gaps explicitly before characterizing which business line has the widest or narrowest gap. Verify spend shares against the true denominator and flag active spend on held products or misgrouped campaigns.
4. Recommend concrete scale, cut, or reallocate actions naming exact source and destination campaign IDs (protect high-intent brand campaigns; exclude high-CAC test campaigns), dollar impact, and trade-offs. Keep live writes behind approval.`,
  },
  {
    name: "creative-inventory",
    description: "Audit active ads, formats, angles, creator output and velocity targets",
    body: `Use this for questions on active ad counts, video vs static mix, winning angles/creatives, fatigue, or creator output vs targets.

1. Call \`define_question\` with \`ad\` or \`creator\` grain and native default window (Meta \`last_7d\` unless specified).
2. Query the ad platform (and creator platform + workspace docs when targets, briefs, or creator output are involved). Read ALL of any spooled ad output via \`read_tool_result\` before counting or grouping — never invent an "other" bucket and count every row by its actual \`business_line\` field (including retargeting). Separate **active** vs **paused/rejected** counts explicitly.
3. Report all returned contrasts (launched vs target AND exact gap; top-concentrated concepts' spend, share, and frequency vs other concepts' frequency) and exact entity IDs. Never state an attribution window unless returned by the tool or ontology.
4. Close with concrete entity-named recommendations (concepts/ads/creators to launch, rotate, scale, or pause).`,
  },
  {
    name: "account-setup-health",
    description: "Audit exclusions, targeting, grouping, holds and tracking health",
    body: `Use this for setup, exclusion, policy, targeting, grouping, or account-health questions.

1. Read Brand Ontology and workspace docs first for documented policies (buyer/member exclusions, product holds, naming/grouping rules); call \`define_question\`.
2. Inspect all relevant structural views:
   - Meta Ads: audiences/exclusions on prospecting campaigns, campaign-to-ad grouping, active spend on held products.
   - Google Ads: budget-limited high-intent campaigns, low Quality Score ad groups, brand vs non-brand split, CPC outliers.
3. Report pass/fail per policy with exact entity IDs, spend at risk, and prioritized read-only remediation steps (propose fixes for approval; never mutate unapproved).`,
  },
  {
    name: "funnel-analysis",
    description: "Compare step-by-step conversion funnels by product against baseline",
    body: `Use this for checkout, signup, booking, conversion-rate, or drop-off questions.

1. Check Brand Ontology for canonical conversion events and product mapping; call \`define_question\`.
2. Query PostHog funnel for BOTH the specific product/business line AND \`all\` (and compare \`last_7d\` vs \`prior_30d\` when evaluating whether a rate is normal or degraded).
3. Show exact step counts, step conversion rates, end-to-end conversion rate, and baseline delta. Recheck any lost-order arithmetic directly from the step counts.
4. Check workspace docs for recent page, verification, or tracking changes. Keep verified PostHog conversions separate from ad-platform conversions, and recommend specific step-level checks.`,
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
