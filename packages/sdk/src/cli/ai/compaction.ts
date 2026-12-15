/**
 * Context-window management helpers. Pure functions; no I/O.
 */
import type { Message } from "./types.js";

/** Keep the head and tail of an oversized tool result, marking what was dropped. */
export function pruneToolResult(text: string, maxChars = 8192, head = 4096, tail = 1024): string {
  if (text.length <= maxChars) return text;
  const h = Math.max(0, Math.min(head, text.length));
  const t = Math.max(0, Math.min(tail, text.length - h));
  const omitted = text.length - h - t;
  return `${text.slice(0, h)}\n…[${omitted} chars omitted]…\n${t > 0 ? text.slice(text.length - t) : ""}`;
}

/** Rough token estimate: chars / 4 over system prompt + all message content and tool-call args. */
export function estimateTokens(messages: Message[], system: string): number {
  let chars = system.length;
  for (const m of messages) {
    chars += m.content.length;
    if (m.role === "assistant" && m.toolCalls) {
      for (const c of m.toolCalls) {
        chars += c.name.length;
        try {
          chars += JSON.stringify(c.args).length;
        } catch {
          // unserializable args: ignore for the estimate
        }
      }
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Index to cut at: messages[0..idx) are summarized, messages[idx..] are kept.
 * The kept suffix always starts at a `user` or `assistant` message (user preferred),
 * so it never begins with a tool result and never splits an assistant toolCalls
 * message from its results.
 * Returns 0 when no safe cut exists.
 */
export function selectCompactionSplit(messages: Message[], keepRecentFraction = 0.16): number {
  const n = messages.length;
  if (n < 2) return 0;
  const fraction = Math.min(1, Math.max(0, keepRecentFraction));
  const target = Math.max(1, Math.floor(n * (1 - fraction)));
  // Prefer the latest safe boundary at or before the target (keeps at least the recent fraction).
  const start = Math.min(target, n - 1);
  // Prefer a user-message boundary (keeps role alternation clean after the summary).
  for (let i = start; i >= 1; i--) {
    if (messages[i]!.role === "user") return i;
  }
  // Long single-turn tool loops: an assistant message is also a safe boundary, because every
  // earlier toolCalls message has all of its results before it (results directly follow their call).
  for (let i = start; i >= 1; i--) {
    if (messages[i]!.role === "assistant") return i;
  }
  return 0;
}
