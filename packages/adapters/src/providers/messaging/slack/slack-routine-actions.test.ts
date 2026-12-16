import { describe, expect, it } from "vitest";
import { buildSlackChartMessageBlocks, stripChartTags } from "./slack-charts.js";
import {
  cancelRoutineSubscription,
  clearRoutineSubscriptionsForTest,
  handleGovernedActionInteraction,
  handleRoutinePromoteInteraction,
  listRoutineSubscriptions,
} from "./slack-routine-actions.js";
import { buildSlackQuestionAck } from "./slack-thinking-status.js";

describe("Pillar 2 & 3: Slack <3s question ack + 1-click governed actions & opt-in routines", () => {
  it("buildSlackQuestionAck echoes substantive questions with window + ETA and skips trivial replies", () => {
    expect(buildSlackQuestionAck("yes")).toBeNull();
    expect(buildSlackQuestionAck("thanks!")).toBeNull();

    const ack7d = buildSlackQuestionAck(
      "<@U0CRSBCBCP7> - whats the top performing angle for superpower over last 7 days",
    );
    expect(ack7d).toContain(
      "Looking into the top performing angle for superpower over last 7 days",
    );
    expect(ack7d).not.toContain("default window");
    expect(ack7d).toContain("45–90 seconds");

    const ackDefault = buildSlackQuestionAck("if i want to ship 1,000 ads what needs to be true");
    expect(ackDefault).toContain("using the default window");
    expect(ackDefault).toContain("45–90 seconds");
  });

  it("strips [ACTION_BUTTONS] tags cleanly, attaches governed action + opt-in routine buttons, and handles clicks safely", () => {
    clearRoutineSubscriptionsForTest();
    const md = [
      "**Physical comparison leads at scale**",
      "| Angle | Spend | Conv | CAC |",
      "|---|---:|---:|---:|",
      "| Physical comparison | $27K | 97 | $282 |",
      '[ACTION_BUTTONS:{"actions":[{"id":"pause_burners","label":"Pause 3 $0-conv ads ($1.4K/wk)","entity":"SP_Static_PriceValue_Burner","impact":"saves $1.4K/wk","kind":"pause"}],"routine":{"label":"Make this a weekly routine","cadence":"Weekly · Mon 9:00 AM","prompt":"Top performing Superpower angle over last 7 days"}}]',
    ].join("\n");

    const stripped = stripChartTags(md);
    expect(stripped).not.toContain("[ACTION_BUTTONS:");

    const blocks = buildSlackChartMessageBlocks(md, {
      question: "whats the top performing angle for superpower over last 7 days",
    });
    const actionsBlock = blocks.find((b) => b.type === "actions") as
      | { elements?: Array<{ action_id: string; value: string }> }
      | undefined;
    expect(actionsBlock?.elements?.length).toBe(2);
    expect(actionsBlock?.elements?.[0]?.action_id).toBe("andria_governed_act:pause_burners");
    expect(actionsBlock?.elements?.[1]?.action_id).toBe("andria_routine_promote:opt_in");

    // Governed action click stays behind Action Gate (never executes unapproved writes)
    const actRes = handleGovernedActionInteraction(actionsBlock!.elements![0]!.value, "dq");
    expect(actRes.gated).toBe(true);
    expect(actRes.text).toContain("Action Gate");
    expect(actRes.text).toContain("SP_Static_PriceValue_Burner");
    const gateActions = actRes.blocks.find((b) => b.type === "actions") as
      | { elements?: Array<{ action_id: string }> }
      | undefined;
    expect(gateActions?.elements?.map((e) => e.action_id)).toEqual([
      "andria_governed_approve:pause_burners",
      "andria_governed_cancel:pause_burners",
    ]);

    // Opt-in routine click stores subscription and supports immediate cancellation
    const rtnRes = handleRoutinePromoteInteraction(actionsBlock!.elements![1]!.value, "dq");
    expect(rtnRes.subscription.optIn).toBe(true);
    expect(listRoutineSubscriptions().length).toBe(1);
    const cancelled = cancelRoutineSubscription(rtnRes.subscription.id, "dq");
    expect(cancelled).toContain("Routine cancelled");
    expect(listRoutineSubscriptions()[0]?.status).toBe("cancelled");
    clearRoutineSubscriptionsForTest();
  });
});
