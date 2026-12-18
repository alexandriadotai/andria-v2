import { aiRecipient, voiceEndpoint } from "@alexandria/adapters";
import type { Actor } from "@alexandria/contracts";
import { AI_DISCLOSURE_VERSION } from "@alexandria/contracts";
import type { PrismaClient } from "@alexandria/db";

export async function hasCredentialVoiceConsent(
  prisma: Pick<PrismaClient, "aiDataConsent">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  credential: string,
  operation: "synthesize" | "transcribe" = "transcribe",
): Promise<boolean> {
  const recipient = aiRecipient({
    provider,
    use: "voice",
    baseUrl: voiceEndpoint(provider, credential, operation),
  });
  if (!recipient) return true;
  const allowed = await prisma.aiDataConsent.findFirst({
    where: {
      userId: actor.userId,
      spaceId: actor.spaceId,
      version: AI_DISCLOSURE_VERSION,
      recipientKey: recipient.key,
    },
    select: { recipientKey: true },
  });
  return Boolean(allowed);
}
