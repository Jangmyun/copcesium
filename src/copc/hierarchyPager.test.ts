import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Copc } from 'copc';
import type { CopcHierarchy } from './hierarchy';
import { TransferCounter } from './TransferCounter';

// The page parse itself is copc's; only the getter it is handed (status
// checks, idle timeout, abort) and the pager's retry bookkeeping are under
// test. The fake reads the page's range through the getter, like the real one.
const loadHierarchyPage = vi.fn(
  async (get: (begin: number, end: number) => Promise<Uint8Array>, page: Page) => {
    await get(page.pageOffset, page.pageOffset + page.pageLength);
    return {
      nodes: { '1-0-0-0': { pointCount: 10, pointDataOffset: 0, pointDataLength: 100 } },
      pages: {},
    };
  },
);
vi.mock('copc', () => ({
  Copc: {
    loadHierarchyPage: (...args: Parameters<typeof loadHierarchyPage>) =>
      loadHierarchyPage(...args),
  },
}));

const { HierarchyPager } = await import('./hierarchyPager');

interface Page {
  pageOffset: number;
  pageLength: number;
}

const PAGE = '1-0-0-0';
const fetchMock = vi.fn();

function makeHierarchy(): CopcHierarchy {
  return {
    copc: { header: { pointCount: 1_000_000 } } as unknown as Copc,
    nodes: { '0-0-0-0': { pointCount: 10, pointDataOffset: 0, pointDataLength: 100 } },
    pages: { [PAGE]: { pageOffset: 1000, pageLength: 32 } },
    maxDepth: 0,
    rootCenter: { x: 0, y: 0, z: 0 },
    rootHalfSize: 1,
    counter: new TransferCounter(),
  };
}

function okResponse() {
  return {
    status: 206,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(32),
  };
}

function statusResponse(status: number, retryAfter?: string) {
  return {
    status,
    headers: { get: (name: string) => (name === 'Retry-After' ? (retryAfter ?? null) : null) },
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

/** A fetch the server never answers; rejects only when its signal aborts. */
function hangingFetch(_url: string, init: { signal: AbortSignal }) {
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
}

function makePager(idleTimeoutMs?: number) {
  const hierarchy = makeHierarchy();
  const onLoaded = vi.fn();
  const onRetryDue = vi.fn();
  let destroyed = false;
  const pager = new HierarchyPager(
    'https://example.com/f.copc.laz',
    hierarchy,
    () => destroyed,
    onLoaded,
    onRetryDue,
    idleTimeoutMs,
  );
  const destroy = () => {
    destroyed = true;
    pager.destroy();
  };
  return { pager, hierarchy, onLoaded, onRetryDue, destroy };
}

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  fetchMock.mockReset();
  loadHierarchyPage.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('HierarchyPager', () => {
  it('merges a loaded page and drops its entry point', async () => {
    fetchMock.mockResolvedValue(okResponse());
    const { pager, hierarchy, onLoaded } = makePager();

    await pager.loadPage(PAGE);

    expect(hierarchy.nodes['1-0-0-0']).toBeDefined();
    expect(pager.pages[PAGE]).toBeUndefined();
    expect(pager.maxDepth).toBe(1);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });

  it('holds a failed page back until its backoff runs out, then asks for a pass', async () => {
    fetchMock.mockResolvedValueOnce(statusResponse(503)).mockResolvedValueOnce(okResponse());
    const { pager, onRetryDue, onLoaded } = makePager();

    await pager.loadPage(PAGE);
    expect(pager.pages[PAGE]).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);

    // Inside the 1 s backoff: a pass that rediscovers the page skips it.
    await vi.advanceTimersByTimeAsync(500);
    await pager.loadPage(PAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRetryDue).not.toHaveBeenCalled();

    // The timer is what brings a still, requestRenderMode camera back to it.
    await vi.advanceTimersByTimeAsync(500);
    expect(onRetryDue).toHaveBeenCalledTimes(1);
    await pager.loadPage(PAGE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });

  it('gives up on a settled 4xx after one attempt', async () => {
    fetchMock.mockResolvedValue(statusResponse(404));
    const { pager, onRetryDue } = makePager();

    await pager.loadPage(PAGE);

    expect(pager.pages[PAGE]).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRetryDue).not.toHaveBeenCalled();
  });

  it('retries a 429, waiting out its Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(statusResponse(429, '5')).mockResolvedValueOnce(okResponse());
    const { pager, onRetryDue, onLoaded } = makePager();

    await pager.loadPage(PAGE);
    expect(pager.pages[PAGE]).toBeDefined();
    expect(error).not.toHaveBeenCalled();

    // Past the 1 s page backoff, short of the 5 s the server asked for.
    await vi.advanceTimersByTimeAsync(4000);
    await pager.loadPage(PAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRetryDue).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(onRetryDue).toHaveBeenCalledTimes(1);
    await pager.loadPage(PAGE);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });

  it('gives up after MAX_PAGE_LOAD_ATTEMPTS transient failures', async () => {
    fetchMock.mockResolvedValue(statusResponse(503));
    const { pager } = makePager();

    for (let i = 0; i < 3; i++) {
      await pager.loadPage(PAGE);
      await vi.advanceTimersByTimeAsync(10_000);
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(pager.pages[PAGE]).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('ends a stalled page load as a retryable failure instead of leaving it pending', async () => {
    fetchMock.mockImplementationOnce(hangingFetch).mockResolvedValueOnce(okResponse());
    const { pager, onRetryDue, onLoaded } = makePager(1000);

    const load = pager.loadPage(PAGE);
    await vi.advanceTimersByTimeAsync(0);
    expect(pager.isPending(PAGE)).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    await load;
    expect(pager.isPending(PAGE)).toBe(false);
    expect(pager.pages[PAGE]).toBeDefined();
    expect(warn.mock.calls[0]![1]).toMatchObject({ name: 'TimeoutError' });

    await vi.advanceTimersByTimeAsync(1000);
    expect(onRetryDue).toHaveBeenCalledTimes(1);
    await pager.loadPage(PAGE);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });

  it('destroy() aborts an in-flight page load without counting it as a failure', async () => {
    fetchMock.mockImplementation(hangingFetch);
    const { pager, destroy } = makePager();

    const load = pager.loadPage(PAGE);
    await vi.advanceTimersByTimeAsync(0);
    destroy();
    await load;

    expect(pager.isPending(PAGE)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('destroy() drops a pending retry timer', async () => {
    fetchMock.mockResolvedValue(statusResponse(503));
    const { pager, onRetryDue, destroy } = makePager();

    await pager.loadPage(PAGE);
    destroy();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(onRetryDue).not.toHaveBeenCalled();
  });
});
