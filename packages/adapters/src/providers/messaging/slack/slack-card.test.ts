import { expect, it } from "vitest";
import { slackCardBlocks } from "./slack-card.js";
import { buildSlackChartMessageBlocks } from "./slack-charts.js";

it("only offers actions on the pending request, bound to its message", () => {
  const blocks = slackCardBlocks("Review", {
    kind: "approval",
    messageId: "review-1",
    choices: ["allow", "deny", "other"],
    detail: "Change the example",
  });
  expect(blocks).toMatchObject([
    { type: "section" },
    { text: { text: "Change the example" } },
    {
      elements: [
        {
          value: "review-1",
          action_id: "run_choice_allow",
          confirm: { confirm: { text: "Approve once" } },
        },
        { value: "review-1", action_id: "run_choice_deny" },
      ],
    },
  ]);
});

it.each(["takeover", "vault", "app_connect"] as const)(
  "opens %s at the original message without requesting input in chat",
  (kind) => {
    const url = "https://example.test/app/example?m=review";
    const blocks = slackCardBlocks("Open", { kind, messageId: "review", url, choices: ["allow"] });
    expect(blocks).toMatchObject([
      { type: "section" },
      { elements: [{ action_id: "run_review", url }] },
    ]);
  },
);

it("renders markdown links inside Slack table cells as clickable rich_text links", () => {
  const url =
    "https://adsmanager.facebook.com/adsmanager/manage/ads?act=999888777&selected_ad_ids=111222333";
  const blocks = buildSlackChartMessageBlocks(
    `| Ad | Spend |\n|---|---:|\n| [Top Ad](${url}) | $120 |`,
  );
  const table = blocks.find((b) => b.type === "table") as
    | { rows?: Array<Array<Record<string, unknown>>> }
    | undefined;
  expect(table?.rows?.[1]?.[0]).toEqual({
    type: "rich_text",
    elements: [
      {
        type: "rich_text_section",
        elements: [{ type: "link", url, text: "Top Ad" }],
      },
    ],
  });
});
