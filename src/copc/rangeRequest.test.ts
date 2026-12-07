import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPartial, httpStatusError, parseRetryAfterMs } from './rangeRequest';
import { backoffMs, isRetryable, retryAfterMs } from './retryPolicy';

afterEach(() => vi.unstubAllGlobals());

describe('fetchPartial', () => {
  it('sends the Range header and returns a 206 response', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(4), { status: 206 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchPartial('u', 10, 14, () => 'x');
    expect(res.status).toBe(206);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ headers: { Range: 'bytes=10-13' } });
  });

  it('throws the described error with status and cancels the body otherwise', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('whole', { status: 200 })),
    );
    await expect(fetchPartial('u', 0, 5, (s) => `got ${s}`)).rejects.toMatchObject({
      message: 'got 200',
      status: 200,
    });
  });
});

describe('Retry-After', () => {
  it('reads the seconds form and caps it', () => {
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs(' 0 ')).toBe(0);
    expect(parseRetryAfterMs('86400')).toBe(30_000);
  });

  it('ignores the HTTP-date form and junk', () => {
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBeUndefined();
    expect(parseRetryAfterMs('-1')).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });

  it('is carried on the error fetchPartial throws', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '2' } })),
    );
    const err = await fetchPartial('u', 0, 5, (s) => `got ${s}`).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 429, retryAfterMs: 2000 });
    expect(retryAfterMs(err)).toBe(2000);
  });
});

describe('isRetryable', () => {
  it('retries 5xx, 408, 429 and network failures', () => {
    for (const status of [500, 503, 408, 429]) {
      expect(isRetryable(httpStatusError('x', status))).toBe(true);
    }
    expect(isRetryable(new TypeError('Failed to fetch'))).toBe(true);
  });

  it('gives up on other 4xx, aborts and truncated bodies', () => {
    for (const status of [400, 403, 404, 416]) {
      expect(isRetryable(httpStatusError('x', status))).toBe(false);
    }
    const abort = new Error('a');
    abort.name = 'AbortError';
    expect(isRetryable(abort)).toBe(false);
    const truncated = new Error('t');
    truncated.name = 'TruncatedResponseError';
    expect(isRetryable(truncated)).toBe(false);
  });
});

describe('backoffMs', () => {
  it('doubles per failure', () => {
    expect([1, 2, 3].map((n) => backoffMs(250, n))).toEqual([250, 500, 1000]);
  });
});
