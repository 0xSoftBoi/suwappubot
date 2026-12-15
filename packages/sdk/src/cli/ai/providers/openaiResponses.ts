/**
 * Responses API adapter for ChatGPT plan usage (Sign in with ChatGPT).
 * Spec: https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
 *       https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 *
 * Requirements encoded here — change only against the docs above:
 *  - POST https://api.openai.com/v1/responses, `Authorization: Bearer <access token>`.
 *  - `store: false` and `stream: true` on every request; full history in `input`.
 *  - System text goes in `instructions` (system-role input items are rejected).
 *  - Function tools are grouped in a namespace. No hosted tools.
 *  - Unsupported fields are never sent (max_output_tokens, temperature, top_p,
 *    metadata, user, truncation, previous_response_id, ...).
 *  - Only `response.completed` is success. A stream that ends without it failed.
 *  - No automatic retries, and no fallback to any other credential or billing path.
 */
import { CliError } from "../../utils/output.js";
import { CHATGPT_API_BASE, CHATGPT_USAGE_URL } from "../chatgpt/oauth.js";
import { parseSse } from "../sse.js";
import type { Message, ProviderAdapter, ProviderRequest, StreamEvent, ToolCall } from "../types.js";
import { redactSecrets } from "./redact.js";

const TOOL_NAMESPACE = "suwappu";
const IDLE_TIMEOUT_MS = 120_000;

/** What to tell the user for the documented plan-usage error codes. */
const ERROR_GUIDANCE: Record<string, string> = {
  subscription_sharing_usage_limit_exceeded: `You've reached a ChatGPT plan usage limit for this app. Manage usage: ${CHATGPT_USAGE_URL}`,
  subscription_sharing_user_not_eligible: "This ChatGPT account isn't eligible for plan usage in third-party apps.",
  subscription_sharing_usage_unavailable: "ChatGPT plan usage is temporarily unavailable. Try again shortly.",
  subscription_sharing_user_unavailable: "ChatGPT plan usage is temporarily unavailable for this account. Try again shortly.",
  subscription_sharing_route_not_supported: "This request isn't supported for ChatGPT plan usage.",
  subscription_sharing_invalid_user: "ChatGPT rejected this sign-in. Run `suwappu login chatgpt` again.",
  chatpass_v2_scope_not_authorized: "ChatGPT plan usage isn't authorized for this app. Run `suwappu login chatgpt` and approve plan usage.",
  chatpass_v2_invalid_authorization_context: "ChatGPT rejected this session. Run `suwappu login chatgpt` again.",
};

interface ErrorBody {
  detail?: unknown;
  error?: { code?: string; message?: string; param?: string } | string;
}

function describeError(status: number, raw: string, requestId: string | null, secrets: string[]): CliError {
  let body: ErrorBody = {};
  try {
    body = JSON.parse(raw) as ErrorBody;
  } catch {
    // not JSON
  }
  const err = typeof body.error === "object" && body.error ? body.error : undefined;
  const code = err?.code;
  const parts: string[] = [];
  if (code && ERROR_GUIDANCE[code]) parts.push(ERROR_GUIDANCE[code]);
  else if (status === 401) parts.push("ChatGPT rejected this session. Run `suwappu login chatgpt` again.");
  else if (status === 403) parts.push("ChatGPT plan usage was blocked for this request (policy or region).");
  else if (status === 503) parts.push("ChatGPT plan usage is temporarily unavailable. Try again shortly.");
  // Preserve the actual status, code, param and request id for diagnosis.
  const detail = err?.message ?? (typeof body.detail === "string" ? body.detail : "") ?? "";
  parts.push(
    `[HTTP ${status}${code ? ` ${code}` : ""}${err?.param ? ` param=${err.param}` : ""}${requestId ? ` request_id=${requestId}` : ""}]` +
      (detail ? ` ${String(detail).slice(0, 300)}` : ""),
  );
  return new CliError(code ?? "chatgpt_http_error", redactSecrets(parts.join(" "), secrets));
}

/**
 * call_id → namespace the server attached to that function call, so the item is
 * echoed back in later turns exactly as the API produced it.
 */
const callNamespaces = new Map<string, string>();

function toInput(messages: Message[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      input.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const call of m.toolCalls ?? []) {
        const ns = callNamespaces.get(call.id);
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
          ...(ns ? { namespace: ns } : {}),
        });
      }
    } else {
      input.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content });
    }
  }
  return input;
}

interface ResponsesStreamEvent {
  type?: string;
  delta?: string;
  message?: string;
  code?: string;
  item?: { type?: string; call_id?: string; name?: string; arguments?: string; namespace?: string };
  response?: {
    error?: { code?: string; message?: string } | null;
    incomplete_details?: { reason?: string } | null;
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  };
}

export function createChatGptPlanAdapter(opts: {
  /** Returns a valid access token, refreshing if needed. Called once per request. */
  getAccessToken: () => Promise<string>;
  baseUrl?: string;
}): ProviderAdapter {
  const baseUrl = (opts.baseUrl ?? CHATGPT_API_BASE).replace(/\/+$/, "");

  async function* stream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
    const token = await opts.getAccessToken();
    const secrets = [token];

    const body: Record<string, unknown> = {
      model: req.model,
      instructions: req.system,
      input: toInput(req.messages),
      store: false,
      stream: true,
    };
    if (req.tools.length > 0) {
      body.tools = [
        {
          type: "namespace",
          name: TOOL_NAMESPACE,
          description: "Suwappu cross-chain DEX tools: market data, quotes, portfolio, and unsigned swap building.",
          tools: req.tools.map((t) => ({
            type: "function",
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    if (req.signal?.aborted) controller.abort();
    let idle: NodeJS.Timeout | undefined;
    let timedOut = false;
    const arm = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, IDLE_TIMEOUT_MS);
    };

    try {
      arm();
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/responses`, {
          method: "POST",
          redirect: "error", // the token goes to api.openai.com only
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw err;
        const msg = timedOut ? "timed out" : err instanceof Error ? err.message : String(err);
        throw new CliError("provider_request_failed", redactSecrets(`ChatGPT request failed: ${msg}`, secrets));
      }

      if (!res.ok || !res.body) {
        const raw = await res.text().catch(() => "");
        throw describeError(res.status, raw, res.headers.get("x-request-id"), secrets);
      }

      const calls: ToolCall[] = [];
      let completed = false;
      for await (const sse of parseSse(res.body)) {
        arm();
        if (!sse.data || sse.data === "[DONE]") continue;
        let ev: ResponsesStreamEvent;
        try {
          ev = JSON.parse(sse.data) as ResponsesStreamEvent;
        } catch {
          continue;
        }
        const type = ev.type ?? sse.event;

        if (type === "response.output_text.delta" && typeof ev.delta === "string") {
          yield { type: "text_delta", text: ev.delta };
        } else if (type === "response.output_item.done" && ev.item?.type === "function_call") {
          const id = ev.item.call_id ?? `call_${calls.length}_${Date.now().toString(36)}`;
          let args: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(ev.item.arguments || "{}");
            args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
          } catch (err) {
            args = { __parse_error: err instanceof Error ? err.message : "invalid JSON" };
          }
          if (ev.item.namespace) callNamespaces.set(id, ev.item.namespace);
          const call: ToolCall = { id, name: ev.item.name ?? "", args };
          calls.push(call);
          yield { type: "tool_call", call };
        } else if (type === "response.completed") {
          completed = true;
          const u = ev.response?.usage;
          if (u) {
            yield {
              type: "usage",
              usage: {
                inputTokens: u.input_tokens,
                outputTokens: u.output_tokens,
                cacheReadTokens: u.input_tokens_details?.cached_tokens,
              },
            };
          }
        } else if (type === "response.failed") {
          const code = ev.response?.error?.code ?? "response_failed";
          const guidance = ERROR_GUIDANCE[code];
          throw new CliError(
            code,
            redactSecrets(
              `${guidance ?? "ChatGPT could not complete the response."} [${code}] ${String(ev.response?.error?.message ?? "").slice(0, 300)}`.trim(),
              secrets,
            ),
          );
        } else if (type === "response.incomplete") {
          completed = true;
          yield {
            type: "done",
            stopReason: ev.response?.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : "other",
          };
          return;
        } else if (type === "error") {
          throw new CliError(
            ev.code ?? "chatgpt_stream_error",
            redactSecrets(`ChatGPT stream error: ${String(ev.message ?? "unknown").slice(0, 300)}`, secrets),
          );
        }
      }

      if (!completed) {
        if (req.signal?.aborted) {
          yield { type: "done", stopReason: "other" };
          return;
        }
        throw new CliError(
          "chatgpt_stream_incomplete",
          timedOut ? "ChatGPT response timed out." : "ChatGPT response ended before it completed.",
        );
      }
      yield { type: "done", stopReason: calls.length > 0 ? "tool_calls" : "end" };
    } finally {
      if (idle) clearTimeout(idle);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }

  return { id: "chatgpt", stream };
}

export interface ChatGptModel {
  slug: string;
  displayName: string;
}

/** The signed-in account's model catalog, in server order, display-visible models only. */
export async function listChatGptModels(accessToken: string, baseUrl = CHATGPT_API_BASE): Promise<ChatGptModel[]> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new CliError(
      "provider_request_failed",
      redactSecrets(`Could not list ChatGPT models: ${err instanceof Error ? err.message : String(err)}`, [accessToken]),
    );
  }
  if (!res.ok) {
    throw describeError(res.status, await res.text().catch(() => ""), res.headers.get("x-request-id"), [accessToken]);
  }
  const data = (await res.json()) as { models?: Array<{ slug?: string; display_name?: string; visibility?: string }> };
  return (data.models ?? [])
    .filter((m) => m.visibility === "list" && typeof m.slug === "string")
    .map((m) => ({ slug: m.slug as string, displayName: m.display_name ?? (m.slug as string) }));
}
