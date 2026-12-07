/**
 * The one Range GET both fetch paths share: sends `Range: bytes=begin-(end-1)`,
 * insists on `206`, and releases the body otherwise.
 */
import { RETRY_AFTER_MAX_MS } from './retryPolicy';

// How long one attempt may go without the server sending anything — the
// response headers, or the next chunk of the body — before it is abandoned.
// Measured from the last progress, not from the start, so a large response
// arriving slowly but steadily is never cut off; only a stalled connection
// is, which would otherwise hold a node fetch slot, or keep a hierarchy page
// marked as loading, indefinitely.
export const DEFAULT_IDLE_TIMEOUT_MS = 20_000;

/** Carries `status` so `isRetryable()` can tell a settled 4xx from a 5xx, and
 *  `retryAfterMs` when the server said how long to wait before asking again. */
export function httpStatusError(message: string, status: number, retryAfterMs?: number): Error {
  const err = new Error(message) as Error & { status: number; retryAfterMs?: number };
  err.status = status;
  if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
  return err;
}

/**
 * Reads the seconds form of a `Retry-After` header (`Retry-After: 30`), capped
 * at `RETRY_AFTER_MAX_MS` so one misbehaving server cannot park a retry for
 * hours. The HTTP-date form is not read; the caller's own backoff applies.
 */
export function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  return Math.min(Number(trimmed) * 1000, RETRY_AFTER_MAX_MS);
}

/**
 * Fetches one byte range and returns the `206` response. Anything else throws
 * `describe(status)`'s message via `httpStatusError`: a 200 means the server
 * ignored the Range header, and its body can be the whole file, so it is
 * cancelled rather than left streaming.
 */
export async function fetchPartial(
  url: string,
  begin: number,
  end: number,
  describe: (status: number) => string,
  signal?: AbortSignal,
  onHeaders?: () => void,
): Promise<Response> {
  const response = await fetch(url, {
    headers: { Range: `bytes=${begin}-${end - 1}` },
    ...(signal ? { signal } : {}),
  });
  onHeaders?.();
  if (response.status !== 206) {
    void response.body?.cancel().catch(() => {});
    const retryAfter = parseRetryAfterMs(response.headers?.get('Retry-After'));
    throw httpStatusError(describe(response.status), response.status, retryAfter);
  }
  return response;
}

function timeoutError(label: string, ms: number): Error {
  const err = new Error(`${label}: no data from the server for ${ms} ms`);
  err.name = 'TimeoutError';
  return err;
}

export interface ReadRangeOptions {
  /** Message for a non-206 answer; see `fetchPartial`. */
  describe: (status: number) => string;
  /** Prefix for the idle-timeout message, naming the caller. */
  label: string;
  idleTimeoutMs?: number;
  /** The caller's cancellation. An abort through it surfaces as the fetch's
   *  own `AbortError`, never as a timeout. */
  signal?: AbortSignal;
  /** Runs once the response headers arrive, whatever their status. */
  onHeaders?: () => void;
}

/**
 * One attempt at a Range Request, read to the end. It runs on its own
 * controller, which follows `signal` (the caller's cancellation) and also
 * fires when the server sends nothing for `idleTimeoutMs`. A stall then
 * surfaces as a retryable `TimeoutError`, not as the `AbortError` that tells
 * a caller's retry loop the result is no longer wanted. Returns the `206`
 * response (for its headers) and its body.
 */
export async function readRange(
  url: string,
  begin: number,
  end: number,
  options: ReadRangeOptions,
): Promise<{ response: Response; bytes: Uint8Array }> {
  const { signal, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS } = options;
  const controller = new AbortController();
  const follow = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', follow, { once: true });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  try {
    touch();
    const response = await fetchPartial(
      url,
      begin,
      end,
      options.describe,
      controller.signal,
      () => {
        options.onHeaders?.();
        touch();
      },
    );
    const bytes = await readBody(response, touch);
    return { response, bytes };
  } catch (err) {
    if (timedOut) throw timeoutError(options.label, idleTimeoutMs);
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', follow);
  }
}

/** Reads a response body chunk by chunk, calling `onProgress` for each, so
 *  the idle timer measures silence rather than total download time. */
async function readBody(response: Response, onProgress: () => void): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onProgress();
    chunks.push(value);
    length += value.length;
  }
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
