import fs from "node:fs";
import path from "node:path";

export const HOLD_WINDOW_MS = 10 * 60 * 1000;

export type DueDiligenceVerdict = "clean" | "flag" | "block";

export interface DueDiligenceFinding {
  category: "direct_competitor" | "telehealth_competitor" | "mlm" | "own_clinic_or_app" | "agency";
  severity: "block" | "flag";
  match: string;
}

export interface DueDiligenceResult {
  handle: string;
  verdict: DueDiligenceVerdict;
  findings: DueDiligenceFinding[];
  summary: string;
}

const DIRECT_COMPETITORS = [
  "function health",
  "functionhealth",
  "hundred health",
  "hundred.com",
  "kinsyn",
  "insidetracker",
  "levels health",
  "fountain life",
  "biograph",
  "lifeforce",
  "hone health",
] as const;

const TELEHEALTH_COMPETITORS = [
  "freyameds",
  "hims",
  "hers",
  "ro body",
  "ro.co",
  "noom med",
  "calibrate",
  "found weight",
  "midi health",
  "midihealth",
  "form health",
  "weightwatchers",
  "ww clinic",
  "sequence",
  "henry meds",
  "mochi health",
  "joinfridays",
  "shedrx",
  "remedy meds",
] as const;

const MLM_SIGNALS = [
  "unicity",
  "natural glp-1",
  "tea + fiber",
  "feel great system",
  "franchise partner",
] as const;

const OWN_PRODUCT_SIGNALS = [
  "founder,",
  "founder of",
  "virtual visit",
  "self-pay",
  "own clinic",
  "own app",
] as const;

const AGENCY_SIGNALS = [
  "talentgroup",
  "viralnationtalent",
  "management@",
  "talent@",
  "agency",
] as const;

function collectMatches(
  corpus: string,
  terms: readonly string[],
  category: DueDiligenceFinding["category"],
  severity: DueDiligenceFinding["severity"],
): DueDiligenceFinding[] {
  const hits: DueDiligenceFinding[] = [];
  for (const term of terms) {
    if (corpus.includes(term)) hits.push({ category, severity, match: term });
  }
  return hits;
}

export function evaluateCreatorDueDiligence(input: {
  handle: string;
  text: string;
}): DueDiligenceResult {
  const handle = input.handle.startsWith("@") ? input.handle : `@${input.handle}`;
  const corpus = input.text.toLowerCase();
  const findings: DueDiligenceFinding[] = [
    ...collectMatches(corpus, DIRECT_COMPETITORS, "direct_competitor", "block"),
    ...collectMatches(corpus, TELEHEALTH_COMPETITORS, "telehealth_competitor", "block"),
    ...collectMatches(corpus, MLM_SIGNALS, "mlm", "block"),
    ...collectMatches(corpus, OWN_PRODUCT_SIGNALS, "own_clinic_or_app", "flag"),
    ...collectMatches(corpus, AGENCY_SIGNALS, "agency", "flag"),
  ];
  const blocked = findings.filter((f) => f.severity === "block");
  if (blocked.length > 0) {
    return {
      handle,
      verdict: "block",
      findings,
      summary: `Blocked: ${blocked.map((f) => `${f.category}(${f.match})`).join(", ")}`,
    };
  }
  const flagged = findings.filter((f) => f.severity === "flag");
  if (flagged.length > 0) {
    return {
      handle,
      verdict: "flag",
      findings,
      summary: `Flagged: ${flagged.map((f) => `${f.category}(${f.match})`).join(", ")}`,
    };
  }
  return { handle, verdict: "clean", findings: [], summary: "Clean" };
}

export interface PersistedCreatorCard {
  handle: string;
  summary: string;
  url: string;
  imageUrl?: string;
  decision?: "approved" | "rejected";
  dueDiligence?: DueDiligenceVerdict;
}

export interface PersistedCarouselState {
  id: string;
  title: string;
  cards: PersistedCreatorCard[];
  index: number;
  frozen?: boolean;
}

export interface CreatorDecisionRecord {
  handle: string;
  decision: "approved" | "rejected";
  decidedBy: string;
  decidedAt: string;
  holdEndsAt: string | null;
  holdStatus: "holding" | "cancelled" | "frozen" | "none";
  zeroOutreach: boolean;
}

export interface ActionGateSnapshot {
  frozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
  carousels: Record<string, PersistedCarouselState>;
  decisions: Record<string, CreatorDecisionRecord>;
  paid?: Record<string, PaidRecord>;
}

function defaultStatePath(): string {
  if (process.env.ANDRIA_GATE_STATE_PATH?.trim()) {
    return process.env.ANDRIA_GATE_STATE_PATH.trim();
  }
  if (fs.existsSync("/data")) return "/data/andria-action-gate.json";
  return "/tmp/andria-action-gate.json";
}

function emptySnapshot(): ActionGateSnapshot {
  return { frozen: false, frozenAt: null, frozenBy: null, carousels: {}, decisions: {} };
}

export class DurableActionGateStore {
  private readonly filePath: string;
  private state: ActionGateSnapshot;

  constructor(filePath = defaultStatePath()) {
    this.filePath = filePath;
    this.state = this.load();
  }

  private load(): ActionGateSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) return emptySnapshot();
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<ActionGateSnapshot>;
      return {
        frozen: Boolean(parsed.frozen),
        frozenAt: parsed.frozenAt ?? null,
        frozenBy: parsed.frozenBy ?? null,
        carousels: parsed.carousels ?? {},
        decisions: parsed.decisions ?? {},
        paid: parsed.paid ?? {},
      };
    } catch {
      return emptySnapshot();
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Best-effort persistence on read-only filesystems
    }
  }

  isFrozen(): boolean {
    return this.state.frozen;
  }

  saveCarousel(carousel: PersistedCarouselState): PersistedCarouselState {
    const saved = { ...carousel, frozen: this.state.frozen };
    this.state.carousels[saved.id] = saved;
    this.persist();
    return saved;
  }

  getCarousel(id: string): PersistedCarouselState | undefined {
    const found = this.state.carousels[id];
    if (!found) return undefined;
    found.frozen = this.state.frozen;
    return found;
  }

  recordDecision(input: {
    carouselId?: string;
    cardIndex?: number;
    handle: string;
    decision: "approved" | "rejected";
    decidedBy: string;
    now?: Date;
  }): { record: CreatorDecisionRecord; carousel?: PersistedCarouselState; blockedByFreeze: boolean } {
    const now = input.now ?? new Date();
    const handle = input.handle.startsWith("@") ? input.handle : `@${input.handle}`;
    if (this.state.frozen && input.decision === "approved") {
      return {
        record: {
          handle,
          decision: "approved",
          decidedBy: input.decidedBy,
          decidedAt: now.toISOString(),
          holdEndsAt: null,
          holdStatus: "frozen",
          zeroOutreach: true,
        },
        carousel: input.carouselId ? this.getCarousel(input.carouselId) : undefined,
        blockedByFreeze: true,
      };
    }

    const record: CreatorDecisionRecord = {
      handle,
      decision: input.decision,
      decidedBy: input.decidedBy,
      decidedAt: now.toISOString(),
      holdEndsAt:
        input.decision === "approved"
          ? new Date(now.getTime() + HOLD_WINDOW_MS).toISOString()
          : null,
      holdStatus: input.decision === "approved" ? "holding" : "none",
      zeroOutreach: true,
    };
    this.state.decisions[handle.toLowerCase()] = record;

    let carousel: PersistedCarouselState | undefined;
    if (input.carouselId) {
      carousel = this.state.carousels[input.carouselId];
      if (carousel) {
        const idx = typeof input.cardIndex === "number" ? input.cardIndex : carousel.index;
        const card = carousel.cards[idx];
        if (card) card.decision = input.decision;
        carousel.frozen = this.state.frozen;
      }
    }
    this.persist();
    void mirrorToAlexandriaMcp("record_creator_decision", {
      handle,
      decision: input.decision === "approved" ? "approve" : "reject",
      queue_outreach: false,
    });
    return { record, carousel, blockedByFreeze: false };
  }

  cancelHold(handle: string): CreatorDecisionRecord | null {
    const key = (handle.startsWith("@") ? handle : `@${handle}`).toLowerCase();
    const rec = this.state.decisions[key];
    if (!rec || rec.holdStatus !== "holding") return null;
    rec.holdStatus = "cancelled";
    rec.holdEndsAt = null;
    this.persist();
    return rec;
  }

  freezeLane(actor: string, now = new Date()): { frozenCount: number; frozenAt: string } {
    this.state.frozen = true;
    this.state.frozenAt = now.toISOString();
    this.state.frozenBy = actor;
    let frozenCount = 0;
    for (const rec of Object.values(this.state.decisions)) {
      if (rec.holdStatus === "holding") {
        rec.holdStatus = "frozen";
        frozenCount += 1;
      }
    }
    for (const c of Object.values(this.state.carousels)) {
      c.frozen = true;
    }
    this.persist();
    void mirrorToAlexandriaMcp("andria_stop", {});
    return { frozenCount, frozenAt: this.state.frozenAt };
  }

  resumeLane(now = new Date()): { resumedCount: number } {
    this.state.frozen = false;
    this.state.frozenAt = null;
    this.state.frozenBy = null;
    let resumedCount = 0;
    for (const rec of Object.values(this.state.decisions)) {
      if (rec.holdStatus === "frozen") {
        rec.holdStatus = "holding";
        rec.holdEndsAt = new Date(now.getTime() + HOLD_WINDOW_MS).toISOString();
        resumedCount += 1;
      }
    }
    for (const c of Object.values(this.state.carousels)) {
      c.frozen = false;
    }
    this.persist();
    void mirrorToAlexandriaMcp("andria_resume", {});
    return { resumedCount };
  }

  recordPaid(handleRaw: string, amountUsd: number, paidBy: string): PaidRecord {
    const handle = handleRaw.startsWith("@") ? handleRaw : `@${handleRaw}`;
    const rec: PaidRecord = {
      handle,
      amountUsd,
      paidBy,
      paidAt: new Date().toISOString(),
      reference: `SLACK-${Date.now().toString(36).toUpperCase()}`,
    };
    this.state.paid = this.state.paid ?? {};
    this.state.paid[handle] = rec;
    this.persist();
    return rec;
  }

  getPaidRecords(): Record<string, PaidRecord> {
    return this.state.paid ?? {};
  }

  getDecisions(): Record<string, CreatorDecisionRecord> {
    return this.state.decisions;
  }

  getScoreboard() {
    const all = Object.values(this.state.decisions);
    return {
      frozen: this.state.frozen,
      approved: all.filter((d) => d.decision === "approved" && d.holdStatus !== "cancelled").length,
      rejected: all.filter((d) => d.decision === "rejected").length,
      holding: all.filter((d) => d.holdStatus === "holding").length,
      frozenHolds: all.filter((d) => d.holdStatus === "frozen").length,
    };
  }
}

export async function callAlexandriaMcp<T = Record<string, unknown>>(
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<T | null> {
  const url = (process.env.ALEXANDRIA_MCP_URL ?? process.env.ANDRIA_MCP_URL)?.trim();
  const token = (process.env.ALEXANDRIA_MCP_TOKEN ?? process.env.ANDRIA_MCP_TOKEN)?.trim();
  if (!url || !token) return null;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      result?: { structuredContent?: T; content?: Array<{ text?: string }> };
    };
    if (payload.result?.structuredContent) return payload.result.structuredContent;
    const textPart = payload.result?.content?.[0]?.text;
    if (textPart) {
      try {
        return JSON.parse(textPart) as T;
      } catch {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function mirrorToAlexandriaMcp(
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  await callAlexandriaMcp(toolName, args);
}

export const andriaActionGate = new DurableActionGateStore();


export interface SlackDraftComplianceResult {
  handle: string
  outcome: "lock_for_review" | "bounce_to_creator"
  issues: string[]
  creatorFeedback: string
  slackSummary: string
}

export interface PaidRecord {
  handle: string
  amountUsd: number
  paidBy: string
  paidAt: string
  reference: string
}

const PROHIBITED_DRAFT_CLAIMS = [
  "cures ",
  "cure ",
  "guaranteed weight loss",
  "treats obesity",
  "replaces your doctor",
  "fda-approved cure",
];

const REQUIRED_DISCLOSURES = ["#ad", "#sponsored", "paid partnership"];

function fmtHandle(h: string): string {
  return "`" + (h.startsWith("@") ? h : "@" + h) + "`";
}

export function evaluateSlackDraftCompliance(
  handleRaw: string,
  draftText: string,
): SlackDraftComplianceResult {
  const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
  const hCode = fmtHandle(handle);
  const lower = draftText.toLowerCase();
  const issues: string[] = [];

  for (const claim of PROHIBITED_DRAFT_CLAIMS) {
    if (lower.includes(claim)) {
      issues.push('Cut the "' + claim.trim() + '" medical claim.');
    }
  }
  if (!REQUIRED_DISCLOSURES.some((d) => lower.includes(d))) {
    issues.push("Add #ad or Paid partnership in the caption or first 5 seconds.");
  }
  const dd = evaluateCreatorDueDiligence({ handle, text: draftText });
  if (dd.verdict === "block") {
    issues.push("Remove the " + dd.findings.map((f) => f.match).join(", ") + " mention.");
  }

  const locked = issues.length === 0;
  return {
    handle,
    outcome: locked ? "lock_for_review" : "bounce_to_creator",
    issues,
    creatorFeedback: locked
      ? "Clean cut from " + handle + " — ready for team sign-off."
      : ["Sent " + handle + "'s cut back (" + issues.length + " fix" + (issues.length === 1 ? "" : "es") + "):", ...issues.map((x) => "• " + x)].join("\n"),
    slackSummary: locked
      ? "*Clean cut from " + hCode + "* — no claim, disclosure, or competitor flags. Ready for paid ads (90-day usage window)."
      : "*Sent " + hCode + "'s draft back* — " + issues.length + " fix" + (issues.length === 1 ? "" : "es") + " needed before review:\n" + issues.map((x) => "• " + x).join("\n"),
  };
}

export function buildM3DraftApprovalBlocks(handle: string, draftPreview: string): unknown[] {
  const cleanHandle = handle.startsWith("@") ? handle : "@" + handle;
  const hCode = fmtHandle(cleanHandle);
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Clean cut from " + hCode + "* — ready for paid ads (90-day usage window).\n>" + draftPreview.slice(0, 220),
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Approve for ads" },
          style: "primary",
          action_id: "andria_m3_approve:" + cleanHandle,
          value: cleanHandle,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Mark paid ($2,500)" },
          action_id: "andria_m4_paid:" + cleanHandle + ":2500",
          value: cleanHandle + ":2500",
        },
      ],
    },
  ];
}

export function buildSlackDay45Scorecard(
  decisions: Record<string, CreatorDecisionRecord>,
  paidRecords: Record<string, PaidRecord>,
): string {
  const handles = [...new Set([...Object.keys(decisions), ...Object.keys(paidRecords)])];
  if (handles.length === 0) {
    return "*Creator scorecard* — nothing logged yet. Approve a creator or record a payout to start tracking.";
  }
  const totalPaid = Object.values(paidRecords).reduce((s, p) => s + p.amountUsd, 0);
  const lines = handles.map((h) => {
    const dec = decisions[h]?.decision ?? "approved";
    const paid = paidRecords[h];
    const stage = paid ? "Paid ($" + paid.amountUsd.toLocaleString("en-US") + ")" : dec === "approved" ? "Approved" : "Passed";
    const call = paid ? "Graduate" : dec === "approved" ? "Extend" : "Cut";
    return "• " + fmtHandle(h) + " — " + stage + " · *" + call + "*";
  });
  return [
    "*Creator scorecard* — " + handles.length + " tracked, $" + totalPaid.toLocaleString("en-US") + " paid",
    ...lines,
  ].join("\n");
}

export async function issueCreatorLinkWithMcp(
  handleRaw: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ handle: string; url: string; source: "alexandria_mcp" | "local_fallback" }> {
  const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
  const mcp = await callAlexandriaMcp<{ url?: string; creatorLink?: string }>(
    "issue_creator_link",
    { handle },
    fetchImpl,
  );
  const remoteUrl = mcp?.url ?? mcp?.creatorLink;
  if (remoteUrl && /^https?:\/\//.test(remoteUrl)) {
    return { handle, url: remoteUrl, source: "alexandria_mcp" };
  }
  const token = Buffer.from(handle + ":" + Date.now()).toString("base64url").slice(0, 32);
  const portalBase = (process.env.ALEXANDRIA_APP_URL ?? "https://anvilstudios.co").replace(/\/+$/, "");
  return { handle, url: portalBase + "/creator/" + token, source: "local_fallback" };
}

export async function checkDraftComplianceWithMcp(
  handleRaw: string,
  draftText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackDraftComplianceResult & { source: "alexandria_mcp" | "local_fallback" }> {
  const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
  const hCode = fmtHandle(handle);
  const mcp = await callAlexandriaMcp<{
    outcome?: "lock_for_review" | "bounce_to_creator";
    issues?: Array<string | { message?: string; rule?: string }>;
  }>("check_draft_compliance", { handle, transcript: draftText }, fetchImpl);

  if (mcp && (mcp.outcome === "lock_for_review" || mcp.outcome === "bounce_to_creator")) {
    const issues = (mcp.issues ?? []).map((i) =>
      typeof i === "string" ? i : i.message ?? i.rule ?? "Compliance issue",
    );
    const locked = mcp.outcome === "lock_for_review" && issues.length === 0;
    return {
      handle,
      outcome: locked ? "lock_for_review" : "bounce_to_creator",
      issues,
      creatorFeedback: locked
        ? "Clean cut from " + handle + " — ready for team sign-off."
        : ["Sent " + handle + "'s cut back (" + issues.length + " fix" + (issues.length === 1 ? "" : "es") + "):", ...issues.map((x) => "• " + x)].join("\n"),
      slackSummary: locked
        ? "*Clean cut from " + hCode + "* — no claim, disclosure, or competitor flags. Ready for paid ads (90-day usage window)."
        : "*Sent " + hCode + "'s draft back* — " + issues.length + " fix" + (issues.length === 1 ? "" : "es") + " needed before review:\n" + issues.map((x) => "• " + x).join("\n"),
      source: "alexandria_mcp",
    };
  }
  return { ...evaluateSlackDraftCompliance(handle, draftText), source: "local_fallback" };
}

export function buildDay0ConnectSummary(brandSlugRaw: string): string {
  const slug =
    brandSlugRaw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "brand";
  const origin = (
    process.env.WEB_ORIGIN ??
    process.env.API_URL ??
    "https://rakazo-production-87cf361e.up.railway.app"
  ).replace(/\/+$/, "");
  const integrationsUrl = origin + "/app?integrations";
  const mcpSetupUrl = origin + "/integrations/setup";
  return [
    "*Onboard `brand-" + slug + "` in Andria v2* (OAuth tokens stay in Andria's encrypted vault; rules & ontology version per brand):",
    "1. *Connect 3rd-party apps (Zernio for Meta Ads, Gmail, Google Drive, PostHog, Slack, Notion)* — <" + integrationsUrl + "|Open Andria Integrations>",
    "   *(Custom MCP server / API URL: <" + mcpSetupUrl + "|Add MCP Server>)*",
    "2. *Run the parallel Onboarding Agent Swarm* — reply `Andria, onboard brand " + slug + "` once connected to fan out read-only subagents across every connected source and enrich the brand ontology.",
  ].join("\n");
}

export function buildOnboardingSwarmPrompt(brandSlugRaw: string): string {
  const slug =
    brandSlugRaw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "brand";
  return [
    "Run the parallel Day-0 Onboarding Agent Swarm for brand `" + slug + "` across ALL currently connected read-only tools (Gmail, Google Drive, PostHog, Notion, Slack — skip any source not connected).",
    "STRICT SAFETY: Read-only only. Zero emails sent, zero files modified externally, zero ad/PostHog writes.",
    "EXECUTION — call `run_subagent` in parallel right now for each connected source:",
    "1. `gmail-creator-analyst`: Search connected Gmail (read-only) for creator outreach, rate quotes, agency fees/markups, Supermetrics/performance reports, and creative feedback threads. Return concrete rates, agency patterns, and recurring objections with thread dates.",
    "2. `drive-tracker-analyst`: Search connected Google Drive (read-only) for media trackers, creative performance / hit-rate trackers, creator rosters, UGC briefs, and recent creative exports. Return top/bottom performers, hit rates, naming conventions, and winning hook patterns with file names.",
    "3. `posthog-cac-analyst`: Query connected PostHog MCP (read-only) for live conversion funnels, attribution/UTM cohorts, and recent CAC or conversion-rate anomalies. Return exact numbers and date windows.",
    "4. `zernio-ads-analyst` (if Zernio MCP is connected): Query Zernio read-only (`accounts_*`, `ad_*`, `analytics_*`) for active Meta ad accounts, top/bottom spend campaigns, creative performance, and recent spend pacing. Never pause, edit, or launch ads.",
    "5. `docs-standards-analyst` (only if Notion or Slack docs are connected): Pull brand voice rules, prohibited claims, competitor blocklist, and visual standards.",
    "SYNTHESIS (after all subagents return):",
    "- Update/enrich the `" + slug + "` Creator Ontology Page in Andria with a timestamped 'Live Swarm Enrichment' section citing every source file/thread/query.",
    "- Reply in Slack with Viktor-style operator copy: 1-line headline verdict, bulleted 'What the swarm added to the ontology' (grouped by Gmail / Drive / PostHog with exact numbers), concrete next actions, and explicit source gaps.",
  ].join("\n");
}
