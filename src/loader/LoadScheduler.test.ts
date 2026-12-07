/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun), 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadScheduler, type LoadSchedulerDeps } from './LoadScheduler';

// A fetch that never resolves until cancelled, so a load stays pending.
function makeScheduler(prefetchLookaheadMs: number | undefined) {
  const cancel = vi.fn();
  const fetch = vi.fn(() => Object.assign(new Promise<Uint8Array>(() => {}), { cancel }));
  const scheduler = new LoadScheduler({
    options: {
      decodeBackpressure: false,
      prefetchIdleOnly: false,
      proj: 'EPSG:4326',
      projDef: null,
      geoidOffset: 0,
      zFactor: 1,
      prefetchLookaheadMs,
    },
    nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
    rangeFetcher: { fetch },
    workerPool: { concurrency: 5, backlog: 0 },
    nodeCache: { peek: () => undefined },
    stages: { record: () => {} },
    isDestroyed: () => false,
    isSelected: () => false,
  } as unknown as LoadSchedulerDeps);
  scheduler.commit(new Set(), [], new Set(['k'])); // starts the prefetch load of "k"
  return { scheduler, cancel };
}

describe('LoadScheduler prefetch cancel grace', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps a briefly-dropped prefetch load and cancels it after the grace period', () => {
    const { scheduler, cancel } = makeScheduler(250);
    expect(scheduler.isPending('k')).toBe(true);

    scheduler.cancelStale(new Set(), new Set()); // first absence starts the clock
    vi.advanceTimersByTime(200);
    scheduler.cancelStale(new Set(), new Set());
    expect(cancel).not.toHaveBeenCalled();

    scheduler.cancelStale(new Set(), new Set(['k'])); // back in the set: clock resets
    vi.advanceTimersByTime(200);
    scheduler.cancelStale(new Set(), new Set());
    vi.advanceTimersByTime(200);
    scheduler.cancelStale(new Set(), new Set());
    expect(cancel).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200); // 400 ms absent
    scheduler.cancelStale(new Set(), new Set());
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels immediately when the option is off', () => {
    const { scheduler, cancel } = makeScheduler(undefined);
    scheduler.cancelStale(new Set(), new Set());
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

// With pinned nodes filling the cache, a prefetched node was evicted on
// arrival and fetched again by the next pass, without end.
describe('LoadScheduler prefetch with a full cache', () => {
  it('does not prefetch while pinned nodes fill the cache', () => {
    const fetch = vi.fn(() => Object.assign(new Promise<Uint8Array>(() => {}), { cancel: vi.fn() }));
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: { fetch },
      workerPool: { concurrency: 5, backlog: 0 },
      nodeCache: { peek: () => undefined, pinnedFull: true },
      stages: { record: () => {} },
      isDestroyed: () => false,
      isSelected: () => false,
    } as unknown as LoadSchedulerDeps);
    scheduler.commit(new Set(), [], new Set(['k']));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('LoadScheduler eye-dome lighting', () => {
  it('hands the shared EDL to every node primitive it creates', async () => {
    const loadNode = await import('./loadNode');
    const primitive = { show: false, destroy: vi.fn() };
    const create = vi.spyOn(loadNode, 'createNodePrimitive').mockResolvedValue(primitive as never);
    const edl = {};
    const done = Object.assign(Promise.resolve(new Uint8Array(1)), { cancel: () => {} });
    const decoded = Object.assign(Promise.resolve({ pointCount: 1, maxIntensity: 0 }), {
      cancel: () => {},
    });
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        preUploadHidden: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      viewer: { scene: { primitives: { add: vi.fn() }, requestRender: vi.fn() } },
      copc: { header: { min: [0, 0, 0], max: [0, 0, 1] } },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: { fetch: () => done },
      workerPool: { run: () => decoded },
      nodeCache: { set: vi.fn() },
      stages: { record: () => {} },
      style: { style: {}, growAutoIntensityRange: () => {}, growColorRange: () => {} },
      edl,
      getSphere: () => ({}),
      isDestroyed: () => false,
      isSelected: () => true,
    } as unknown as LoadSchedulerDeps);

    await scheduler.load('k');

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][4]).toMatchObject({ edl });
    create.mockRestore();
  });
});

describe('LoadScheduler GPU init failure', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // A node whose upload failed used to stay cached, undrawn, until LRU
  // pushed it out: a hole on screen for as long as the view stayed put.
  it('drops the node from the cache and backs off before loading it again', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const loadNode = await import('./loadNode');
    const primitive = { show: false, destroy: vi.fn() };
    const create = vi.spyOn(loadNode, 'createNodePrimitive').mockResolvedValue(primitive as never);
    const cached = new Map<string, { primitive: unknown }>();
    const nodeCache = {
      set: vi.fn((key: string, node: { primitive: unknown }) => cached.set(key, node)),
      peek: (key: string) => cached.get(key),
      delete: vi.fn((key: string) => cached.delete(key)),
    };
    const requestRender = vi.fn();
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        preUploadHidden: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      viewer: { scene: { primitives: { add: vi.fn() }, requestRender } },
      copc: { header: { min: [0, 0, 0], max: [0, 0, 1] } },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: {
        fetch: () => Object.assign(Promise.resolve(new Uint8Array(1)), { cancel: () => {} }),
      },
      workerPool: {
        run: () =>
          Object.assign(Promise.resolve({ pointCount: 1, maxIntensity: 0 }), { cancel: () => {} }),
      },
      nodeCache,
      stages: { record: () => {} },
      style: { style: {}, growAutoIntensityRange: () => {}, growColorRange: () => {} },
      getSphere: () => ({}),
      isDestroyed: () => false,
      isSelected: () => true,
      onSettled: () => {},
    } as unknown as LoadSchedulerDeps);
    const failUpload = async () => {
      await scheduler.load('k');
      const gpu = create.mock.lastCall![4] as { onGpuInitFailed: (err: unknown) => void };
      gpu.onGpuInitFailed(new Error('context lost'));
      await Promise.resolve(); // the drop waits out the frame in a microtask
    };

    await failUpload();
    expect(nodeCache.delete).toHaveBeenCalledExactlyOnceWith('k');
    expect(scheduler.isHeldBack('k')).toBe(true);
    requestRender.mockClear();
    vi.advanceTimersByTime(1000);
    expect(scheduler.isHeldBack('k')).toBe(false);
    expect(requestRender).toHaveBeenCalled();

    // Failing again doubles the wait: a successful decode does not reset it.
    await failUpload();
    vi.advanceTimersByTime(1000);
    expect(scheduler.isHeldBack('k')).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(scheduler.isHeldBack('k')).toBe(false);

    // Only a node that reached the GPU clears the streak.
    await scheduler.load('k');
    const onGpuInit = create.mock.lastCall![3] as (start: number, end: number) => void;
    onGpuInit(0, 1);
    await failUpload();
    vi.advanceTimersByTime(1000);
    expect(scheduler.isHeldBack('k')).toBe(false);
  });
});

describe('LoadScheduler compressed-bytes cache', () => {
  // Decode ends the load with an AbortError, so only the fetch path is exercised.
  function makeLoader(cached: Uint8Array | undefined) {
    const fetch = vi.fn(() =>
      Object.assign(Promise.resolve(new Uint8Array([1, 2, 3])), { cancel: vi.fn() }),
    );
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const run = vi.fn(() => Object.assign(Promise.reject(abort), { cancel: vi.fn() }));
    const compressedBytes = { get: vi.fn(() => cached), set: vi.fn() };
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      copc: { header: { min: [0, 0, 0], max: [1, 1, 1] }, eb: [] },
      nodes: { k: { pointCount: 1, pointDataOffset: 10, pointDataLength: 3 } },
      rangeFetcher: { fetch },
      workerPool: { concurrency: 5, backlog: 0, run },
      nodeCache: { peek: () => undefined },
      compressedBytes,
      stages: { record: () => {} },
      isDestroyed: () => false,
      isSelected: () => false,
    } as unknown as LoadSchedulerDeps);
    return { scheduler, fetch, run, compressedBytes };
  }

  it('decodes a cached node without a request', async () => {
    const { scheduler, fetch, run, compressedBytes } = makeLoader(new Uint8Array([9, 9, 9]));
    await scheduler.load('k');
    expect(fetch).not.toHaveBeenCalled();
    expect(compressedBytes.set).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.compressedHits).toBe(1);
  });

  it('fetches and stores a node the cache does not have', async () => {
    const { scheduler, fetch, compressedBytes } = makeLoader(undefined);
    await scheduler.load('k');
    expect(fetch).toHaveBeenCalledWith(10, 13);
    expect(compressedBytes.set).toHaveBeenCalledWith('k', new Uint8Array([1, 2, 3]));
    expect(scheduler.compressedHits).toBe(0);
  });
});

// Under decodeBackpressure a prefetch load decodes at priority -1. A pass
// that then selects the node skips it as pending, so it used to keep that
// priority and decode after every other node on screen.
describe('LoadScheduler prefetch load turned visible', () => {
  function makePrefetching() {
    let resolveFetch!: (bytes: Uint8Array) => void;
    const fetch = vi.fn(() =>
      Object.assign(new Promise<Uint8Array>((r) => (resolveFetch = r)), { cancel: vi.fn() }),
    );
    const setPriority = vi.fn();
    const run = vi.fn(() => Object.assign(new Promise(() => {}), { cancel: vi.fn(), setPriority }));
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: true,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      copc: { header: { min: [0, 0, 0], max: [1, 1, 1] }, eb: [] },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: { fetch },
      workerPool: { concurrency: 5, backlog: 0, run },
      nodeCache: { peek: () => undefined },
      stages: { record: () => {} },
      isDestroyed: () => false,
      isSelected: () => true,
    } as unknown as LoadSchedulerDeps);
    scheduler.commit(new Set(), [], new Set(['k'])); // prefetch load of "k"
    return { scheduler, run, setPriority, resolveFetch: (b: Uint8Array) => resolveFetch(b) };
  }

  it('decodes at visible priority when selected while still fetching', async () => {
    const { scheduler, run, resolveFetch } = makePrefetching();
    scheduler.commit(new Set(['k']), [], new Set());
    resolveFetch(new Uint8Array(1));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect((run.mock.calls[0] as unknown[]).length).toBe(2); // no priority argument: 0
  });

  it('raises a waiting decode when selected while decoding', async () => {
    const { scheduler, run, setPriority, resolveFetch } = makePrefetching();
    resolveFetch(new Uint8Array(1));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect((run.mock.calls[0] as unknown[])[3]).toBe(-1);

    scheduler.commit(new Set(['k']), [], new Set());
    expect(setPriority).toHaveBeenCalledWith(0);
  });

  it('leaves a prefetch load alone while it stays prefetch', async () => {
    const { scheduler, setPriority, resolveFetch } = makePrefetching();
    resolveFetch(new Uint8Array(1));
    await Promise.resolve();
    scheduler.commit(new Set(), [], new Set(['k']));
    expect(setPriority).not.toHaveBeenCalled();
  });
});

// A node whose load failed used to be requested again by the very next pass,
// for as long as it stayed selected; under requestRenderMode nothing rendered
// that pass at all, so a failed or cancelled node could stay missing.
describe('LoadScheduler failed and cancelled loads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeFailing(error: Error) {
    const fetch = vi.fn(() => Object.assign(Promise.reject(error), { cancel: vi.fn() }));
    const requestRender = vi.fn();
    const onSettled = vi.fn();
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      viewer: { scene: { requestRender } },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: { fetch },
      workerPool: { concurrency: 5, backlog: 0 },
      nodeCache: { peek: () => undefined },
      stages: { record: () => {} },
      isDestroyed: () => false,
      isSelected: () => true,
      onSettled,
    } as unknown as LoadSchedulerDeps);
    scheduler.commit(new Set(['k']), [], new Set());
    return { scheduler, fetch, requestRender, onSettled };
  }

  it('holds a failed node back for a doubling delay, then asks for a frame', async () => {
    const { scheduler, requestRender, onSettled } = makeFailing(new Error('network'));
    await scheduler.load('k');
    expect(scheduler.isHeldBack('k')).toBe(true);
    requestRender.mockClear();
    onSettled.mockClear();

    vi.advanceTimersByTime(999);
    expect(scheduler.isHeldBack('k')).toBe(true);
    expect(requestRender).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(scheduler.isHeldBack('k')).toBe(false);
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);

    await scheduler.load('k'); // second failure in a row: 2 s
    vi.advanceTimersByTime(1999);
    expect(scheduler.isHeldBack('k')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(scheduler.isHeldBack('k')).toBe(false);
  });

  it('logs the first failure of a streak only', async () => {
    const { scheduler } = makeFailing(new Error('network'));
    await scheduler.load('k');
    vi.advanceTimersByTime(1000);
    await scheduler.load('k');
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('gives up for good on an error no retry can fix', async () => {
    const { scheduler, requestRender } = makeFailing(
      Object.assign(new Error('gone'), { status: 404 }),
    );
    await scheduler.load('k');
    requestRender.mockClear();
    vi.advanceTimersByTime(120_000);
    expect(scheduler.isHeldBack('k')).toBe(true);
    expect(requestRender).not.toHaveBeenCalled();
  });

  function makeDecodeFailing(error: Error) {
    const fetch = vi.fn(() => Object.assign(Promise.resolve(new Uint8Array(1)), { cancel: vi.fn() }));
    const run = vi.fn(() =>
      Object.assign(Promise.reject(error), { cancel: vi.fn(), setPriority: vi.fn() }),
    );
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      viewer: { scene: { requestRender: vi.fn() } },
      copc: { header: { min: [0, 0, 0], max: [0, 0, 1] } },
      nodes: { k: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      rangeFetcher: { fetch },
      workerPool: { concurrency: 5, backlog: 0, run },
      nodeCache: { peek: () => undefined },
      stages: { record: () => {} },
      isDestroyed: () => false,
      isSelected: () => true,
    } as unknown as LoadSchedulerDeps);
    return { scheduler, run };
  }

  it('gives up for good when the decoder itself throws on the node', async () => {
    // How WorkerPool rejects with an error the worker reported (a corrupt chunk).
    const corrupt = Object.assign(new Error('Invalid chunk'), { fromWorker: true });
    const { scheduler } = makeDecodeFailing(corrupt);
    await scheduler.load('k');
    vi.advanceTimersByTime(120_000);
    expect(scheduler.isHeldBack('k')).toBe(true);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Giving up on node "k"'),
      corrupt,
    );
  });

  it('retries a worker-reported init or allocation failure', async () => {
    for (const name of ['WorkerInitError', 'RangeError']) {
      const err = Object.assign(new Error('transient'), { name, fromWorker: true });
      const { scheduler } = makeDecodeFailing(err);
      await scheduler.load('k');
      expect(scheduler.isHeldBack('k'), name).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(scheduler.isHeldBack('k'), name).toBe(false);
    }
  });

  it('retries a decode that timed out or lost its worker', async () => {
    const timeout = new Error('WorkerPool: task timed out waiting for a worker response');
    const { scheduler } = makeDecodeFailing(timeout);
    await scheduler.load('k');
    expect(scheduler.isHeldBack('k')).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(scheduler.isHeldBack('k')).toBe(false);
  });

  it('keeps a held-back node out of prefetch', async () => {
    const { scheduler, fetch } = makeFailing(new Error('network'));
    await scheduler.load('k');
    fetch.mockClear();
    scheduler.commit(new Set(), [], new Set(['k']));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks for a frame when a cancelled load is still selected', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const { scheduler, requestRender } = makeFailing(abort);
    await scheduler.load('k');
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(scheduler.isHeldBack('k')).toBe(false);
  });
});

describe('LoadScheduler.destroy', () => {
  it('cancels every load in flight, fetching or decoding', async () => {
    const fetchCancel = vi.fn();
    const decodeCancel = vi.fn();
    const fetch = vi.fn((begin: number) =>
      begin === 0
        ? Object.assign(Promise.resolve(new Uint8Array(1)), { cancel: vi.fn() })
        : Object.assign(new Promise<Uint8Array>(() => {}), { cancel: fetchCancel }),
    );
    const run = vi.fn(() =>
      Object.assign(new Promise(() => {}), { cancel: decodeCancel, setPriority: vi.fn() }),
    );
    let destroyed = false;
    const scheduler = new LoadScheduler({
      options: {
        decodeBackpressure: false,
        prefetchIdleOnly: false,
        proj: 'EPSG:4326',
        projDef: null,
        geoidOffset: 0,
        zFactor: 1,
      },
      viewer: { scene: { requestRender: vi.fn() } },
      copc: { header: { min: [0, 0, 0], max: [0, 0, 1] } },
      nodes: {
        decoding: { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 },
        fetching: { pointCount: 1, pointDataOffset: 1, pointDataLength: 1 },
      },
      rangeFetcher: { fetch },
      // Shared with other data sources, so nobody else cancels its queue.
      workerPool: { concurrency: 5, backlog: 0, run },
      nodeCache: { peek: () => undefined },
      stages: { record: () => {} },
      isDestroyed: () => destroyed,
      isSelected: () => true,
    } as unknown as LoadSchedulerDeps);

    void scheduler.load('decoding');
    void scheduler.load('fetching');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

    destroyed = true;
    scheduler.destroy();
    expect(decodeCancel).toHaveBeenCalledTimes(1);
    expect(fetchCancel).toHaveBeenCalledTimes(1);
  });
});
