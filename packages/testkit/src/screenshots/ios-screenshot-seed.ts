import type { createDb } from "@alexandria/db";
import { sessionCookieHeader } from "../index.js";

export type CompleteCheckout = (customerId: string) => void;
/** Subscribes through the API and the billing provider, so every billing screen reads it back. */
export async function ensurePlan(input: {
  apiUrl: string;
  headers: Record<string, string>;
  prisma: ReturnType<typeof createDb>["prisma"];
  complete: CompleteCheckout;
  userId: string;
  trial: boolean;
}) {
  const status = await rpc<{ access: boolean }>(input.apiUrl, input.headers, "billing/status");
  if (status.access) return;
  await rpc(input.apiUrl, input.headers, "billing/checkout", { client: "mobile" });
  const member = await input.prisma.member.findFirstOrThrow({
    where: { userId: input.userId },
    select: { organizationId: true },
  });
  const account = await input.prisma.billingAccount.findUniqueOrThrow({
    where: { organizationId: member.organizationId },
    select: { customerId: true },
  });
  input.complete(account.customerId);
  await rpc(input.apiUrl, input.headers, "billing/refresh");
  if (!input.trial) await rpc(input.apiUrl, input.headers, "billing/endTrial");
}

export async function ensureUser(apiUrl: string, email: string, password: string, name: string) {
  const signup = await postAuth(apiUrl, "sign-up", { email, password, name });
  const session = signup.ok ? signup : await postAuth(apiUrl, "sign-in", { email, password });
  if (!session.ok || !session.token) {
    throw new Error(
      `Could not sign in fixture user (${session.status})${session.message ? `: ${session.message}` : ""}`,
    );
  }
  return {
    headers: {
      authorization: `Bearer ${session.token}`,
      cookie: session.cookie,
      origin: "alexandria://",
    },
  };
}

async function postAuth(
  apiUrl: string,
  action: "sign-in" | "sign-up",
  body: { email: string; password: string; name?: string },
) {
  const response = await fetch(`${apiUrl}/api/auth/${action}/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "alexandria://" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const message =
    parsed &&
    typeof parsed === "object" &&
    "message" in parsed &&
    typeof parsed.message === "string"
      ? parsed.message
      : undefined;
  return {
    ok: response.ok,
    status: response.status,
    message,
    // The signed bearer; the server refuses the raw session token.
    token: response.headers.get("set-auth-token") ?? "",
    cookie: sessionCookieHeader(response),
  };
}

export async function rpc<T>(
  apiUrl: string,
  headers: Record<string, string>,
  procedure: string,
  body: unknown = {},
): Promise<T> {
  const response = await fetch(`${apiUrl}/rpc/${procedure}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ json: body }),
  });
  const text = await response.text();
  const parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
  if (!response.ok || parsed.error) {
    const message = parsed.error?.message ?? text.slice(0, 180);
    throw new Error(`${procedure} failed (${response.status}): ${message}`);
  }
  return parsed.json as T;
}
