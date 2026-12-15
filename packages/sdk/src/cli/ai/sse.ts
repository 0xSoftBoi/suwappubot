/**
 * Minimal spec-correct Server-Sent Events parser over a byte stream.
 * Handles chunk boundaries inside lines and multi-byte characters, CR/LF/CRLF
 * line endings, multi-line `data:`, comments, and a trailing unterminated event.
 */
export interface SseEvent {
  event?: string;
  data: string;
}

/** Upper bound on one buffered line / one event (characters). */
const MAX_SSE_CHARS = 8 * 1024 * 1024;

export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let dataChars = 0;
  let event: string | undefined;
  let data: string[] = [];
  let sawField = false;

  const dispatch = (): SseEvent | undefined => {
    const out = sawField && data.length > 0 ? { event, data: data.join("\n") } : undefined;
    event = undefined;
    data = [];
    dataChars = 0;
    sawField = false;
    return out;
  };

  const handleLine = (line: string): SseEvent | undefined => {
    if (line === "") return dispatch();
    if (line.startsWith(":")) return undefined;
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? "" : line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      dataChars += value.length;
      if (dataChars > MAX_SSE_CHARS) throw new Error("stream event exceeded the size limit");
      data.push(value);
      sawField = true;
    } else if (field === "event") {
      event = value;
      sawField = true;
    }
    return undefined;
  };

  // A lone "\r" at the end of a chunk may be the first half of "\r\n"; hold it.
  const drain = function* (final: boolean): Generator<SseEvent> {
    for (;;) {
      const m = /\r\n|\n|\r/.exec(buf);
      if (!m) return;
      if (m[0] === "\r" && m.index === buf.length - 1 && !final) return;
      const line = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const ev = handleLine(line);
      if (ev) yield ev;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      yield* drain(false);
      // Only an unterminated line is left in `buf`; a hostile endpoint must not grow it forever.
      if (buf.length > MAX_SSE_CHARS) throw new Error("stream line exceeded the size limit");
    }
    buf += decoder.decode();
    yield* drain(true);
    if (buf.length > 0) {
      const ev = handleLine(buf);
      buf = "";
      if (ev) yield ev;
    }
    const last = dispatch();
    if (last) yield last;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    reader.releaseLock();
  }
}
