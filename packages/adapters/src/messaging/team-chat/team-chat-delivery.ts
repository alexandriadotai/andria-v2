import type { MessageBlock } from "@alexandria/contracts";
import type { PrismaClient } from "@alexandria/db";
import { storedMessageBlocks } from "@alexandria/db";

export type TeamChatReply = NonNullable<Awaited<ReturnType<typeof loadTeamChatReply>>>;

/**
 * A run's final reply, led by the product cards the bot showed earlier in the run, with the run's
 * pages, each once with its newest card, wherever in the run it was shown.
 */
export async function loadTeamChatReply(prisma: Pick<PrismaClient, "message">, runId: string) {
  const rows = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const reply = rows.at(-1);
  if (!reply) return undefined;
  const products: MessageBlock[] = [];
  const files = new Map<string, string>();
  const pages = new Map<string, MessageBlock>();
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (block.kind === "file" || block.kind === "image") files.set(block.artifactId, row.id);
      if (block.kind === "products" && row !== reply) products.push(block);
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  return {
    id: reply.id,
    files,
    blocks: [...products, ...storedMessageBlocks(reply)],
    pages: [...pages.values()],
  };
}
