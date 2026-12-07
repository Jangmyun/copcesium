/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it, vi } from 'vitest';
import { WorkerPool, type WorkerRequest, type WorkerResponse } from './WorkerPool';

/** Minimal stand-in for a real Worker; the test drives replies/errors manually. */
class FakeWorker {
  onmessage: ((e: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  received: WorkerRequest[] = [];
  terminated = false;

  postMessage(data: WorkerRequest): void {
    this.received.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(response: Omit<WorkerResponse, 'id'>): void {
    const id = this.received[this.received.length - 1].id;
    this.onmessage?.({ data: { id, ...response } } as MessageEvent<WorkerResponse>);
  }

  fail(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

function makeFactory() {
  const fakeWorkers: FakeWorker[] = [];
  const factory = (): Worker => {
    const w = new FakeWorker();
    fakeWorkers.push(w);
    return w as unknown as Worker;
  };
  return { factory, fakeWorkers };
}

describe('WorkerPool', () => {
  it('dispatches a task to a worker and resolves with its result', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const promise = pool.run<string>('hello');
    expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'hello' }]);

    fakeWorkers[0].reply({ result: 'world' });
    await expect(promise).resolves.toBe('world');
  });

  it('runs at most `concurrency` tasks at once and queues the rest', () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 2);

    void pool.run('a');
    void pool.run('b');
    void pool.run('c');

    expect(fakeWorkers).toHaveLength(2);
    expect(fakeWorkers[0].received).toHaveLength(1);
    expect(fakeWorkers[1].received).toHaveLength(1);
  });

  it('reuses an idle worker for a queued task instead of spawning a new one', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const first = pool.run<string>('a');
    void pool.run<string>('b');
    expect(fakeWorkers).toHaveLength(1);
    expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'a' }]);

    fakeWorkers[0].reply({ result: 'a-done' });
    await expect(first).resolves.toBe('a-done');

    // the queued task should have been dispatched to the same (now idle) worker
    expect(fakeWorkers).toHaveLength(1);
    expect(fakeWorkers[0].received).toEqual([
      { id: 0, payload: 'a' },
      { id: 1, payload: 'b' },
    ]);
  });

  it('rejects the caller when the worker reports an error in its response', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const promise = pool.run('a');
    fakeWorkers[0].reply({ error: { name: 'RangeError', message: 'boom' } });

    await expect(promise).rejects.toThrow('boom');
  });

  it('rejects the caller when the worker fires onerror', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const promise = pool.run('a');
    fakeWorkers[0].fail('script crashed');

    await expect(promise).rejects.toThrow(/script crashed/);
  });

  it('replaces a crashed worker and lets the replacement pick up the next queued task', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const first = pool.run('a').catch(() => 'caught');
    const second = pool.run<string>('b');

    fakeWorkers[0].fail('script crashed');
    await first;

    expect(fakeWorkers[0].terminated).toBe(true);
    // A crashed worker must not stay in rotation — a fresh one takes its place.
    expect(fakeWorkers).toHaveLength(2);
    expect(fakeWorkers[1].received).toEqual([{ id: 1, payload: 'b' }]);

    fakeWorkers[1].reply({ result: 'b-done' });
    await expect(second).resolves.toBe('b-done');
  });

  it('gives up replacing a worker once the replacement limit is exceeded, instead of retrying forever', () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    for (let i = 0; i < 11; i++) {
      void pool.run('x').catch(() => {});
      fakeWorkers[fakeWorkers.length - 1].fail('boom');
    }

    // 1 initial worker + 10 replacements = 11 created; the 11th crash gives up
    // rather than spawning a 12th, leaving the pool permanently smaller.
    expect(fakeWorkers).toHaveLength(11);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('replacement limit'));

    errorSpy.mockRestore();
  });

  it('rejects a task that times out while a worker is processing it, and replaces that worker', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const promise = pool.run('a', [], 10);
    await expect(promise).rejects.toThrow(/timed out/);

    // Still stuck inside 'a', so it must not be handed the next task.
    expect(fakeWorkers[0].terminated).toBe(true);
    expect(fakeWorkers).toHaveLength(2);

    const second = pool.run<string>('b');
    expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'a' }]);
    expect(fakeWorkers[1].received).toEqual([{ id: 1, payload: 'b' }]);
    fakeWorkers[1].reply({ result: 'b-done' });
    await expect(second).resolves.toBe('b-done');
  });

  it('starts the timeout when a task reaches a worker, not while it waits in the queue', async () => {
    vi.useFakeTimers();
    try {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);

      void pool.run('a'); // occupies the only worker
      let settled = false;
      const queued = pool.run('b', [], 10);
      queued.then(
        () => (settled = true),
        () => (settled = true),
      );

      // Far longer than b's timeout, all of it spent queued behind 'a'.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
      expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'a' }]);

      fakeWorkers[0].reply({ result: 'a-done' }); // 'b' reaches the worker now
      expect(fakeWorkers[0].received).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(9);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(queued).rejects.toThrow(/timed out waiting for a worker response/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks an error the worker reported as its own, unlike a crash', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const reported = pool.run('a');
    fakeWorkers[0].reply({ error: { name: 'Error', message: 'corrupt chunk' } });
    await expect(reported).rejects.toMatchObject({ fromWorker: true, message: 'corrupt chunk' });

    const crashed = pool.run('b');
    fakeWorkers[0].fail('script crashed');
    const err = await crashed.catch((e: unknown) => e);
    expect((err as { fromWorker?: boolean }).fromWorker).toBeUndefined();
  });

  it('ignores a late response for a task that already timed out', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const promise = pool.run('a', [], 10);
    await expect(promise).rejects.toThrow(/timed out/);

    const second = pool.run<string>('b');
    // Stale reply for the already-timed-out task 'a' (id 0) from the worker
    // that was replaced, arriving after 'b' (id 1) went to its replacement.
    fakeWorkers[0].onmessage?.({ data: { id: 0, result: 'late-a' } } as MessageEvent<WorkerResponse>);

    fakeWorkers[1].reply({ result: 'b-done' });
    await expect(second).resolves.toBe('b-done');
  });

  it('ignores a stray message when no task is pending on that worker', () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);
    void pool;

    expect(() => {
      fakeWorkers[0].onmessage?.({ data: { id: 999, result: 'unexpected' } } as MessageEvent<WorkerResponse>);
    }).not.toThrow();
  });

  it('terminates all workers on destroy()', () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 3);

    pool.destroy();

    expect(fakeWorkers.every((w) => w.terminated)).toBe(true);
  });

  it('rejects in-flight and queued tasks on destroy()', async () => {
    const { factory } = makeFactory();
    const pool = new WorkerPool(factory, 1);

    const running = pool.run('a');
    const queued = pool.run('b');

    pool.destroy();

    await expect(running).rejects.toThrow(/destroyed/);
    await expect(queued).rejects.toThrow(/destroyed/);
  });

  it('rejects new run() calls after destroy() without touching any worker', async () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);
    pool.destroy();

    await expect(pool.run('a')).rejects.toThrow(/destroy/);
    expect(fakeWorkers[0].received).toHaveLength(0);
  });

  it('passes the transfer list through to postMessage', () => {
    const { factory, fakeWorkers } = makeFactory();
    const pool = new WorkerPool(factory, 1);
    const spy = vi.spyOn(fakeWorkers[0], 'postMessage');
    const buffer = new ArrayBuffer(8);

    void pool.run('a', [buffer]);

    expect(spy).toHaveBeenCalledWith({ id: 0, payload: 'a' }, [buffer]);
  });

  describe('cancel()', () => {
    it('rejects a still-queued task immediately, without sending anything to a worker', async () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);

      void pool.run('a'); // occupies the only worker
      const queued = pool.run('b');
      const caught = queued.catch((err) => err);

      queued.cancel();

      const err = await caught;
      expect(err.name).toBe('AbortError');
      expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'a' }]); // 'b' never dispatched
    });

    it('sends a cancel message to the worker running a dispatched task, and settles once it responds', async () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);

      const promise = pool.run('a');
      promise.cancel();

      expect(fakeWorkers[0].received).toEqual([{ id: 0, payload: 'a' }, { id: 0, cancel: true }]);

      // the task isn't settled just because cancel() was called — only once
      // the worker actually responds, same as any other in-flight task
      const err = { name: 'AbortError', message: 'The operation was aborted.' };
      fakeWorkers[0].reply({ error: err });
      await expect(promise).rejects.toThrow(err.message);

      // the worker is freed and reusable afterwards
      const second = pool.run<string>('b');
      expect(fakeWorkers[0].received).toEqual([
        { id: 0, payload: 'a' },
        { id: 0, cancel: true },
        { id: 1, payload: 'b' },
      ]);
      fakeWorkers[0].reply({ result: 'b-done' });
      await expect(second).resolves.toBe('b-done');
    });

    it('is a no-op once the task has already settled', async () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);

      const promise = pool.run('a');
      fakeWorkers[0].reply({ result: 'done' });
      await promise;

      expect(() => promise.cancel()).not.toThrow();
    });
  });

  describe('priority', () => {
    it('keeps FIFO order when every task has the default priority', () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);
      for (const p of ['a', 'b', 'c']) void pool.run(p);

      fakeWorkers[0].reply({ result: null });
      fakeWorkers[0].reply({ result: null });

      expect(fakeWorkers[0].received.map((r) => r.payload)).toEqual(['a', 'b', 'c']);
    });

    it('runs a higher-priority queued task first, and equal ones in submission order', () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);
      void pool.run('busy');
      void pool.run('prefetch-1', [], undefined, -1);
      void pool.run('visible-1');
      void pool.run('prefetch-2', [], undefined, -1);
      void pool.run('visible-2');

      for (let i = 0; i < 4; i++) fakeWorkers[0].reply({ result: null });

      expect(fakeWorkers[0].received.map((r) => r.payload)).toEqual([
        'busy',
        'visible-1',
        'visible-2',
        'prefetch-1',
        'prefetch-2',
      ]);
    });

    it('re-files a waiting task when its priority is raised', () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);
      void pool.run('busy');
      void pool.run('prefetch-1', [], undefined, -1);
      const turnedVisible = pool.run('prefetch-2', [], undefined, -1);
      turnedVisible.setPriority(0);

      for (let i = 0; i < 2; i++) fakeWorkers[0].reply({ result: null });

      expect(fakeWorkers[0].received.map((r) => r.payload)).toEqual(['busy', 'prefetch-2', 'prefetch-1']);
    });

    it('runs a lowered task after the ones that still outrank it', () => {
      const { factory, fakeWorkers } = makeFactory();
      const pool = new WorkerPool(factory, 1);
      void pool.run('busy');
      const later = pool.run('later');
      void pool.run('other');
      later.setPriority(-1);

      for (let i = 0; i < 2; i++) fakeWorkers[0].reply({ result: null });

      expect(fakeWorkers[0].received.map((r) => r.payload)).toEqual(['busy', 'other', 'later']);
    });
  });

  describe('timing', () => {
    it('reports the backlog and how long tasks waited for and ran on a worker', async () => {
      const { factory, fakeWorkers } = makeFactory();
      let t = 0;
      const pool = new WorkerPool(factory, 1, () => t);

      const first = pool.run('a'); // starts at t = 0
      const second = pool.run('b'); // queued at t = 0
      expect(pool.backlog).toBe(1);
      expect(pool.timing).toMatchObject({ waiting: 1, running: 1 });

      t = 40;
      fakeWorkers[0].reply({ result: null }); // a ran 40 ms; b starts after waiting 40 ms
      t = 100;
      fakeWorkers[0].reply({ result: null }); // b ran 60 ms
      await Promise.all([first, second]);

      expect(pool.backlog).toBe(0);
      expect(pool.timing).toEqual({ waiting: 0, running: 0, waitP50: 20, runP50: 50 });
    });

    it('does not count a cancelled or failed task as decoding work', async () => {
      const { factory, fakeWorkers } = makeFactory();
      let t = 0;
      const pool = new WorkerPool(factory, 1, () => t);

      const task = pool.run('a');
      task.cancel();
      t = 1;
      fakeWorkers[0].reply({ error: { name: 'AbortError', message: 'cancelled' } });
      await expect(task).rejects.toThrow('cancelled');

      expect(Number.isNaN(pool.timing.runP50)).toBe(true);
    });

    it('is empty before any task has run', () => {
      const { factory } = makeFactory();
      const pool = new WorkerPool(factory, 2);
      expect(pool.timing.waiting).toBe(0);
      expect(Number.isNaN(pool.timing.waitP50)).toBe(true);
    });
  });
});
