interface SlackGovernedActionProposal {
  id: string;
  label: string;
  entity: string;
  impact: string;
  kind: "pause" | "scale" | "fix" | "investigate";
}

interface SlackRoutineProposal {
  label?: string;
  cadence: string;
  prompt: string;
}

interface SlackActionButtonsSpec {
  actions?: SlackGovernedActionProposal[];
  routine?: SlackRoutineProposal;
}

interface StoredRoutineSubscription {
  id: string;
  cadence: string;
  prompt: string;
  createdBy: string;
  createdAt: string;
  optIn: true;
  status: "active" | "cancelled";
}

const ACTION_BUTTONS_LINE_RE = /^\[ACTION_BUTTONS:(\{.+\})\]$/;
const ACTION_BUTTONS_INLINE_RE = /\[ACTION_BUTTONS:\{[^\n]+\}\]/g;

// Bounded in-memory registry for opt-in routine subscriptions created via Slack button clicks.
const routineRegistry = new Map<string, StoredRoutineSubscription>();
const MAX_STORED_ROUTINES = 200;

export function stripActionButtonTags(text: string): string {
  return text
    .replace(ACTION_BUTTONS_INLINE_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseActionButtonsLine(line: string): SlackActionButtonsSpec | null {
  const m = ACTION_BUTTONS_LINE_RE.exec(line.trim());
  if (!m?.[1]) return null;
  try {
    const parsed = JSON.parse(m[1]) as SlackActionButtonsSpec;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function extractActionButtonsSpec(text: string): SlackActionButtonsSpec | null {
  for (const rawLine of text.split("\n")) {
    const parsed = parseActionButtonsLine(rawLine);
    if (parsed) return parsed;
  }
  return null;
}

const ROUTINE_REQUEST_RE =
  /\b(routine|recurring|every (?:day|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning)|schedule|weekly|daily|monthly|remind)\b/i;

function defaultRoutinePromptFromQuestion(question?: string): string | null {
  if (!question || !ROUTINE_REQUEST_RE.test(question)) return null;
  const cleaned = question
    .replace(/<@[A-Z0-9]+(?:\|[^>]+)?>/g, " ")
    .replace(/^\s*[-:–—]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 18) return null;
  return cleaned.slice(0, 140);
}

/**
 * Build compact Slack Block Kit action buttons for governed entity-level actions
 * plus an opt-in "Make this a routine" button on analytical answers.
 * Every mutating action routes through the Action Gate (never executes unapproved writes).
 */
export function buildAnalyticalActionBlocks(params: {
  question?: string;
  spec?: SlackActionButtonsSpec | null;
  hasChartOrTable: boolean;
}): Record<string, unknown>[] {
  const elements: Record<string, unknown>[] = [];
  const actions = (params.spec?.actions ?? []).slice(0, 2);

  for (let i = 0; i < actions.length; i++) {
    const act = actions[i]!;
    if (!act.label || !act.entity) continue;
    const safeId = (act.id || `act_${i}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const payload = JSON.stringify({
      id: safeId,
      label: act.label.slice(0, 60),
      entity: act.entity.slice(0, 60),
      impact: (act.impact || "").slice(0, 60),
      kind: act.kind || "investigate",
    }).slice(0, 1900);

    elements.push({
      type: "button",
      text: { type: "plain_text", text: act.label.slice(0, 70), emoji: true },
      action_id: `andria_governed_act:${safeId}`,
      value: payload,
      ...(act.kind === "pause"
        ? { style: "danger" }
        : act.kind === "scale"
          ? { style: "primary" }
          : {}),
    });
  }

  const routinePrompt =
    params.spec?.routine?.prompt?.trim() ||
    (params.hasChartOrTable ? defaultRoutinePromptFromQuestion(params.question) : null);

  if (routinePrompt) {
    const cadence = params.spec?.routine?.cadence?.trim() || "Weekly · Mon 9:00 AM";
    const buttonLabel = (params.spec?.routine?.label?.trim() || "Make this a routine").slice(0, 70);
    const routinePayload = JSON.stringify({
      cadence: cadence.slice(0, 40),
      prompt: routinePrompt.slice(0, 140),
    }).slice(0, 1900);
    elements.push({
      type: "button",
      text: { type: "plain_text", text: buttonLabel, emoji: true },
      action_id: "andria_routine_promote:opt_in",
      value: routinePayload,
    });
  }

  if (elements.length === 0) return [];
  return [
    {
      type: "actions",
      elements,
    },
  ];
}

export function handleRoutinePromoteInteraction(
  rawValue: string,
  actor: string,
): { text: string; blocks: Record<string, unknown>[]; subscription: StoredRoutineSubscription } {
  let cadence = "Weekly · Mon 9:00 AM";
  let prompt = "Run recurring growth performance check";
  try {
    const parsed = JSON.parse(rawValue) as { cadence?: string; prompt?: string };
    if (parsed.cadence) cadence = String(parsed.cadence).slice(0, 60);
    if (parsed.prompt) prompt = String(parsed.prompt).slice(0, 180);
  } catch {
    if (rawValue.trim()) prompt = rawValue.trim().slice(0, 180);
  }

  const id = `rtn_${Date.now().toString(36)}`;
  const subscription: StoredRoutineSubscription = {
    id,
    cadence,
    prompt,
    createdBy: actor,
    createdAt: new Date().toISOString(),
    optIn: true,
    status: "active",
  };
  routineRegistry.set(id, subscription);
  if (routineRegistry.size > MAX_STORED_ROUTINES) {
    const oldest = routineRegistry.keys().next().value;
    if (oldest) routineRegistry.delete(oldest);
  }

  const summary = [
    "*Opt-in routine saved* (`" + id + "`) by @" + actor,
    "• *Cadence:* " + cadence,
    "• *Check:* " + prompt,
    "• *Governance:* Read-only by default; any write actions stay behind Human Approve.",
  ].join("\n");

  return {
    text: summary,
    subscription,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: summary } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Pause / Cancel routine", emoji: true },
            style: "danger",
            action_id: `andria_routine_cancel:${id}`,
            value: id,
          },
        ],
      },
    ],
  };
}

export function cancelRoutineSubscription(id: string, actor: string): string {
  const existing = routineRegistry.get(id);
  if (!existing) return "Routine `" + id + "` was not found (may already be cleared).";
  existing.status = "cancelled";
  return (
    "*Routine cancelled* (`" +
    id +
    "`) by @" +
    actor +
    ' — no further scheduled runs for "' +
    existing.prompt +
    '".'
  );
}

export function listRoutineSubscriptions(): StoredRoutineSubscription[] {
  return [...routineRegistry.values()];
}

export function clearRoutineSubscriptionsForTest(): void {
  routineRegistry.clear();
}

export function parseGovernedActionPayload(rawValue: string): {
  id: string;
  label: string;
  entity: string;
  impact: string;
  kind: string;
} {
  let id = "act_" + Date.now().toString(36);
  let label = "Proposed action";
  let entity = "unspecified";
  let impact = "unspecified";
  let kind = "investigate";
  try {
    const parsed = JSON.parse(rawValue) as Partial<SlackGovernedActionProposal>;
    if (parsed.id)
      id =
        String(parsed.id)
          .replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 32) || id;
    if (parsed.label) label = String(parsed.label).slice(0, 120);
    if (parsed.entity) entity = String(parsed.entity).slice(0, 180);
    if (parsed.impact) impact = String(parsed.impact).slice(0, 120);
    if (parsed.kind) kind = String(parsed.kind).slice(0, 32);
  } catch {
    if (rawValue.trim()) label = rawValue.trim().slice(0, 120);
  }
  return { id, label, entity, impact, kind };
}

export function handleGovernedActionInteraction(
  rawValue: string,
  actor: string,
): {
  text: string;
  blocks: Record<string, unknown>[];
  gated: true;
  entity: string;
  impact: string;
} {
  const payload = parseGovernedActionPayload(rawValue);
  const serialized = JSON.stringify(payload).slice(0, 1800);

  const text = [
    "*Queued behind Action Gate (`Day 1: Human Approve`)* — requested by @" + actor,
    "• *Action:* " + payload.label + " (`" + payload.kind + "`)",
    "• *Target entity:* `" + payload.entity + "`",
    "• *Expected impact:* " + payload.impact,
    "_No live ad/budget change was executed yet. Click Approve & Execute or Cancel below._",
  ].join("\n");

  const blocks: Record<string, unknown>[] = [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Approve & Execute", emoji: true },
          style: "primary",
          action_id: "andria_governed_approve:" + payload.id,
          value: serialized,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Cancel", emoji: true },
          style: "danger",
          action_id: "andria_governed_cancel:" + payload.id,
          value: serialized,
        },
      ],
    },
  ];
  return { text, blocks, gated: true, entity: payload.entity, impact: payload.impact };
}
