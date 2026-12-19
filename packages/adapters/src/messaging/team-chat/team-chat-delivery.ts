import type { MessagingOutbound } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import type { OutboundRow } from "../messaging-outbound-queue.js";
import { splitOutboundBody } from "../messaging-platforms.js";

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

/** Build idempotent outbound parts and attachments for a team-chat reply or routine run. */
export function buildTeamChatOutboundRows(input: {
  baseKey: string;
  status: string;
  sourceMessageId: string | null;
  threadId: string;
  body: string;
  reply: TeamChatReply | undefined;
  filesAllowed: boolean;
  outbound: MessagingOutbound | undefined;
}): { parts: OutboundRow[]; files: OutboundRow[] } | null {
  const files: OutboundRow[] = [];
  if (input.status === "completed" && input.reply && input.filesAllowed) {
    for (const [artifactId, sourceMessageId] of input.reply.files) {
      files.push({
        idempotencyKey: `msg:${sourceMessageId}:file:${artifactId}`,
        kind: "team",
        threadId: input.threadId,
        body: "",
        sourceMessageId,
      });
    }
  }
  if (!input.body && !files.length) return null;
  const parts = (input.body ? splitOutboundBody(input.outbound, input.body) : []).map(
    (part, index): OutboundRow => ({
      idempotencyKey: index === 0 ? input.baseKey : `${input.baseKey}:${index + 1}`,
      kind: "team",
      threadId: input.threadId,
      body: part,
      sourceMessageId: input.reply?.id ?? input.sourceMessageId,
    }),
  );
  return { parts, files };
}

/**
 * The previous release relays a delegated reply with no outbound row and then marks the run, so
 * this release checks that marker and sets it in the transaction that records its own relay:
 * false when that release already posted the reply. The run's row lock keeps the column until
 * commit; its deferred drop first carries every marker into a row under the relay's key.
 */
export async function claimPreviousReleaseRelay(
  tx: Prisma.TransactionClient,
  runId: string,
): Promise<boolean> {
  const [run] = await tx.$queryRaw<Array<{ tracked: boolean; relayed: boolean }>>`
    SELECT to_jsonb(r) ? 'teamChatMirroredAt' AS tracked,
      (to_jsonb(r) ->> 'teamChatMirroredAt') IS NOT NULL AS relayed
    FROM runs AS r WHERE r.id = ${runId} FOR UPDATE`;
  if (!run?.tracked) return true;
  if (run.relayed) return false;
  await tx.$executeRaw`UPDATE runs SET "teamChatMirroredAt" = now() AT TIME ZONE 'UTC' WHERE id = ${runId}`;
  return true;
}
