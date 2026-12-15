import type { Command } from "commander";
import {
  checkBinaryOnPath,
  DEFAULT_ROUTER_BASE_URL,
  DEFAULT_ROUTER_MODEL,
  runChatgptBackend,
  runClaudeBackend,
} from "../ai/backends.js";
import { CHATGPT_PROVIDER_ID, chatGptStatus } from "../ai/chatgpt/oauth.js";
import {
  appendJournalEntry,
  computeJournalDigest,
  journalPath,
  lessonsPath,
  readJournalEntries,
  readLessonsFile,
  writeLessonsTemplate,
} from "../ai/harness.js";
import { maskApiKey } from "../ai/mask.js";
import { createTtyApprovalHandler, denyAllApprovalHandler } from "../ai/policy.js";
import { PROVIDERS } from "../ai/providers/catalog.js";
import { createHumanRenderer, createNdjsonRenderer, formatUsage } from "../ai/render.js";
import { runRepl } from "../ai/repl.js";
import { Conversation, normalizeProviderId, resolveModel } from "../ai/runtime.js";
import { listSessions } from "../ai/session.js";
import { buildSystemPromptFromDisk } from "../ai/systemPrompt.js";
import { EXCLUDED_CAPABILITIES } from "../ai/tools.js";
import type { PermissionMode } from "../ai/types.js";
import { theme } from "../ui/colors.js";
import { getClient } from "../utils/client.js";
import type { AiBackend, AiConfig } from "../utils/config.js";
import { readConfig, resolveApiKey, writeConfig } from "../utils/config.js";
import { getCredential, resolveProviderApiKey } from "../utils/credentials.js";
import { CliError, runCommand, type OutputFormat } from "../utils/output.js";
import { promptSecret } from "../utils/prompt.js";

const SETUP_BACKENDS: AiBackend[] = ["router", "claude", "chatgpt"];
const INSTALL_HINTS: Record<"claude" | "codex", string> = {
  claude: "Install: npm install -g @anthropic-ai/claude-code (or see claude.com/code).",
  codex: "Install: npm install -g @openai/codex (or see the Codex CLI docs).",
};

interface AskOptions {
  provider?: string;
  model?: string;
  resume?: string;
  continue?: boolean;
  readOnly?: boolean;
  maxSteps?: string;
  tools?: boolean;
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

export function registerAi(program: Command) {
  const ai = program
    .command("ai")
    .description("AI assistant with live Suwappu tools. No prompt starts an interactive session.")
    .argument("[prompt...]", "Prompt to send (no quoting needed for multiple words)")
    .option("--provider <id>", "Use this connected provider for this run (see `suwappu ai providers`)")
    .option("--model <id>", "Use this model for this run")
    .option("--resume <session-id>", "Continue a saved session (see `suwappu ai sessions`)")
    .option("-c, --continue", "Continue the most recent session")
    .option("--read-only", "Only offer read-only tools: no simulations, no transaction building")
    .option("--max-steps <n>", "Max model/tool steps per turn (default 12)")
    .option("--no-tools", "Plain chat: do not give the model any Suwappu tools")
    .action(async (promptParts: string[], opts: AskOptions, cmd) => {
      await runCommand(cmd, async (output) => {
        const config = readConfig();
        const globals = cmd.optsWithGlobals() as { apiKey?: string; baseUrl?: string };
        let prompt = (promptParts ?? []).join(" ").trim();

        // Delegated backends: the user's own Claude Code / Codex CLI runs the prompt.
        if ((config.ai?.backend === "claude" || config.ai?.backend === "chatgpt") && !opts.provider) {
          if (!prompt) throw new CliError("invalid_input", "Usage: suwappu ai <prompt...>");
          await runDelegated(config.ai, prompt);
          return;
        }

        const resolved = resolveModel(config.ai, { provider: opts.provider, model: opts.model });
        let maxSteps: number | undefined;
        if (opts.maxSteps !== undefined) {
          maxSteps = Number(opts.maxSteps);
          if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) {
            throw new CliError("invalid_input", "--max-steps must be an integer from 1 to 50");
          }
        }
        let resumeId = opts.resume;
        if (!resumeId && opts.continue) {
          resumeId = listSessions(1)[0]?.id;
          if (!resumeId) throw new CliError("not_found", "No saved session to continue.");
        }
        const mode: PermissionMode = opts.readOnly ? "read-only" : "ask";
        const client = getClient(globals);
        if (opts.tools !== false && !resolveApiKey(globals.apiKey) && output !== "json") {
          console.error(theme.muted("No Suwappu API key set — tools that need one will fail. Run `suwappu auth` or `suwappu register --save`."));
        }
        const base = { resolved, client, mode, tools: opts.tools, maxSteps, resumeId };

        if (!prompt && isInteractive() && output !== "json") {
          await runRepl(base);
          return;
        }
        if (!prompt && !process.stdin.isTTY) prompt = await readStdin();
        if (!prompt) {
          throw new CliError("invalid_input", "No prompt. Usage: suwappu ai <prompt...>  (or run `suwappu ai` in a terminal for an interactive session)");
        }
        await runOneShot(base, prompt, output);
      });
    });

  ai.command("status")
    .description("Show the active AI backend, model, and where its credential comes from (never the credential)")
    .action(async (_opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const cfg = readConfig().ai;
        const info: Record<string, unknown> = { configured: Boolean(cfg), backend: cfg?.backend ?? null };
        if (cfg?.backend === "claude" || cfg?.backend === "chatgpt") {
          info.delegate = cfg.backend === "claude" ? "claude" : "codex";
          info.note = "Prompts are handed to your installed CLI, which uses its own login. Suwappu holds no credential for it.";
        } else if (cfg) {
          try {
            const r = resolveModel(cfg);
            info.provider = r.providerId;
            info.model = r.model;
            info.credential_source = r.credentialSource;
            info.ready = true;
          } catch (err) {
            info.provider = cfg.provider ?? cfg.backend;
            info.ready = false;
            info.problem = err instanceof Error ? err.message : String(err);
          }
          if (info.provider === CHATGPT_PROVIDER_ID) {
            const s = chatGptStatus();
            info.using_chatgpt_plan = s.signedIn && s.planUsageGranted;
            info.account = s.email ?? null;
          }
        }
        if (output === "json") {
          console.log(JSON.stringify({ success: true, ...info }));
          return;
        }
        if (!cfg) {
          console.log("No AI provider connected. Run `suwappu login`.");
          return;
        }
        for (const [k, v] of Object.entries(info)) console.log(`${theme.label(k.replace(/_/g, " "))}: ${String(v)}`);
      });
    });

  ai.command("providers")
    .description("List AI providers and which ones are connected")
    .action(async (_opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const cfg = readConfig().ai;
        const active = cfg?.backend === "provider" ? normalizeProviderId(cfg.provider) : cfg?.backend;
        const cg = chatGptStatus();
        const rows = [
          {
            id: CHATGPT_PROVIDER_ID,
            label: "ChatGPT (use your ChatGPT plan)",
            auth: "Sign in with ChatGPT",
            connected: cg.signedIn,
            source: cg.signedIn ? "file" : null,
            default_model: null as string | null,
          },
          ...PROVIDERS.map((p) => {
            const key = resolveProviderApiKey(p);
            return {
              id: p.id,
              label: p.label,
              auth: `API key (${p.envVar})`,
              connected: Boolean(key) || (p.id === "custom" && getCredential(p.id) !== undefined),
              source: key?.source ?? null,
              default_model: p.defaultModel ?? null,
            };
          }),
        ].map((r) => ({ ...r, active: r.id === active }));
        if (output === "json") {
          console.log(JSON.stringify({ success: true, providers: rows }));
          return;
        }
        for (const r of rows) {
          const mark = r.active ? theme.gain("●") : r.connected ? "○" : theme.muted("·");
          const state = r.connected ? `connected (${r.source})` : "not connected";
          console.log(`${mark} ${r.id.padEnd(11)} ${r.label.padEnd(36)} ${theme.muted(state)}`);
        }
        console.log(theme.muted("\nConnect one with `suwappu login <provider>`. `claude` is an alias for anthropic."));
      });
    });

  ai.command("sessions")
    .description("List saved sessions (resume one with `suwappu ai --resume <id>`)")
    .action(async (_opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const sessions = listSessions(20);
        if (output === "json") {
          console.log(JSON.stringify({ success: true, sessions }));
          return;
        }
        if (sessions.length === 0) {
          console.log("No saved sessions yet.");
          return;
        }
        for (const s of sessions) {
          console.log(`${s.id}  ${theme.muted(`${s.provider}/${s.model}`)}  ${(s.firstUserMessage ?? "").slice(0, 60)}`);
        }
      });
    });

  ai.command("setup")
    .description("Legacy setup. Prefer `suwappu login`. Also selects the local Claude Code / Codex CLI as the backend.")
    .requiredOption("--backend <backend>", "router | claude | chatgpt")
    .option("--api-key <key>", "API key for the router backend")
    .option("--base-url <url>", "OpenAI-compatible base URL (router backend)", DEFAULT_ROUTER_BASE_URL)
    .option("--model <model>", "Model id (router backend)", DEFAULT_ROUTER_MODEL)
    .action(async (opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const backend = opts.backend as string;
        if (!SETUP_BACKENDS.includes(backend as AiBackend)) {
          throw new CliError("invalid_input", `--backend must be one of: ${SETUP_BACKENDS.join(", ")}`);
        }

        // `--api-key` / `--base-url` also exist as global root options (for the
        // Suwappu API key, a different concept). Commander shadows same-named
        // ancestor options out of the local `opts`, so read the merged,
        // local-wins view instead — see cmd.optsWithGlobals().
        const merged = cmd.optsWithGlobals() as { apiKey?: string; baseUrl?: string };

        if (backend === "router") {
          let apiKey: string | undefined = merged.apiKey;
          if (!apiKey) apiKey = await promptSecret("Router API key: ");
          if (!apiKey) throw new CliError("invalid_input", "API key cannot be empty");

          const aiConfig: AiConfig = {
            backend: "router",
            apiKey,
            baseUrl: merged.baseUrl,
            model: opts.model,
          };
          writeConfig({ ...readConfig(), ai: aiConfig });

          if (output === "json") {
            console.log(
              JSON.stringify({
                success: true,
                backend: "router",
                api_key: maskApiKey(apiKey),
                base_url: aiConfig.baseUrl,
                model: aiConfig.model,
              }),
            );
          } else {
            console.log(`Saved router config (API key never echoed): ${maskApiKey(apiKey)}`);
            console.log(`Base URL: ${aiConfig.baseUrl}`);
            console.log(`Model: ${aiConfig.model}`);
          }
          return;
        }

        const bin = backend === "claude" ? "claude" : "codex";
        if (!checkBinaryOnPath(bin)) {
          throw new CliError(
            "missing_binary",
            `\`${bin}\` was not found on PATH. ${INSTALL_HINTS[bin]}`,
          );
        }
        writeConfig({ ...readConfig(), ai: { backend: backend as AiBackend } });

        // Wording matters: Suwappu does not sign anyone in to Claude or ChatGPT
        // here. It runs the user's own unmodified CLI, which authenticates itself.
        const product = backend === "claude" ? "Claude Code" : "Codex";
        const explanation =
          `prompts are handed to your installed ${product} CLI, which uses whatever login you have set up in it. ` +
          "Suwappu never reads or stores its credentials. This backend is one-shot and has no Suwappu tools or approvals.";

        if (output === "json") {
          console.log(JSON.stringify({ success: true, backend }));
        } else {
          console.log(`Backend set to "${backend}" — ${explanation}`);
        }
      });
    });

  ai.command("journal")
    .description("Show a digest of the local run journal (~/.suwappu/harness/journal.jsonl)")
    .action(async (_opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const entries = readJournalEntries();
        const digest = computeJournalDigest(entries);

        if (output === "json") {
          console.log(JSON.stringify({ success: true, path: journalPath(), ...digest }));
          return;
        }

        if (digest.total === 0) {
          console.log(`No journal entries yet at ${journalPath()}. Run \`suwappu ai <prompt>\` first.`);
          return;
        }

        console.log(`Journal: ${journalPath()}`);
        console.log(`Total runs: ${digest.total}`);
        console.log(
          `Failure rate: ${(digest.failureRate * 100).toFixed(1)}% (${digest.failures}/${digest.total})`,
        );
        console.log("By backend:");
        for (const [backend, count] of Object.entries(digest.byBackend)) {
          console.log(`  ${backend}: ${count}`);
        }
        console.log("Last 5 runs:");
        for (const entry of digest.last5) {
          const label = entry.model ? `${entry.backend}/${entry.model}` : entry.backend;
          console.log(
            `  [${entry.ts}] ${label} ${entry.ok ? "ok" : "FAIL"} ${entry.ms}ms — ${entry.prompt}`,
          );
        }
      });
    });

  ai.command("lessons")
    .description("Show the local lessons file (~/.suwappu/harness/lessons.md)")
    .option("--init", "Create a seeded template if the file doesn't exist")
    .action(async (opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const existing = readLessonsFile();
        if (existing) {
          if (output === "json") {
            console.log(JSON.stringify({ success: true, path: lessonsPath(), content: existing }));
          } else {
            console.log(existing);
          }
          return;
        }

        if (opts.init) {
          writeLessonsTemplate();
          const content = readLessonsFile() ?? "";
          if (output === "json") {
            console.log(
              JSON.stringify({ success: true, path: lessonsPath(), created: true, content }),
            );
          } else {
            console.log(`Created ${lessonsPath()} with a seeded template.\n`);
            console.log(content);
          }
          return;
        }

        const help = [
          `No lessons file found at ${lessonsPath()}.`,
          "Format: a `### title` heading followed by up to 3 lines, capped at 25 lessons.",
          "Run `suwappu ai lessons --init` to create a seeded template.",
        ];
        if (output === "json") {
          console.log(
            JSON.stringify({ success: true, path: lessonsPath(), exists: false, help }),
          );
        } else {
          console.log(help.join("\n"));
        }
      });
    });
}

type Base = Omit<ConstructorParameters<typeof Conversation>[0], "approve">;

/** One prompt, one turn, then exit. */
async function runOneShot(base: Base, prompt: string, output: OutputFormat): Promise<void> {
  const json = output === "json";
  // Approval needs a human on a real terminal. Anything else is denied, never auto-approved.
  const approve =
    !json && isInteractive()
      ? createTtyApprovalHandler()
      : denyAllApprovalHandler(
          "no interactive terminal to ask for approval; run `suwappu ai` in a terminal to approve simulate/execute actions",
        );
  const renderer = json ? createNdjsonRenderer() : createHumanRenderer();
  const startedAt = Date.now();
  let ok = false;
  const convo = new Conversation({ ...base, approve });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  try {
    const result = await convo.send(prompt, renderer.onEvent, controller.signal);
    renderer.finish();
    ok = result.reason !== "aborted";
    if (json) {
      console.log(
        JSON.stringify({ type: "result", success: ok, session_id: convo.log.id, steps: result.steps, reason: result.reason, usage: result.usage }),
      );
    } else if (process.stderr.isTTY) {
      console.error(theme.muted(`[${convo.model.providerId}/${convo.model.model} · ${formatUsage(result.usage)} · session ${convo.log.id}]`));
    }
  } finally {
    renderer.finish();
    process.off("SIGINT", onSigint);
    appendJournalEntry({
      ts: new Date().toISOString(),
      backend: convo.model.providerId,
      model: convo.model.model,
      ok,
      ms: Date.now() - startedAt,
      prompt: prompt.slice(0, 120),
    });
  }
}

/** Hand the prompt to the user's own Claude Code / Codex CLI (stdio inherited). */
async function runDelegated(aiConfig: AiConfig, prompt: string): Promise<void> {
  const systemPrompt = buildSystemPromptFromDisk();
  const startedAt = Date.now();
  let ok = false;
  try {
    if (aiConfig.backend === "claude") await runClaudeBackend(systemPrompt, prompt);
    else await runChatgptBackend(systemPrompt, prompt);
    ok = true;
  } finally {
    appendJournalEntry({
      ts: new Date().toISOString(),
      backend: aiConfig.backend,
      ok,
      ms: Date.now() - startedAt,
      prompt: prompt.slice(0, 120),
    });
  }
}

export { EXCLUDED_CAPABILITIES };
