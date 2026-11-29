export interface SSEMessage {
  event: string | undefined;
  data: string;
}

export interface BodyReadOptions {
  signal?: AbortSignal;
  idleTimeoutMs?: number;
}

/** Bound every body read, including stalls after HTTP headers. Always release the stream. */
export async function* readBody(body: ReadableStream<Uint8Array>, options: BodyReadOptions = {}): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const interrupted = new Promise<never>((_, reject) => {
          onAbort = () => reject(options.signal?.reason ?? new Error('Response cancelled'));
          options.signal?.addEventListener('abort', onAbort, { once: true });
          if (options.idleTimeoutMs !== undefined) timer = setTimeout(() => reject(new Error('Response body idle timeout')), options.idleTimeoutMs);
        });
        const { value, done } = await Promise.race([reader.read(), interrupted]);
        if (done) return;
        yield value;
      } finally {
        clearTimeout(timer);
        if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      }
    }
  } finally {
    // A broken transport's cancel promise may itself never settle.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Minimal Server-Sent Events parser (WHATWG spec subset: `data`, `event`, comments, all three line endings).
 * Handles events and line breaks split across network chunks.
 */
export async function* parseSSE(body: ReadableStream<Uint8Array>, options: BodyReadOptions = {}): AsyncGenerator<SSEMessage> {
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;

  function* processLine(line: string): Generator<SSEMessage> {
    if (line === '') {
      if (data.length > 0) yield { event, data: data.join('\n') };
      data = [];
      event = undefined;
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
  }

  for await (const value of readBody(body, options)) {
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const match = /\r\n|\n|\r/.exec(buffer);
      if (!match) break;
      // A lone trailing \r may be the first half of \r\n — wait for the next chunk.
      if (match[0] === '\r' && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      yield* processLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer) yield* processLine(buffer.replace(/\r$/, ''));
  yield* processLine('');
}
