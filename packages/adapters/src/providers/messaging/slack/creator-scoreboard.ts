import { evaluateCreatorQuote, prepareMetaShipperLaunch } from "./creator-campaign.js";
import { buildEvalCompiledSummary, compileSlackCorrectionToEval } from "./creator-compliance.js";
import type { DurableActionGateStore } from "./creator-gate-store.js";
import {
  andriaActionGate,
  formatAutonomyStageLabel,
  isEligibleForAutonomyPromotion,
} from "./creator-gate-store.js";
export interface ActionableInsightCard {
  text: string;
  blocks: unknown[];
}

export function buildActionableInsightCard(brandName = "Superpower"): ActionableInsightCard {
  const text =
    "Actionable Growth Insights for " + brandName + " — click any button to act directly in Slack.";
  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: brandName + " — Actionable Growth Insights" },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*1. Bleeding Ad Set:* `Prospecting_Trybe_Creative-test_ABO` is at *$617 Meta CAC* ($29.0K spend) vs $300 target.",
      },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: "Queue pause check" },
        style: "danger",
        action_id: "andria_insight_act:pause_bleeder",
        value: "pause_bleeder",
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*2. Overpriced Creator Quote:* `@dr.maybakir` quoted *$6,000* flat ($400 projected CAC at 50k views).",
      },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: "Counter at $4,500" },
        style: "primary",
        action_id: "andria_insight_act:counter_quote",
        value: "counter_quote",
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*3. Winning Clinician Hook:* `GLP1 Clinician | Annual checkup checks 12` ready to ship as a PAUSED Meta ad.",
      },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: "Queue MetaShipper" },
        style: "primary",
        action_id: "andria_insight_act:queue_ship",
        value: "queue_ship",
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*4. Compliance Guardrail:* Lock an automatic live eval blocking competitor mentions in creator drafts.",
      },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: "Lock competitor eval" },
        action_id: "andria_insight_act:lock_eval",
        value: "lock_eval",
      },
    },
  ];
  return { text, blocks };
}

export function executeInsightAction(
  actionKey: string,
  actor: string,
  store: DurableActionGateStore = andriaActionGate,
): { ok: boolean; slackSummary: string; blocks?: unknown[] } {
  if (actionKey === "pause_bleeder") {
    if (store.isFrozen()) {
      return { ok: false, slackSummary: "*Blocked:* Lane is paused. Say `Andria, resume` first." };
    }
    return {
      ok: true,
      slackSummary:
        "*Action queued:* Ready to pause `Prospecting_Trybe_Creative-test_ABO` ($617 Meta CAC, $29.0K spend). Reply `@Andria Pilot pause campaign Prospecting_Trybe_Creative-test_ABO via Zernio` to execute through this workspace's Zernio MCP connection.",
    };
  }
  if (actionKey === "counter_quote") {
    const quote = evaluateCreatorQuote(
      { handle: "@dr.maybakir", feeUsd: 6000, expectedViews: 50000 },
      store,
    );
    return { ok: true, slackSummary: quote.slackSummary };
  }
  if (actionKey === "queue_ship") {
    const prep = prepareMetaShipperLaunch(
      { handle: "@dr.maybakir", theme: "GLP1 Clinician", hook: "Annual checkup checks 12", actor },
      store,
    );
    return prep.ok
      ? { ok: true, slackSummary: prep.slackSummary, blocks: prep.blocks }
      : { ok: false, slackSummary: prep.slackSummary };
  }
  if (actionKey === "lock_eval") {
    const rule = compileSlackCorrectionToEval(
      "never mention Whoop in creator drafts",
      actor,
      store,
    );
    return { ok: true, slackSummary: buildEvalCompiledSummary(rule) };
  }
  return { ok: false, slackSummary: "Unknown insight action: `" + actionKey + "`." };
}

// Track D: Earned Autonomy Ladder

export function buildAutonomyScoreboardCard(
  store: DurableActionGateStore,
  statusNote?: string,
): ActionableInsightCard {
  const frozen = store.isFrozen();
  const records = store.getAutonomyScoreboard();
  const textLines = [
    "Earned Autonomy Scoreboard" + (frozen ? " (LANE FROZEN — promotions locked)" : ""),
    ...records.map((r) => {
      const total = r.agreements + r.overrides;
      const pct = total > 0 ? Math.round((r.agreements / total) * 100) + "%" : "0 samples";
      return (
        "• " +
        r.label +
        " — " +
        formatAutonomyStageLabel(r.stage) +
        " (" +
        pct +
        ", " +
        r.agreements +
        "/" +
        total +
        " agreed)"
      );
    }),
  ];
  if (statusNote) textLines.push("", statusNote);

  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          "*Earned Autonomy Scoreboard*" +
          (frozen ? "  " + "`LANE FROZEN`" : "") +
          "\n_Each action class starts at Day 1 (Human Approve), earns promotion only after hitting its agreement threshold, and auto-demotes to Day 1 on any override._",
      },
    },
    ...(statusNote ? [{ type: "context", elements: [{ type: "mrkdwn", text: statusNote }] }] : []),
    { type: "divider" },
    ...records.map((r) => {
      const total = r.agreements + r.overrides;
      const rateText =
        total > 0
          ? Math.round((r.agreements / total) * 100) +
            "% (" +
            r.agreements +
            "/" +
            total +
            " agreed)"
          : "0/" + r.minSamplesToPromote + " samples";
      const eligible = isEligibleForAutonomyPromotion(r, frozen);
      const nextStageLabel = r.stage === "day1_approve" ? "Week 2" : "Week 4";
      const accessory = eligible
        ? {
            type: "button",
            style: "primary",
            text: { type: "plain_text", text: "Promote → " + nextStageLabel },
            action_id: "andria_autonomy_promote:" + r.actionClass,
            value: r.actionClass,
          }
        : {
            type: "button",
            ...(r.stage !== "day1_approve" ? { style: "danger" } : {}),
            text: {
              type: "plain_text",
              text: r.stage !== "day1_approve" ? "Demote to Day 1" : "Locked (Day 1)",
            },
            action_id: "andria_autonomy_demote:" + r.actionClass,
            value: r.actionClass,
          };
      return {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*" +
            r.label +
            "*\n" +
            "`" +
            formatAutonomyStageLabel(r.stage) +
            "`" +
            "  •  " +
            rateText +
            "  •  Gate: ≥" +
            Math.round(r.minAgreementRate * 100) +
            "% over " +
            r.minSamplesToPromote +
            "+",
        },
        accessory,
      };
    }),
  ];

  return { text: textLines.join("\n"), blocks };
}
