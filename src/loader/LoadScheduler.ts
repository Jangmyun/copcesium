/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 김선교 (seongyooo), 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

/**
 * Decides which nodes get fetched and decoded, and when: the loads for the
 * current selection, the prefetch of nodes just outside the frustum, the
 * decode-backpressure deferral, and the cancellation of loads the camera has
 * moved past. Each load runs fetch, then decode, then GPU upload, and lands
 * in the node cache. `CopcDataSource` calls in once per LoD pass.
 */
import type * as Cesium from 'cesium';
import type { Copc, Hierarchy } from 'copc';
import type { CompressedBytesCache } from '../cache/CompressedBytesCache';
import type { NodeCache } from '../cache/NodeCache';
import type { RangeFetcher } from '../copc/RangeFetcher';
import type { CopcDataSourceOptions, NodeRenderData } from '../types';
import { StageTimer } from '../util/StageTimer';
import type { StyleController } from '../renderer/StyleController';
import type { EyeDomeLighting } from '../renderer/EyeDomeLighting';
import type { WorkerPool, WorkerReportedError } from '../worker/WorkerPool';
import type { NodeConversionPayload } from '../worker/messages';
import { createNodePrimitive } from './loadNode';
import { GpuInitBudget } from '../renderer/GpuInitBudget';
import {
  backoffMs,
  FAILURE_RESET_MS,
  isRetryable,
  NODE_LOAD_RETRY_BASE_MS,
  NODE_LOAD_RETRY_MAX_MS,
} from '../copc/retryPolicy';

// Below the default 0 visible nodes decode at, so under `decodeBackpressure`
// a prefetched node never takes a worker ahead of one on screen.
const PREFETCH_DECODE_PRIORITY = -1;

// With `prefetchLookaheadMs`, a pending prefetch load that fell out of the
// prefetch set survives this long before it is cancelled. The predicted view
// wobbles from pass to pass, and a half-downloaded node is worth keeping if
// the camera swings back within a few frames.
const PREFETCH_CANCEL_GRACE_MS = 300;

/** Worker-reported errors that say nothing about the node's bytes: laz-perf
 *  failing to initialise (the worker retries init on its next task) and a
 *  `RangeError`, which is how a failed buffer allocation surfaces. */
const TRANSIENT_WORKER_ERRORS = new Set(['WorkerInitError', 'RangeError']);

/** The decoder itself threw on this node's bytes (a corrupt chunk, say), which
 *  a retry would only repeat. A timeout or a crashed worker is the pool's own
 *  error, and the names in `TRANSIENT_WORKER_ERRORS` are the worker's
 *  environment rather than the data; all of those stay retryable. */
function isDecodeError(err: unknown): err is WorkerReportedError {
  const e = err as Partial<WorkerReportedError> | null;
  return e?.fromWorker === true && !TRANSIENT_WORKER_ERRORS.has(e.name ?? '');
}

function nodeRetryDelayMs(failures: number): number {
  return Math.min(backoffMs(NODE_LOAD_RETRY_BASE_MS, failures), NODE_LOAD_RETRY_MAX_MS);
}

/** The option fields the scheduler reads; the live options object is passed in. */
export type LoadSchedulerOptions = Required<
  Pick<
    CopcDataSourceOptions,
    | 'decodeBackpressure'
    | 'prefetchIdleOnly'
    | 'preUploadHidden'
    | 'quantizePositions'
    | 'proj'
    | 'projDef'
    | 'geoidOffset'
    | 'zFactor'
  >
> &
  Pick<CopcDataSourceOptions, 'maxGpuInitsPerFrame' | 'prefetchLookaheadMs'>;

export interface LoadSchedulerDeps {
  options: LoadSchedulerOptions;
  viewer: Cesium.Viewer;
  copc: Copc;
  nodes: Hierarchy.Node.Map;
  rangeFetcher: RangeFetcher;
  workerPool: WorkerPool;
  nodeCache: NodeCache;
  /** Compressed point data kept past eviction; a hit skips the request. */
  compressedBytes?: CompressedBytesCache;
  stages: StageTimer;
  style: StyleController;
  /** Shared by every node primitive; see `CopcDataSourceOptions.eyeDomeLighting`. */
  edl?: EyeDomeLighting;
  /** A node's sphere without `heightOffset`, which its primitive applies itself. */
  getSphere: (key: string) => Cesium.BoundingSphere;
  isDestroyed: () => boolean;
  /** Whether the current selection includes `key`; read when a node finishes loading. */
  isSelected: (key: string) => boolean;
  /** Called when a load ends for any reason: cached, failed, or cancelled. */
  onSettled?: () => void;
}

export class LoadScheduler {
  private readonly _pendingKeys = new Set<string>();
  private readonly _cancels = new Map<string, () => void>();
  /** The last LoD pass's selection and prefetch candidates, kept so
   *  `dispatchPrefetch()` can run again when a load finishes. */
  private _wantedKeys = new Set<string>();
  private _prefetchCandidates = new Set<string>();
  /** Under `decodeBackpressure`: loads of `_wantedKeys` held back because the
   *  decode queue was full, in selection order. */
  private _deferredLoads: string[] = [];
  /** Pending loads started as prefetch, and when each was first seen outside the prefetch set. */
  private readonly _prefetchLoads = new Set<string>();
  private readonly _absentSince = new Map<string, number>();
  /** Raises a pending prefetch load's decode to visible priority (see `commit`). */
  private readonly _promote = new Map<string, () => void>();
  /** Nodes whose last load failed, until one succeeds: how many times in a
   *  row, when last, and whether the error can never clear (a settled 4xx). */
  private readonly _failures = new Map<string, { count: number; at: number; permanent: boolean }>();

  private readonly _o: LoadSchedulerOptions;
  /** Shared per-frame upload cap; null when `maxGpuInitsPerFrame` is unset. */
  private readonly _gpuBudget: GpuInitBudget | null;
  private readonly _viewer: Cesium.Viewer;
  private readonly _copc: Copc;
  private readonly _nodes: Hierarchy.Node.Map;
  private readonly _fetcher: RangeFetcher;
  private readonly _pool: WorkerPool;
  private readonly _cache: NodeCache;
  private readonly _compressed: CompressedBytesCache | null;
  private _compressedHits = 0;
  private readonly _stages: StageTimer;
  private readonly _style: StyleController;
  private readonly _edl: EyeDomeLighting | undefined;
  private readonly _getSphere: (key: string) => Cesium.BoundingSphere;
  private readonly _isDestroyed: () => boolean;
  private readonly _isSelected: (key: string) => boolean;
  private readonly _onSettled: () => void;

  constructor(deps: LoadSchedulerDeps) {
    this._o = deps.options;
    this._gpuBudget =
      deps.options.maxGpuInitsPerFrame === undefined
        ? null
        : new GpuInitBudget(Math.max(1, deps.options.maxGpuInitsPerFrame), () =>
            deps.viewer.scene.requestRender(),
          );
    this._viewer = deps.viewer;
    this._copc = deps.copc;
    this._nodes = deps.nodes;
    this._fetcher = deps.rangeFetcher;
    this._pool = deps.workerPool;
    this._cache = deps.nodeCache;
    this._compressed = deps.compressedBytes ?? null;
    this._stages = deps.stages;
    this._style = deps.style;
    this._edl = deps.edl;
    this._getSphere = deps.getSphere;
    this._isDestroyed = deps.isDestroyed;
    this._isSelected = deps.isSelected;
    this._onSettled = deps.onSettled ?? (() => {});
  }

  /** Loads served from the compressed-bytes cache instead of a request. */
  get compressedHits(): number {
    return this._compressedHits;
  }

  get pendingCount(): number {
    return this._pendingKeys.size;
  }

  get deferredCount(): number {
    return this._deferredLoads.length;
  }

  /**
   * Cancels every load still in flight, fetch or decode. A pool shared with
   * other data sources outlives this one, so tasks still queued in it would
   * otherwise run (and hold its workers) for nobody.
   */
  destroy(): void {
    for (const key of [...this._cancels.keys()]) this._cancels.get(key)?.();
    this._deferredLoads = [];
    this._prefetchCandidates = new Set();
    this._wantedKeys = new Set();
  }

  isPending(key: string): boolean {
    return this._pendingKeys.has(key);
  }

  /** Whether `key` must not be loaded yet: its last load failed and its
   *  backoff has not run out, or it failed in a way no retry can fix. */
  isHeldBack(key: string, now: number = performance.now()): boolean {
    const failure = this._failures.get(key);
    if (!failure) return false;
    return failure.permanent || now - failure.at < nodeRetryDelayMs(failure.count);
  }

  /**
   * Records what the pass just decided and starts prefetch. `deferred` and
   * `prefetchCandidates` replace the previous ones, not append: keys the
   * camera has since moved past must not be loaded later just because they
   * were once deferred.
   */
  commit(wanted: Set<string>, deferred: string[], prefetchCandidates: Set<string>): void {
    // A prefetch load the camera has now turned to is a visible load: the
    // pass skipped it as pending, so without this its decode would still
    // wait behind every other visible node.
    for (const [key, promote] of this._promote) if (wanted.has(key)) promote();
    this._wantedKeys = wanted;
    this._deferredLoads = deferred;
    this._prefetchCandidates = prefetchCandidates;
    this.dispatchPrefetch();
  }

  /**
   * Prefetch candidates never set `show` — they're outside the actual frustum
   * — and only get a request once the visible loads have already claimed
   * their slots, so a pan never waits on prefetch traffic for the detail it
   * needs right now (#212).
   *
   * Claiming slots first is not enough on a link that is bandwidth-bound
   * rather than latency-bound: a prefetch request that starts while visible
   * loads are still downloading takes its share of the bytes, and every
   * visible node arrives that much later. With `prefetchIdleOnly`, prefetch
   * waits until no load for the current selection is still pending, and
   * `load()` calls back here when the last one finishes, so prefetch
   * still runs in the pauses between camera moves without another LoD pass.
   *
   * Every prefetch rule is decided here, in `_prefetchBlocked()`, and the
   * rules only ever add conditions: with both `prefetchIdleOnly` and
   * `decodeBackpressure` on, prefetch waits until *both* the visible loads
   * have finished and the decode queue is empty. Neither option can let
   * prefetch through when the other holds it back.
   */
  dispatchPrefetch(): void {
    if (this._prefetchBlocked()) return;
    const concurrency = this._pool.concurrency;
    const priority = this._o.decodeBackpressure ? PREFETCH_DECODE_PRIORITY : 0;
    for (const key of this._prefetchCandidates) {
      if (this._pendingKeys.size >= concurrency) break;
      if (this._cache.peek(key)) continue;
      if (this._pendingKeys.has(key) || this.isHeldBack(key)) continue;
      this._prefetchLoads.add(key);
      void this.load(key, priority);
    }
  }

  /** True while any enabled prefetch rule holds prefetch back. */
  private _prefetchBlocked(): boolean {
    // No room a prefetched node could keep: it would be evicted on arrival,
    // re-dispatched by the next pass, and fetched and decoded again, forever.
    if (this._cache.pinnedFull) return true;
    if (this._o.decodeBackpressure && this._pool.backlog > 0) return true;
    if (this._o.prefetchIdleOnly) {
      for (const key of this._pendingKeys) if (this._wantedKeys.has(key)) return true;
    }
    return false;
  }

  /**
   * True when a full round of decoding (one task per worker) is already
   * waiting for a worker. Downloads are then outrunning the CPU: another
   * node fetched now would only wait in the decode queue, holding bandwidth
   * and memory that the next view's nodes could have used, and be cancelled
   * outright if the camera moves on first.
   */
  decodeBound(): boolean {
    return this._pool.backlog >= this._pool.concurrency;
  }

  /** Under decode backpressure, starts deferred loads still wanted by the
   *  current selection, at most as many as the decode queue has room for in
   *  one round, so they go out in one tick and their ranges can still merge. */
  private _drainDeferredLoads(): void {
    let room = this._pool.concurrency - this._pool.backlog;
    while (room > 0 && this._deferredLoads.length > 0) {
      const key = this._deferredLoads.shift()!;
      if (
        !this._wantedKeys.has(key) ||
        this._cache.peek(key) ||
        this._pendingKeys.has(key) ||
        this.isHeldBack(key)
      )
        continue;
      void this.load(key);
      room--;
    }
  }

  /** A load still in flight for a key the camera has since moved past is
   *  decoding data nobody will show; cancel it so its worker slot frees up
   *  for the current selection instead (#86). `newPrefetchKeys` is included
   *  so a pending prefetch load isn't cancelled just for being outside the
   *  actual frustum — that's exactly what makes it a prefetch candidate.
   *  With `prefetchLookaheadMs`, a prefetch load gets `PREFETCH_CANCEL_GRACE_MS`
   *  of grace before it is cancelled; `now` is injectable for tests. */
  cancelStale(
    newSelectedKeys: Set<string>,
    newPrefetchKeys: Set<string>,
    now: number = performance.now(),
  ): void {
    const grace = !!this._o.prefetchLookaheadMs && this._o.prefetchLookaheadMs > 0;
    for (const key of this._pendingKeys) {
      if (newSelectedKeys.has(key) || newPrefetchKeys.has(key)) {
        this._absentSince.delete(key);
        continue;
      }
      if (grace && this._prefetchLoads.has(key) && !this._wantedKeys.has(key)) {
        const since = this._absentSince.get(key);
        if (since === undefined) {
          this._absentSince.set(key, now);
          continue;
        }
        if (now - since <= PREFETCH_CANCEL_GRACE_MS) continue;
      }
      this._cancels.get(key)?.();
    }
  }

  /**
   * A failed load holds the node back from later passes, with the delay
   * doubling per failure in a row (`isHeldBack`); a settled 4xx or an error
   * the decoder raised on the node's bytes holds it back for good. When the delay runs out, a frame is requested so a pass picks it
   * up even under `requestRenderMode`. Logged on the first failure and on
   * giving up, not on every retry.
   */
  private _recordFailure(key: string, err: unknown): void {
    const now = performance.now();
    const last = this._failures.get(key);
    const count = last && now - last.at < FAILURE_RESET_MS ? last.count + 1 : 1;
    const permanent = !isRetryable(err) || isDecodeError(err);
    this._failures.set(key, { count, at: now, permanent });
    if (permanent) {
      console.error(`[CopcDataSource] Giving up on node "${key}":`, err);
      return;
    }
    const delay = nodeRetryDelayMs(count);
    if (count === 1) {
      console.error(
        `[CopcDataSource] Failed to load node "${key}", will retry in ${delay} ms:`,
        err,
      );
    }
    setTimeout(() => {
      if (this._isDestroyed()) return;
      this._onSettled();
      this._viewer.scene.requestRender();
    }, delay);
  }

  async load(key: string, decodePriority = 0): Promise<void> {
    this._pendingKeys.add(key);
    let setDecodePriority: ((priority: number) => void) | null = null;
    if (decodePriority !== 0) {
      this._promote.set(key, () => {
        decodePriority = 0;
        setDecodePriority?.(0);
        this._promote.delete(key);
      });
    }
    try {
      // selectNodes() only ever returns keys it found present in the hierarchy nodes.
      const node = this._nodes[key]!;

      // Queued alongside every other node this same LoD pass just
      // selected — RangeFetcher merges same-tick requests for adjacent byte
      // ranges (exactly what sibling nodes are) into one HTTP request (#86).
      let compressedBytes = this._compressed?.get(key);
      if (compressedBytes === undefined) {
        const rangeTask = this._fetcher.fetch(
          node.pointDataOffset,
          node.pointDataOffset + node.pointDataLength,
        );
        this._cancels.set(key, rangeTask.cancel);
        const fetchStart = performance.now();
        compressedBytes = await rangeTask;
        this._stages.record('fetch', fetchStart);
        if (this._isDestroyed()) return;
        this._compressed?.set(key, compressedBytes);
      } else {
        this._compressedHits++;
      }

      const payload: NodeConversionPayload = {
        compressedBytes,
        copc: { header: this._copc.header, eb: this._copc.eb },
        node,
        proj: this._o.proj,
        projDef: this._o.projDef,
        geoidOffset: this._o.geoidOffset,
        zFactor: this._o.zFactor,
        zMin: this._copc.header.min[2],
        zMax: this._copc.header.max[2],
        quantizePositions: this._o.quantizePositions,
      };
      const transfer = [compressedBytes.buffer];
      // Priority only under decodeBackpressure; otherwise the call is the
      // plain one, so an injected pool sees exactly what it always has.
      const task =
        decodePriority === 0
          ? this._pool.run<NodeRenderData>(payload, transfer)
          : this._pool.run<NodeRenderData>(payload, transfer, undefined, decodePriority);
      this._cancels.set(key, task.cancel);
      setDecodePriority = task.setPriority;
      const decodeStart = performance.now();
      const renderData = await task;
      this._stages.record('decode', decodeStart);
      if (this._isDestroyed()) return;

      const boundingSphere = this._getSphere(key);
      this._style.growAutoIntensityRange(renderData.maxIntensity);
      this._style.growColorRange(renderData.maxColor);
      // Timed from inside the primitive rather than around this call: the GPU
      // work happens on the first frame the node is drawn, because that is
      // when `frameState.context` exists. Wrapping the constructor measured
      // object allocation and duly reported 0 ms (#194).
      const primitive = await createNodePrimitive(
        renderData,
        boundingSphere,
        this._style.style,
        (start, end) => {
          if (this._isDestroyed()) return;
          this._stages.record('upload', start, end);
          // Cleared only once the node is on the GPU, so an upload that keeps
          // failing backs off like a fetch that does.
          this._failures.delete(key);
        },
        {
          preUploadHidden: this._o.preUploadHidden,
          budget: this._gpuBudget ?? undefined,
          edl: this._edl,
          // Raised from inside Cesium's frame (the primitive's update()), so
          // the node leaves the scene after it, not mid-iteration.
          onGpuInitFailed: (err) =>
            queueMicrotask(() => {
              if (this._isDestroyed()) return;
              if (this._cache.peek(key)?.primitive === primitive) this._cache.delete(key);
              this._recordFailure(key, err);
            }),
        },
      );
      if (this._isDestroyed()) {
        primitive.destroy();
        return;
      }
      // The selection may have moved on while this node was decoding; only
      // show it if it's still wanted, but keep it cached either way.
      primitive.show = this._isSelected(key);
      this._viewer.scene.primitives.add(primitive);
      this._cache.set(key, { key, primitive, pointCount: renderData.pointCount });
      // Required under `requestRenderMode: true` for the new primitive to actually
      // appear; harmless (no-op) under continuous rendering otherwise.
      this._viewer.scene.requestRender();
    } catch (err) {
      if (this._isDestroyed()) return;
      // Cancelled because the selection moved on (see cancelStale()) — expected,
      // not a failure worth logging.
      if ((err as Error).name === 'AbortError') return;
      this._recordFailure(key, err);
    } finally {
      this._pendingKeys.delete(key);
      this._cancels.delete(key);
      this._prefetchLoads.delete(key);
      this._absentSince.delete(key);
      this._promote.delete(key);
      this._onSettled();
      if (!this._isDestroyed()) {
        // Still selected but not shown: a load cancelled after a pass had
        // selected the key again (that pass skipped it as pending). Only a
        // pass can start it again, and under `requestRenderMode` nothing else
        // may render one.
        if (this._wantedKeys.has(key) && !this._cache.peek(key)) this._viewer.scene.requestRender();
        // A finished (or abandoned) node is room in the decode queue.
        if (this._o.decodeBackpressure) this._drainDeferredLoads();
        // It may also have been the last thing holding prefetch back.
        if (this._o.decodeBackpressure || (this._o.prefetchIdleOnly && this._wantedKeys.has(key))) {
          this.dispatchPrefetch();
        }
      }
    }
  }
}
