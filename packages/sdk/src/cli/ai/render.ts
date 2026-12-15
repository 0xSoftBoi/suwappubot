/**
 * Turns AgentEvents into terminal output. Two renderers:
 *  - human:  streamed text plus one dim line per tool call.
 *  - ndjson: one JSON object per line on stdout, for `-o json` consumers.
 */
import { theme } from "../ui/colors.js";
import { sanitizeForTerminal } from "./policy.js";
import type { AgentEvent, TokenUsage } from "./types.js";

function compactArgs(args: Record<string, unknown>): string {
  const text = sanitizeForTerminal(JSON.stringify(args));
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export interface Renderer {
  onEvent(ev: AgentEvent): void;
  /** Call after the turn so the next prompt starts on a fresh line. */
  finish(): void;
}

export function createHumanRenderer(out: NodeJS.WritableStream = process.stdout): Renderer {
  let midLine = false;
  const line = (s: string) => {
    if (midLine) out.write("\n");
    out.write(`${s}\n`);
    midLine = false;
  };
  return {
    onEvent(ev) {
      switch (ev.type) {
        case "text_delta":
          // Model text is untrusted too: keep newlines/tabs, drop escape sequences.
          out.write(sanitizeForTerminal(ev.text));
          midLine = !ev.text.endsWith("\n");
          break;
        case "tool_start":
          line(theme.muted(`  → ${ev.call.name} ${compactArgs(ev.call.args)}${ev.tier === "read" ? "" : `  [${ev.tier}]`}`));
          break;
        case "tool_end":
          line(
            ev.ok
              ? theme.muted(`    ✓ ${ev.ms}ms`)
              : theme.loss(`    ✗ ${sanitizeForTerminal(ev.preview).slice(0, 200)}`),
          );
          break;
        case "tool_denied":
          line(theme.loss(`  ✗ ${sanitizeForTerminal(ev.call.name)} ${compactArgs(ev.call.args)} — not run: ${sanitizeForTerminal(ev.reason)}`));
          break;
        case "turn_end":
          if (ev.reason === "max_steps") {
            line(theme.muted(`  (stopped after ${ev.steps} steps — say "continue" to keep going)`));
          } else if (ev.reason === "aborted") {
            line(theme.muted("  (interrupted)"));
          }
          break;
        default:
          break;
      }
    },
    finish() {
      if (midLine) out.write("\n");
      midLine = false;
    },
  };
}

export function createNdjsonRenderer(out: NodeJS.WritableStream = process.stdout): Renderer {
  return {
    onEvent(ev) {
      out.write(`${JSON.stringify(ev)}\n`);
    },
    finish() {},
  };
}

export function formatUsage(u: TokenUsage): string {
  const parts: string[] = [];
  if (u.inputTokens != null) parts.push(`${u.inputTokens} in`);
  if (u.outputTokens != null) parts.push(`${u.outputTokens} out`);
  if (u.cacheReadTokens) parts.push(`${u.cacheReadTokens} cached`);
  return parts.length ? parts.join(" / ") : "n/a";
}
