/** Retry policy shared by node Range Requests and hierarchy page loads. */

// Total attempts per node group.
export const MAX_NODE_ATTEMPTS = 3;
export const NODE_RETRY_BASE_MS = 250;

// Total attempts per hierarchy sub-page, with a longer base: a give-up there
// is permanent for the session.
export const MAX_PAGE_LOAD_ATTEMPTS = 3;
export const PAGE_RETRY_BASE_MS = 1000;

// Between LoD passes' retries of a node whose load failed outright (after
// RangeFetcher's own attempts). Without a delay the next pass, at most
// `debounceMs` later, would request it again, for as long as it stays selected.
export const NODE_LOAD_RETRY_BASE_MS = 1000;
export const NODE_LOAD_RETRY_MAX_MS = 30_000;
// Node or page failures further apart than this are separate incidents.
export const FAILURE_RESET_MS = 60_000;
// Longest `Retry-After` honoured. Past this the server's own backoff applies
// instead, so a misconfigured header cannot park a request for hours.
export const RETRY_AFTER_MAX_MS = 30_000;

/** Exponential backoff: `baseMs` after the first failure, doubling after. */
export function backoffMs(baseMs: number, failures: number): number {
  return baseMs * 2 ** (failures - 1);
}

/** Raised for a `206` whose body ended short of the range asked for: the
 *  range runs past the end of the file, which no retry will change. A
 *  connection dropped mid-body fails the read instead and stays retryable. */
export const TRUNCATED_RESPONSE_ERROR = 'TruncatedResponseError';

/** Whether a failed request is worth another attempt. Shared by node Range
 *  Requests and hierarchy page loads, so a settled 4xx (an answer that will
 *  never change) is classified the same way for both. */
export function isRetryable(err: unknown): boolean {
  const name = (err as Error).name;
  // A cancelled request must never be retried — `cancel()`/`destroy()` raise
  // this name precisely to say the result is no longer wanted.
  if (name === 'AbortError' || name === TRUNCATED_RESPONSE_ERROR) return false;
  const status = (err as { status?: number }).status;
  // No status means `fetch()` itself rejected (DNS failure, connection reset,
  // TLS error) rather than the server answering — transient often enough to
  // be worth another attempt. 408 and 429 are the two 4xx answers that say
  // "not now" rather than "never": a CDN throttling a burst of requests sends
  // 429, and giving up on it would drop a node or a whole hierarchy subtree
  // for the session.
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

/** The server's `Retry-After`, in ms, when the failure carried one. */
export function retryAfterMs(err: unknown): number {
  return (err as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0;
}
