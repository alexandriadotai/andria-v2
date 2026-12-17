import { ReplyPresentationSchema } from "@alexandria/contracts";
import type { PrismaClient } from "@alexandria/db";
import { storedMessageBlocks } from "@alexandria/db";
import type { LaneRow } from "./outbound-lane.js";
export async function replyPresentation(prisma: PrismaClient, row: LaneRow, provider: string) {
  // Only the first part owns the visual, including on a durable retry.
  if (
    provider !== "slack" ||
    !row.sourceMessageId ||
    !(
      row.idempotencyKey === `msg:${row.sourceMessageId}` ||
      /^(?:external-message|team-chat-run):[^:]+$/.test(row.idempotencyKey)
    )
  )
    return {};
  const message = await prisma.message.findUnique({
    where: { id: row.sourceMessageId, role: "bot" },
    select: { id: true, blocks: true },
  });
  const presentation =
    message && storedMessageBlocks(message).find((b) => b.kind === "text")?.presentation;
  const result = ReplyPresentationSchema.safeParse(presentation);
  return result.success ? { presentation: result.data } : {};
}
