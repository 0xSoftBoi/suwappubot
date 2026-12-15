/**
 * Shared vocabulary for the `suwappu ai` agent: one internal message + stream
 * shape that every provider adapter translates to and from, and the tool
 * contract the agent loop executes. Nothing in here does I/O.
 *
 * Design rule: provider wire formats (OpenAI chat-completions, Anthropic
 * Messages) never leak past `providers/`. The loop, the session log, and the
 * tools only ever see these types.
 */

// ── Messages ────────────────────────────────────────────────────────────────

/** A tool invocation requested by the model. `args` is already JSON-parsed. */
export interface ToolCall {
  /** Provider-issued id; echoed back on the matching tool result. */
  id: string;
  name: string;
  args: Record<string, unknown>;
  /**
   * Opaque fields the provider attached to this call and requires back
   * unchanged (e.g. Gemini's thought signature). Only ever echoed to the
   * provider that issued them.
   */
  providerMeta?: { provider: string; fields: Record<string, unknown> };
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  /** May be empty when the turn is tool calls only. */
  content: string;
  toolCalls?: ToolCall[];
}

/** The result of exactly one ToolCall. Every ToolCall MUST get one. */
export interface ToolResultMessage {
  role: "tool";
  toolCallId: string;
  name: string;
  /** Serialized result (usually JSON) or an error description. */
  content: string;
  isError?: boolean;
}

/** The system prompt is passed separately on each request, never stored here. */
export type Message = UserMessage | AssistantMessage | ToolResultMessage;

// ── Tools ───────────────────────────────────────────────────────────────────

/**
 * Capability tier — drives the approval policy.
 *  - read:     no side effects (prices, quotes, balances). Runs without asking.
 *  - simulate: dry-run against live state; no funds move.
 *  - execute:  produces something that can move funds or changes account state.
 *              ALWAYS requires an explicit human approval; there is no global
 *              allow, and it is denied outright when no human can be asked.
 */
export type ToolTier = "read" | "simulate" | "execute";

/** JSON Schema (draft-07 subset) object describing a tool's arguments. */
export interface ToolParameters {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

/** What the model is told about a tool. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: ToolParameters;
}

export interface ToolContext {
  signal: AbortSignal;
}

export interface ToolDefinition extends ToolSpec {
  tier: ToolTier;
  /** One-line, human-readable summary of this specific call for the approval prompt. */
  describeCall?(args: Record<string, unknown>): string;
  /** Returns any JSON-serializable value. Throw to report an error to the model. */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

// ── Provider adapter seam ───────────────────────────────────────────────────

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

export type StopReason = "end" | "tool_calls" | "max_tokens" | "other";

export type StreamEvent =
  | { type: "text_delta"; text: string }
  /** Emitted once per tool call, after its arguments are fully accumulated. */
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; stopReason: StopReason };

export interface ProviderRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/**
 * One model request, streamed. Adapters MUST:
 *  - yield `tool_call` only with fully-parsed args (malformed JSON args → `{}`
 *    plus a `__parse_error` string key so the loop can report it to the model),
 *  - end with exactly one `done`,
 *  - throw CliError (never a raw fetch error) on transport/HTTP failure, with
 *    any credential redacted from the message.
 */
export interface ProviderAdapter {
  /** Provider id, e.g. "anthropic", "openai", "deepseek". */
  readonly id: string;
  stream(req: ProviderRequest): AsyncIterable<StreamEvent>;
}

// ── Approval policy ─────────────────────────────────────────────────────────

/**
 *  - "ask":       read runs freely; simulate + execute each prompt the human.
 *  - "read-only": only read-tier tools are offered to the model at all.
 */
export type PermissionMode = "ask" | "read-only";

export type ApprovalDecision = { approved: true } | { approved: false; reason: string };

export interface ApprovalRequest {
  tool: ToolDefinition;
  call: ToolCall;
  /** Output of tool.describeCall(args), or a generic fallback. */
  summary: string;
}

/**
 * Asks a human. Implementations that cannot reach a human (non-TTY, `-o json`)
 * MUST return `{ approved: false }` — never auto-approve.
 */
export type ApprovalHandler = (req: ApprovalRequest) => Promise<ApprovalDecision>;

// ── Session event log (append-only, versioned) ──────────────────────────────

export const SESSION_LOG_VERSION = 1;

export type SessionEvent =
  | { type: "session_start"; v: number; id: string; ts: string; provider: string; model: string }
  | { type: "message"; ts: string; message: Message }
  /** Audit record of every approval decision for a non-read tool. */
  | { type: "approval"; ts: string; toolCallId: string; name: string; tier: ToolTier; approved: boolean; reason?: string }
  | { type: "usage"; ts: string; usage: TokenUsage }
  /** History before this point was replaced by `summary` for model context only; the log keeps everything. */
  | { type: "compaction"; ts: string; summary: string; droppedMessages: number };

// ── Agent loop events (what the UI renders) ─────────────────────────────────

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_start"; call: ToolCall; tier: ToolTier }
  | { type: "tool_end"; call: ToolCall; ok: boolean; preview: string; ms: number }
  | { type: "tool_denied"; call: ToolCall; reason: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "step_end"; step: number; stopReason: StopReason }
  | { type: "turn_end"; steps: number; reason: "end" | "max_steps" | "aborted" };
