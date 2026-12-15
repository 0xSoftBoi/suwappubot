/**
 * OpenAI chat-completions compatible streaming adapter (OpenAI, DeepSeek,
 * OpenRouter, Groq, custom endpoints).
 */
import { randomBytes } from "node:crypto";
import { CliError } from "../../utils/output.js";
import type {
  Message,
  ProviderAdapter,
  ProviderRequest,
  StopReason,
  StreamEvent,
  TokenUsage,
  ToolCall,
} from "../types.js";
import { parseSse } from "../sse.js";
import { redactSecrets } from "./redact.js";

export interface OpenAiCompatOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}

type WireMessage = Record<string, unknown>;

function toWireMessages(system: string, messages: Message[], providerId: string): WireMessage[] {
  const out: WireMessage[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const msg: WireMessage = { role: "assistant", content: m.content === "" ? null : m.content };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          // Provider-issued extras go back only to the provider that sent them.
          ...(tc.providerMeta?.provider === providerId ? tc.providerMeta.fields : {}),
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        }));
      }
      out.push(msg);
    } else {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
  }
  return out;
}

function mapFinish(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "stop":
      return "end";
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "max_tokens";
    default:
      return "other";
  }
}

interface PendingCall {
  id?: string;
  name: string;
  args: string;
  /** Non-standard fields on the call (e.g. Gemini `extra_content`), kept verbatim. */
  extra?: Record<string, unknown>;
}

const STANDARD_CALL_KEYS = new Set(["index", "id", "type", "function"]);
const MAX_EXTRA_CHARS = 64 * 1024;

export function createOpenAiCompatAdapter(opts: OpenAiCompatOptions): ProviderAdapter {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const secrets = [opts.apiKey];
  const scrub = (t: string) => redactSecrets(t, secrets);

  async function* stream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toWireMessages(req.system, req.messages, opts.id),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.maxOutputTokens) body.max_tokens = req.maxOutputTokens;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const ac = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
    };
    const onAbort = () => ac.abort();
    if (req.signal) {
      if (req.signal.aborted) ac.abort();
      else req.signal.addEventListener("abort", onAbort, { once: true });
    }
    const fail = (err: unknown): CliError => {
      if (err instanceof CliError) return err;
      const why = timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s without data`
        : req.signal?.aborted
          ? "aborted"
          : err instanceof Error
            ? err.message
            : String(err);
      return new CliError("provider_request_failed", scrub(`${opts.id}: request failed: ${why}`));
    };

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...opts.extraHeaders,
      };
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

      arm();
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          redirect: "error", // never re-send a credential to a redirect target
          headers,
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (err) {
        throw fail(err);
      }

      if (!res.ok) {
        let text = "";
        try {
          text = (await res.text()).slice(0, 500);
        } catch {
          /* ignore */
        }
        let hint = "";
        if (res.status === 401) hint = ` Hint: run \`suwappu login ${opts.id}\`.`;
        else if (res.status === 429) hint = " Hint: rate limited or out of quota; retry shortly.";
        throw new CliError(
          "provider_http_error",
          scrub(`${opts.id} returned HTTP ${res.status}: ${text}${hint}`),
        );
      }
      if (!res.body) throw new CliError("provider_request_failed", `${opts.id}: empty response body`);

      const guarded = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            arm();
            controller.enqueue(chunk);
          },
        }),
      );

      const calls = new Map<number, PendingCall>();
      let finish: string | null | undefined;
      let usage: TokenUsage | undefined;

      try {
        for await (const ev of parseSse(guarded)) {
          const data = ev.data.trim();
          if (data === "[DONE]") break;
          let chunk: any;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          if (chunk?.error) {
            const msg = typeof chunk.error === "string" ? chunk.error : chunk.error.message ?? JSON.stringify(chunk.error);
            throw new CliError("provider_http_error", scrub(`${opts.id} stream error: ${String(msg).slice(0, 500)}`));
          }
          if (chunk?.usage) {
            usage = {
              inputTokens: chunk.usage.prompt_tokens,
              outputTokens: chunk.usage.completion_tokens,
              cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
            };
          }
          const choice = chunk?.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta;
          if (delta) {
            // delta.reasoning_content (DeepSeek thinking) is intentionally ignored.
            if (typeof delta.content === "string" && delta.content !== "") {
              yield { type: "text_delta", text: delta.content };
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx: number = typeof tc.index === "number" ? tc.index : 0;
                let p = calls.get(idx);
                if (!p) {
                  p = { name: "", args: "" };
                  calls.set(idx, p);
                }
                if (tc.id) p.id = tc.id;
                if (tc.function?.name) p.name += tc.function.name;
                if (typeof tc.function?.arguments === "string") p.args += tc.function.arguments;
                for (const [k, v] of Object.entries(tc as Record<string, unknown>)) {
                  if (STANDARD_CALL_KEYS.has(k) || v == null || k === "__proto__") continue;
                  (p.extra ??= {})[k] = v;
                }
              }
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (err) {
        throw fail(err);
      }

      for (const idx of [...calls.keys()].sort((a, b) => a - b)) {
        const p = calls.get(idx)!;
        let args: Record<string, unknown>;
        if (p.args.trim() === "") {
          args = {};
        } else {
          try {
            const parsed = JSON.parse(p.args);
            args =
              parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : { __parse_error: "arguments JSON is not an object" };
          } catch (e) {
            args = { __parse_error: e instanceof Error ? e.message : String(e) };
          }
        }
        const call: ToolCall = {
          id: p.id ?? `call_${idx}_${randomBytes(4).toString("hex")}`,
          name: p.name,
          args,
        };
        if (p.extra && JSON.stringify(p.extra).length <= MAX_EXTRA_CHARS) {
          call.providerMeta = { provider: opts.id, fields: p.extra };
        }
        yield { type: "tool_call", call };
      }
      if (usage) yield { type: "usage", usage };
      let stop = mapFinish(finish);
      if (stop === "end" && calls.size > 0) stop = "tool_calls";
      yield { type: "done", stopReason: stop };
    } finally {
      if (timer) clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      ac.abort();
    }
  }

  return { id: opts.id, stream };
}
