import { AsyncLocalStorage } from "node:async_hooks";
import type { Adapter, Root } from "chat";
import { paragraph, root, text } from "chat";

/**
 * Per-webhook drain of Chat SDK waitUntil work, plus the Chat dedupe keys of
 * messages the inbound sink failed on.
 */
export const webhookDrain = new AsyncLocalStorage<{
  pending: Promise<unknown>[];
  failedKeys: string[];
  markdownChars: number;
}>();

/**
 * Markdown parsing is superlinear on hostile text (unmatched emphasis, deep
 * quotes), so past this many characters in one webhook the text stays literal.
 */
const INBOUND_MARKDOWN_MAX_CHARS = 8_000;

/** Bound the adapter's inbound text-to-markdown parsing per webhook; sends are untouched. */
export function boundInboundMarkdown(adapter: Adapter): void {
  const converter = (adapter as unknown as { formatConverter: { toAst(value: string): Root } })
    .formatConverter;
  const toAst = converter.toAst.bind(converter);
  converter.toAst = (value) => {
    const drain = webhookDrain.getStore();
    if (!drain) return toAst(value);
    drain.markdownChars += value.length;
    if (drain.markdownChars <= INBOUND_MARKDOWN_MAX_CHARS) {
      try {
        return toAst(value);
      } catch {
        // Deep nesting overflows the parser's stack.
      }
    }
    return root([paragraph([text(value)])]);
  };
}
