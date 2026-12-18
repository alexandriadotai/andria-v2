import type { BillingProvider } from "@alexandria/adapter-kit";
import { BillingNoMonthlyCreditsError } from "@alexandria/adapter-kit";
import type { Actor } from "@alexandria/contracts";
import { ClientError } from "@alexandria/core";
import type { PrismaClient } from "@alexandria/db";
import { billingAccountForOrganization } from "@alexandria/db";
import { withCheckoutLease } from "./checkout-lease.js";

type Dependencies = {
  prisma: PrismaClient;
  provider: BillingProvider;
  managedOrganization: (actor: Actor) => Promise<{ organizationId: string }>;
  sync: (customerId: string) => Promise<void>;
};

export async function changeMonthlyCreditAmount(
  { prisma, provider, managedOrganization, sync }: Dependencies,
  actor: Actor,
  { amountCents, expectedAmountCents }: { amountCents: number; expectedAmountCents?: number },
): Promise<void> {
  const setAmount = provider.setMonthlyCredits?.bind(provider);
  if (!setAmount) throw new ClientError("NOT_FOUND", "Monthly credits are unavailable.");
  const { organizationId } = await managedOrganization(actor);
  await withCheckoutLease(prisma, organizationId, async () => {
    const managed = await managedOrganization(actor);
    if (managed.organizationId !== organizationId)
      throw new ClientError("FORBIDDEN", "This Space changed organizations. Open billing again.");
    const account = await billingAccountForOrganization(prisma, organizationId);
    if (!account) throw new ClientError("NOT_FOUND", "No billing account.");

    if (expectedAmountCents !== undefined) {
      // A provider change may have reached billing before its webhook reaches the app.
      await sync(account.customerId);
      const latest = await billingAccountForOrganization(prisma, organizationId);
      if (latest?.creditAmountCents !== expectedAmountCents)
        throw new ClientError(
          "CONFLICT",
          "Your monthly credits changed. Check the current amount and try again.",
        );
    }

    try {
      await setAmount(account.customerId, amountCents);
    } catch (error) {
      if (!(error instanceof BillingNoMonthlyCreditsError)) throw error;
      await sync(account.customerId);
      throw new ClientError("CONFLICT", error.message, "CONFLICT", { cause: error });
    }
    await sync(account.customerId);
  });
}
