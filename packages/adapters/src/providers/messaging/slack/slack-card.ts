import type { MessagingSendRequest } from "@alexandria/adapter-kit";

type Card = NonNullable<MessagingSendRequest["card"]>;
const links = {
  app_connect: "Connect app",
  approval: "Review details",
  takeover: "Open live browser",
  vault: "Open secure form",
};
const labels = { allow: "Approve once", always: "Always allow", deny: "Reject" };
const plain = (text: string) => ({ type: "plain_text", text, emoji: false });

export function slackCardBlocks(body: string, card: Card) {
  const elements: Record<string, unknown>[] = [];
  if (card.kind === "approval") {
    for (const choice of card.choices ?? []) {
      if (choice !== "allow" && choice !== "always" && choice !== "deny") continue;
      const label = labels[choice];
      elements.push({
        type: "button",
        text: plain(label),
        action_id: "run_choice_" + choice,
        value: card.messageId,
        ...(choice === "deny"
          ? { style: "danger" }
          : {
              confirm: {
                title: plain(label),
                text: plain(
                  choice === "always"
                    ? "This allows future matching actions without further approval. Review the full scope in the app before continuing."
                    : "Review the action details in the app before approving.",
                ),
                confirm: plain(label),
                deny: plain("Cancel"),
              },
            }),
      });
    }
  }
  if (card.url)
    elements.push({
      type: "button",
      text: plain(links[card.kind]),
      url: card.url,
      action_id: "run_review",
    });
  const text = card.url ? body.replace(card.url.split("?")[0]!, "").trim().replace(/:$/, "") : body;
  return [
    { type: "section", text: plain(text.slice(0, 2900) || links[card.kind]) },
    ...(card.detail ? [{ type: "section", text: plain(card.detail.slice(0, 2900)) }] : []),
    ...(elements.length ? [{ type: "actions", elements }] : []),
  ];
}
