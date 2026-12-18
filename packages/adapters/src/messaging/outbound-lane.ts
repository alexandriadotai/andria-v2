import type { Prisma } from "@alexandria/db";
/** One conversation's queue: a person's direct messages, or one provider thread. */
export type OutboundLane = { identityId: string } | { identityId: null; threadId: string };

/**
 * Every writer and sender of one conversation serializes here: on the person's messaging
 * identity or the group's channel row, which the previous release locks too, and on an advisory
 * lock for threads with no such row (team chat). Always in that order.
 */
export async function lockLane(tx: Prisma.TransactionClient, lane: OutboundLane): Promise<void> {
  if (lane.identityId === null)
    await tx.$queryRaw`SELECT id FROM messaging_channels WHERE "threadId" = ${lane.threadId} FOR UPDATE`;
  else
    await tx.$queryRaw`SELECT id FROM messaging_identities WHERE id = ${lane.identityId} FOR UPDATE`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`messaging_outbound:${laneKey(lane)}`}, 0))`;
}

export function laneKey(lane: OutboundLane): string {
  return lane.identityId === null ? `thread:${lane.threadId}` : `dm:${lane.identityId}`;
}

export function laneWhere(lane: OutboundLane): Prisma.MessagingOutboundWhereInput {
  return lane.identityId === null
    ? { identityId: null, threadId: lane.threadId }
    : { identityId: lane.identityId };
}

export function laneOf(row: {
  identityId: string | null;
  threadId: string | null;
}): OutboundLane | null {
  if (row.identityId) return { identityId: row.identityId };
  if (row.threadId) return { identityId: null, threadId: row.threadId };
  return null;
}

/** `connect:{requesterBotId}:{targetBotId}`: agent-connection approval DMs. */
export function connectInvitePair(
  idempotencyKey: string,
): { requesterBotId: string; targetBotId: string } | null {
  const match = /^connect:([^:]+):([^:]+)$/.exec(idempotencyKey);
  if (!match) return null;
  return { requesterBotId: match[1]!, targetBotId: match[2]! };
}

/** Outbox keys for unsolicited DMs that reply-only platforms keep inside Alexandria. */
export function isUnsolicitedDirectKey(idempotencyKey: string): boolean {
  return (
    idempotencyKey.startsWith("connect:") ||
    idempotencyKey.startsWith("command:connected:") ||
    idempotencyKey.startsWith("invite:")
  );
}

/** The artifact a reply's file row sends, from its `msg:<message>:file:<artifact>` key. */
export function fileArtifactId(idempotencyKey: string): string | null {
  return /^msg:[^:]+:file:([^:]+)$/.exec(idempotencyKey)?.[1] ?? null;
}

export type LaneRow = {
  id: string;
  idempotencyKey: string;
  kind: string;
  identityId: string | null;
  threadId: string | null;
  body: string;
  status: string;
  providerHandle: string | null;
  sourceMessageId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export const LANE_ROW = {
  id: true,
  idempotencyKey: true,
  kind: true,
  identityId: true,
  threadId: true,
  body: true,
  status: true,
  providerHandle: true,
  sourceMessageId: true,
  createdAt: true,
  updatedAt: true,
} as const;
