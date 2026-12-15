/**
 * Interactive `suwappu ai` session. One readline interface owns stdin for the
 * whole session — including approval prompts — so a prompt can never be
 * answered by buffered input meant for something else.
 */
import readline from "node:readline";
import { theme } from "../ui/colors.js";
import { readConfig } from "../utils/config.js";
import { CliError } from "../utils/output.js";
import { EXCLUDED_CAPABILITIES } from "./tools.js";
import {
  approvalQuestion,
  formatApprovalRequest,
  isApprovalAnswer,
  newApprovalCode,
  sanitizeForTerminal,
} from "./policy.js";
import { createHumanRenderer, formatUsage } from "./render.js";
import { Conversation, resolveModel, type ConversationOptions } from "./runtime.js";
import type { ApprovalHandler, TokenUsage } from "./types.js";

const HELP = `Commands:
  /help               this help
  /model [id]         show or switch the model for this session
  /provider <id>      switch provider (must already be logged in)
  /tools              list the tools the assistant can call, by tier
  /compact            summarize older history to free up context
  /session            show the session id and log path
  /usage              token usage so far in this session
  /exit               leave (Ctrl-D also works)
Ctrl-C interrupts the current reply; press it again at the prompt to exit.`;

export type ReplOptions = Omit<ConversationOptions, "approve">;

export async function runRepl(opts: ReplOptions): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const ask = (q: string, signal?: AbortSignal) =>
    new Promise<string | null>((resolve) => {
      if (signal?.aborted) return resolve(null);
      const onClose = () => resolve(null);
      rl.once("close", onClose);
      const done = (answer: string | null) => {
        rl.off("close", onClose);
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      // Aborting cancels the pending question so the next typed line cannot answer it.
      const onAbort = () => done(null);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal) rl.question(q, { signal }, (answer) => done(answer));
      else rl.question(q, (answer) => done(answer));
    });

  let active: AbortController | null = null;

  // Every simulate/execute call is approved individually by typing back a
  // one-time code (see policy.ts). No "always" option. Ctrl-C declines.
  const approve: ApprovalHandler = async (req) => {
    const code = newApprovalCode();
    process.stdout.write(formatApprovalRequest(req));
    const answer = await ask(approvalQuestion(code), active?.signal);
    if (answer === null) return { approved: false, reason: "interrupted before an answer" };
    if (isApprovalAnswer(answer, code)) return { approved: true };
    return { approved: false, reason: "declined by user" };
  };

  const convo = new Conversation({ ...opts, approve });
  const total: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  let sigintArmed = false;

  rl.on("SIGINT", () => {
    if (active) {
      active.abort();
      return;
    }
    if (sigintArmed) {
      rl.close();
      return;
    }
    sigintArmed = true;
    process.stdout.write(`\n${theme.muted("(press Ctrl-C again to exit)")}\n`);
    rl.prompt();
  });

  const m = convo.model;
  console.log(
    `${theme.label("suwappu ai")}  ${m.providerLabel} · ${sanitizeForTerminal(m.model)} · ${opts.mode === "read-only" ? "read-only" : "asks before simulate/execute"}`,
  );
  if (opts.resumeId) console.log(theme.muted(`Resumed session ${convo.log.id} (${convo.messageCount} messages).`));
  console.log(theme.muted("Type /help for commands. Swaps are only ever built unsigned — you sign in your own wallet.\n"));

  for (;;) {
    const input = await ask(theme.amount("› "));
    if (input === null) break;
    sigintArmed = false;
    const text = input.trim();
    if (!text) continue;

    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      try {
        if (cmd === "exit" || cmd === "quit") break;
        else if (cmd === "help") console.log(HELP);
        else if (cmd === "session") console.log(`${convo.log.id}\n${convo.log.path}\nResume with: suwappu ai --resume ${convo.log.id}`);
        else if (cmd === "usage") console.log(formatUsage(total));
        else if (cmd === "tools") {
          for (const tier of ["read", "simulate", "execute"] as const) {
            const names = convo.tools.filter((t) => t.tier === tier).map((t) => t.name);
            if (names.length) console.log(`${theme.label(tier)}: ${names.join(", ")}`);
          }
          console.log(theme.muted(`Not available to the assistant: ${EXCLUDED_CAPABILITIES.join(", ")}`));
        } else if (cmd === "model") {
          if (!arg) console.log(`${convo.model.providerLabel} · ${convo.model.model}`);
          else {
            convo.setModel(resolveModel(readConfig().ai, { provider: convo.model.providerId === "router" ? undefined : convo.model.providerId, model: arg }));
            console.log(`Model → ${convo.model.model}`);
          }
        } else if (cmd === "provider") {
          if (!arg) throw new CliError("invalid_input", "Usage: /provider <id>");
          convo.setModel(resolveModel(readConfig().ai, { provider: arg }));
          console.log(`Provider → ${convo.model.providerLabel} · ${convo.model.model}`);
        } else if (cmd === "compact") {
          const n = await convo.compact();
          console.log(n ? `Summarized ${n} older messages (the session log keeps the originals).` : "Nothing to compact yet.");
        } else console.log(`Unknown command /${cmd}. Try /help.`);
      } catch (err) {
        console.error(theme.loss(sanitizeForTerminal(err instanceof Error ? err.message : String(err))));
      }
      continue;
    }

    const renderer = createHumanRenderer();
    active = new AbortController();
    try {
      const result = await convo.send(text, renderer.onEvent, active.signal);
      total.inputTokens = (total.inputTokens ?? 0) + (result.usage.inputTokens ?? 0);
      total.outputTokens = (total.outputTokens ?? 0) + (result.usage.outputTokens ?? 0);
      total.cacheReadTokens = (total.cacheReadTokens ?? 0) + (result.usage.cacheReadTokens ?? 0);
    } catch (err) {
      renderer.finish();
      console.error(theme.loss(`Error: ${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}`));
    } finally {
      renderer.finish();
      active = null;
    }
    process.stdout.write("\n");
  }

  rl.close();
  console.log(theme.muted(`Session saved: ${convo.log.id}  (resume: suwappu ai --resume ${convo.log.id})`));
}
