/**
 * Append-only JSONL session log for `suwappu ai`, at
 * <harnessDir>/sessions/<id>.jsonl (dir 0700, files 0600). The log is never
 * rewritten: compaction is recorded as an event and applied only when
 * reconstructing model context (deriveMessages).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_LOG_VERSION,
  type Message,
  type SessionEvent,
  type ToolResultMessage,
} from "./types.js";

// Same rule as harness.ts (kept in sync deliberately; harness.ts's helper is private).
function harnessDir(): string {
  return process.env.SUWAPPU_HARNESS_DIR || path.join(os.homedir(), ".suwappu", "harness");
}

function sessionsDir(): string {
  return path.join(harnessDir(), "sessions");
}

const ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

function ensureSessionsDir(): void {
  const dir = sessionsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best effort (e.g. not owner)
  }
}

function newId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp =
    `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function parseLines(raw: string): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string") {
        out.push(parsed as SessionEvent);
      }
    } catch {
      // Malformed line: skipped on read, never rewritten.
    }
  }
  return out;
}

export class SessionLog {
  readonly id: string;
  readonly path: string;

  private constructor(id: string) {
    this.id = id;
    this.path = path.join(sessionsDir(), `${id}.jsonl`);
  }

  static create(meta: { provider: string; model: string }): SessionLog {
    const log = new SessionLog(newId());
    try {
      ensureSessionsDir();
      fs.writeFileSync(log.path, "", { flag: "a", mode: 0o600 });
    } catch {
      // append() reports/swallows failures per event type
    }
    log.append({
      type: "session_start",
      v: SESSION_LOG_VERSION,
      id: log.id,
      ts: new Date().toISOString(),
      provider: meta.provider,
      model: meta.model,
    });
    return log;
  }

  static open(id: string): SessionLog {
    if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new Error(`Invalid session id: ${JSON.stringify(String(id).slice(0, 64))}`);
    }
    const log = new SessionLog(id);
    if (!fs.existsSync(log.path)) throw new Error(`Session not found: ${id}`);
    return log;
  }

  /**
   * Append one event. Never throws, EXCEPT for `approval` events: an approval
   * that cannot be durably recorded (written + fsynced) throws so the agent
   * loop refuses to run the tool.
   */
  append(ev: SessionEvent): void {
    const durable = ev.type === "approval";
    try {
      ensureSessionsDir();
      let line = `${JSON.stringify(ev)}\n`;
      // If a previous crash left a partial last line, start on a fresh line so this
      // record isn't glued onto the garbage (the garbage itself is left untouched).
      const fd = fs.openSync(this.path, "a+", 0o600);
      try {
        const size = fs.fstatSync(fd).size;
        if (size > 0) {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 0x0a) line = `\n${line}`;
        }
        fs.writeSync(fd, line);
        if (durable) fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (durable) {
        throw new Error(`could not record approval: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  events(): SessionEvent[] {
    try {
      return parseLines(fs.readFileSync(this.path, "utf8"));
    } catch {
      return [];
    }
  }
}

const INTERRUPTED =
  "Tool call did not complete (session interrupted). Its effect is unknown — verify state before retrying.";

/**
 * Rebuild model context from the log: history after the last compaction event
 * (plus that summary), with any dangling tool calls repaired so every
 * assistant toolCall has exactly one result and no orphan results remain.
 */
export function deriveMessages(events: SessionEvent[]): { messages: Message[]; summary?: string } {
  let summary: string | undefined;
  let raw: Message[] = [];
  for (const ev of events) {
    if (ev.type === "compaction") {
      summary = ev.summary;
      raw = [];
    } else if (ev.type === "message" && ev.message && typeof ev.message === "object") {
      raw.push(ev.message);
    }
  }

  const messages: Message[] = [];
  for (let i = 0; i < raw.length; i++) {
    const m = raw[i]!;
    if (m.role === "tool") continue; // orphan result (no preceding call): drop
    messages.push(m);
    if (m.role !== "assistant" || !m.toolCalls || m.toolCalls.length === 0) continue;

    const following: ToolResultMessage[] = [];
    let j = i + 1;
    while (j < raw.length && raw[j]!.role === "tool") {
      following.push(raw[j] as ToolResultMessage);
      j++;
    }
    const byId = new Map<string, ToolResultMessage>();
    for (const r of following) if (!byId.has(r.toolCallId)) byId.set(r.toolCallId, r);
    for (const call of m.toolCalls) {
      messages.push(
        byId.get(call.id) ?? {
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: INTERRUPTED,
          isError: true,
        },
      );
    }
    i = j - 1;
  }
  return summary === undefined ? { messages } : { messages, summary };
}

export function listSessions(
  limit = 20,
): Array<{ id: string; ts: string; provider: string; model: string; firstUserMessage?: string }> {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const ids = names
    .filter((n) => n.endsWith(".jsonl") && ID_RE.test(n.slice(0, -6)))
    .map((n) => n.slice(0, -6))
    .sort()
    .reverse()
    .slice(0, Math.max(0, limit));

  return ids.map((id) => {
    let events: SessionEvent[] = [];
    try {
      events = parseLines(fs.readFileSync(path.join(sessionsDir(), `${id}.jsonl`), "utf8"));
    } catch {
      // unreadable: list with unknowns
    }
    const start = events.find((e) => e.type === "session_start");
    const firstUser = events.find((e) => e.type === "message" && e.message.role === "user");
    const entry: { id: string; ts: string; provider: string; model: string; firstUserMessage?: string } = {
      id,
      ts: start && start.type === "session_start" ? start.ts : "",
      provider: start && start.type === "session_start" ? start.provider : "unknown",
      model: start && start.type === "session_start" ? start.model : "unknown",
    };
    if (firstUser && firstUser.type === "message") {
      entry.firstUserMessage = firstUser.message.content.slice(0, 120);
    }
    return entry;
  });
}
