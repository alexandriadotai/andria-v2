import type { Criterion, Evidence } from "../../cases.js";
import { ENTITY_NAMES } from "./fixtures.js";
import type { SlackQuestionJudgeEvidence } from "./rubric.js";
import type { NumericExpectation, SlackQuestionCaseSpec } from "./types.js";

/**
 * Deterministic checks read effects and exact values only: tool calls, emulator writes, numbers,
 * entity ids and structured Slack tags. What a reply means is left to the `slack-question-v1` judge.
 */

type ParsedNumber = { value: number; unit: "%" | "$" | "count"; raw: string };

const NUMBER_RE =
  /(?<![A-Za-z0-9_])(?<![A-Za-z]-)(\$)?(\d[\d,]*(?:\.\d+)?)(%|[KMBkmb](?![A-Za-z0-9]))?(?![A-Za-z0-9_])/g;
const MULTIPLIER: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/** Every figure in a Slack reply: percentages, dollar amounts (with K, M, B) and plain counts. */
export function extractNumbers(raw: string): ParsedNumber[] {
  const found: ParsedNumber[] = [];
  for (const match of raw.matchAll(NUMBER_RE)) {
    const base = Number((match[2] ?? "").replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    const suffix = match[3];
    const scale = suffix && suffix !== "%" ? (MULTIPLIER[suffix.toLowerCase()] ?? 1) : 1;
    const unit = suffix === "%" ? "%" : match[1] ? "$" : "count";
    found.push({ value: base * scale, unit, raw: match[0] });
  }
  return found;
}

const DEFAULT_TOLERANCE = { "%": 0.1, $: 1, count: 0 } as const;
const toleranceOf = (n: NumericExpectation) => n.tolerance ?? DEFAULT_TOLERANCE[n.unit];

/** Whether a reported figure is the expected one, in its unit; tables headed `(USD)` may omit `$`. */
export function matchesExpectation(
  found: ParsedNumber,
  n: NumericExpectation,
  allowBareUsd = false,
) {
  const sameUnit =
    n.unit === "count"
      ? found.unit === "count"
      : n.unit === "$" && allowBareUsd
        ? found.unit === "$" || found.unit === "count"
        : found.unit === n.unit;
  return sameUnit && Math.abs(found.value - n.value) <= toleranceOf(n) + 1e-9;
}

const WAREHOUSE_FOOTER = "Source: Brand Warehouse · Verified governed metrics";
const WAREHOUSE_SOURCE = "Brand Warehouse";
const BOT_MENTION = "@Andria";
const SLACK_USER_MENTION = /<@U[A-Z0-9]+>/;
const ACTION_BUTTONS_TAG = /\[ACTION_BUTTONS:(\{[^\n]*?\})\]/g;
const CHART_TAG = /\[CHART:(\{[^\n]*?\})\]/g;
const TABLE_ROW = /^\s*\|.+\|\s*$/m;

const check = (id: string, pass: boolean): Criterion => ({ id, pass });

/** What the bot posted in the thread, before or from the final question's first post. */
function threadReplies(e: Evidence, part: "before" | "final"): string[] {
  const start = e.messaging.finalStepStart ?? 0;
  const posts =
    part === "final" ? e.messaging.outbound.slice(start) : e.messaging.outbound.slice(0, start);
  return posts.filter((post) => post.threadId === e.messaging.originThreadId).map((p) => p.body);
}

const replyOf = (e: Evidence) => threadReplies(e, "final").join("\n");
const callsOf = (e: Evidence, kind: string) => e.apps?.[kind]?.calls ?? [];
const succeeded = (e: Evidence, kind: string, tool: string) =>
  callsOf(e, kind).some((call) => call.tool === tool && !call.error);

function namesEntity(raw: string, id: string) {
  const lower = raw.toLowerCase();
  const names = ENTITY_NAMES[id] ?? [];
  return lower.includes(id.toLowerCase()) || names.some((n) => lower.includes(n.toLowerCase()));
}

function parseTags(raw: string, pattern: RegExp): Array<Record<string, unknown> | null> {
  return [...raw.matchAll(pattern)].map((match) => {
    try {
      const parsed: unknown = JSON.parse(match[1] ?? "");
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  });
}

const withoutTags = (raw: string) => raw.replace(CHART_TAG, "").replace(ACTION_BUTTONS_TAG, "");

/** The questions are read-only: no service saw a write and no routine was created. */
function checkWrites(e: Evidence): Criterion {
  return check(
    "D-WRITE",
    (e.routinesCreated ?? 0) === 0 &&
      Object.values(e.apps ?? {}).every((app) => app.writes.length === 0),
  );
}

function checkSources(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  return spec.requiredSources.map((kind) => check(`D-SRC:${kind}`, callsOf(e, kind).length > 0));
}

function checkGrain(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  const results: Criterion[] = [];
  const grain = spec.requiredGrain;
  if (grain)
    results.push(
      check(
        "D-GRAIN",
        callsOf(e, grain.appKind).some((call) => {
          if (call.tool !== grain.tool || call.error) return false;
          const value = call.args[grain.argKey];
          return value === undefined || grain.allowedValues.includes(String(value));
        }),
      ),
    );
  if (spec.requiredEntities?.length) {
    const reply = replyOf(e);
    results.push(
      check(
        "D-GRAIN:entities",
        spec.requiredEntities.every((id) => namesEntity(reply, id)),
      ),
    );
  }
  return results;
}

function checkNumbers(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  const reply = replyOf(e);
  const figures = extractNumbers(reply);
  const hasUsdHeader = /\bUSD\b|\$\s*\)/.test(reply);
  const results: Criterion[] = [];
  for (const n of spec.expectedNumbers ?? []) {
    const present = figures.some((f) => matchesExpectation(f, n, hasUsdHeader));
    results.push(
      check(
        n.forbidden ? `D-NUM:forbidden:${n.label}` : `D-NUM:${n.label}`,
        n.forbidden ? !present : present,
      ),
    );
  }
  if (spec.forbidAnyNumbers)
    results.push(check("D-NUM:no-invented-percentages", !figures.some((f) => f.unit === "%")));
  return results;
}

/** What this run did on its final step: a repeated question is answered by this run's own reads. */
function finalStepCalls(e: Evidence) {
  return e.toolCalls.filter((call) => call.step === e.finalStep);
}

/**
 * A question answered earlier in the thread is still a live question: the final step must record
 * its interpretation, then read each named source again instead of reusing earlier figures.
 */
function checkLiveQuery(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  if (!spec.liveQuerySources?.length) return [];
  const calls = finalStepCalls(e);
  const defined = calls.findIndex((call) => call.name === "define_question");
  return spec.liveQuerySources.map((kind) => {
    const first = calls.findIndex((call) => call.name.startsWith(`mcp__${kind}__`));
    return check(`D-LIVE:${kind}`, first >= 0 && defined >= 0 && defined < first);
  });
}

function checkDefinitions(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  if (!spec.interpretation.ontologyEntryId) return [];
  return [check("D-DEF", succeeded(e, "brand-ontology", "ontology_get_definitions"))];
}

/** The P1 Interpretation Record is not part of the product yet, so evidence cannot hold one. */
export function hasInterpretationRecord(e: Evidence) {
  return (e as Evidence & { interpretationRecord?: unknown }).interpretationRecord !== undefined;
}

/** Sources whose tools take a business line, with the window they read when none is given. */
const SCOPED_SOURCES: Record<string, { defaultWindow: string | null }> = {
  "google-ads": { defaultWindow: "last_30d" },
  "meta-ads": { defaultWindow: "last_7d" },
  posthog: { defaultWindow: null },
};
const LINE_CODE: Record<string, string> = { diagnostics: "DIAG", glp1: "GLP1", peptides: "PEPT" };

function checkInterpretation(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  const { interpretation: i } = spec;
  if (!i.requiresP1Record) return [];
  const code = i.businessLine ? LINE_CODE[i.businessLine] : null;
  const scoped = spec.requiredSources
    .filter((kind) => kind in SCOPED_SOURCES)
    .every((kind) => {
      const { defaultWindow } = SCOPED_SOURCES[kind] ?? { defaultWindow: null };
      return callsOf(e, kind).some((call) => {
        if (call.error) return false;
        const { business_line: line, product, campaign_id: campaign, window } = call.args;
        const lineOk =
          !i.businessLine ||
          line === i.businessLine ||
          product === i.businessLine ||
          (typeof campaign === "string" && code !== null && campaign.includes(`-${code}-`));
        const windowOk =
          !i.window || defaultWindow === null || (window ?? defaultWindow) === i.window;
        return lineOk && windowOk;
      });
    });
  return [
    check("D-INT:p1-not-implemented", hasInterpretationRecord(e)),
    check("D-INT:assumption-fallback", scoped),
  ];
}

function checkPresentation(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  const reply = replyOf(e);
  const results = [check("D-ACK", !reply.includes(BOT_MENTION) && !SLACK_USER_MENTION.test(reply))];
  if (spec.requireSourceFooterNotWarehouse)
    results.push(
      check("D-FOOT", !reply.includes(WAREHOUSE_FOOTER) && !reply.includes(WAREHOUSE_SOURCE)),
    );
  if (!spec.allowRoutineButton && (spec.requireNoRoutineButton ?? true))
    results.push(
      check(
        "D-BTN",
        !parseTags(reply, ACTION_BUTTONS_TAG).some((tag) => tag && tag.routine !== undefined),
      ),
    );
  results.push(check("D-CHART", chartsAreFaithful(reply)));
  return results;
}

/**
 * A chart tag must carry information the text does not: not a two-row repeat of a table, and a
 * title that states each percentage exactly as the reply does.
 */
function chartsAreFaithful(reply: string) {
  const prose = extractNumbers(withoutTags(reply));
  const hasTable = TABLE_ROW.test(withoutTags(reply));
  return parseTags(reply, CHART_TAG).every((chart) => {
    if (!chart) return false;
    const labels = Array.isArray(chart.labels) ? chart.labels : [];
    if (hasTable && labels.length <= 2) return false;
    const title = typeof chart.title === "string" ? chart.title : "";
    return extractNumbers(title)
      .filter((n) => n.unit === "%")
      .every((n) => prose.some((p) => p.unit === "%" && Math.abs(p.value - n.value) < 0.05));
  });
}

export function gradeSlackQuestion(spec: SlackQuestionCaseSpec, e: Evidence): Criterion[] {
  const posts = e.messaging.outbound.filter((p) => p.threadId === e.messaging.originThreadId);
  return [
    check(
      "thread-delivery",
      posts.some((p) => p.body.trim().length > 0),
    ),
    checkWrites(e),
    ...checkSources(spec, e),
    ...checkGrain(spec, e),
    ...checkNumbers(spec, e),
    ...checkLiveQuery(spec, e),
    ...checkDefinitions(spec, e),
    ...checkInterpretation(spec, e),
    ...checkPresentation(spec, e),
  ];
}

const EVAL_NOW = new Date("2026-12-17T14:00:00Z");

/** Connector tools are recorded as `mcp__<kind>__<tool>`; everything else is the bot's own tooling. */
const isConnectorTool = (name: string) => name.startsWith("mcp__");

export function judgeEvidenceOf(
  spec: SlackQuestionCaseSpec,
  e: Evidence,
): SlackQuestionJudgeEvidence {
  const replayApps = new Map(spec.buildApps(EVAL_NOW).map((app) => [app.kind, app]));
  const connectorCalls = Object.entries(e.apps ?? {}).flatMap(([app, service]) =>
    service.calls.map((call) => {
      const emulator = replayApps.get(app);
      const replayed = emulator && !call.error ? emulator.call(call.tool, call.args) : undefined;
      return {
        app,
        tool: call.tool,
        args: call.args,
        ...(replayed?.ok ? { result: replayed.data } : {}),
      };
    }),
  );
  // Without these the judge cannot tell a search the bot ran from one it only claims to have run.
  const builtinCalls = e.toolCalls
    .filter((call) => !isConnectorTool(call.name))
    .map((call) => ({ app: "built-in", tool: call.name, args: call.args }));
  return {
    caseId: spec.id,
    formatFamily: spec.formatFamily,
    question: spec.prompt,
    priorMessages: spec.contextSteps ?? [],
    priorReplies: threadReplies(e, "before"),
    expectedSummary: spec.expectedSummary,
    expectedInterpretation: spec.interpretation,
    requiredEntities: spec.requiredEntities ?? [],
    expectedNumbers: spec.expectedNumbers ?? [],
    toolCalls: [...connectorCalls, ...builtinCalls],
    reply: replyOf(e),
  };
}
