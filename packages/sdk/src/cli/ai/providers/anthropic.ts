/** Anthropic Messages API streaming adapter. */
import { CliError } from "../../utils/output.js";
import type {
  Message,
  ProviderAdapter,
  ProviderRequest,
  StopReason,
  StreamEvent,
  TokenUsage,
} from "../types.js";
import { parseSse } from "../sse.js";
import { redactSecrets } from "./redact.js";

export interface AnthropicOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}

type Block = Record<string, unknown>;
interface WireMessage {
  role: "user" | "assistant";
  content: string | Block[];
}

function toWireMessages(messages: Message[]): WireMessage[] {
  const out: WireMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const blocks: Block[] = [];
      if (m.content !== "") blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(no content)" });
      out.push({ role: "assistant", content: blocks });
    } else {
      const block: Block = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
        is_error: m.isError === true,
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content) && prev.content.every((b) => b.type === "tool_result")) {
        prev.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    }
  }
  return out;
}

function mapStop(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "max_tokens";
    default:
      return "other";
  }
}

interface ToolBlock {
  id: string;
  name: string;
  json: string;
}

export function createAnthropicAdapter(opts: AnthropicOptions): ProviderAdapter {
  const baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const id = "anthropic";
  const scrub = (t: string) => redactSecrets(t, [opts.apiKey]);

  async function* stream(req: ProviderRequest): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxOutputTokens ?? 8192,
      system: req.system,
      stream: true,
      messages: toWireMessages(req.messages),
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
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
      return new CliError("provider_request_failed", scrub(`${id}: request failed: ${why}`));
    };

    try {
      arm();
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          redirect: "error", // never re-send a credential to a redirect target
          headers: {
            "x-api-key": opts.apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
          },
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
        if (res.status === 401) hint = " Hint: run `suwappu login anthropic`.";
        else if (res.status === 429) hint = " Hint: rate limited; retry shortly.";
        throw new CliError("provider_http_error", scrub(`${id} returned HTTP ${res.status}: ${text}${hint}`));
      }
      if (!res.body) throw new CliError("provider_request_failed", `${id}: empty response body`);

      const guarded = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            arm();
            controller.enqueue(chunk);
          },
        }),
      );

      const tools = new Map<number, ToolBlock>();
      const usage: TokenUsage = {};
      let stop: string | null | undefined;

      try {
        for await (const ev of parseSse(guarded)) {
          let d: any;
          try {
            d = JSON.parse(ev.data);
          } catch {
            continue;
          }
          const type: string | undefined = ev.event ?? d?.type;
          switch (type) {
            case "message_start": {
              const u = d.message?.usage;
              if (u) {
                if (u.input_tokens !== undefined) usage.inputTokens = u.input_tokens;
                if (u.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
                if (u.cache_read_input_tokens !== undefined) usage.cacheReadTokens = u.cache_read_input_tokens;
              }
              break;
            }
            case "content_block_start": {
              const cb = d.content_block;
              if (cb?.type === "tool_use") {
                tools.set(d.index, { id: cb.id, name: cb.name, json: "" });
              }
              break;
            }
            case "content_block_delta": {
              const delta = d.delta;
              if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
                yield { type: "text_delta", text: delta.text };
              } else if (delta?.type === "input_json_delta") {
                const tb = tools.get(d.index);
                if (tb && typeof delta.partial_json === "string") tb.json += delta.partial_json;
              }
              // thinking_delta / signature_delta ignored
              break;
            }
            case "content_block_stop": {
              const tb = tools.get(d.index);
              if (tb) {
                tools.delete(d.index);
                let args: Record<string, unknown>;
                if (tb.json.trim() === "") {
                  args = {};
                } else {
                  try {
                    const parsed = JSON.parse(tb.json);
                    args =
                      parsed && typeof parsed === "object" && !Array.isArray(parsed)
                        ? (parsed as Record<string, unknown>)
                        : { __parse_error: "input JSON is not an object" };
                  } catch (e) {
                    args = { __parse_error: e instanceof Error ? e.message : String(e) };
                  }
                }
                yield { type: "tool_call", call: { id: tb.id, name: tb.name, args } };
              }
              break;
            }
            case "message_delta": {
              if (d.delta?.stop_reason) stop = d.delta.stop_reason;
              const u = d.usage;
              if (u) {
                if (u.input_tokens !== undefined) usage.inputTokens = u.input_tokens;
                if (u.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
                if (u.cache_read_input_tokens !== undefined) usage.cacheReadTokens = u.cache_read_input_tokens;
              }
              break;
            }
            case "error": {
              const msg = d.error?.message ?? JSON.stringify(d.error ?? d);
              throw new CliError("provider_http_error", scrub(`${id} stream error: ${String(msg).slice(0, 500)}`));
            }
            default:
              break; // ping, message_stop, thinking blocks
          }
        }
      } catch (err) {
        throw fail(err);
      }

      if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
        yield { type: "usage", usage };
      }
      yield { type: "done", stopReason: mapStop(stop) };
    } finally {
      if (timer) clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      ac.abort();
    }
  }

  return { id, stream };
}
