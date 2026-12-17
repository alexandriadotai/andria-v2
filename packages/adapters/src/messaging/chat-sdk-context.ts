import type { Adapter, Chat } from "chat";
import type { MessagingPlatform } from "./chat-sdk-surface.js";
/** One mounted platform with its own Chat SDK instance. */
export interface MountedPlatform {
  platform: MessagingPlatform;
  /** The adapter's native thread-id prefix (see MessagingPlatform.adapterName). */
  adapterName: string;
  chat: Chat<Record<string, Adapter>>;
}

/** Adapter-native thread id ("telegram:42") → Alexandria thread id ("telegram-work:42"). */
export function toProviderThreadId(mounted: MountedPlatform, threadId: string): string {
  const { provider } = mounted.platform;
  if (mounted.adapterName === provider) return threadId;
  const prefix = `${mounted.adapterName}:`;
  return threadId.startsWith(prefix) ? `${provider}:${threadId.slice(prefix.length)}` : threadId;
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
