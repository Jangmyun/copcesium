/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 김선교 (seongyooo), 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Cesium from 'cesium';
import type { Viewer } from 'cesium';
import type { Hierarchy } from 'copc';
import type { CopcDataSourceOptions, NodeRenderData } from './types';
import type { WorkerPool } from './worker/WorkerPool';

const create = vi.fn();
const loadHierarchyPage = vi.fn();

vi.mock('copc', () => ({
  Copc: {
    create: (...args: unknown[]) => create(...args),
    loadHierarchyPage: (...args: unknown[]) => loadHierarchyPage(...args),
  },
}));

// CopcDataSource wires up a real WorkerPool, which would otherwise construct
// an actual `new Worker(...)` immediately in its constructor — unavailable
// under jsdom. `run`/`destroy` are shared vi.fn()s so individual tests can
// configure per-call behavior (e.g. mockResolvedValueOnce) the same way they
// already do for the mocked `copc` module below.
const workerPoolRun = vi.fn();
const workerPoolDestroy = vi.fn();
/** Pool sizes requested, so what the data source derives from one can be checked. */
const workerPoolSizes: number[] = [];
/** What the mocked pool reports as waiting for a worker; tests set it to
 *  stand in for a CPU-bound decode queue. */
const workerPoolState = { backlog: 0 };
vi.mock('./worker/WorkerPool', () => ({
  // `new`-able: mockImplementation's function must support construction, which
  // an arrow function cannot — returning an object from a regular function
  // constructor makes `new WorkerPool(...)` resolve to that object (per spec).
  WorkerPool: vi.fn().mockImplementation(function (_factory: unknown, size: number) {
    workerPoolSizes.push(size);
    return {
      run: (...args: unknown[]) => workerPoolRun(...args),
      destroy: (...args: unknown[]) => workerPoolDestroy(...args),
      // The real pool reports its worker count here, and CopcDataSource reads
      // it to size the range fetcher. Omitting it left that read undefined,
      // so the fetcher silently fell back to its own default in every test.
      concurrency: size,
      get backlog() {
        return workerPoolState.backlog;
      },
      get timing() {
        return { waiting: workerPoolState.backlog, running: 0, waitP50: NaN, runP50: NaN };
      },
    };
  }),
}));

// Mocked the same way as WorkerPool above, and for the same reason (a real
// RangeFetcher's .fetch() would need a real global `fetch`). Defaults to an
// already-resolved dummy byte range in the shared beforeEach below, so tests
// that don't care about the fetch stage can ignore it entirely.
const rangeFetcherFetch = vi.fn();
const rangeFetcherDestroy = vi.fn();
/** Constructor calls, so the concurrency cap it receives can be asserted on. */
const rangeFetcherCtor = vi.fn();
// The module's other exports are kept real (via `importOriginal`); only the
// fetcher class is replaced.
vi.mock('./copc/RangeFetcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./copc/RangeFetcher')>();
  return {
    ...actual,
    RangeFetcher: vi.fn().mockImplementation(function (...args: unknown[]) {
      rangeFetcherCtor(...args);
      return {
        fetch: (...args: unknown[]) => rangeFetcherFetch(...args),
        destroy: (...args: unknown[]) => rangeFetcherDestroy(...args),
      };
    }),
  };
});

// The update-loop tests below only care whether CopcDataSource correctly wires
// selectNodes()'s output through WorkerPool -> NodeCache -> scene.primitives —
// selectNodes()'s own frustum/SSE geometry is already covered by
// lod/selectNodes.test.ts, so it's stubbed here to a fixed key rather than
// requiring a geometrically valid camera/frustum in every test.
const selectNodesMock = vi.fn<(...args: unknown[]) => string[]>();
vi.mock('./lod/selectNodes', () => ({
  selectNodes: (...args: unknown[]) => selectNodesMock(...args),
}));

// _updateVisibility() (the per-frame path) calls getCullingVolume/isInFrustum
// directly — independently of selectNodes(), which is mocked above — so it
// needs its own camera-frustum math stubbed out too. getNodeBoundingSphere is
// kept real: it's pure math (no camera needed) and _getSphere's caching is
// worth exercising for real.
const isInFrustumMock = vi.fn<(...args: unknown[]) => boolean>(() => true);
vi.mock('./lod/boundingVolume', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lod/boundingVolume')>();
  return {
    ...actual,
    getCullingVolume: vi.fn(() => ({})),
    isInFrustum: (...args: unknown[]) => isInFrustumMock(...args),
  };
});

const { CopcDataSource, resolveWorkerCount } = await import('./CopcDataSource');

/** A pending-forever cancellable promise, for tests that need to observe a
 *  load stuck mid-flight rather than resolving it. */
function makePendingCancellable<T>(): Promise<T> & { cancel: () => void } {
  const promise = new Promise<T>(() => {}) as Promise<T> & { cancel: () => void };
  promise.cancel = vi.fn();
  return promise;
}

function makeResolvedCancellable<T>(value: T): Promise<T> & { cancel: () => void } {
  const promise = Promise.resolve(value) as Promise<T> & { cancel: () => void };
  promise.cancel = vi.fn();
  return promise;
}

// loadCopcHierarchy() probes for Range support via a real `fetch()` before
// ever touching the mocked `copc` module above; default it to a well-behaved
// 206 response so tests unrelated to that probe don't have to know it exists.
const fetchMock = vi.fn();
/** A minimal stand-in for a `206` range response, including the
 *  `Content-Range` that discloses the file size (#181). */
function rangeResponse(total = 1_000_000, status = 206) {
  return {
    status,
    headers: { get: (name: string) => (name === 'Content-Range' ? `bytes 0-0/${total}` : null) },
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}


// workerPoolRun/workerPoolDestroy/selectNodesMock/isInFrustumMock/
// rangeFetcherFetch are shared across every test in this file, so their state
// must be reset per test — otherwise toHaveBeenCalledTimes() assertions
// accumulate across unrelated tests and mockReturnValue() leaks between them.
beforeEach(() => {
  vi.clearAllMocks();
  workerPoolSizes.length = 0;
  workerPoolState.backlog = 0;
  isInFrustumMock.mockReturnValue(true);
  fetchMock.mockResolvedValue(rangeResponse());
  vi.stubGlobal('fetch', fetchMock);
  rangeFetcherFetch.mockImplementation(() => makeResolvedCancellable(new Uint8Array([0])));
});
afterEach(() => vi.unstubAllGlobals());

function makeFakeViewer() {
  let updateCallback: (() => void) | undefined;
  let moveEndCallback: (() => void) | undefined;
  let moveStartCallback: (() => void) | undefined;
  const addPrimitive = vi.fn();
  const removePrimitive = vi.fn();
  const removeUpdateListener = vi.fn();
  const removeMoveEndListener = vi.fn();
  const requestRender = vi.fn();
  const viewer = {
    scene: {
      preRender: {
        addEventListener: vi.fn((cb: () => void) => {
          updateCallback = cb;
          return removeUpdateListener;
        }),
      },
      primitives: { add: addPrimitive, remove: removePrimitive },
      camera: {
        positionWC: new Cesium.Cartesian3(0, 0, 0),
        directionWC: new Cesium.Cartesian3(0, 0, -1),
        moveEnd: {
          addEventListener: vi.fn((cb: () => void) => {
            moveEndCallback = cb;
            return removeMoveEndListener;
          }),
        },
        moveStart: {
          addEventListener: vi.fn((cb: () => void) => {
            moveStartCallback = cb;
            return () => {};
          }),
        },
        // Resolves zoomTo()'s promise immediately (real geometry isn't needed —
        // that's covered by dedicated zoomTo tests further down).
        flyToBoundingSphere: vi.fn((_sphere: unknown, opts: { complete?: () => void }) => opts.complete?.()),
      },
      canvas: { clientHeight: 600 },
      requestRender,
    },
  } as unknown as Viewer;
  return {
    viewer,
    addPrimitive,
    removePrimitive,
    removeUpdateListener,
    removeMoveEndListener,
    requestRender,
    triggerUpdate: () => updateCallback!(),
    triggerMoveEnd: () => moveEndCallback!(),
    triggerMoveStart: () => moveStartCallback!(),
  };
}

/** Drives `performance.now()` so the hierarchy-page retry backoff can be
 *  stepped deterministically instead of waited out in real time. Only
 *  `performance.now()` is faked, not timers, so `vi.waitFor()` still works.
 *
 *  Restored via `onTestFinished` rather than at the end of the test body: a
 *  failed assertion would skip that line, and the shared `beforeEach` only
 *  calls `clearAllMocks()` (which leaves implementations in place), so the
 *  frozen clock would leak into every later test and stall their debounce. */
function useFakeClock() {
  let now = 0;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => now);
  onTestFinished(() => spy.mockRestore());
  return {
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const fakeViewer = makeFakeViewer().viewer;

/**
 * @param extraNodes Additional non-root keys some update-loop tests stub
 *   selectNodes() to return (e.g. simulating a zoom to a child or
 *   grandchild) — without an entry here, _loadNode() fails looking up
 *   pointDataOffset/pointDataLength for a key the mocked selectNodes()
 *   invented but the hierarchy never actually had. Left empty by default so
 *   nodeCount/maxDepth assertions against the single real root node hold.
 */
function mockCopc(
  wkt: string | undefined,
  extraNodes: Record<string, Hierarchy.Node> = {},
  header = { min: [0, 0, 0], max: [10, 10, 10] },
) {
  create.mockResolvedValueOnce({
    info: {
      cube: [0, 0, 0, 10, 10, 10],
      rootHierarchyPage: { pageOffset: 0, pageLength: 10 },
    },
    // The elevation colour ramp normalizes each point's Z over the header's
    // range, so _loadNode() reads header.min/max on every dispatch.
    header,
    wkt,
  });
  loadHierarchyPage.mockResolvedValueOnce({
    nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 }, ...extraNodes },
    pages: {},
  });
}

/** Covers every non-root key the update-loop tests below stub selectNodes() to return. */
const EXTRA_NODES: Record<string, Hierarchy.Node> = {
  '1-0-0-0': { pointCount: 1, pointDataOffset: 1, pointDataLength: 1 },
  '1-1-1-1': { pointCount: 1, pointDataOffset: 2, pointDataLength: 1 },
  '2-0-0-0': { pointCount: 1, pointDataOffset: 3, pointDataLength: 1 },
};

describe('CopcDataSource.load', () => {
  it('auto-detects CRS from WKT when the user does not provide one', async () => {
    const wkt =
      'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
      'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]';
    mockCopc(wkt);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    expect((ds as unknown as { _options: { proj: string; projDef: string | null } })._options).toMatchObject({
      proj: 'EPSG:4326',
      projDef: null,
    });
  });

  it('lets an explicit projDef option take priority over WKT auto-detection', async () => {
    mockCopc(undefined);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      proj: 'EPSG:5186',
      projDef: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    });

    expect((ds as unknown as { _options: { proj: string; projDef: string | null } })._options).toMatchObject({
      proj: 'EPSG:5186',
    });
  });

  it('lets an explicit proj without projDef take priority over WKT auto-detection', async () => {
    mockCopc('PROJCS["Korea 2000 / Central Belt 2010", GARBAGE, ID["EPSG",5186]], UNIT["metre",1]');

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      proj: 'EPSG:3857',
    });

    const opts = (ds as unknown as { _options: { proj: string; projDef: string | null } })._options;
    expect(opts.proj).toBe('EPSG:3857');
    // Filled from the local table, so the decode workers get it too.
    expect(opts.projDef).toContain('+proj=merc');
  });

  it('keeps an explicit proj that only proj4 knows by name', async () => {
    mockCopc('PROJCS["Korea 2000 / Central Belt 2010", GARBAGE, ID["EPSG",5186]], UNIT["metre",1]');

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      proj: 'GOOGLE',
    });

    expect((ds as unknown as { _options: { proj: string; projDef: string | null } })._options).toMatchObject({
      proj: 'GOOGLE',
      projDef: null,
    });
  });

  it('fills projDef from the local EPSG table for an explicit proj proj4 does not know', async () => {
    mockCopc(undefined);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      proj: 'EPSG:5186',
    });

    expect((ds as unknown as { _options: { proj: string; projDef: string | null } })._options).toMatchObject({
      proj: 'EPSG:5186',
      projDef: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    });
  });

  it('refuses an explicit proj that neither proj4 nor the local EPSG table knows', async () => {
    mockCopc(undefined);

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, { proj: 'EPSG:999999' }),
    ).rejects.toThrow(/does not know the CRS "EPSG:999999".*Pass its `projDef`/);
  });

  it('does not throw on destroy()', async () => {
    mockCopc(undefined);
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);
    expect(() => ds.destroy()).not.toThrow();
  });

  it('rejects a non-finite geoidOffset before fetching anything', async () => {
    // No mockCopc(): load() must fail before it reads the file.
    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, { geoidOffset: NaN }),
    ).rejects.toThrow(/geoidOffset must be a finite number/);
  });

  it('refuses a CRS that cannot transform the data, such as a +nadgrids grid never registered', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); // proj4 logs the missing grid
    mockCopc(undefined);

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
        proj: 'TEST:nad27-grid',
        projDef:
          '+proj=tmerc +lat_0=0 +lon_0=-81 +k=0.9996 +x_0=500000 +y_0=0 +ellps=clrk66 +nadgrids=conus +units=m +no_defs',
      }),
    ).rejects.toThrow(/cannot transform this file's coordinates.*nadgrid/);
    log.mockRestore();
  });

  describe('vertical datum', () => {
    const compound =
      'COMPD_CS["WGS 84 + NAVD88 height",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
      'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
      'VERT_CS["NAVD88 height",VERT_DATUM["North American Vertical Datum 1988",2005],UNIT["metre",1]]]';

    it('warns that heights are geoid-relative when no geoidOffset is given', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockCopc(compound);

      await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Pass `geoidOffset`/));
      warn.mockRestore();
    });

    it('stays quiet once the caller supplies geoidOffset', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockCopc(compound);

      await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, { geoidOffset: -30 });

      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/geoidOffset/));
      warn.mockRestore();
    });
  });

  it('refuses a file with no detectable CRS whose extent cannot be longitude/latitude', async () => {
    // UTM meters, which would otherwise be read as degrees.
    mockCopc(undefined, {}, { min: [500000, 4100000, 0], max: [501000, 4101000, 50] });

    await expect(CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer)).rejects.toThrow(
      /no CRS could be determined.*Pass `proj` and `projDef`/,
    );
  });

  it('accepts that same extent once the caller supplies the CRS', async () => {
    mockCopc(undefined, {}, { min: [500000, 4100000, 0], max: [501000, 4101000, 50] });

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
        proj: 'EPSG:32652',
        projDef: '+proj=utm +zone=52 +datum=WGS84 +units=m +no_defs',
      }),
    ).resolves.toBeDefined();
  });

  it('logs the detection warning when the datum shift is unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const wkt =
      'PROJCS["Tokyo / Japan Plane Rectangular CS IX",GEOGCS["Tokyo",DATUM["Tokyo",' +
      'SPHEROID["Bessel 1841",6377397.155,299.1528128]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
      'PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",36],' +
      'PARAMETER["central_meridian",139.8333333333333],PARAMETER["scale_factor",0.9999],' +
      'PARAMETER["false_easting",0],PARAMETER["false_northing",0],UNIT["metre",1]]';
    mockCopc(wkt);

    await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no datum shift/));
    warn.mockRestore();
  });

  it('applies zFactor/xyFactor auto-detected from a non-meter WKT', async () => {
    const wkt =
      'PROJCS["NAD83 / California zone 5", GARBAGE, ID["EPSG",2229]], ' +
      'LENGTHUNIT["US survey foot",0.304800609601219]';
    mockCopc(wkt);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    const opts = (ds as unknown as { _options: { zFactor: number; xyFactor: number } })._options;
    expect(opts.zFactor).toBeCloseTo(0.3048006096, 8);
    expect(opts.xyFactor).toBeCloseTo(0.3048006096, 8);
  });

  it('still detects zFactor/xyFactor from the WKT when the user provides an explicit proj/projDef', async () => {
    // Regression test for #38: a compound CRS can declare foot-based vertical
    // units even when the caller supplies its own horizontal proj/projDef
    // (e.g. the real Autzen COPC dataset — NAD83 Oregon Lambert (ft) + NAVD88
    // (ftUS)). zFactor/xyFactor detection must not be skipped just because
    // the caller overrode proj/projDef.
    const wkt =
      'PROJCS["NAD83 / California zone 5", GARBAGE, ID["EPSG",2229]], ' +
      'LENGTHUNIT["US survey foot",0.304800609601219]';
    mockCopc(wkt);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      proj: 'EPSG:5186',
      projDef: '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    });

    const opts = (ds as unknown as { _options: { proj: string; projDef: string; zFactor: number; xyFactor: number } })
      ._options;
    expect(opts.proj).toBe('EPSG:5186'); // explicit proj/projDef still wins
    expect(opts.zFactor).toBeCloseTo(0.3048006096, 8);
    expect(opts.xyFactor).toBeCloseTo(0.3048006096, 8);
  });

  it('lets explicit zFactor/xyFactor options take priority over auto-detection', async () => {
    const wkt =
      'PROJCS["NAD83 / California zone 5", GARBAGE, ID["EPSG",2229]], ' +
      'LENGTHUNIT["US survey foot",0.304800609601219]';
    mockCopc(wkt);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      zFactor: 1,
      xyFactor: 1,
    });

    const opts = (ds as unknown as { _options: { zFactor: number; xyFactor: number } })._options;
    expect(opts.zFactor).toBe(1);
    expect(opts.xyFactor).toBe(1);
  });

  it('defaults zFactor/xyFactor to 1 when there is no WKT to detect from', async () => {
    mockCopc(undefined);

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    const opts = (ds as unknown as { _options: { zFactor: number; xyFactor: number } })._options;
    expect(opts.zFactor).toBe(1);
    expect(opts.xyFactor).toBe(1);
  });

  it('flies the camera to the dataset by default (autoFrame)', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(viewer.scene.camera.flyToBoundingSphere).toHaveBeenCalledTimes(1);
  });

  it('finishes loading and starts listening when the framing flight is cancelled', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    // The user grabs the camera mid-flight: Cesium calls `cancel`, never `complete`.
    (viewer.scene.camera.flyToBoundingSphere as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (_sphere: unknown, opts: { cancel?: () => void }) => opts.cancel?.(),
    );

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(viewer.scene.preRender.addEventListener).toHaveBeenCalledTimes(1);
  });

  it('skips camera framing when autoFrame is false', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { autoFrame: false });

    expect(viewer.scene.camera.flyToBoundingSphere).not.toHaveBeenCalled();
  });

  it('reuses an externally-provided WorkerPool instead of constructing its own', async () => {
    mockCopc(undefined);
    const { WorkerPool } = await import('./worker/WorkerPool');
    const externalRun = vi.fn();
    const externalDestroy = vi.fn();
    const externalPool = { run: externalRun, destroy: externalDestroy } as unknown as InstanceType<
      typeof WorkerPool
    >;
    const constructCallsBefore = vi.mocked(WorkerPool).mock.calls.length;

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {}, externalPool);
    ds.destroy();

    expect(vi.mocked(WorkerPool).mock.calls.length).toBe(constructCallsBefore); // no new pool constructed
    expect(externalDestroy).not.toHaveBeenCalled(); // destroy() must not tear down a borrowed pool
  });
});

const renderData: NodeRenderData = {
  positions: new Float32Array([0, 0, 0]),
  origin: [6378137, 0, 0],
  colors: new Uint8Array([255, 0, 0, 255]),
  intensities: new Uint16Array([1000]),
  classifications: new Uint8Array([2]),
  elevations: new Uint16Array([32768]),
  pointCount: 1,
  maxIntensity: 1000,
  maxColor: 255,
};

describe('CopcDataSource update loop', () => {
  beforeEach(() => {
    selectNodesMock.mockReturnValue(['0-0-0-0']);
  });

  it('loads a selected node through the worker pool and adds its primitive to the scene', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, requestRender, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    expect(workerPoolRun).toHaveBeenCalledWith(
      expect.objectContaining({ compressedBytes: expect.any(Uint8Array), proj: 'EPSG:4326' }),
      expect.anything(),
    );
    // Required under `requestRenderMode: true` for the new primitive to actually
    // appear; harmless (no-op) under continuous rendering otherwise.
    expect(requestRender).toHaveBeenCalled();
    // Newly-loaded, still-selected nodes must actually be shown.
    expect(addPrimitive.mock.calls[0][0].show).toBe(true);
  });

  it('asks the worker for uint16 positions and counts 15 bytes per point with quantizePositions', async () => {
    for (const quantizePositions of [false, true]) {
      mockCopc(undefined);
      workerPoolRun.mockClear();
      workerPoolRun.mockResolvedValueOnce(renderData);
      const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();

      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        quantizePositions,
      });
      triggerUpdate();
      await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

      expect(workerPoolRun).toHaveBeenCalledWith(
        expect.objectContaining({ quantizePositions }),
        expect.anything(),
      );
      const perPoint = quantizePositions ? 15 : 21;
      expect(ds.stats.cache.estimatedBytes).toBe(renderData.pointCount * perPoint);
    }
  });

  it('does not re-dispatch a node that is already cached on a later update', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    triggerUpdate();

    expect(workerPoolRun).toHaveBeenCalledTimes(1);
    expect(addPrimitive).toHaveBeenCalledTimes(1);
  });

  it('loads a hierarchy sub-page discovered mid-traversal, merges it into the node map, and re-runs LoD', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '1-1-1-1': { pointCount: 1, pointDataOffset: 5, pointDataLength: 1 } },
      pages: {},
    });
    // Real selectNodes() is mocked out entirely in this file (see top-level
    // vi.mock('./lod/selectNodes', ...)), so this test drives its
    // onPageNeeded callback directly to simulate what the real traversal
    // would do on hitting the sub-page entry point at '1-1-1-1'.
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });

    const { viewer, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();

    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2));
    // First arg is a status-checked Getter, not the raw URL (#139) — the
    // default string-based getter never inspects the response status, so a
    // permanent 4xx would come back as body bytes instead of a classifiable
    // error.
    expect(loadHierarchyPage).toHaveBeenLastCalledWith(expect.any(Function), {
      pageOffset: 100,
      pageLength: 20,
    });
    await vi.waitFor(() => expect(ds.nodeCount).toBe(2));
    // '1-1-1-1' is a depth-1 node the root page never knew about — maxDepth
    // must reflect it once merged, not stay pinned at the root page's depth.
    expect(ds.maxDepth).toBe(1);

    // The page is consumed once merged — a later pass rediscovering the same
    // key (e.g. via onPageNeeded firing again) must not re-fetch it.
    triggerUpdate();
    expect(loadHierarchyPage).toHaveBeenCalledTimes(2);
  });

  it('merges a large (~150k-key) hierarchy sub-page without a maxDepth stack overflow (#126)', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    const bigNodes: Record<string, Hierarchy.Node> = {};
    for (let i = 1; i <= 150_000; i++) {
      bigNodes[`${i % 7}-${i}-0-0`] = { pointCount: 1, pointDataOffset: i, pointDataLength: 1 };
    }
    loadHierarchyPage.mockResolvedValueOnce({ nodes: bigNodes, pages: {} });
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });

    const { viewer, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();

    await vi.waitFor(() => expect(ds.nodeCount).toBe(150_001));
    expect(() => ds.maxDepth).not.toThrow();
    expect(ds.maxDepth).toBe(6);
  });

  it('gives up on a hierarchy page after 3 failed attempts, logs once, and stops re-fetching it', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 1'));
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 2'));
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 3'));
    // Every LoD pass rediscovers the still-unloaded sub-page, same as the
    // real traversal would until the page is either merged or dropped.
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });
    workerPoolRun.mockResolvedValue(renderData);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = useFakeClock();

    const { viewer, triggerUpdate } = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    // The first pass loads the root page and, via onPageNeeded, immediately
    // fires attempt 1 for the discovered sub-page.
    triggerUpdate();
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2));

    // Attempts 2-3 for '1-1-1-1', each rejecting; the third hits the cap. Each
    // one has to wait out its backoff (1s, then 2s) before a pass will spend an
    // attempt on it.
    const backoffs = [1000, 2000];
    for (const [i, backoffMs] of backoffs.entries()) {
      clock.advance(backoffMs);
      triggerUpdate();
      await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(3 + i));
    }
    // Only the final give-up is an error, not one line per failed attempt; the
    // two below the cap are warnings.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Giving up on hierarchy page "1-1-1-1" after 3 attempts'),
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // A further LoD pass rediscovers the key via onPageNeeded, but the entry
    // point was dropped on give-up, so _loadPage must no-op instead of
    // re-fetching it — even once any backoff would have elapsed.
    clock.advance(60_000);
    triggerUpdate();
    expect(loadHierarchyPage).toHaveBeenCalledTimes(4);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('gives up on a hierarchy page after a single permanent 4xx instead of retrying it (#139)', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    const notFound = new Error('HTTP 404') as Error & { status: number };
    notFound.status = 404;
    loadHierarchyPage.mockRejectedValueOnce(notFound);
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });
    workerPoolRun.mockResolvedValue(renderData);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = useFakeClock();

    const { viewer, triggerUpdate } = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2));

    // A settled 404 gives up immediately — no warning for a retry that will
    // never happen, and no need to wait out a backoff before the give-up.
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Giving up on hierarchy page "1-1-1-1" after 1 attempt'),
      notFound,
    );

    // Confirms it's a real give-up, not a pending backoff: even once any
    // backoff would have elapsed, a further pass must not re-fetch it.
    clock.advance(60_000);
    triggerUpdate();
    expect(loadHierarchyPage).toHaveBeenCalledTimes(2);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('skips retry passes that land inside a failed page\'s backoff window', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 1'));
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 2'));
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });
    workerPoolRun.mockResolvedValue(renderData);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = useFakeClock();

    const { viewer, triggerUpdate } = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate(); // attempt 1, rejects
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2));

    // A moving camera runs a pass as often as every `debounceMs` (and on every
    // moveEnd). Those passes must not each spend an attempt, or the 3-attempt
    // budget would be gone within a few hundred milliseconds of a blip.
    for (let elapsed = 100; elapsed < 1000; elapsed += 100) {
      clock.advance(100);
      triggerUpdate();
    }
    expect(loadHierarchyPage).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Backoff now elapsed: the next pass spends attempt 2.
    clock.advance(100);
    triggerUpdate();
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(3));
    expect(errorSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('does not accumulate failures spread beyond the reset window into a give-up', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    loadHierarchyPage.mockRejectedValue(new Error('blip'));
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });
    workerPoolRun.mockResolvedValue(renderData);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = useFakeClock();

    const { viewer, triggerUpdate } = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });

    // Three isolated blips, minutes apart, are three separate incidents — not
    // one page steadily going bad — so none of them may burn the budget the
    // next real outage needs.
    for (let i = 0; i < 3; i++) {
      triggerUpdate();
      await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2 + i));
      clock.advance(120_000);
    }
    expect(errorSpy).not.toHaveBeenCalled();
    // Each was counted as a first attempt, so the page is still a candidate.
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('(attempt 1/3)'),
      expect.any(Error),
    );

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('retries a hierarchy page that fails twice, then loads it successfully on the third attempt', async () => {
    create.mockResolvedValueOnce({
      info: { cube: [0, 0, 0, 10, 10, 10], rootHierarchyPage: { pageOffset: 0, pageLength: 10 } },
      header: { min: [0, 0, 0], max: [10, 10, 10] },
      wkt: undefined,
    });
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '0-0-0-0': { pointCount: 1, pointDataOffset: 0, pointDataLength: 1 } },
      pages: { '1-1-1-1': { pageOffset: 100, pageLength: 20 } },
    });
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 1'));
    loadHierarchyPage.mockRejectedValueOnce(new Error('boom 2'));
    loadHierarchyPage.mockResolvedValueOnce({
      nodes: { '1-1-1-1': { pointCount: 1, pointDataOffset: 5, pointDataLength: 1 } },
      pages: {},
    });
    selectNodesMock.mockImplementation((opts: unknown) => {
      (opts as { onPageNeeded?: (key: string) => void }).onPageNeeded?.('1-1-1-1');
      return ['0-0-0-0'];
    });
    workerPoolRun.mockResolvedValue(renderData);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = useFakeClock();

    const { viewer, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    // The first pass loads the root page and, via onPageNeeded, immediately
    // fires attempt 1 for the discovered sub-page (rejects).
    triggerUpdate();
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(2));
    clock.advance(1000);
    triggerUpdate(); // attempt 2, rejects
    await vi.waitFor(() => expect(loadHierarchyPage).toHaveBeenCalledTimes(3));
    clock.advance(2000);
    triggerUpdate(); // attempt 3, succeeds
    await vi.waitFor(() => expect(ds.nodeCount).toBe(2));

    expect(ds.maxDepth).toBe(1);
    // Two transient failures below the cap must not trigger a give-up log.
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // Merged and no longer an entry point, so a later pass must not re-fetch it.
    triggerUpdate();
    expect(loadHierarchyPage).toHaveBeenCalledTimes(4);

    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('hides a cached node when it drops out of the LoD selection, and re-shows it without re-dispatching if reselected', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const primitive = addPrimitive.mock.calls[0][0];
    expect(primitive.show).toBe(true);

    selectNodesMock.mockReturnValue([]); // nothing selected anymore
    triggerUpdate();
    expect(primitive.show).toBe(false);
    expect(removePrimitive).not.toHaveBeenCalled(); // hidden, not evicted from the cache/scene

    selectNodesMock.mockReturnValue(['0-0-0-0']); // selected again
    triggerUpdate();
    expect(primitive.show).toBe(true);
    expect(workerPoolRun).toHaveBeenCalledTimes(1); // never re-dispatched to the worker
  });

  it('cancels a still-pending byte-range fetch when its key drops out of the LoD selection', async () => {
    mockCopc(undefined);
    const pending = makePendingCancellable<Uint8Array>();
    rangeFetcherFetch.mockReturnValueOnce(pending);
    const { viewer, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate(); // dispatches the load for '0-0-0-0'; its byte fetch never resolves

    selectNodesMock.mockReturnValue([]); // camera moved on before it finished
    triggerUpdate();

    expect(pending.cancel).toHaveBeenCalledTimes(1);
    expect(workerPoolRun).not.toHaveBeenCalled(); // never even reached the worker stage
  });

  it('cancels a still-pending decode when its key drops out of the LoD selection after its bytes arrived', async () => {
    mockCopc(undefined);
    const pending = makePendingCancellable<NodeRenderData>();
    workerPoolRun.mockReturnValueOnce(pending);
    const { viewer, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(workerPoolRun).toHaveBeenCalledTimes(1)); // bytes fetched, now decoding

    selectNodesMock.mockReturnValue([]); // camera moved on before it finished
    triggerUpdate();

    expect(pending.cancel).toHaveBeenCalledTimes(1);
  });

  it('does not log an error for a load cancelled by the selection moving on', async () => {
    mockCopc(undefined);
    let reject!: (err: Error) => void;
    const pending = new Promise<NodeRenderData>((_resolve, rej) => {
      reject = rej;
    }) as Promise<NodeRenderData> & { cancel: () => void };
    pending.cancel = () => {
      const err = new Error('cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    workerPoolRun.mockReturnValueOnce(pending);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { viewer, triggerUpdate } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(workerPoolRun).toHaveBeenCalledTimes(1));

    selectNodesMock.mockReturnValue([]);
    triggerUpdate(); // triggers pending.cancel(), rejecting with AbortError
    await pending.catch(() => {}); // let _loadNode's catch/finally settle

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('hides a selected node when it falls out of the live frustum, without re-dispatching or evicting it', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const primitive = addPrimitive.mock.calls[0][0];
    expect(primitive.show).toBe(true);

    // Exercises the cheap per-frame path directly rather than the throttled
    // preRender hook, so this isn't sensitive to debounceMs vs. real elapsed
    // time (both driven off the same _onPreRender() call otherwise).
    isInFrustumMock.mockReturnValue(false);
    (ds as unknown as { _updateVisibility(): void })._updateVisibility();

    expect(primitive.show).toBe(false);
    expect(workerPoolRun).toHaveBeenCalledTimes(1);
    expect(removePrimitive).not.toHaveBeenCalled();
  });

  it('keeps a node visible until its replacement children are ready, instead of leaving a gap (zoom in)', async () => {
    mockCopc(undefined, EXTRA_NODES);
    workerPoolRun.mockResolvedValueOnce(renderData).mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    selectNodesMock.mockReturnValue(['0-0-0-0']);
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const parentPrimitive = addPrimitive.mock.calls[0][0];
    expect(parentPrimitive.show).toBe(true);

    // Camera "zooms in": a child of '0-0-0-0' is selected instead of the
    // parent. The child isn't cached yet (the worker hasn't resolved), so
    // the parent must stay visible rather than leaving a gap.
    selectNodesMock.mockReturnValue(['1-0-0-0']);
    triggerUpdate();

    expect(parentPrimitive.show).toBe(true);
    expect(removePrimitive).not.toHaveBeenCalled();

    // Once the child finishes loading (which itself calls requestRender(),
    // triggering the next preRender in a real requestRenderMode viewer), the
    // following LoD pass finally hides the parent.
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    const childPrimitive = addPrimitive.mock.calls[1][0];
    expect(childPrimitive.show).toBe(true);
    triggerUpdate();
    expect(parentPrimitive.show).toBe(false);
  });

  it('keeps children visible until the merged parent replacement is ready, instead of leaving a gap (zoom out)', async () => {
    mockCopc(undefined, EXTRA_NODES);
    workerPoolRun.mockResolvedValueOnce(renderData).mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    selectNodesMock.mockReturnValue(['1-0-0-0']);
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const childPrimitive = addPrimitive.mock.calls[0][0];
    expect(childPrimitive.show).toBe(true);

    // Camera "zooms out": the parent '0-0-0-0' is selected instead of the
    // child. The parent isn't cached (e.g. evicted earlier), so the child
    // must stay visible rather than leaving a gap.
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    triggerUpdate();

    expect(childPrimitive.show).toBe(true);
    expect(removePrimitive).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    const parentPrimitive = addPrimitive.mock.calls[1][0];
    expect(parentPrimitive.show).toBe(true);
    triggerUpdate();
    expect(childPrimitive.show).toBe(false);
  });

  it('keeps a node visible when the selection jumps straight to its grandchild (fast zoom in)', async () => {
    // Regression test for #66: one mouse wheel notch is worth roughly 1-1.5
    // levels of screen-space error and debounceMs collapses several notches
    // into one LoD pass, so a cut that moves two levels at once is the normal
    // case, not an edge case. A grandchild covers the outgoing node's area
    // just as a direct child does, so the same "wait for the replacement"
    // rule has to apply.
    mockCopc(undefined, EXTRA_NODES);
    workerPoolRun.mockResolvedValue(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    selectNodesMock.mockReturnValue(['0-0-0-0']);
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const rootPrimitive = addPrimitive.mock.calls[0][0];
    expect(rootPrimitive.show).toBe(true);

    selectNodesMock.mockReturnValue(['2-0-0-0']);
    triggerUpdate();

    expect(rootPrimitive.show).toBe(true);
    expect(removePrimitive).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    expect(addPrimitive.mock.calls[1][0].show).toBe(true);
    triggerUpdate();
    expect(rootPrimitive.show).toBe(false);
  });

  it('keeps a node visible when the selection jumps straight to its grandparent (fast zoom out)', async () => {
    mockCopc(undefined, EXTRA_NODES);
    workerPoolRun.mockResolvedValue(renderData);
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    selectNodesMock.mockReturnValue(['2-0-0-0']);
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const deepPrimitive = addPrimitive.mock.calls[0][0];
    expect(deepPrimitive.show).toBe(true);

    selectNodesMock.mockReturnValue(['0-0-0-0']);
    triggerUpdate();

    expect(deepPrimitive.show).toBe(true);
    expect(removePrimitive).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    expect(addPrimitive.mock.calls[1][0].show).toBe(true);
    triggerUpdate();
    expect(deepPrimitive.show).toBe(false);
  });

  it('hides a deselected node immediately when nothing in the new selection replaces it (e.g. it left the frustum)', async () => {
    mockCopc(undefined, EXTRA_NODES);
    workerPoolRun.mockResolvedValueOnce(renderData).mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();

    selectNodesMock.mockReturnValue(['1-1-1-1']);
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const primitive = addPrimitive.mock.calls[0][0];
    expect(primitive.show).toBe(true);

    // '1-0-0-0' is a sibling, not a parent or child of '1-1-1-1' -- nothing
    // in the new selection will visually cover '1-1-1-1''s absence.
    selectNodesMock.mockReturnValue(['1-0-0-0']);
    triggerUpdate();

    expect(primitive.show).toBe(false);
  });

  it('camera.moveEnd runs the LoD pass immediately, bypassing the debounce', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, triggerMoveEnd } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 1_000_000 });
    triggerMoveEnd();

    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
  });

  // Under requestRenderMode a camera jump renders one frame and then nothing
  // until Cesium's moveEnd, 500 ms later. If that frame lands inside the
  // debounce window, the pass for the new view waited the whole 500 ms.
  describe('requestRenderMode trailing frame', () => {
    async function setup(requestRenderMode: boolean) {
      mockCopc(undefined);
      workerPoolRun.mockResolvedValue(renderData);
      selectNodesMock.mockReturnValue(['0-0-0-0']);
      const clock = useFakeClock();
      clock.advance(1000);
      const fake = makeFakeViewer();
      (fake.viewer.scene as { requestRenderMode: boolean }).requestRenderMode = requestRenderMode;
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fake.viewer, { debounceMs: 100 });
      fake.triggerUpdate(); // first pass, at t = 1000
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => vi.useRealTimers());
      fake.requestRender.mockClear();
      return { ...fake, clock, ds };
    }
    const jump = (viewer: Viewer) => {
      (viewer.scene.camera as { positionWC: Cesium.Cartesian3 }).positionWC = new Cesium.Cartesian3(5, 0, 0);
    };

    it('asks for a frame once the window passes when the view changed inside it', async () => {
      const { viewer, triggerUpdate, requestRender, clock } = await setup(true);
      clock.advance(30);
      jump(viewer);
      triggerUpdate(); // debounced
      expect(requestRender).not.toHaveBeenCalled();
      vi.advanceTimersByTime(69);
      expect(requestRender).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(requestRender).toHaveBeenCalledTimes(1);
    });

    it('arms one timer per window, however many frames it debounces', async () => {
      const { viewer, triggerUpdate, requestRender, clock } = await setup(true);
      clock.advance(30);
      jump(viewer);
      triggerUpdate();
      clock.advance(10);
      triggerUpdate();
      vi.advanceTimersByTime(100);
      expect(requestRender).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the debounced frame saw no change', async () => {
      const { triggerUpdate, requestRender, clock } = await setup(true);
      // Let the first pass's load settle, then run a pass so nothing is dirty.
      await vi.waitFor(() => expect(workerPoolRun).toHaveBeenCalled());
      await Promise.resolve();
      clock.advance(200);
      triggerUpdate();
      clock.advance(30);
      requestRender.mockClear();
      triggerUpdate(); // debounced, same view
      vi.advanceTimersByTime(100);
      expect(requestRender).not.toHaveBeenCalled();
    });

    it('does nothing without requestRenderMode, where frames keep coming', async () => {
      const { viewer, triggerUpdate, requestRender, clock } = await setup(false);
      clock.advance(30);
      jump(viewer);
      triggerUpdate();
      vi.advanceTimersByTime(100);
      expect(requestRender).not.toHaveBeenCalled();
    });

    it('is cancelled by destroy()', async () => {
      const { viewer, triggerUpdate, requestRender, clock, ds } = await setup(true);
      clock.advance(30);
      jump(viewer);
      triggerUpdate();
      ds.destroy();
      vi.advanceTimersByTime(100);
      expect(requestRender).not.toHaveBeenCalled();
    });
  });

  // Nodes straddling the budget cut used to trade places on every pass while
  // the camera moved (#192). The bonus that holds them steady must be
  // released once the camera settles, or the view settles on whatever drifted
  // in during the move instead of the exact selection.
  it('gives on-screen nodes an incumbent bonus only while the camera is moving', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValue(renderData);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    const { viewer, triggerUpdate, triggerMoveStart, triggerMoveEnd } = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    const lastOptions = () =>
      selectNodesMock.mock.lastCall![0] as { incumbents: Set<string>; incumbentBonus: number };

    triggerUpdate();
    expect(lastOptions().incumbentBonus).toBe(1);

    triggerMoveStart();
    triggerUpdate();
    expect(lastOptions().incumbentBonus).toBeGreaterThan(1);
    expect(lastOptions().incumbents).toEqual(new Set(['0-0-0-0']));

    triggerMoveEnd();
    expect(lastOptions().incumbentBonus).toBe(1);
  });

  it('passes viewAxisBias to node selection, on by default', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValue(renderData);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    const lastBias = () => (selectNodesMock.mock.lastCall![0] as { viewAxisBias: number }).viewAxisBias;

    const byDefault = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', byDefault.viewer, { debounceMs: 0 });
    byDefault.triggerUpdate();
    expect(lastBias()).toBe(2);

    mockCopc(undefined);
    const disabled = makeFakeViewer();
    await CopcDataSource.load('https://example.com/sample.copc.laz', disabled.viewer, {
      debounceMs: 0,
      viewAxisBias: 0,
    });
    disabled.triggerUpdate();
    expect(lastBias()).toBe(0);
  });

  // `count` used to be the length of the percentile window, which stops at
  // STAGE_SAMPLE_WINDOW — so every session past that point reported the same
  // number and two different datasets looked identical (#194).
  it('keeps counting nodes past the percentile window', async () => {
    const many: Record<string, Hierarchy.Node> = {};
    const keys: string[] = [];
    for (let i = 0; i < 300; i++) {
      const key = `3-0-0-${i}`;
      many[key] = { pointCount: 1, pointDataOffset: i, pointDataLength: 1 };
      keys.push(key);
    }
    mockCopc(undefined, many);
    workerPoolRun.mockResolvedValue(renderData);
    selectNodesMock.mockReturnValue(keys);
    const { viewer, triggerUpdate } = makeFakeViewer();

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();

    await vi.waitFor(() => expect(ds.stats.decode.count).toBe(300), { timeout: 20_000 });
    expect(ds.stats.fetch.count).toBe(300);
  }, 30_000);

  // The GPU buffers are built on the first frame that draws the node, which
  // this fake viewer never delivers — so a node can be fully decoded with
  // nothing yet uploaded, and `upload.count` has to show that (#194).
  it('does not count an upload for a node no frame has drawn', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    expect(ds.stats.decode.count).toBe(1);
    expect(ds.stats.upload.count).toBe(0);
  });

  // Fetching is latency-bound and decoding is CPU-bound, so they saturate at
  // different widths; before #194 one number set both, and buying fetch
  // parallelism meant spawning workers that had nothing to do.
  it('caps concurrent requests at the worker count by default', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { concurrency: 7 });

    // (url, gapBytes, maxGroupBytes, maxConcurrent, counter)
    expect(rangeFetcherCtor.mock.calls[0]![3]).toBe(7);
  });

  it('lets maxConcurrentRequests exceed the worker count', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      concurrency: 5,
      maxConcurrentRequests: 24,
    });

    expect(rangeFetcherCtor.mock.calls[0]![3]).toBe(24);
    // The pool stays small: the point is to widen fetching *without* paying
    // for 24 workers and 24 laz-perf instances.
    expect(workerPoolSizes.at(-1)).toBe(5);
  });

  // Pinned keys are skipped by eviction, so pinning prefetch candidates on top
  // of the shown set could leave nothing evictable and let the cache grow past
  // maxCacheNodes (#212).
  it('keeps the cache within maxCacheNodes when prefetch candidates outnumber it', async () => {
    const prefetchNodes: Record<string, Hierarchy.Node> = {};
    for (let i = 0; i < 6; i++) {
      prefetchNodes[`3-0-0-${i}`] = { pointCount: 1, pointDataOffset: 10 + i, pointDataLength: 1 };
    }
    mockCopc(undefined, prefetchNodes);
    workerPoolRun.mockResolvedValue(renderData);
    selectNodesMock.mockImplementation((opts: unknown) => {
      const { onPrefetchCandidate } = opts as { onPrefetchCandidate: (key: string) => void };
      for (const key of Object.keys(prefetchNodes)) onPrefetchCandidate(key);
      return ['0-0-0-0'];
    });
    const { viewer, addPrimitive, removePrimitive, triggerUpdate } = makeFakeViewer();

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      debounceMs: 0,
      concurrency: 8,
      maxCacheNodes: 3,
    });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(7));

    expect(ds.cacheSize).toBeLessThanOrEqual(3);
    // The shown node itself is still pinned and survives the evictions.
    const rootPrimitive = addPrimitive.mock.calls.find((call) => call[0].show)![0];
    expect(removePrimitive).not.toHaveBeenCalledWith(rootPrimitive);
  });

  describe('prefetchIdleOnly', () => {
    const PREFETCH_NODE: Record<string, Hierarchy.Node> = {
      '3-0-0-0': { pointCount: 1, pointDataOffset: 10, pointDataLength: 1 },
    };

    /** Root on screen, '3-0-0-0' a prefetch candidate; the root's bytes
     *  arrive only when the returned `release` is called. */
    function setUp() {
      mockCopc(undefined, PREFETCH_NODE);
      workerPoolRun.mockResolvedValue(renderData);
      selectNodesMock.mockImplementation((opts: unknown) => {
        (opts as { onPrefetchCandidate: (key: string) => void }).onPrefetchCandidate('3-0-0-0');
        return ['0-0-0-0'];
      });
      let release!: () => void;
      rangeFetcherFetch.mockImplementation((begin: number) => {
        if (begin !== 0) return makeResolvedCancellable(new Uint8Array([0]));
        const promise = new Promise<Uint8Array>((resolve) => {
          release = () => resolve(new Uint8Array([0]));
        }) as Promise<Uint8Array> & { cancel: () => void };
        promise.cancel = vi.fn();
        return promise;
      });
      return { release: () => release() };
    }

    const prefetchFetches = () => rangeFetcherFetch.mock.calls.filter((call) => call[0] === 10).length;

    it('when off, prefetches while a visible load is still downloading', async () => {
      setUp();
      const { viewer, triggerUpdate } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        prefetchIdleOnly: false,
      });

      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(2));

      expect(prefetchFetches()).toBe(1);
    });

    it('by default, holds prefetch back until the visible load finishes, then starts it without another pass', async () => {
      const { release } = setUp();
      const { viewer, triggerUpdate, addPrimitive } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });

      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(prefetchFetches()).toBe(0);

      release();
      await vi.waitFor(() => expect(prefetchFetches()).toBe(1));
      await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
      expect(selectNodesMock).toHaveBeenCalledTimes(1);
    });

    it('works alongside the adaptive gap', async () => {
      const { release } = setUp();
      const { viewer, triggerUpdate } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        adaptiveMergeGap: true,
        prefetchIdleOnly: true,
      });

      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(prefetchFetches()).toBe(0);
      expect(rangeFetcherCtor.mock.calls[0]![6]).toEqual({});

      release();
      await vi.waitFor(() => expect(prefetchFetches()).toBe(1));
    });
  });

  it('builds the fetcher with the adaptive gap by default', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });

    expect(rangeFetcherCtor.mock.calls[0]![6]).toEqual({});
    expect(workerPoolSizes).toEqual([5]);
  });

  it('builds the fetcher with a fixed gap when adaptiveMergeGap is false', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();

    await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      debounceMs: 0,
      adaptiveMergeGap: false,
    });

    expect(rangeFetcherCtor.mock.calls[0]![6]).toBeUndefined();
  });

  describe('decodeBackpressure', () => {
    const KEYS = ['0-0-0-0', '1-0-0-0', '1-1-1-1'];
    const PREFETCH: Record<string, Hierarchy.Node> = {
      ...EXTRA_NODES,
      '3-0-0-0': { pointCount: 1, pointDataOffset: 10, pointDataLength: 1 },
    };
    const fetchedOffsets = () => rangeFetcherFetch.mock.calls.map((call) => call[0] as number);

    /** The first node's load fills the decode queue (backlog 5, one per
     *  worker) until `free()` empties it and lets that node's decode finish. */
    function cpuBoundAfterFirstLoad() {
      let finishDecode!: () => void;
      rangeFetcherFetch.mockImplementation(() => {
        workerPoolState.backlog = 5;
        return makeResolvedCancellable(new Uint8Array([0]));
      });
      workerPoolRun.mockImplementationOnce(
        () => new Promise((resolve) => (finishDecode = () => resolve(renderData))),
      );
      workerPoolRun.mockResolvedValue(renderData);
      return {
        free: () => {
          workerPoolState.backlog = 0;
          finishDecode();
        },
      };
    }

    function selectWithPrefetch(keys: string[]) {
      selectNodesMock.mockImplementation((opts: unknown) => {
        (opts as { onPrefetchCandidate: (key: string) => void }).onPrefetchCandidate('3-0-0-0');
        return keys;
      });
    }

    it('is off by default: a full decode queue holds nothing back, and decode calls are unchanged', async () => {
      mockCopc(undefined, PREFETCH);
      cpuBoundAfterFirstLoad();
      selectWithPrefetch(KEYS);
      const { viewer, triggerUpdate } = makeFakeViewer();
      // prefetchIdleOnly (on by default) would hold the prefetch at offset 10
      // behind the stuck decodes for its own reason.
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        prefetchIdleOnly: false,
      });

      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(4));

      expect(fetchedOffsets()).toEqual([0, 1, 2, 10]);
      await vi.waitFor(() => expect(workerPoolRun.mock.calls.length).toBeGreaterThan(0));
      for (const call of workerPoolRun.mock.calls) expect(call).toHaveLength(2); // plain run(payload, transfer)
    });

    it('holds back visible loads and prefetch while a full round of decoding is queued', async () => {
      mockCopc(undefined, PREFETCH);
      cpuBoundAfterFirstLoad();
      selectWithPrefetch(KEYS);
      const { viewer, triggerUpdate } = makeFakeViewer();
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        decodeBackpressure: true,
      });

      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fetchedOffsets()).toEqual([0]);
      expect(ds.stats.decodeQueue).toMatchObject({ waiting: 5, deferredLoads: 2 });
    });

    it('starts the held-back loads, in selection order, once decoding catches up', async () => {
      mockCopc(undefined, PREFETCH);
      const { free } = cpuBoundAfterFirstLoad();
      selectWithPrefetch(KEYS);
      const { viewer, triggerUpdate } = makeFakeViewer();
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        decodeBackpressure: true,
      });
      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));

      rangeFetcherFetch.mockImplementation(() => makeResolvedCancellable(new Uint8Array([0])));
      free();

      await vi.waitFor(() => expect(fetchedOffsets().slice(0, 3)).toEqual([0, 1, 2]));
      expect(ds.stats.decodeQueue.deferredLoads).toBe(0);
    });

    it('drops a held-back load the camera has since moved past', async () => {
      mockCopc(undefined, PREFETCH);
      const { free } = cpuBoundAfterFirstLoad();
      selectWithPrefetch(KEYS);
      const { viewer, triggerUpdate } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        decodeBackpressure: true,
      });
      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));

      selectWithPrefetch(['0-0-0-0', '1-1-1-1']);
      triggerUpdate();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchedOffsets()).toEqual([0]);

      rangeFetcherFetch.mockImplementation(() => makeResolvedCancellable(new Uint8Array([0])));
      free();

      await vi.waitFor(() => expect(fetchedOffsets()).toContain(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchedOffsets()).not.toContain(1);
    });

    it('decodes prefetched nodes behind visible ones', async () => {
      mockCopc(undefined, PREFETCH);
      workerPoolRun.mockResolvedValue(renderData);
      selectWithPrefetch(['0-0-0-0']);
      const { viewer, triggerUpdate } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        decodeBackpressure: true,
      });

      triggerUpdate();
      await vi.waitFor(() => expect(workerPoolRun).toHaveBeenCalledTimes(2));

      const byNode = new Map(
        workerPoolRun.mock.calls.map((call) => [(call[0] as { node: { pointDataOffset: number } }).node.pointDataOffset, call]),
      );
      expect(byNode.get(0)).toHaveLength(2); // visible: default priority
      expect(byNode.get(10)![3]).toBe(-1); // prefetch: below it
    });
  });

  describe('prefetchIdleOnly and decodeBackpressure together', () => {
    const PREFETCH: Record<string, Hierarchy.Node> = {
      '3-0-0-0': { pointCount: 1, pointDataOffset: 10, pointDataLength: 1 },
    };
    const prefetched = () => rangeFetcherFetch.mock.calls.some((call) => call[0] === 10);

    /** Root on screen and loading until `releaseRoot()`; '3-0-0-0' a prefetch candidate. */
    async function start() {
      mockCopc(undefined, PREFETCH);
      workerPoolRun.mockResolvedValue(renderData);
      selectNodesMock.mockImplementation((opts: unknown) => {
        (opts as { onPrefetchCandidate: (key: string) => void }).onPrefetchCandidate('3-0-0-0');
        return ['0-0-0-0'];
      });
      let releaseRoot!: () => void;
      rangeFetcherFetch.mockImplementation((begin: number) => {
        if (begin !== 0) return makeResolvedCancellable(new Uint8Array([0]));
        const promise = new Promise<Uint8Array>((resolve) => {
          releaseRoot = () => resolve(new Uint8Array([0]));
        }) as Promise<Uint8Array> & { cancel: () => void };
        promise.cancel = vi.fn();
        return promise;
      });
      const { viewer, triggerUpdate } = makeFakeViewer();
      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        prefetchIdleOnly: true,
        decodeBackpressure: true,
      });
      return { triggerUpdate, releaseRoot: () => releaseRoot() };
    }

    it('holds prefetch while the visible load is pending, even with an empty decode queue', async () => {
      const { triggerUpdate } = await start();
      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(prefetched()).toBe(false);
    });

    it('holds prefetch while decodes are queued, even after the visible load has finished', async () => {
      const { triggerUpdate, releaseRoot } = await start();
      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));

      workerPoolState.backlog = 1; // someone else's decode is still waiting
      releaseRoot();
      await vi.waitFor(() => expect(workerPoolRun).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(prefetched()).toBe(false);

      // Next pass with the queue drained: now both rules allow it.
      workerPoolState.backlog = 0;
      triggerUpdate();
      await vi.waitFor(() => expect(prefetched()).toBe(true));
    });

    it('prefetches as soon as both conditions clear', async () => {
      const { triggerUpdate, releaseRoot } = await start();
      triggerUpdate();
      await vi.waitFor(() => expect(rangeFetcherFetch).toHaveBeenCalledTimes(1));

      releaseRoot();

      await vi.waitFor(() => expect(prefetched()).toBe(true));
    });
  });

  describe('strictCacheBudget', () => {
    /** Two nodes on screen with room for one, then only the root. */
    async function shrinkSelection(options: Record<string, unknown>) {
      mockCopc(undefined, EXTRA_NODES);
      workerPoolRun.mockResolvedValue(renderData);
      selectNodesMock.mockReturnValue(['0-0-0-0', '1-0-0-0']);
      const { viewer, triggerUpdate, addPrimitive } = makeFakeViewer();
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        maxCacheNodes: 1,
        ...options,
      });
      triggerUpdate();
      await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
      triggerUpdate(); // pins both now that they are cached
      expect(ds.stats.cache).toMatchObject({ nodes: 2, pinned: 2, evictions: 0 });

      selectNodesMock.mockReturnValue(['0-0-0-0']);
      triggerUpdate();
      return ds;
    }

    it('by default leaves the cache over budget until the next insert', async () => {
      const ds = await shrinkSelection({});
      expect(ds.stats.cache).toMatchObject({ nodes: 2, evictions: 0 });
    });

    it('evicts a node as soon as it leaves the screen when on', async () => {
      const ds = await shrinkSelection({ strictCacheBudget: true });
      expect(ds.stats.cache).toMatchObject({ nodes: 1, pinned: 1, evictions: 1 });
    });
  });

  describe('maxCompressedCacheBytes', () => {
    /** Root plus one child on screen, then root alone (evicting the child), then both again. */
    async function revisit(options: Record<string, unknown>) {
      mockCopc(undefined, EXTRA_NODES);
      workerPoolRun.mockResolvedValue(renderData);
      selectNodesMock.mockReturnValue(['0-0-0-0', '1-0-0-0']);
      const { viewer, triggerUpdate, addPrimitive } = makeFakeViewer();
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        debounceMs: 0,
        maxCacheNodes: 1,
        strictCacheBudget: true,
        ...options,
      });
      triggerUpdate();
      await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
      triggerUpdate();
      selectNodesMock.mockReturnValue(['0-0-0-0']);
      triggerUpdate();
      expect(ds.stats.cache).toMatchObject({ nodes: 1, evictions: 1 });

      const fetchesBefore = rangeFetcherFetch.mock.calls.length;
      selectNodesMock.mockReturnValue(['0-0-0-0', '1-0-0-0']);
      triggerUpdate();
      await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(3));
      return { ds, refetches: rangeFetcherFetch.mock.calls.length - fetchesBefore };
    }

    it('by default requests an evicted node again', async () => {
      const { ds, refetches } = await revisit({});
      expect(refetches).toBe(1);
      expect(ds.stats.cache).toMatchObject({
        compressedHits: 0,
        compressedNodes: 0,
        compressedBytes: 0,
      });
    });

    it('decodes an evicted node from its kept compressed bytes when on', async () => {
      const { ds, refetches } = await revisit({ maxCompressedCacheBytes: 1024 });
      expect(refetches).toBe(0);
      expect(ds.stats.cache).toMatchObject({ compressedHits: 1, compressedNodes: 2 });
      expect(ds.stats.cache.compressedBytes).toBeGreaterThan(0);
    });

    it('load() rejects a negative or non-finite budget', async () => {
      const { viewer } = makeFakeViewer();
      for (const maxCompressedCacheBytes of [-1, Number.NaN, Infinity]) {
        await expect(
          CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { maxCompressedCacheBytes }),
        ).rejects.toThrow(RangeError);
      }
    });
  });

  describe("concurrency: 'auto'", () => {
    it('leaves one core for the page, between 2 and 5 workers', () => {
      expect(resolveWorkerCount('auto', 16)).toBe(5);
      expect(resolveWorkerCount('auto', 6)).toBe(5);
      expect(resolveWorkerCount('auto', 4)).toBe(3);
      expect(resolveWorkerCount('auto', 2)).toBe(2);
      expect(resolveWorkerCount('auto', 1)).toBe(2);
    });

    it('assumes four cores when the browser does not say', () => {
      expect(resolveWorkerCount('auto', 0)).toBe(3);
      vi.stubGlobal('navigator', {});
      expect(resolveWorkerCount('auto')).toBe(3);
    });

    it('passes a number through untouched', () => {
      expect(resolveWorkerCount(7, 2)).toBe(7);
    });

    it('sizes the pool from the device when asked to', async () => {
      vi.stubGlobal('navigator', { ...globalThis.navigator, hardwareConcurrency: 4 });
      mockCopc(undefined);
      const { viewer } = makeFakeViewer();

      await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0, concurrency: 'auto' });

      expect(workerPoolSizes).toEqual([3]);
      expect(rangeFetcherCtor.mock.calls[0]![3]).toBe(3);
    });
  });

  it('destroy() tears down the worker pool and node cache, and removes both listeners', async () => {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, removeUpdateListener, removeMoveEndListener, triggerUpdate } =
      makeFakeViewer();

    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    // Wait for the node to actually reach NodeCache (right after scene.primitives.add),
    // not just for the worker to resolve, so destroy() has something to tear down.
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    ds.destroy();

    expect(removeUpdateListener).toHaveBeenCalledTimes(1);
    expect(removeMoveEndListener).toHaveBeenCalledTimes(1);
    expect(workerPoolDestroy).toHaveBeenCalledTimes(1);
    expect(rangeFetcherDestroy).toHaveBeenCalledTimes(1);
    expect(removePrimitive).toHaveBeenCalledTimes(1);
  });
});

describe('CopcDataSource lifecycle', () => {
  const URL = 'https://example.com/sample.copc.laz';

  it('load() rejects an invalid option before fetching anything or spawning workers', async () => {
    const { viewer } = makeFakeViewer();
    const bad: CopcDataSourceOptions[] = [
      { concurrency: 0 },
      { concurrency: 2.5 },
      { concurrency: Number.NaN },
      { sseThreshold: 0 },
      { sseThreshold: Number.NaN },
      { pixelSize: Number.NaN },
      { pixelSize: 0 },
      { eyeDomeLightingRadius: 0 },
      { eyeDomeLightingStrength: -1 },
      { maxCompressedCacheBytes: Number.NaN },
      { opacity: 2 },
      { classificationFilter: [999] },
    ];
    for (const options of bad) {
      await expect(CopcDataSource.load(URL, viewer, options), JSON.stringify(options)).rejects.toThrow(
        RangeError,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(workerPoolSizes).toEqual([]);
  });

  it("load() still accepts 'auto', unset options, and any concurrency with an external pool", async () => {
    const { viewer } = makeFakeViewer();
    mockCopc(undefined);
    (await CopcDataSource.load(URL, viewer, { concurrency: 'auto', sseThreshold: undefined })).destroy();
    mockCopc(undefined);
    const externalPool = { run: vi.fn(), destroy: vi.fn(), concurrency: 2 } as unknown as WorkerPool;
    // Ignored with an external pool, so not checked either.
    (await CopcDataSource.load(URL, viewer, { concurrency: 0 }, externalPool)).destroy();
  });

  it('load() destroys the pool it created when construction fails, but not a borrowed one', async () => {
    const { viewer } = makeFakeViewer();
    rangeFetcherCtor.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    mockCopc(undefined);
    await expect(CopcDataSource.load(URL, viewer)).rejects.toThrow('boom');
    expect(workerPoolSizes).toHaveLength(1);
    expect(workerPoolDestroy).toHaveBeenCalledTimes(1);

    const externalDestroy = vi.fn();
    const externalPool = { run: vi.fn(), destroy: externalDestroy, concurrency: 2 } as unknown as WorkerPool;
    rangeFetcherCtor.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    mockCopc(undefined);
    await expect(CopcDataSource.load(URL, viewer, {}, externalPool)).rejects.toThrow('boom');
    expect(externalDestroy).not.toHaveBeenCalled();
  });

  it('load() tears down the data source when framing the camera throws', async () => {
    const { viewer } = makeFakeViewer();
    vi.mocked(viewer.scene.camera.flyToBoundingSphere).mockImplementationOnce(() => {
      throw new Error('fly failed');
    });
    mockCopc(undefined);
    await expect(CopcDataSource.load(URL, viewer)).rejects.toThrow('fly failed');
    expect(workerPoolDestroy).toHaveBeenCalledTimes(1);
    expect(rangeFetcherDestroy).toHaveBeenCalledTimes(1);
  });

  it('destroy() cancels decode tasks still queued in a shared pool', async () => {
    mockCopc(undefined);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    const decode = makePendingCancellable<NodeRenderData>();
    const externalRun = vi.fn(() => decode);
    const externalDestroy = vi.fn();
    const externalPool = {
      run: externalRun,
      destroy: externalDestroy,
      concurrency: 2,
      backlog: 0,
    } as unknown as WorkerPool;
    const { viewer, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load(URL, viewer, { debounceMs: 0 }, externalPool);
    triggerUpdate();
    await vi.waitFor(() => expect(externalRun).toHaveBeenCalledTimes(1));

    ds.destroy();

    expect(decode.cancel).toHaveBeenCalledTimes(1);
    expect(externalDestroy).not.toHaveBeenCalled();
  });

  it('destroy() completes after viewer.destroy(), destroying primitives itself', async () => {
    mockCopc(undefined);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, removePrimitive, requestRender, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load(URL, viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));
    const primitive = addPrimitive.mock.calls[0]![0] as { isDestroyed(): boolean };

    // What Cesium's destroyObject() leaves behind: every scene method throws.
    const developerError = () => {
      throw new Cesium.DeveloperError('This object was destroyed, i.e., destroy() was called.');
    };
    (viewer as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    removePrimitive.mockImplementation(developerError);
    requestRender.mockImplementation(developerError);
    const internals = ds as unknown as {
      _edl: { destroy(): void };
      _picker: { destroy(): void };
    };
    const edlDestroy = vi.spyOn(internals._edl, 'destroy');
    const pickerDestroy = vi.spyOn(internals._picker, 'destroy');

    expect(() => ds.destroy()).not.toThrow();

    expect(removePrimitive).not.toHaveBeenCalled();
    expect(primitive.isDestroyed()).toBe(true);
    expect(workerPoolDestroy).toHaveBeenCalledTimes(1);
    expect(edlDestroy).toHaveBeenCalledTimes(1);
    expect(pickerDestroy).toHaveBeenCalledTimes(1);
  });

  it('destroy() runs every teardown step even if one throws, then rethrows', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load(URL, viewer);
    rangeFetcherDestroy.mockImplementationOnce(() => {
      throw new Error('fetcher teardown failed');
    });
    const internals = ds as unknown as { _picker: { destroy(): void } };
    const pickerDestroy = vi.spyOn(internals._picker, 'destroy');

    expect(() => ds.destroy()).toThrow('fetcher teardown failed');
    expect(workerPoolDestroy).toHaveBeenCalledTimes(1);
    expect(pickerDestroy).toHaveBeenCalledTimes(1);
    expect(() => ds.destroy()).not.toThrow(); // already destroyed: a no-op
  });
});

describe('CopcDataSource.pickPoint', () => {
  beforeEach(() => {
    selectNodesMock.mockReturnValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('returns undefined and warns once on a WebGL1-only context, without repeating the warning', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    vi.spyOn(Cesium.FeatureDetection, 'supportsWebgl2').mockReturnValue(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(ds.pickPoint(new Cesium.Cartesian2(0, 0))).toBeUndefined();
    expect(ds.pickPoint(new Cesium.Cartesian2(1, 1))).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('WebGL2');
  });

  /** Loads one visible root node and stubs every GPU-touching piece of the
   *  pick pass, leaving a real camera pose/frustum for the near/far math. The
   *  camera sits `distance` m before the root sphere's center along its view
   *  direction (0 = camera at the center, i.e. inside the node). */
  async function setupPick(opts: { distance: number; heightOffset?: number; mode?: Cesium.SceneMode }) {
    mockCopc(undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    if (opts.heightOffset !== undefined) ds.heightOffset = opts.heightOffset;
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    const { PickFramebuffer } = await import('./renderer/PickFramebuffer');
    const { PointCloudPrimitive } = await import('./renderer/PointCloudPrimitive');
    vi.spyOn(Cesium.FeatureDetection, 'supportsWebgl2').mockReturnValue(true);
    vi.spyOn(PickFramebuffer.prototype, 'ensure').mockReturnValue({ framebuffer: {}, passState: {} } as never);
    vi.spyOn(PickFramebuffer.prototype, 'clear').mockImplementation(() => {});
    vi.spyOn(PickFramebuffer.prototype, 'readPixels').mockImplementation(() => new Uint8Array(9 * 9 * 4));
    vi.spyOn(PointCloudPrimitive.prototype, 'preparePickCommand').mockReturnValue({} as never);
    vi.spyOn(Cesium.SceneTransforms as unknown as Record<string, () => unknown>, 'transformWindowToDrawingBuffer').mockReturnValue(
      new Cesium.Cartesian2(50, 50),
    );

    const sphere = (ds as unknown as { _getSphere(key: string): Cesium.BoundingSphere })._getSphere('0-0-0-0');
    // Looking straight down at the node from above (Earth-center-inward).
    const direction = Cesium.Cartesian3.negate(
      Cesium.Cartesian3.normalize(sphere.center, new Cesium.Cartesian3()),
      new Cesium.Cartesian3(),
    );
    const position = Cesium.Cartesian3.subtract(
      sphere.center,
      Cesium.Cartesian3.multiplyByScalar(direction, opts.distance, new Cesium.Cartesian3()),
      new Cesium.Cartesian3(),
    );
    const frustum = new Cesium.PerspectiveFrustum({ fov: 1, aspectRatio: 1, near: 0.1, far: 1e10 });

    const calls: string[] = [];
    const updateFrustum = vi.fn((_f: Cesium.PerspectiveFrustum) => calls.push('updateFrustum'));
    const scene = viewer.scene as unknown as Record<string, unknown>;
    scene.drawingBufferWidth = 100;
    scene.drawingBufferHeight = 100;
    scene.mode = opts.mode ?? Cesium.SceneMode.SCENE3D;
    Object.assign(scene.camera as object, { positionWC: position, directionWC: direction, frustum });
    scene.context = {
      uniformState: { updateCamera: vi.fn(() => calls.push('updateCamera')), updateFrustum },
      draw: vi.fn(() => calls.push('draw')),
    };
    return { ds, sphere, frustum, calls, updateFrustum };
  }

  // Cesium leaves czm_* view/projection uniforms at whatever the last draw set
  // — e.g. the Viewer's own scene.pick() off-center frustum — so pickPoint()
  // must re-sync them to the live camera (then tighten near/far) before its
  // own draws.
  it('re-syncs the uniform state to the current camera before drawing the pick pass', async () => {
    const { ds, calls } = await setupPick({ distance: 5000 });

    ds.pickPoint(new Cesium.Cartesian2(50, 50));

    expect(calls).toEqual(['updateCamera', 'updateFrustum', 'draw']);
  });

  // The pick target's depth can't order points across the camera's full
  // 0.1 m–1e10 m range, so near/far are narrowed to the drawn nodes' spheres.
  it("tightens the pick frustum's near/far to the drawn nodes' bounding spheres", async () => {
    const { ds, sphere, frustum, updateFrustum } = await setupPick({ distance: 5000 });

    ds.pickPoint(new Cesium.Cartesian2(50, 50));

    const tightened = updateFrustum.mock.calls[0]![0];
    expect(tightened).not.toBe(frustum); // cloned — the camera's own frustum is untouched
    expect(frustum.near).toBe(0.1);
    expect(frustum.far).toBe(1e10);
    expect(tightened.near).toBeCloseTo(5000 - sphere.radius, 3);
    expect(tightened.far).toBeCloseTo(5000 + sphere.radius, 3);
  });

  it('clamps near to 1 m when the camera is inside a drawn node', async () => {
    const { ds, sphere, updateFrustum } = await setupPick({ distance: 0 });

    ds.pickPoint(new Cesium.Cartesian2(50, 50));

    const tightened = updateFrustum.mock.calls[0]![0];
    expect(tightened.near).toBe(1);
    expect(tightened.far).toBeCloseTo(sphere.radius, 3);
  });

  // setupPick places the camera against the sphere as drawn, heightOffset included.
  it('fits the depth range to the spheres shifted by heightOffset', async () => {
    const { ds, sphere, updateFrustum } = await setupPick({ distance: 5000, heightOffset: -50 });
    const internals = ds as unknown as { _getBaseSphere(key: string): Cesium.BoundingSphere };
    const base = internals._getBaseSphere('0-0-0-0');
    expect(Cesium.Cartesian3.distance(sphere.center, base.center)).toBeCloseTo(50, 3);

    ds.pickPoint(new Cesium.Cartesian2(50, 50));

    const tightened = updateFrustum.mock.calls[0]![0];
    expect(tightened.near).toBeCloseTo(5000 - sphere.radius, 3);
    expect(tightened.far).toBeCloseTo(5000 + sphere.radius, 3);
  });

  it('reloads the camera frustum untightened outside 3D scene mode', async () => {
    const { ds, frustum, calls, updateFrustum } = await setupPick({ distance: 5000, mode: Cesium.SceneMode.SCENE2D });

    ds.pickPoint(new Cesium.Cartesian2(50, 50));

    // A preceding scene.pick() may have left a narrow off-center frustum in the
    // uniforms, so the camera's own frustum is loaded back before drawing.
    expect(updateFrustum).toHaveBeenCalledTimes(1);
    expect(updateFrustum.mock.calls[0]![0]).toBe(frustum);
    expect(calls).toEqual(['updateCamera', 'updateFrustum', 'draw']);
  });

  it('returns undefined after destroy(), without touching FeatureDetection', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    const supportsWebgl2 = vi.spyOn(Cesium.FeatureDetection, 'supportsWebgl2');
    ds.destroy();

    expect(ds.pickPoint(new Cesium.Cartesian2(0, 0))).toBeUndefined();
    expect(supportsWebgl2).not.toHaveBeenCalled();
  });
});

describe('CopcDataSource runtime API', () => {
  beforeEach(() => {
    selectNodesMock.mockReturnValue([]);
  });

  it('pixelSize get/set writes the shared ref and requests a render', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { pixelSize: 2 });
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.pixelSize).toBe(2);
    ds.pixelSize = 5;
    expect(ds.pixelSize).toBe(5);
    expect(requestRender).toHaveBeenCalled();
  });

  it('pointSizeMode get/set writes the shared ref and requests a render', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.pointSizeMode).toBe('fixed');
    ds.pointSizeMode = 'attenuated';
    expect(ds.pointSizeMode).toBe('attenuated');
    expect(requestRender).toHaveBeenCalled();
  });

  it('attenuationFactor/minPixelSize/maxPixelSize get/set write the shared ref and request a render', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.attenuationFactor).toBe(100);
    expect(ds.minPixelSize).toBe(1);
    expect(ds.maxPixelSize).toBe(6);

    ds.attenuationFactor = 80;
    ds.minPixelSize = 2;
    ds.maxPixelSize = 8;

    expect(ds.attenuationFactor).toBe(80);
    expect(ds.minPixelSize).toBe(2);
    expect(ds.maxPixelSize).toBe(8);
    expect(requestRender).toHaveBeenCalled();
  });

  it('attenuationFactor set throws RangeError for a non-positive or non-finite value', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(() => {
      ds.attenuationFactor = 0;
    }).toThrow(RangeError);
    expect(() => {
      ds.attenuationFactor = -10;
    }).toThrow(RangeError);
    expect(() => {
      ds.attenuationFactor = NaN;
    }).toThrow(RangeError);
  });

  // NaN from a cleared text box (`parseFloat('')`) used to blank the cloud
  // with no error: NaN spheres, matrices or comparisons.
  it('heightOffset, pixelSize and sseThreshold setters reject values that would blank the cloud', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    for (const bad of [NaN, Infinity]) {
      expect(() => {
        ds.heightOffset = bad;
      }).toThrow(RangeError);
    }
    for (const bad of [NaN, Infinity, 0, -1]) {
      expect(() => {
        ds.pixelSize = bad;
      }).toThrow(RangeError);
      expect(() => {
        ds.sseThreshold = bad;
      }).toThrow(RangeError);
    }
    ds.heightOffset = -12.5;
    expect(ds.heightOffset).toBe(-12.5);
  });

  it('treats an option passed as undefined as not set', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      debounceMs: undefined,
      maxCacheNodes: undefined,
      pixelSize: undefined,
      autoFrame: undefined,
    });

    const opts = (ds as unknown as { _options: { debounceMs: number; maxCacheNodes: number } })._options;
    expect(opts.debounceMs).toBeGreaterThan(0);
    expect(opts.maxCacheNodes).toBeGreaterThan(0);
    expect(ds.pixelSize).toBeGreaterThan(0);
    expect(viewer.scene.camera.flyToBoundingSphere).toHaveBeenCalledTimes(1); // autoFrame default
  });

  it('minPixelSize/maxPixelSize setters reject a bound that would invert the pair', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      minPixelSize: 1,
      maxPixelSize: 6,
    });

    expect(() => {
      ds.minPixelSize = 10; // above the current max (6)
    }).toThrow(RangeError);
    expect(() => {
      ds.maxPixelSize = 0.5; // below the current min (1)
    }).toThrow(RangeError);
    expect(() => {
      ds.minPixelSize = -1;
    }).toThrow(RangeError);
  });

  it('load() rejects a non-positive attenuationFactor or an inverted min/max pixel size', async () => {
    const { viewer } = makeFakeViewer();

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { attenuationFactor: -5 }),
    ).rejects.toThrow(RangeError);

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { minPixelSize: 8, maxPixelSize: 2 }),
    ).rejects.toThrow(RangeError);
  });

  it('opacity get/set writes the shared ref and requests a render', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.opacity).toBe(1);
    ds.opacity = 0.4;
    expect(ds.opacity).toBe(0.4);
    expect(requestRender).toHaveBeenCalled();
  });

  it('opacity set throws RangeError outside 0-1', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(() => {
      ds.opacity = 1.5;
    }).toThrow(RangeError);
    expect(() => {
      ds.opacity = -0.1;
    }).toThrow(RangeError);
    expect(() => {
      ds.opacity = NaN;
    }).toThrow(RangeError);
  });

  it('load() rejects an out-of-range opacity option', async () => {
    const { viewer } = makeFakeViewer();
    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { opacity: -5 }),
    ).rejects.toThrow(RangeError);
  });

  it('eyeDomeLighting options default off and are live-settable with a render request', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.eyeDomeLighting).toBe(false);
    expect(ds.eyeDomeLightingStrength).toBe(1);
    expect(ds.eyeDomeLightingRadius).toBe(1);
    ds.eyeDomeLighting = true;
    ds.eyeDomeLightingStrength = 0;
    ds.eyeDomeLightingRadius = 2.5;
    expect(ds.eyeDomeLighting).toBe(true);
    expect(ds.eyeDomeLightingStrength).toBe(0);
    expect(ds.eyeDomeLightingRadius).toBe(2.5);
    expect(requestRender).toHaveBeenCalledTimes(3);
  });

  it('eyeDomeLighting strength/radius setters throw RangeError on invalid values', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(() => {
      ds.eyeDomeLightingStrength = -1;
    }).toThrow(RangeError);
    expect(() => {
      ds.eyeDomeLightingStrength = NaN;
    }).toThrow(RangeError);
    expect(() => {
      ds.eyeDomeLightingRadius = 0;
    }).toThrow(RangeError);
    expect(() => {
      ds.eyeDomeLightingRadius = Infinity;
    }).toThrow(RangeError);
  });

  it('load() rejects invalid eyeDomeLighting strength/radius options', async () => {
    const { viewer } = makeFakeViewer();
    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { eyeDomeLightingStrength: -1 }),
    ).rejects.toThrow(RangeError);

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { eyeDomeLightingRadius: 0 }),
    ).rejects.toThrow(RangeError);
  });

  it('clip planes/boxes/mode are live-settable, copied, and clearable', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.clipPlanes).toEqual([]);
    expect(ds.clipBoxes).toEqual([]);
    expect(ds.clipMode).toBe('inside');

    const plane = new Cesium.Plane(Cesium.Cartesian3.UNIT_Z, -5);
    const box = Cesium.Matrix4.fromScale(new Cesium.Cartesian3(2, 2, 2));
    ds.clipPlanes = [plane];
    ds.clipBoxes = [box];
    ds.clipMode = 'outside';
    expect(requestRender).toHaveBeenCalledTimes(3);

    plane.distance = 99; // mutating the caller's object afterwards has no effect
    box[12] = 99;
    expect(ds.clipPlanes[0]!.distance).toBe(-5);
    expect(ds.clipBoxes[0]![12]).toBe(0);
    expect(ds.clipMode).toBe('outside');

    ds.clipPlanes = undefined;
    ds.clipBoxes = [];
    expect(ds.clipPlanes).toEqual([]);
    expect(ds.clipBoxes).toEqual([]);
  });

  it('clip setters and load() reject invalid regions', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    const singular = Cesium.Matrix4.fromScale(new Cesium.Cartesian3(1, 0, 1));

    expect(() => {
      ds.clipBoxes = [singular];
    }).toThrow(RangeError);
    expect(() => {
      ds.clipPlanes = Array(7).fill(new Cesium.Plane(Cesium.Cartesian3.UNIT_Z, 0));
    }).toThrow(RangeError);

    ds.clipMode = 'outside';
    expect(() => {
      ds.clipMode = 'foo' as never;
    }).toThrow(RangeError);
    expect(ds.clipMode).toBe('outside'); // state unchanged after the throw

    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { clipBoxes: [singular] }),
    ).rejects.toThrow(RangeError);
    await expect(
      CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
        clipMode: 'foo' as never,
      }),
    ).rejects.toThrow(RangeError);
  });

  it('heightOffset get/set writes the shared ref and requests a render', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);
    requestRender.mockClear(); // ignore the render(s) requested during load()

    expect(ds.heightOffset).toBe(0);
    ds.heightOffset = -12.5;
    expect(ds.heightOffset).toBe(-12.5);
    expect(requestRender).toHaveBeenCalled();
  });

  it('hands selectNodes a clip cull that follows the live clip regions (#228)', async () => {
    mockCopc(undefined);
    const { viewer, triggerMoveEnd } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      sseThreshold: 250,
      debounceMs: 1_000_000,
    });
    selectNodesMock.mockClear();
    triggerMoveEnd(); // runs a pass at once
    const { isClippedAway } = selectNodesMock.mock.calls[0]![0] as {
      isClippedAway: (sphere: Cesium.BoundingSphere) => boolean;
    };
    const sphere = new Cesium.BoundingSphere(new Cesium.Cartesian3(-100, 0, 0), 10);
    expect(isClippedAway(sphere)).toBe(false);

    ds.clipPlanes = [new Cesium.Plane(Cesium.Cartesian3.UNIT_X, 0)]; // keeps x >= 0
    expect(isClippedAway(sphere)).toBe(true);
    ds.clipMode = 'outside';
    expect(isClippedAway(sphere)).toBe(false);
  });

  it('heightOffset moves the spheres culling, LoD and EDL use (#229)', async () => {
    mockCopc(undefined);
    const { viewer } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      debounceMs: 1_000_000,
    });
    const internals = ds as unknown as {
      _getSphere(key: string): Cesium.BoundingSphere;
      _getBaseSphere(key: string): Cesium.BoundingSphere;
      _edl: { boundingVolume: Cesium.BoundingSphere };
      _lodDirty: boolean;
    };
    const base = Cesium.BoundingSphere.clone(internals._getSphere('0-0-0-0'));
    expect(internals._getSphere('0-0-0-0')).toBe(internals._getBaseSphere('0-0-0-0'));
    internals._lodDirty = false;

    ds.heightOffset = 500;

    const drawn = internals._getSphere('0-0-0-0');
    const up = Cesium.Cartesian3.normalize(base.center, new Cesium.Cartesian3());
    const moved = Cesium.Cartesian3.subtract(drawn.center, base.center, new Cesium.Cartesian3());
    expect(Cesium.Cartesian3.dot(moved, up)).toBeCloseTo(500, 3);
    expect(internals._getBaseSphere('0-0-0-0')).toEqual(base);
    expect(internals._edl.boundingVolume).toBe(drawn);
    expect(internals._lodDirty).toBe(true);

    ds.heightOffset = 0;
    expect(internals._getSphere('0-0-0-0')).toBe(internals._getBaseSphere('0-0-0-0'));
  });

  it('sseThreshold set marks the LoD dirty and asks for a frame; the next pass uses it', async () => {
    mockCopc(undefined);
    const { viewer, requestRender, triggerMoveEnd } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, {
      sseThreshold: 250,
      debounceMs: 1_000_000,
    });
    selectNodesMock.mockClear();
    requestRender.mockClear();
    const internals = ds as unknown as { _lodDirty: boolean };
    internals._lodDirty = false;

    expect(ds.sseThreshold).toBe(250);
    ds.sseThreshold = 100;
    expect(ds.sseThreshold).toBe(100);
    // No pass on assignment: a slider would otherwise run one per input event.
    expect(selectNodesMock).not.toHaveBeenCalled();
    expect(internals._lodDirty).toBe(true);
    expect(requestRender).toHaveBeenCalled();

    triggerMoveEnd();
    expect(selectNodesMock).toHaveBeenCalledWith(expect.objectContaining({ sseThreshold: 100 }));
  });

  it('changes colorMode without re-dispatching any node to the worker', async () => {
    // The whole point of the styling API: colour lives in a uniform, so the
    // cached nodes and their GPU buffers are untouched by a mode switch.
    mockCopc(undefined);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const { viewer, addPrimitive, requestRender, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    const dispatchesBefore = workerPoolRun.mock.calls.length;
    requestRender.mockClear();
    expect(ds.colorMode).toBe('rgb');

    ds.colorMode = 'intensity';

    expect(ds.colorMode).toBe('intensity');
    expect(workerPoolRun.mock.calls.length).toBe(dispatchesBefore);
    expect(ds.cacheSize).toBe(1);
    expect(requestRender).toHaveBeenCalled();
  });

  it('applies classificationFilter to the shared style, and rejects a non-classification value', async () => {
    mockCopc(undefined);
    const { viewer, requestRender } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer);

    expect(ds.classificationFilter).toBeUndefined();
    ds.classificationFilter = [2, 6];
    expect(ds.classificationFilter).toEqual([2, 6]);
    expect(requestRender).toHaveBeenCalled();

    // The mask is built before anything is assigned, so a bad value leaves the
    // previous filter in place rather than half-applying the new one.
    expect(() => (ds.classificationFilter = [2, 999])).toThrow(RangeError);
    expect(ds.classificationFilter).toEqual([2, 6]);
  });

  it('grows the intensity range as nodes load, and stops once the caller pins it', async () => {
    mockCopc(undefined, EXTRA_NODES);
    selectNodesMock.mockReturnValue(['0-0-0-0']);
    workerPoolRun.mockResolvedValueOnce({ ...renderData, maxIntensity: 4095 });
    const { viewer, addPrimitive, triggerUpdate } = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', viewer, { debounceMs: 0 });

    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(1));

    // LAS producers rarely fill the 16-bit span, so a fixed 0-65535 mapping
    // would render this file nearly black.
    expect(ds.intensityRange).toEqual([0, 4095]);

    ds.intensityRange = [0, 1000];
    expect(ds.intensityRange).toEqual([0, 1000]);

    // A later, brighter node must not widen a range the caller pinned.
    selectNodesMock.mockReturnValue(['0-0-0-0', '1-0-0-0']);
    workerPoolRun.mockResolvedValueOnce({ ...renderData, maxIntensity: 60000 });
    triggerUpdate();
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    expect(ds.intensityRange).toEqual([0, 1000]);
  });

  it('honours colorMode/classificationFilter/intensityRange passed to load()', async () => {
    mockCopc(undefined);
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer, {
      colorMode: 'classification',
      classificationFilter: [2],
      intensityRange: [10, 500],
    });

    expect(ds.colorMode).toBe('classification');
    expect(ds.classificationFilter).toEqual([2]);
    expect(ds.intensityRange).toEqual([10, 500]);
  });

  it('exposes maxDepth/nodeCount/cacheSize as read-only state', async () => {
    mockCopc(undefined);
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    expect(ds.nodeCount).toBe(1); // the single '0-0-0-0' node from mockCopc()'s fixture
    expect(ds.maxDepth).toBe(0);
    expect(ds.cacheSize).toBe(0); // nothing loaded yet
  });

  it('reports the file size and the bytes spent reaching it via stats (#181)', async () => {
    mockCopc(undefined);
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    // Read off the probe's Content-Range, not a separate HEAD request.
    expect(ds.stats.fileBytes).toBe(1_000_000);
    // The probe alone is one request; the point of counting centrally is that
    // the header and hierarchy pages land in the same tally as point data.
    expect(ds.stats.requestCount).toBeGreaterThan(0);
    expect(ds.stats.transferredBytes).toBeGreaterThan(0);
    // Far short of the whole file — that gap is the claim being measured.
    expect(ds.stats.transferredBytes).toBeLessThan(ds.stats.fileBytes);
  });

  it('starts every stage timing empty, so percentiles read 0 before any node loads', async () => {
    mockCopc(undefined);
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer);

    for (const stage of [ds.stats.fetch, ds.stats.decode, ds.stats.upload]) {
      expect(stage).toEqual({ count: 0, p50: 0, p95: 0 });
    }
  });
});

describe('CopcDataSource._sphereCache', () => {
  it('caps the cache size, evicting least-recently-used entries past the cap, and still returns a correct sphere on re-request', async () => {
    mockCopc(undefined);
    const ds = (await CopcDataSource.load('https://example.com/sample.copc.laz', fakeViewer)) as unknown as {
      _getSphere(key: string): { center: unknown; radius: number };
      _sphereCache: Map<string, unknown>;
    };

    // Synthetic (not real hierarchy) keys are fine here — getNodeBoundingSphere
    // only parses "level-x-y-z" and does pure arithmetic on it, so this
    // exercises _sphereCache's own eviction logic without needing a bigger
    // fixture hierarchy or a real LoD pass.
    const keyCount = ds._sphereCache.size + 5001; // push well past the 5000-entry cap
    for (let i = 0; i < keyCount; i++) {
      ds._getSphere(`0-0-0-${i}`);
    }

    expect(ds._sphereCache.size).toBeLessThanOrEqual(5000);
    // The earliest keys were evicted first (LRU / insertion order)...
    expect(ds._sphereCache.has('0-0-0-0')).toBe(false);
    // ...while a recently-requested one is still cached...
    expect(ds._sphereCache.has(`0-0-0-${keyCount - 1}`)).toBe(true);
    // ...and re-requesting an evicted key transparently recomputes a valid sphere.
    const recomputed = ds._getSphere('0-0-0-0');
    expect(recomputed.radius).toBeGreaterThan(0);
  });
});

describe('CopcDataSource skipIdleLoD', () => {
  beforeEach(() => {
    selectNodesMock.mockReset();
    selectNodesMock.mockReturnValue(['0-0-0-0']);
  });

  /** Loads with the option set, runs passes until the root node is cached and
   *  the scheduler is quiet, and returns handles to poke the view afterwards. */
  async function settle(skipIdleLoD: boolean, extraNodes = false) {
    mockCopc(undefined, extraNodes ? EXTRA_NODES : undefined);
    workerPoolRun.mockResolvedValueOnce(renderData);
    const fake = makeFakeViewer();
    const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fake.viewer, {
      debounceMs: 0,
      skipIdleLoD,
    });
    fake.triggerUpdate();
    await vi.waitFor(() => expect(fake.addPrimitive).toHaveBeenCalledTimes(1));
    fake.triggerUpdate(); // load settled -> dirty -> one more pass
    await vi.waitFor(() => expect(ds.stats.pendingNodes).toBe(0));
    fake.triggerUpdate();
    selectNodesMock.mockClear();
    return { ...fake, ds };
  }

  it('does not run a pass on an idle frame once settled', async () => {
    const { triggerUpdate } = await settle(true);
    triggerUpdate();
    triggerUpdate();
    expect(selectNodesMock).not.toHaveBeenCalled();
  });

  it('keeps running a pass every tick when the option is off', async () => {
    const { triggerUpdate } = await settle(false);
    triggerUpdate();
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(2);
  });

  it('runs a pass after the camera moves', async () => {
    const { viewer, triggerUpdate } = await settle(true);
    triggerUpdate();
    expect(selectNodesMock).not.toHaveBeenCalled();
    (viewer.scene.camera.positionWC as Cesium.Cartesian3).x += 1;
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pass after the viewport is resized', async () => {
    const { viewer, triggerUpdate } = await settle(true);
    (viewer.scene.canvas as { clientHeight: number }).clientHeight = 700;
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pass after a node load completes', async () => {
    const { ds, triggerUpdate, addPrimitive } = await settle(true, true);
    workerPoolRun.mockResolvedValueOnce(renderData);
    selectNodesMock.mockReturnValue(['0-0-0-0', '1-0-0-0']);
    (ds as unknown as { _lodDirty: boolean })._lodDirty = true;
    triggerUpdate(); // dispatches the load
    await vi.waitFor(() => expect(addPrimitive).toHaveBeenCalledTimes(2));
    selectNodesMock.mockClear();
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
    triggerUpdate();
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pass after a hierarchy page loads', async () => {
    const { ds } = await settle(true);
    const inner = ds as unknown as {
      _pager: { pages: Record<string, unknown>; loadPage(key: string): Promise<void> };
    };
    inner._pager.pages['1-1-1-1'] = { pageOffset: 100, pageLength: 20 };
    loadHierarchyPage.mockResolvedValueOnce({ nodes: {}, pages: {} });
    await inner._pager.loadPage('1-1-1-1');
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pass after a setter that affects selection', async () => {
    const { ds, triggerUpdate } = await settle(true);
    ds.sseThreshold = 100;
    expect(selectNodesMock).not.toHaveBeenCalled();
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pass after a clip setting changes', async () => {
    const { ds, triggerUpdate } = await settle(true);
    ds.clipMode = 'outside';
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the debounce cadence across skipped ticks', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      mockCopc();
      workerPoolRun.mockResolvedValueOnce(renderData);
      const fake = makeFakeViewer();
      const ds = await CopcDataSource.load('https://example.com/sample.copc.laz', fake.viewer, {
        debounceMs: 100,
        skipIdleLoD: true,
      });
      const tick = (ms: number) => {
        now += ms;
        fake.triggerUpdate();
      };
      tick(1000);
      await vi.waitFor(() => expect(fake.addPrimitive).toHaveBeenCalledTimes(1));
      tick(1000);
      await vi.waitFor(() => expect(ds.stats.pendingNodes).toBe(0));
      tick(1000);
      selectNodesMock.mockClear();

      tick(1000); // idle: skipped, but restarts the debounce clock
      expect(selectNodesMock).not.toHaveBeenCalled();
      (fake.viewer.scene.camera.positionWC as Cesium.Cartesian3).x += 1;
      tick(50); // the view changed, but only 50 ms after the skipped tick
      expect(selectNodesMock).not.toHaveBeenCalled();
      tick(60);
      expect(selectNodesMock).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps running passes while the camera is moving', async () => {
    const { triggerUpdate, triggerMoveStart } = await settle(true);
    triggerMoveStart();
    triggerUpdate();
    triggerUpdate();
    expect(selectNodesMock).toHaveBeenCalledTimes(2);
  });
});
