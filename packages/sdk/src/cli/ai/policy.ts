/**
 * Approval policy for the agent. Fail closed everywhere: the only way a
 * non-read tool runs is a human typing back a one-time code shown for THAT call.
 * There is deliberately no "always allow" / "yes to all" path.
 */
import { randomInt } from "node:crypto";
import { createInterface } from "node:readline";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  PermissionMode,
  ToolDefinition,
} from "./types.js";

/** Tools offered to the model for a permission mode. */
export function toolsForMode(tools: ToolDefinition[], mode: PermissionMode): ToolDefinition[] {
  if (mode === "read-only") return tools.filter((t) => t.tier === "read");
  return tools.slice();
}

/** Simulate and execute tiers always need a human decision. */
export function needsApproval(tool: ToolDefinition): boolean {
  return tool.tier === "simulate" || tool.tier === "execute";
}

/** Handler for contexts with no human to ask (non-TTY, `-o json`). Always denies. */
export function denyAllApprovalHandler(reason: string): ApprovalHandler {
  return async (): Promise<ApprovalDecision> => ({ approved: false, reason });
}

/**
 * Strip everything a model could use to repaint, hide or spoof terminal output:
 * ANSI/VT escape sequences (CSI, OSC, DCS/APC/PM/SOS, 8-bit CSI), all other C0/C1
 * control characters (newline is kept, tab becomes a space), and bidi / zero-width
 * formatting characters.
 */
export function sanitizeForTerminal(s: string): string {
  return String(s)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "") // OSC
    .replace(/\u001b[PX^_][\s\S]*?(?:\u001b\\|$)/g, "") // DCS, SOS, PM, APC
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, "") // CSI
    .replace(/\u009b[0-?]*[ -/]*[@-~]?/g, "") // 8-bit CSI
    .replace(/\u001b[ -/]*[0-~]?/g, "") // other ESC sequences
    .replace(/\t/g, " ")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/[​-‏‪-‮⁠-⁩﻿]/g, "");
}

const MAX_ARGS_SHOWN = 2000;

function formatArgs(args: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    text = "[arguments could not be serialized]";
  }
  if (text.length > MAX_ARGS_SHOWN) {
    text = `${text.slice(0, MAX_ARGS_SHOWN)}\n…[${text.length - MAX_ARGS_SHOWN} more characters not shown]`;
  }
  return sanitizeForTerminal(text);
}

// No 0/O, 1/I/L: the code is read off a terminal and typed back.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * A fresh random code for ONE approval. The human must type it back, so an
 * approval cannot be given by:
 *  - input typed before the prompt appeared (type-ahead / pasted lines), or
 *  - a look-alike prompt the model printed in its own text — the model never
 *    sees the code, which is generated only when the real prompt is shown.
 */
export function newApprovalCode(): string {
  let code = "";
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** Everything the human needs to judge the call. Shared by every approval UI. */
export function formatApprovalRequest(req: ApprovalRequest): string {
  return [
    "",
    `━━ APPROVAL REQUIRED · ${req.tool.tier} · ${sanitizeForTerminal(req.call.name)} ━━`,
    `  ${sanitizeForTerminal(req.summary)}`,
    "  Arguments:",
    formatArgs(req.call.args)
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n"),
    "",
  ].join("\n");
}

export function approvalQuestion(code: string): string {
  return `Type ${code} to approve, anything else to decline: `;
}

/** Exact code only (case-insensitive, trimmed). "y" does not approve. */
export function isApprovalAnswer(answer: string | null | undefined, code: string): boolean {
  return typeof answer === "string" && code.length > 0 && answer.trim().toUpperCase() === code;
}

/**
 * Interactive prompt for one-shot runs. Only the per-call code approves; empty
 * input, EOF, a closed stream, or anything else denies.
 */
export function createTtyApprovalHandler(io?: {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
}): ApprovalHandler {
  const input = io?.input ?? process.stdin;
  const output = io?.output ?? process.stderr;

  return (req: ApprovalRequest): Promise<ApprovalDecision> => {
    return new Promise<ApprovalDecision>((resolve) => {
      let settled = false;
      const code = newApprovalCode();
      const rl = createInterface({ input, terminal: false });

      const finish = (decision: ApprovalDecision): void => {
        if (settled) return;
        settled = true;
        rl.close();
        resolve(decision);
      };

      rl.once("line", (line) => {
        if (isApprovalAnswer(line, code)) finish({ approved: true });
        else finish({ approved: false, reason: "declined by user" });
      });
      rl.once("close", () => finish({ approved: false, reason: "no answer (input closed)" }));
      rl.once("error", () => finish({ approved: false, reason: "input error" }));

      try {
        output.write(formatApprovalRequest(req) + approvalQuestion(code));
      } catch {
        finish({ approved: false, reason: "could not display approval prompt" });
      }
    });
  };
}
