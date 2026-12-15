/**
 * `suwappu login` / `suwappu logout` — connect an LLM provider for `suwappu ai`.
 *
 * Two kinds of sign-in, deliberately different because the providers' rules are:
 *
 *  - ChatGPT: OpenAI's official "Sign in with ChatGPT" plan-usage flow for
 *    open-source apps (see ai/chatgpt/oauth.ts). Uses the user's ChatGPT plan.
 *
 *  - Claude: a Claude Console API key. Anthropic does not permit third-party
 *    apps to offer Claude.ai (Free/Pro/Max) login or to route requests through
 *    subscription credentials, so there is no subscription sign-in here and
 *    there must not be one without Anthropic's written approval.
 *    https://code.claude.com/docs/en/legal-and-compliance
 *
 *  - Grok: xAI API key only. xAI's subscription sign-in is not published for
 *    new apps; existing tools reuse the Grok CLI's own client identity, which
 *    we will not do.
 *  - MiniMax / Kimi / Z.ai coding plans: the vendor's plan API key, under the
 *    vendor's plan rules (shown at login). We always send our real User-Agent.
 *  - Everything else (OpenAI API, DeepSeek, OpenRouter, Groq, custom): API key.
 */
import readline from "node:readline";
import type { Command } from "commander";
import {
  CHATGPT_PROVIDER_ID,
  CHATGPT_USAGE_URL,
  getChatGptAccessToken,
  loginWithChatGpt,
  logoutChatGpt,
} from "../ai/chatgpt/oauth.js";
import { maskApiKey } from "../ai/mask.js";
import { sanitizeForTerminal } from "../ai/policy.js";
import { getProvider, listModels, PROVIDERS, type ProviderInfo } from "../ai/providers/catalog.js";
import { listChatGptModels } from "../ai/providers/openaiResponses.js";
import { normalizeProviderId } from "../ai/runtime.js";
import { theme } from "../ui/colors.js";
import { readConfig, writeConfig } from "../utils/config.js";
import { credentialsPath, deleteCredential, getCredential, setCredential } from "../utils/credentials.js";
import { CliError, runCommand, type OutputFormat } from "../utils/output.js";
import { promptSecret } from "../utils/prompt.js";

const CLAUDE_NOTICE = `Claude sign-in uses a Claude Console API key, billed to your Console account.
Anthropic does not allow third-party apps to sign users in with a Claude.ai
(Pro/Max) subscription, so Suwappu does not offer that.`;

const CHATGPT_WELCOME = `You're using your ChatGPT plan.
Eligible AI requests in Suwappu CLI now use your ChatGPT plan, separately from
any Suwappu API credits. Manage usage in ChatGPT settings: ${CHATGPT_USAGE_URL}`;

interface LoginOptions {
  model?: string;
  endpoint?: string;
  keyStdin?: boolean;
  newAccount?: boolean;
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** Numbered menu. Returns the chosen value, or undefined if the user just pressed Enter. */
async function choose(title: string, items: Array<{ value: string; label: string }>): Promise<string | undefined> {
  console.log(title);
  // Labels can come from a provider's model list: strip terminal control sequences.
  items.forEach((item, i) => console.log(`  ${String(i + 1).padStart(2)}. ${sanitizeForTerminal(item.label)}`));
  const answer = await ask("Choose a number (or type a value): ");
  if (!answer) return undefined;
  const n = Number(answer);
  if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1].value;
  return answer;
}

const MENU: Array<{ value: string; label: string }> = [
  { value: CHATGPT_PROVIDER_ID, label: "Continue with ChatGPT  — use your ChatGPT plan" },
  { value: "anthropic", label: "Claude                 — Claude Console API key" },
  ...PROVIDERS.filter((p) => p.id !== "anthropic").map((p) => ({
    value: p.id,
    label: `${p.id.padEnd(22)} — ${p.label}`,
  })),
];

async function pickModel(candidates: string[], explicit: string | undefined, fallback: string | undefined): Promise<string> {
  if (explicit) return explicit;
  if (fallback && (candidates.length === 0 || candidates.includes(fallback))) return fallback;
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && isInteractive()) {
    const shown = candidates.slice(0, 30);
    const chosen = await choose(
      `Available models${candidates.length > shown.length ? ` (first ${shown.length} of ${candidates.length})` : ""}:`,
      shown.map((m) => ({ value: m, label: m })),
    );
    if (chosen) return chosen;
  }
  throw new CliError("invalid_input", "No model selected. Re-run with --model <id>.");
}

async function loginChatGpt(opts: LoginOptions, output: OutputFormat): Promise<void> {
  if (output !== "json") {
    console.log(theme.label("Continue with ChatGPT"));
    console.log("A browser window will open for you to sign in and approve ChatGPT plan use for Suwappu CLI.");
  }
  const result = await loginWithChatGpt({
    newAccount: opts.newAccount,
    onAuthorizeUrl: (url, attempt) => {
      // stderr so `-o json` stdout stays machine-readable.
      if (attempt > 1) {
        console.error("\nOpenAI registered this app but asked for one more confirmation. Continue in the browser once more.");
      }
      console.error(`\nIf the browser does not open, visit this link on this machine:\n${url}\n`);
    },
  });

  const token = await getChatGptAccessToken();
  const models = await listChatGptModels(token);
  const previous = readConfig().ai;
  const previousModel = previous?.backend === "provider" && previous.provider === CHATGPT_PROVIDER_ID ? previous.model : undefined;
  let model = opts.model;
  if (!model) {
    if (previousModel && models.some((m) => m.slug === previousModel)) model = previousModel;
    else if (models.length > 1 && isInteractive() && output !== "json") {
      model = await choose(
        "Models available on your ChatGPT account:",
        models.map((m) => ({ value: m.slug, label: `${m.displayName}  (${m.slug})` })),
      );
    }
    model ??= models[0]?.slug; // server order; first is the account's lead model
  }
  if (!model) throw new CliError("chatgpt_no_models", "Signed in, but no models are available to this ChatGPT account.");

  writeConfig({ ...readConfig(), ai: { backend: "provider", provider: CHATGPT_PROVIDER_ID, model } });

  if (output === "json") {
    console.log(JSON.stringify({ success: true, provider: CHATGPT_PROVIDER_ID, account: result.email ?? null, model, using_chatgpt_plan: true }));
    return;
  }
  console.log(`Signed in${result.email ? ` as ${sanitizeForTerminal(result.email)}` : ""}. Model: ${sanitizeForTerminal(model)}`);
  if (result.firstSignIn) {
    console.log(`\n${CHATGPT_WELCOME}\n`);
    if (isInteractive()) await ask("Got it — press Enter to continue ");
  }
  console.log("Run `suwappu ai` to start.");
}

async function loginApiKey(info: ProviderInfo, opts: LoginOptions, output: OutputFormat): Promise<void> {
  const quiet = output === "json";
  if (info.id === "anthropic" && !quiet) console.log(`${CLAUDE_NOTICE}\n`);

  // A named provider always talks to its own host. Allowing an endpoint
  // override there would let that provider's key be sent somewhere else.
  if (opts.endpoint && info.id !== "custom") {
    throw new CliError(
      "invalid_input",
      `--endpoint is only for the custom provider. To use a proxy or another host, run \`suwappu login custom --endpoint <url>\`.`,
    );
  }
  let baseUrl = opts.endpoint?.replace(/\/+$/, "");
  if (info.id === "custom" && !baseUrl) {
    if (!isInteractive()) throw new CliError("invalid_input", "The custom provider needs --endpoint <url> (an OpenAI-compatible base URL).");
    baseUrl = (await ask("OpenAI-compatible base URL (e.g. http://localhost:11434/v1): ")).replace(/\/+$/, "");
  }
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
    throw new CliError("invalid_input", "--endpoint must start with http:// or https://");
  }
  // A key sent over plain http to a remote host is exposed in transit.
  if (baseUrl?.toLowerCase().startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(baseUrl)) {
    if (!quiet) console.error(theme.loss("Warning: this endpoint is plain http on a non-local host — your API key will be sent unencrypted."));
  }

  // The provider's own rules for this credential, before the user commits to it.
  if (!quiet && info.notice) console.log(`${theme.label("Note")} ${info.notice}\n`);
  let apiKey: string;
  let fromEnv = false;
  if (opts.keyStdin) apiKey = await readStdin();
  else if (process.env[info.envVar]) {
    // The environment already supplies the key: validate it, but do not copy it to disk.
    apiKey = process.env[info.envVar] as string;
    fromEnv = true;
    if (!quiet) console.log(`Using the key from ${info.envVar} (not saved to disk).`);
  } else if (isInteractive()) {
    if (!quiet && info.keyUrl) console.log(`Create a key at ${info.keyUrl}`);
    if (!quiet && info.keyHint && info.id !== "custom") console.log(theme.muted(info.keyHint));
    apiKey = await promptSecret(`${info.label} API key${info.id === "custom" ? " (leave empty if none)" : ""}: `);
  } else {
    throw new CliError("invalid_input", `No API key. Pipe it with --key-stdin or set ${info.envVar}. (Keys are never accepted as a flag: flags leak into shell history.)`);
  }
  if (!apiKey && info.id !== "custom") throw new CliError("invalid_input", "API key cannot be empty.");

  // Listing models doubles as validating the key before anything is saved.
  let models: string[] = [];
  try {
    models = await listModels(info, apiKey || undefined, baseUrl);
  } catch (err) {
    // A rejected key is never saved. Only a custom endpoint that simply has no
    // /models route is allowed through unvalidated.
    const rejected = /HTTP 40[13]\b/.test(err instanceof Error ? err.message : "");
    if (info.id !== "custom" || rejected) throw err;
    if (!quiet) console.error(theme.muted("Could not list models on this endpoint; continuing without validation."));
  }
  const model = await pickModel(models, opts.model, info.defaultModel);

  if (fromEnv) {
    // nothing to store
  } else if (apiKey) {
    setCredential(info.id, { type: "api_key", apiKey, ...(baseUrl ? { baseUrl } : {}), savedAt: new Date().toISOString() });
  } else {
    deleteCredential(info.id);
  }
  writeConfig({
    ...readConfig(),
    ai: { backend: "provider", provider: info.id, model, ...(baseUrl ? { baseUrl } : {}) },
  });

  if (quiet) {
    console.log(JSON.stringify({ success: true, provider: info.id, model, base_url: baseUrl ?? info.baseUrl, api_key: apiKey ? maskApiKey(apiKey) : null }));
    return;
  }
  console.log(`Connected ${info.label}. Model: ${sanitizeForTerminal(model)}`);
  if (apiKey && !fromEnv) console.log(theme.muted(`Key ${maskApiKey(apiKey)} saved to ${credentialsPath()} (mode 0600).`));
  console.log("Run `suwappu ai` to start.");
}

export function registerLogin(program: Command) {
  program
    .command("login")
    .description("Connect an AI provider for `suwappu ai` (ChatGPT plan, Claude, Gemini or Grok API key, a MiniMax / Kimi / Z.ai coding plan, OpenAI, DeepSeek, OpenRouter, Groq, or a custom endpoint)")
    .argument("[provider]", "chatgpt | claude | openai | gemini | grok | deepseek | openrouter | groq | minimax | kimi | zai | custom")
    .option("--model <id>", "Model to use (otherwise the provider default, or you are asked)")
    .option("--endpoint <url>", "OpenAI-compatible base URL (custom provider only)")
    .option("--key-stdin", "Read the API key from stdin instead of prompting")
    .option("--new-account", "ChatGPT: register a different account or workspace")
    .action(async (providerArg: string | undefined, opts: LoginOptions, cmd) => {
      await runCommand(cmd, async (output) => {
        let id = normalizeProviderId(providerArg);
        if (!id) {
          if (!isInteractive() || output === "json") {
            throw new CliError("invalid_input", `Specify a provider: ${MENU.map((m) => m.value).join(", ")} (or claude).`);
          }
          id = normalizeProviderId(await choose("Connect an AI provider:", MENU));
          if (!id) throw new CliError("invalid_input", "No provider selected.");
        }
        if (id === CHATGPT_PROVIDER_ID) {
          await loginChatGpt(opts, output);
          return;
        }
        const info = getProvider(id);
        if (!info) {
          throw new CliError("invalid_input", `Unknown provider "${id}". Options: ${MENU.map((m) => m.value).join(", ")}, claude.`);
        }
        await loginApiKey(info, opts, output);
      });
    });

  program
    .command("logout")
    .description("Disconnect an AI provider and delete its saved credential")
    .argument("[provider]", "Provider to disconnect (default: the active one)")
    .action(async (providerArg: string | undefined, _opts, cmd) => {
      await runCommand(cmd, async (output) => {
        const config = readConfig();
        const active = config.ai?.backend === "provider" ? config.ai.provider : undefined;
        const id = normalizeProviderId(providerArg) ?? active;
        if (!id) throw new CliError("invalid_input", "No provider given and none is active.");

        let removed: boolean;
        let revoked: boolean | undefined;
        if (id === CHATGPT_PROVIDER_ID) {
          const r = await logoutChatGpt();
          removed = r.wasSignedIn;
          revoked = r.wasSignedIn ? r.revoked : undefined;
        } else {
          removed = getCredential(id) !== undefined;
          deleteCredential(id);
        }
        if (active === id) {
          const { ai: _drop, ...rest } = config;
          writeConfig(rest);
        }

        if (output === "json") {
          console.log(JSON.stringify({ success: true, provider: id, removed, ...(revoked !== undefined ? { revoked } : {}) }));
          return;
        }
        console.log(removed ? `Disconnected ${id}.` : `No saved credential for ${id}.`);
        if (revoked === false) {
          console.log(
            theme.loss("Local tokens were cleared, but OpenAI did not confirm revoking the session.") +
              " You can disconnect the app in ChatGPT Settings.",
          );
        }
      });
    });
}
