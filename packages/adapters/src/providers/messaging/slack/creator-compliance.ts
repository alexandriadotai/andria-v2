import type {
  BrandEvalRule,
  CreatorDecisionRecord,
  DurableActionGateStore,
  PaidRecord,
} from "./creator-gate-store.js";
import { andriaActionGate, callAlexandriaMcp } from "./creator-gate-store.js";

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

export interface SlackDraftComplianceResult {
  handle: string;
  outcome: "lock_for_review" | "bounce_to_creator";
  issues: string[];
  creatorFeedback: string;
  slackSummary: string;
}

function parseEvalTerms(raw: string): string[] {
  const stripped = raw
    .replace(
      /\b(?:in|for|on)\s+(?:creator\s+)?(?:drafts?|ads?|scripts?|captions?|posts?|videos?)\b.*$/i,
      "",
    )
    .replace(/[.?]+$/, "")
    .trim();
  const quoted = [...stripped.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!.trim());
  const parts =
    quoted.length > 0 ? quoted : stripped.split(/(?:,|\bor\b|\band\b)/i).map((s) => s.trim());
  const cleaned = parts
    .map((t) => t.replace(/^["']+|["']+$/g, "").trim())
    .filter((t) => t.length >= 2 && !/^(?:a|an|the|any)$/i.test(t));
  return [...new Set(cleaned)];
}

export function compileSlackCorrectionToEval(
  rawRuleText: string,
  createdBy: string,
  store: DurableActionGateStore = andriaActionGate,
): BrandEvalRule {
  const sourceText = rawRuleText.trim();
  const createdAt = new Date().toISOString();

  const feeMatch = sourceText.match(
    /(?:never\s+(?:pay|book|approve)|cap\b|max(?:imum)?\b|limit\b|no\s+payouts?)[^$\d]*(?:over|above|more\s+than|exceeding|>|at)?\s*\$?([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k)?\b/i,
  );
  if (feeMatch) {
    const base = Number(feeMatch[1]!.replace(/,/g, ""));
    const multiplier = feeMatch[2] ? 1000 : 1;
    const maxUsd = Math.round(base * multiplier);
    if (Number.isFinite(maxUsd) && maxUsd > 0) {
      return store.addEvalRule({
        kind: "max_flat_fee",
        gate: "Payout Gate",
        sourceText,
        createdBy,
        createdAt,
        maxUsd,
      });
    }
  }

  const blockMatch = sourceText.match(
    /(?:never|don'?t|do\s+not|ban|block|forbid|prohibit)\s+(?:mention|say|use|include|allow|reference|name|promote)\s+(.+)$/i,
  );
  if (blockMatch) {
    const terms = parseEvalTerms(blockMatch[1]!);
    if (terms.length > 0) {
      return store.addEvalRule({
        kind: "blocked_term",
        gate: "Draft Compliance",
        sourceText,
        createdBy,
        createdAt,
        terms,
      });
    }
  }

  const reqMatch = sourceText.match(
    /(?:always|must)\s+(?:include|require|mention|add|contain|have)\s+(.+)$/i,
  );
  if (reqMatch) {
    const terms = parseEvalTerms(reqMatch[1]!);
    if (terms.length > 0) {
      return store.addEvalRule({
        kind: "required_term",
        gate: "Draft Compliance",
        sourceText,
        createdBy,
        createdAt,
        terms,
      });
    }
  }

  return store.addEvalRule({
    kind: "custom_policy",
    gate: "Brand Policy",
    sourceText,
    createdBy,
    createdAt,
  });
}

export function formatEvalRuleCheck(rule: BrandEvalRule): string {
  if (rule.kind === "max_flat_fee" && typeof rule.maxUsd === "number") {
    return "Block payouts > $" + rule.maxUsd.toLocaleString("en-US");
  }
  if (rule.kind === "blocked_term" && rule.terms?.length) {
    return "Block drafts mentioning: " + rule.terms.map((t) => '"' + t + '"').join(", ");
  }
  if (rule.kind === "required_term" && rule.terms?.length) {
    return "Require in drafts: " + rule.terms.map((t) => '"' + t + '"').join(", ");
  }
  return rule.sourceText;
}

export function buildEvalCompiledSummary(rule: BrandEvalRule): string {
  return [
    "*Live eval compiled: `" + rule.id + "`* (" + rule.gate + ")",
    "• Check: " + formatEvalRuleCheck(rule),
    '• Source: "' + rule.sourceText + '"',
    "• Active immediately. Run `Andria, evals` to inspect or `Andria, remove eval " +
      rule.id +
      "` to disable.",
  ].join("\n");
}

export function buildEvalListSummary(rules: BrandEvalRule[]): string {
  if (rules.length === 0) {
    return "No live brand evals compiled yet. Add one with `Andria, never mention <term>` or `Andria, never pay over $5,000 flat`.";
  }
  return [
    "*Active Brand Evals (" + rules.length + ")*",
    ...rules.map(
      (r) =>
        "• `" +
        r.id +
        "` (" +
        r.gate +
        ") — " +
        formatEvalRuleCheck(r) +
        " · triggered " +
        r.triggeredCount +
        "x",
    ),
    "",
    "Disable any rule with `Andria, remove eval EVAL-001`.",
  ].join("\n");
}

export function evaluatePayoutEvals(
  amountUsd: number,
  store: DurableActionGateStore = andriaActionGate,
): { allowed: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const rule of store.listEvalRules()) {
    if (
      rule.kind === "max_flat_fee" &&
      typeof rule.maxUsd === "number" &&
      amountUsd > rule.maxUsd
    ) {
      store.recordEvalTrigger(rule.id);
      violations.push(
        "[" +
          rule.id +
          "] Payout $" +
          amountUsd.toLocaleString("en-US") +
          " exceeds $" +
          rule.maxUsd.toLocaleString("en-US") +
          ' cap ("' +
          rule.sourceText +
          '").',
      );
    }
  }
  return { allowed: violations.length === 0, violations };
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

export function fmtHandle(h: string): string {
  return "`" + (h.startsWith("@") ? h : "@" + h) + "`";
}

export function evaluateSlackDraftCompliance(
  handleRaw: string,
  draftText: string,
  store: DurableActionGateStore = andriaActionGate,
): SlackDraftComplianceResult {
  const lower = draftText.toLowerCase();
  const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
  const hCode = fmtHandle(handle);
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
  for (const rule of store.listEvalRules()) {
    if (rule.kind === "blocked_term" && rule.terms?.length) {
      const hit = rule.terms.find((t) => matchesEvalTerm(draftText, t));
      if (hit) {
        store.recordEvalTrigger(rule.id);
        issues.push(
          "[" + rule.id + '] Remove "' + hit + '" (live eval: "' + rule.sourceText + '").',
        );
      }
    } else if (rule.kind === "required_term" && rule.terms?.length) {
      const hasAny = rule.terms.some((t) => matchesEvalTerm(draftText, t));
      if (!hasAny) {
        store.recordEvalTrigger(rule.id);
        issues.push(
          "[" + rule.id + '] Missing required "' + rule.terms.join('" or "') + '" (live eval).',
        );
      }
    }
  }

  const locked = issues.length === 0;
  return {
    handle,
    outcome: locked ? "lock_for_review" : "bounce_to_creator",
    issues,
    creatorFeedback: locked
      ? "Clean cut from " + handle + " — ready for team sign-off."
      : [
          "Sent " +
            handle +
            "'s cut back (" +
            issues.length +
            " fix" +
            (issues.length === 1 ? "" : "es") +
            "):",
          ...issues.map((x) => "• " + x),
        ].join("\n"),
    slackSummary: locked
      ? "*Clean cut from " +
        hCode +
        "* — no claim, disclosure, or competitor flags. Ready for paid ads (90-day usage window)."
      : "*Sent " +
        hCode +
        "'s draft back* — " +
        issues.length +
        " fix" +
        (issues.length === 1 ? "" : "es") +
        " needed before review:\n" +
        issues.map((x) => "• " + x).join("\n"),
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
        text:
          "*Clean cut from " +
          hCode +
          "* — ready for paid ads (90-day usage window).\n>" +
          draftPreview.slice(0, 220),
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
    const stage = paid
      ? "Paid ($" + paid.amountUsd.toLocaleString("en-US") + ")"
      : dec === "approved"
        ? "Approved"
        : "Passed";
    const call = paid ? "Graduate" : dec === "approved" ? "Extend" : "Cut";
    return "• " + fmtHandle(h) + " — " + stage + " · *" + call + "*";
  });
  return [
    "*Creator scorecard* — " +
      handles.length +
      " tracked, $" +
      totalPaid.toLocaleString("en-US") +
      " paid",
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
  const token = Buffer.from(handle + ":" + Date.now())
    .toString("base64url")
    .slice(0, 32);
  const portalBase = (process.env.ALEXANDRIA_APP_URL ?? "https://anvilstudios.co").replace(
    /\/+$/,
    "",
  );
  return { handle, url: portalBase + "/creator/" + token, source: "local_fallback" };
}

function matchesEvalTerm(draftText: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp("(?<![a-z0-9])" + escaped + "(?![a-z0-9])", "i").test(draftText);
}

export function evaluateDraftEvals(
  draftText: string,
  store: DurableActionGateStore = andriaActionGate,
): string[] {
  const issues: string[] = [];
  for (const rule of store.listEvalRules()) {
    if (rule.kind === "blocked_term" && rule.terms?.length) {
      const hit = rule.terms.find((t) => matchesEvalTerm(draftText, t));
      if (hit) {
        store.recordEvalTrigger(rule.id);
        issues.push(
          "[" + rule.id + '] Remove "' + hit + '" (live eval: "' + rule.sourceText + '").',
        );
      }
    } else if (rule.kind === "required_term" && rule.terms?.length) {
      const hasAny = rule.terms.some((t) => matchesEvalTerm(draftText, t));
      if (!hasAny) {
        store.recordEvalTrigger(rule.id);
        issues.push(
          "[" + rule.id + '] Missing required "' + rule.terms.join('" or "') + '" (live eval).',
        );
      }
    }
  }
  return issues;
}

export async function checkDraftComplianceWithMcp(
  handleRaw: string,
  draftText: string,
  fetchImpl: typeof fetch = fetch,
  store: DurableActionGateStore = andriaActionGate,
): Promise<SlackDraftComplianceResult & { source: "alexandria_mcp" | "local_fallback" }> {
  const handle = handleRaw.startsWith("@") ? handleRaw : "@" + handleRaw;
  const hCode = fmtHandle(handle);
  const mcp = await callAlexandriaMcp<{
    outcome?: "lock_for_review" | "bounce_to_creator";
    issues?: Array<string | { message?: string; rule?: string }>;
  }>("check_draft_compliance", { handle, transcript: draftText }, fetchImpl);

  if (mcp && (mcp.outcome === "lock_for_review" || mcp.outcome === "bounce_to_creator")) {
    const mcpIssues = (mcp.issues ?? []).map((i) =>
      typeof i === "string" ? i : (i.message ?? i.rule ?? "Compliance issue"),
    );
    const evalIssues = evaluateDraftEvals(draftText, store);
    const issues = [...mcpIssues, ...evalIssues];
    const locked = mcp.outcome === "lock_for_review" && issues.length === 0;
    return {
      handle,
      outcome: locked ? "lock_for_review" : "bounce_to_creator",
      issues,
      creatorFeedback: locked
        ? "Clean cut from " + handle + " — ready for team sign-off."
        : [
            "Sent " +
              handle +
              "'s cut back (" +
              issues.length +
              " fix" +
              (issues.length === 1 ? "" : "es") +
              "):",
            ...issues.map((x) => "• " + x),
          ].join("\n"),
      slackSummary: locked
        ? "*Clean cut from " +
          hCode +
          "* — no claim, disclosure, or competitor flags. Ready for paid ads (90-day usage window)."
        : "*Sent " +
          hCode +
          "'s draft back* — " +
          issues.length +
          " fix" +
          (issues.length === 1 ? "" : "es") +
          " needed before review:\n" +
          issues.map((x) => "• " + x).join("\n"),
      source: "alexandria_mcp",
    };
  }
  return { ...evaluateSlackDraftCompliance(handle, draftText, store), source: "local_fallback" };
}
