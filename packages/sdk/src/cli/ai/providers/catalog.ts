/** Static catalog of supported LLM providers, plus model listing / key validation. */
import { createRequire } from "node:module";
import { CliError } from "../../utils/output.js";
import type { ProviderAdapter } from "../types.js";
import { createAnthropicAdapter } from "./anthropic.js";
import { createOpenAiCompatAdapter } from "./openaiCompat.js";
import { redactSecrets } from "./redact.js";

export interface ProviderInfo {
  id: string;
  label: string;
  kind: "anthropic" | "openai-compat";
  baseUrl: string;
  envVar: string;
  defaultModel?: string;
  keyUrl: string;
  keyHint?: string;
  /** True when the key draws on a flat-rate subscription plan, not metered API billing. */
  plan?: boolean;
  /** The provider's own usage rules for the plan, shown at login. */
  notice?: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic",
    label: "Claude (Anthropic API key)",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    envVar: "ANTHROPIC_API_KEY",
    defaultModel: "claude-sonnet-5-5",
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "openai",
    label: "OpenAI (API key)",
    kind: "openai-compat",
    baseUrl: "https://api.openai.com/v1",
    envVar: "OPENAI_API_KEY",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "deepseek",
    label: "DeepSeek (API key)",
    kind: "openai-compat",
    baseUrl: "https://api.deepseek.com",
    envVar: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-flash",
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "openrouter",
    label: "OpenRouter (API key)",
    kind: "openai-compat",
    baseUrl: "https://openrouter.ai/api/v1",
    envVar: "OPENROUTER_API_KEY",
    defaultModel: "anthropic/claude-sonnet-5",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "groq",
    label: "Groq (API key)",
    kind: "openai-compat",
    baseUrl: "https://api.groq.com/openai/v1",
    envVar: "GROQ_API_KEY",
    keyUrl: "https://console.groq.com/keys",
  },
  {
    id: "gemini",
    label: "Gemini (Google AI Studio API key)",
    kind: "openai-compat",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    envVar: "GEMINI_API_KEY",
    defaultModel: "gemini-4-hydrogen",
    keyUrl: "https://aistudio.google.com/apikey",
    notice:
      "This uses a Gemini API key from Google AI Studio. Google does not allow Gemini / Google AI Pro subscription sign-in in third-party apps, so Suwappu does not offer that.",
  },
  {
    id: "xai",
    label: "Grok (xAI API key)",
    kind: "openai-compat",
    baseUrl: "https://api.x.ai/v1",
    envVar: "XAI_API_KEY",
    keyUrl: "https://console.x.ai",
    notice:
      "This uses an xAI API key (metered). xAI has not published a way for new apps to sign in with a SuperGrok or X Premium subscription, so Suwappu does not offer that.",
  },
  // Flat-rate coding plans. The key is a PLAN key, different from the same
  // vendor's pay-as-you-go API key, and each vendor sets rules for plan use.
  {
    id: "minimax",
    label: "MiniMax plan (plan API key)",
    kind: "openai-compat",
    baseUrl: "https://api.minimax.io/v1",
    envVar: "MINIMAX_API_KEY",
    defaultModel: "MiniMax-M4",
    keyUrl: "https://platform.minimax.io/console/plan",
    keyHint: "Use the plan key (starts with sk-cp-), not a pay-as-you-go key: the two are not interchangeable.",
    plan: true,
  },
  {
    id: "kimi",
    label: "Kimi Code plan (plan API key)",
    kind: "openai-compat",
    baseUrl: "https://api.kimi.ai/coding/v1",
    envVar: "KIMI_API_KEY",
    defaultModel: "kimi-for-coding",
    keyUrl: "https://www.kimi.com/code",
    keyHint: "Create the key in the Kimi Code Console. Mainland China accounts: use `suwappu login kimi-cn`.",
    plan: true,
    notice:
      "Kimi Code's guidelines: the subscription is for personal, interactive use only — not scripted or batch runs — and may not be resold. Suwappu identifies itself truthfully to Kimi.",
  },
  {
    id: "kimi-cn",
    label: "Kimi Code plan, mainland China (plan API key)",
    kind: "openai-compat",
    baseUrl: "https://api.kimi.com/coding/v1",
    envVar: "KIMI_API_KEY",
    defaultModel: "kimi-for-coding",
    keyUrl: "https://www.kimi.com/code",
    plan: true,
    notice:
      "Kimi Code's guidelines: the subscription is for personal, interactive use only — not scripted or batch runs — and may not be resold. Suwappu identifies itself truthfully to Kimi.",
  },
  {
    id: "zai",
    label: "Z.ai GLM Coding Plan (plan API key)",
    kind: "openai-compat",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    envVar: "ZAI_API_KEY",
    defaultModel: "glm-5.4",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    plan: true,
    notice:
      "Z.ai's terms limit the GLM Coding Plan to its officially supported tools. Suwappu CLI is not on Z.ai's published list, so Z.ai may decline these requests or not count them against your plan. Check with Z.ai if you rely on it.",
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible endpoint",
    kind: "openai-compat",
    baseUrl: "",
    envVar: "SUWAPPU_AI_API_KEY",
    keyUrl: "",
    keyHint: "Supply the endpoint base URL (e.g. http://localhost:11434/v1).",
  },
];

/**
 * How this CLI identifies itself to model providers. Always the truth: several
 * plan providers forbid presenting as another client, and we never do.
 */
export function clientUserAgent(): string {
  let version = "0";
  try {
    version = (createRequire(import.meta.url)("../../../../package.json") as { version: string }).version;
  } catch {
    /* keep the placeholder */
  }
  return `suwappu-cli/${version}`;
}

export function getProvider(id: string): ProviderInfo | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function providerIds(): string[] {
  return PROVIDERS.map((p) => p.id);
}

export function createAdapter(
  info: ProviderInfo,
  cred: { apiKey?: string; baseUrl?: string },
): ProviderAdapter {
  const baseUrl = cred.baseUrl || info.baseUrl;
  if (info.kind === "anthropic") {
    if (!cred.apiKey) {
      throw new CliError("missing_credentials", `No API key for ${info.id}. Run \`suwappu login ${info.id}\`.`);
    }
    return createAnthropicAdapter({ apiKey: cred.apiKey, baseUrl });
  }
  if (!baseUrl) {
    throw new CliError("missing_base_url", `Provider ${info.id} needs a base URL.`);
  }
  return createOpenAiCompatAdapter({
    id: info.id,
    baseUrl,
    apiKey: cred.apiKey,
    extraHeaders: { "user-agent": clientUserAgent() },
  });
}

/** GET /models. Doubles as API-key validation at login. Returns sorted ids. */
export async function listModels(
  info: ProviderInfo,
  apiKey: string | undefined,
  baseUrlOverride?: string,
): Promise<string[]> {
  const base = (baseUrlOverride || info.baseUrl).replace(/\/+$/, "");
  if (!base) throw new CliError("missing_base_url", `Provider ${info.id} needs a base URL.`);
  const url = info.kind === "anthropic" ? `${base}/v1/models` : `${base}/models`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (info.kind === "anthropic") {
    if (apiKey) headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  headers["user-agent"] = clientUserAgent();
  const scrub = (t: string) => redactSecrets(t, [apiKey]);

  let res: Response;
  try {
    res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError("provider_request_failed", scrub(`${info.id}: could not list models: ${msg}`));
  }
  if (!res.ok) {
    let text = "";
    try {
      text = (await res.text()).slice(0, 500);
    } catch {
      /* ignore */
    }
    const hint = res.status === 401 ? " Hint: the API key was rejected." : res.status === 429 ? " Hint: rate limited." : "";
    throw new CliError("provider_http_error", scrub(`${info.id} returned HTTP ${res.status}: ${text}${hint}`));
  }
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new CliError("provider_http_error", `${info.id}: /models returned non-JSON`);
  }
  const list: unknown[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  const ids = list
    .map((m) => (typeof m === "string" ? m : (m as { id?: unknown })?.id))
    .filter((x): x is string => typeof x === "string")
    // Gemini lists ids as "models/<id>"; the bare id is what requests use.
    .map((x) => (info.id === "gemini" ? x.replace(/^models\//, "") : x));
  return [...new Set(ids)].sort();
}
