<p align="center">
  <img src="./assets/icon.png" width="120" alt="copcesium icon" />
</p>

# [copcesium](https://github.com/Jangmyun/copcesium)

[![npm version](https://img.shields.io/npm/v/copcesium.svg)](https://www.npmjs.com/package/copcesium) [![CI](https://github.com/Jangmyun/copcesium/actions/workflows/ci.yml/badge.svg)](https://github.com/Jangmyun/copcesium/actions/workflows/ci.yml) [![Publish](https://github.com/Jangmyun/copcesium/actions/workflows/publish.yml/badge.svg)](https://github.com/Jangmyun/copcesium/actions/workflows/publish.yml) [![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/Jangmyun/copcesium/blob/main/LICENSE) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/Jangmyun/copcesium/issues) [![Lines](https://img.shields.io/badge/lines-96.39%25-brightgreen.svg?style=flat)](https://github.com/Jangmyun/copcesium/actions/workflows/ci.yml)

<table align="center">
  <tr>
    <td width="50%" align="center">
      <img src="./assets/demo-autzen.gif" width="100%" alt="copcesium streaming the Autzen Stadium COPC survey onto the CesiumJS globe" />
      <br /><sub><b>Autzen Stadium</b> — Oregon, USA · ~81 MB<br /><a href="https://github.com/PDAL/data/tree/main/autzen">PDAL/data</a> · CC-BY-4.0</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/demo-niagara.gif" width="100%" alt="copcesium streaming a dense urban COPC tile of the Niagara Region" />
      <br /><sub><b>Niagara Region</b> — Ontario, Canada · ~140 MB<br /><a href="https://open.canada.ca/data/en/dataset/7069387e-9986-4297-9f55-0288e9676947">Natural Resources Canada</a> · OGL-Canada</sub>
    </td>
  </tr>
</table>

[한국어 README](./README.ko.md)

CesiumJS provider for real-time [COPC](https://copc.io/) (Cloud Optimized Point Cloud) streaming and rendering.

**▶ [Try the live demo](https://copcesium.vercel.app/)** — streams multi-gigabyte public COPC files straight from S3 in your browser. No install, no Cesium Ion token.

- **Streaming, not loading:** only the octree nodes visible to the current camera are fetched, over HTTP Range Requests — never the whole file.
- **Off the main thread:** LAZ decompression and coordinate transforms run in a pool of reused Web Workers, so decoding never blocks the UI.
- **Level of detail:** a screen-space-error-driven octree walk decides what to subdivide, so point density matches what the camera can actually resolve, and a node is only ever swapped out once its replacement is ready to show — no flash of empty space mid-transition.
- **CRS-aware:** auto-detects the source coordinate system (including compound CRSes with a non-meter vertical unit) from the file's own WKT metadata, with a proj4-backed EPSG fallback table.
- **Live-tunable:** `pixelSize`, `sseThreshold`, and the whole [styling API](#styling) can be adjusted on a running data source with no reload.
- **Genuinely drop-in:** the published package is a single self-contained `.mjs` file — the Worker and its `laz-perf` WASM module are compiled inline at build time, so there's no separate asset for your bundler to lose track of.

> 📖 **In-depth documentation lives in the [wiki](https://github.com/Jangmyun/copcesium/wiki):** [Architecture](https://github.com/Jangmyun/copcesium/wiki/Architecture) · [Options & Tuning](https://github.com/Jangmyun/copcesium/wiki/Options-and-Tuning) · [Coordinate Systems](https://github.com/Jangmyun/copcesium/wiki/Coordinate-Systems) · [Converting to COPC](https://github.com/Jangmyun/copcesium/wiki/Converting-to-COPC) · [Troubleshooting](https://github.com/Jangmyun/copcesium/wiki/Troubleshooting). This README is the quick reference.

## Table of contents

- [Demo](#demo)
- [Installation](#installation)
- [Setup](#setup)
- [Quick start](#quick-start)
- [Options](#options)
- [API reference](#api-reference)
- [Requirements: HTTP Range Requests and CORS](#requirements-http-range-requests-and-cors)
- [Coordinate systems](#coordinate-systems)
- [Example](#example)
- [Roadmap](#roadmap)
- [Credits](#credits)
- [License](#license)

## Demo

**[copcesium.vercel.app](https://copcesium.vercel.app/)** runs the [`advanced-viewer`](./examples/advanced-viewer) example against public COPC datasets — from the ~81 MB Autzen Stadium survey up to New York City (26.5 GB, 4.76 B points) and Montréal (51.9 GB, 9.72 B points). Nothing is downloaded up front: pan and zoom, and watch only the octree nodes the camera can see get fetched.

It opens on the WGS84 ellipsoid with OpenStreetMap imagery, so no Cesium Ion token is needed. Supply one and Cesium World Terrain and satellite imagery become selectable from the Global tab.

Every dataset it streams is public, and credited individually in [`examples/DATA_SOURCES.md`](./examples/DATA_SOURCES.md).

<!-- Walkthrough video slot. Replace VIDEO_ID with the YouTube id, then uncomment:
<p align="center">
  <a href="https://www.youtube.com/watch?v=VIDEO_ID">
    <img src="https://img.youtube.com/vi/VIDEO_ID/maxresdefault.jpg" width="760" alt="Watch the copcesium walkthrough" />
  </a>
</p>
-->

## Installation

Install into an existing project (the examples below use Vite). From an empty folder, scaffold one first (`npm create vite@latest my-app -- --template vanilla-ts && cd my-app`) — with no `package.json` in the directory, `npm install` walks up the tree and installs into the nearest ancestor with a `package.json` or `node_modules`, leaving your project folder empty and reporting no error. Without a bundler you can skip `npm install` entirely and load both packages from a CDN through an import map — see the end of [Setup](#setup).

```bash
npm install copcesium cesium
```

`cesium` is a peer dependency (`>=1.100.0`) — install whichever version your app already uses. copcesium is **ESM-only** (no CommonJS build): the Worker and its `laz-perf` WASM are inlined into a single `.mjs` at build time, which needs `import.meta.url` semantics that `require()` can't provide.

## Setup

copcesium itself needs no setup — its Worker and WASM are inlined into the published `.mjs`, so there's no side asset to wire up. **CesiumJS does**: it fetches `Workers/`, `Assets/`, `Widgets/`, and `ThirdParty/` at runtime, and a bundler won't find those on its own. Skipping this step leaves a blank page and 404s in the console.

With Vite, [`vite-plugin-cesium`](https://www.npmjs.com/package/vite-plugin-cesium) handles it:

```bash
npm install -D vite-plugin-cesium
```

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import cesium from 'vite-plugin-cesium';

export default defineConfig({ plugins: [cesium()] });
```

Cesium also renders into an element you provide, which needs an explicit height — a container with no height produces a 0px canvas, which looks exactly like a broken build:

```html
<!-- index.html -->
<style>
  html, body, #cesiumContainer { margin: 0; width: 100%; height: 100%; overflow: hidden; }
</style>

<div id="cesiumContainer"></div>
<script type="module" src="/src/main.ts"></script>
```

On another bundler, do the same two things by hand: copy `node_modules/cesium/Build/Cesium/{Assets,ThirdParty,Widgets,Workers}` into your static output, and point Cesium at them before the first `import`:

```js
window.CESIUM_BASE_URL = '/cesium/';
```

Without a bundler, an [import map](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script/type/importmap) is enough. The published `.mjs` has exactly one external import, `cesium`, so the map resolves it to Cesium's own ESM build and both the page and copcesium share that one module instance. Keep the Cesium version identical in all three URLs:

```html
<script type="importmap">
  {
    "imports": {
      "cesium": "https://cdn.jsdelivr.net/npm/cesium@1.145.0/Build/Cesium/index.js",
      "copcesium": "https://cdn.jsdelivr.net/npm/copcesium@1.4.0/dist/copc-cesium.mjs"
    }
  }
</script>
<script>
  window.CESIUM_BASE_URL = 'https://cdn.jsdelivr.net/npm/cesium@1.145.0/Build/Cesium/';
</script>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/cesium@1.145.0/Build/Cesium/Widgets/widgets.css" />
<style>
  html, body, #cesiumContainer { margin: 0; width: 100%; height: 100%; overflow: hidden; }
</style>

<div id="cesiumContainer"></div>
<script type="module">
  import * as Cesium from 'cesium';
  import { CopcDataSource } from 'copcesium';

  const viewer = new Cesium.Viewer('cesiumContainer');
  await CopcDataSource.load('https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz', viewer);
</script>
```

Load both from the npm files as published (jsDelivr's `/npm/` paths above) rather than a CDN that rebuilds packages. esm.sh, for one, resolves Cesium's `@cesium/engine` dependency to the latest release, so an older Cesium version can fail to load with a `SyntaxError` about a missing export — `cesium@1.144.0` did when 1.145.0 was current.

## Quick start

```ts
// src/main.ts
import * as Cesium from 'cesium';
import { CopcDataSource } from 'copcesium';

const viewer = new Cesium.Viewer('cesiumContainer');

const dataSource = await CopcDataSource.load(
  'https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz',
  viewer,
);
```

Run it with `npm run dev` (the script a Vite scaffold creates) and open the printed local URL.

That's it — `load()` fetches the COPC hierarchy, auto-detects the source coordinate system from the file's WKT (when present), flies the camera to the dataset, and starts streaming nodes as the camera moves. See [`examples/basic-viewer/main.ts`](./examples/basic-viewer/main.ts) for a slightly larger example with a URL input, live `pixelSize`/`sseThreshold` sliders, and error handling.

If the file's WKT doesn't fully describe the CRS (or is missing), pass it explicitly:

```ts
const dataSource = await CopcDataSource.load(url, viewer, {
  proj: 'EPSG:2992',
  projDef:
    '+proj=lcc +lat_1=43 +lat_2=45.5 +lat_0=41.75 +lon_0=-120.5' +
    ' +x_0=399999.9999999999 +y_0=0 +datum=NAD83 +units=ft +no_defs',
  geoidOffset: -20, // meters, local geoid separation from the WGS84 ellipsoid
});
```

When you're done with a data source:

```ts
dataSource.destroy();
```

## Options

All fields on the third argument to `CopcDataSource.load()` are optional.

```ts
interface CopcDataSourceOptions {
  proj?: string;
  projDef?: string | null;
  geoidOffset?: number;
  concurrency?: number | 'auto';
  maxConcurrentRequests?: number;
  adaptiveMergeGap?: boolean;
  debounceMs?: number;
  maxCacheNodes?: number;
  maxCacheBytes?: number;
  maxCompressedCacheBytes?: number;
  maxVisibleNodes?: number;
  maxPoints?: number;
  viewAxisBias?: number;
  pixelSize?: number;
  pointSizeMode?: 'fixed' | 'attenuated';
  attenuationFactor?: number;
  minPixelSize?: number;
  maxPixelSize?: number;
  sseThreshold?: number;
  prefetchFrustumFactor?: number;
  maxPrefetchNodes?: number;
  prefetchIdleOnly?: boolean;
  prefetchLookaheadMs?: number;
  decodeBackpressure?: boolean;
  strictCacheBudget?: boolean;
  preUploadHidden?: boolean;
  quantizePositions?: boolean;
  maxGpuInitsPerFrame?: number;
  zFactor?: number;
  xyFactor?: number;
  autoFrame?: boolean;
  colorMode?: 'rgb' | 'intensity' | 'classification' | 'elevation';
  opacity?: number;
  eyeDomeLighting?: boolean;
  eyeDomeLightingStrength?: number;
  eyeDomeLightingRadius?: number;
  classificationFilter?: number[];
  intensityRange?: [number, number];
  clipPlanes?: Cesium.Plane[];
  clipBoxes?: Cesium.Matrix4[];
  clipMode?: 'inside' | 'outside';
}
```

| Option | Default | Description |
| --- | --- | --- |
| `proj` | `'EPSG:4326'` | Source CRS identifier. Auto-detected from the file's WKT when omitted. |
| `projDef` | `null` | proj4 definition string for `proj`, when proj4 doesn't already know it. An `EPSG:<code>` in the built-in table needs none. |
| `geoidOffset` | `0` | Meters to add to every point's height — local geoid separation from the WGS84 ellipsoid, if the file's vertical datum isn't already ellipsoidal. |
| `zFactor` | auto-detected | Factor converting the file's Z unit to meters. Detected from the WKT's vertical unit when present, even if `proj`/`projDef` is overridden. |
| `xyFactor` | auto-detected | Factor converting the file's XY unit to meters (used for bounding-sphere sizing). |
| `concurrency` | `5` | Number of Worker threads decoding nodes in parallel. `'auto'` uses `navigator.hardwareConcurrency − 1`, kept between 2 and 5 (4 cores assumed if the browser doesn't say). Ignored if a `workerPool` is passed to `load()`. |
| `maxConcurrentRequests` | = `concurrency` | HTTP Range Requests in flight at once. Fetching is latency-bound and decoding is CPU-bound, so they saturate at different widths; raise this instead of `concurrency` to widen fetching without spawning workers that have nothing to do. |
| `adaptiveMergeGap` | `true` | Lets a request for one node also cover a small gap of unneeded bytes up to the next node, so the two go out as one request, but only while requests are waiting for a free slot. The largest gap worth covering is measured from the link: time to first byte × download rate ÷ `maxConcurrentRequests`, kept between 0 and 256 KiB. That saves round trips on fast, high-latency links without wasting bandwidth on slow ones, which no fixed gap does. Set `false` to merge only contiguous ranges. |
| `debounceMs` | `100` | Minimum interval between full LoD re-selection passes. A lighter frustum-only visibility check still runs every frame. |
| `maxCacheNodes` | `150` | Maximum nodes kept in memory (LRU) before the least-recently-used, currently-unselected ones are torn down. |
| `maxCacheBytes` | none | Maximum estimated bytes kept in memory, on top of `maxCacheNodes` — evicts on whichever limit is hit first. Estimated as `pointCount * 21` per node (the fixed per-point buffer layout). Unset by default, since a sensible value depends on the dataset's typical points-per-node. |
| `maxCompressedCacheBytes` | `0` (off) | Bytes of compressed point data kept for nodes after they leave the node cache, so coming back to an evicted node costs a decode instead of a request. For point formats 6 and 7 only the LAZ layers copcesium decodes are kept (GPS time, scan angle and the like are dropped), typically 60–90% of a chunk's bytes, so more nodes fit in the same budget. Counts separately from `maxCacheBytes`. Most useful when the camera returns to areas it has already loaded and `maxCacheBytes` is tight. |
| `maxVisibleNodes` | `100` | Maximum nodes selected for rendering in a single LoD pass. |
| `maxPoints` | `5,000,000` | Maximum total points across selected nodes in a single LoD pass, on top of `maxVisibleNodes`. |
| `viewAxisBias` | `2` | How far the centre of the view outranks its corners when `maxVisibleNodes` or `maxPoints` cuts the selection: priority is scaled from `1 + viewAxisBias` on the view axis down to 1 at the screen corner. Views that fit the budget select the same nodes either way. `0` ranks by screen-space error alone. |
| `prefetchFrustumFactor` | `1.8` | Widens the view frustum by this factor (scaling its near-plane width and height) to find nodes just off-screen. They're loaded and cached but not drawn, so a pan reveals data that's already there. Prefetch loads only use worker-pool capacity the visible loads leave free. Set to `1` (or less) to disable. |
| `maxPrefetchNodes` | `50` | Maximum prefetch-only nodes a single LoD pass may load. Independent of `maxVisibleNodes`/`maxPoints`, which bound only what's rendered. Ignored when prefetching is disabled. |
| `prefetchIdleOnly` | `false` | Holds prefetch loads back until every load for the current view has finished, instead of only until they have all been started. On a bandwidth-limited link, prefetch bytes otherwise delay the nodes on screen; prefetching still happens whenever the camera rests. |
| `skipIdleLoD` | `false` | Skips the periodic LoD pass while the camera, viewport, loads, hierarchy pages, cache and options are all unchanged since the last one. Saves the idle CPU cost under continuous rendering; any change, or anything still loading, resumes the passes. |
| `prefetchLookaheadMs` | unset | Opt-in predictive prefetch. While the camera moves, prefetch is built around the pose it is expected to have this many milliseconds ahead (damped constant-velocity extrapolation, capped at 250 ms), candidates load nearest to that pose first, and a prefetch load that leaves the prefetch set is cancelled only after 300 ms. Offline on a recorded human camera path this beat holding the pose only up to 250 ms. Recommended: `250`. |
| `decodeBackpressure` | `false` | For devices where decoding, not the network, is the bottleneck. Once a full round of decoding (one node per worker) is waiting for a worker, further downloads for the view are held back and resume as decodes finish; nodes the camera has moved past are dropped. Prefetch waits until the decode queue is empty and decodes after visible nodes. With `prefetchIdleOnly` also on, prefetch waits for both conditions. `stats.decodeQueue` shows the queue either way. |
| `strictCacheBudget` | `false` | Re-applies `maxCacheNodes`/`maxCacheBytes` after every LoD pass instead of only when a node is inserted, so nodes that just left the screen are evicted right away. Nodes on screen are never evicted, so they alone can still exceed the budget. |
| `quantizePositions` | `false` | Stores point positions as uint16 per axis over each node's extent instead of Float32, so a node takes 15 bytes per point instead of 21 in GPU memory and in `maxCacheBytes`, and 40% more nodes fit in the same budget. The workers do the conversion and the vertex shader maps positions back. Each axis is off by at most 1/131070 of its node's extent (about 1.5 mm for a 200 m node). |
| `preUploadHidden` | `false` | Uploads a node's GPU buffers as soon as it has loaded, even while it is hidden (prefetched), so it appears on a pan without that frame's upload cost. Holds GPU memory earlier. |
| `maxGpuInitsPerFrame` | unset | Caps how many nodes upload their GPU buffers per frame; the rest wait for later frames. Nodes on screen may use every slot; hidden pre-uploads take at most one slot per frame. Unset means no cap. |
| `pixelSize` | `2` | Point size in pixels, used when `pointSizeMode` is `'fixed'`. Live-adjustable after load via `dataSource.pixelSize`. |
| `pointSizeMode` | `'fixed'` | `'fixed'` draws every point at `pixelSize`. `'attenuated'` scales size down with camera distance (`attenuationFactor / sqrt(dist_m)`, clamped to `[minPixelSize, maxPixelSize]`) so close-up points don't show gaps. Live-adjustable via `dataSource.pointSizeMode`. |
| `attenuationFactor` | `100` | Numerator of the attenuated-size formula, in pixel·√meters. Only used when `pointSizeMode` is `'attenuated'`. Tune per dataset density. Live-adjustable via `dataSource.attenuationFactor`. |
| `minPixelSize` | `1` | Lower clamp (pixels) for attenuated point size. Live-adjustable via `dataSource.minPixelSize`. |
| `maxPixelSize` | `6` | Upper clamp (pixels) for attenuated point size. Live-adjustable via `dataSource.maxPixelSize`. |
| `sseThreshold` | `250` | Screen-space error (pixels) above which a node is subdivided into children. Lower = more detail, more nodes loaded. Live-adjustable via `dataSource.sseThreshold`. |
| `autoFrame` | `true` | Whether `load()` flies the camera to the dataset before resolving. Set `false` if you're managing the camera yourself. |
| `colorMode` | `'rgb'` | How points are coloured. Live-adjustable via `dataSource.colorMode`. See [Styling](#styling). |
| `opacity` | `1` | Alpha multiplier applied to every point's colour. Below `1`, points draw translucent with no per-point depth sort. Live-adjustable via `dataSource.opacity`. |
| `eyeDomeLighting` | `false` | Eye-Dome Lighting on this point cloud only. See [Eye-Dome Lighting](#eye-dome-lighting). Live-adjustable via `dataSource.eyeDomeLighting`. |
| `eyeDomeLightingStrength` | `1` | EDL shading strength, `>= 0`. Live-adjustable via `dataSource.eyeDomeLightingStrength`. |
| `eyeDomeLightingRadius` | `1` | Distance in CSS pixels at which EDL samples each point's neighbours, `> 0`. Live-adjustable via `dataSource.eyeDomeLightingRadius`. |
| `classificationFilter` | all codes | LAS classification codes to draw; everything else is dropped. Live-adjustable via `dataSource.classificationFilter`. |
| `intensityRange` | auto | Raw intensity values at the two ends of the `'intensity'` ramp. Grows to `[0, highest seen]` as nodes load when omitted. |
| `clipPlanes` | none | Up to 6 world-space (ECEF) `Cesium.Plane`s. See [Clipping](#clipping). Live-adjustable via `dataSource.clipPlanes`. |
| `clipBoxes` | none | Up to 4 boxes, each a `Cesium.Matrix4` mapping the unit cube `[-0.5, 0.5]³` to world space. See [Clipping](#clipping). Live-adjustable via `dataSource.clipBoxes`. |
| `clipMode` | `'inside'` | Draw the points inside the clip region (`'inside'`) or everything else (`'outside'`). Live-adjustable via `dataSource.clipMode`. |

## API reference

### `CopcDataSource.load(url, viewer, options?, workerPool?): Promise<CopcDataSource>`

Static factory — `CopcDataSource` has no public constructor. Resolves once the hierarchy is loaded (and, if `autoFrame` is enabled, once the camera has finished flying to the dataset).

- `url: string` — URL of the `.copc.laz` file. Must support HTTP Range Requests (see below).
- `viewer: Cesium.Viewer`
- `options?: CopcDataSourceOptions` — see [Options](#options).
- `workerPool?: WorkerPool` — an existing pool to decode in, instead of `load()` spinning up its own. `WorkerPool` is exported from the package; share one across data sources or across reloads to avoid re-spawning workers, since each carries its own `laz-perf` WASM instance. When you pass one, `concurrency` is ignored and `destroy()` leaves the pool alone. Omit it and each `load()` gets a private pool sized by `concurrency`.

### Instance members

```ts
class CopcDataSource {
  pixelSize: number;
  pointSizeMode: 'fixed' | 'attenuated';
  attenuationFactor: number;
  minPixelSize: number;
  maxPixelSize: number;
  sseThreshold: number;
  colorMode: ColorMode;
  opacity: number;
  eyeDomeLighting: boolean;
  eyeDomeLightingStrength: number;
  eyeDomeLightingRadius: number;
  classificationFilter: number[] | undefined;
  intensityRange: [number, number];
  clipPlanes: Cesium.Plane[];
  clipBoxes: Cesium.Matrix4[];
  clipMode: 'inside' | 'outside';
  heightOffset: number;
  readonly maxDepth: number;
  readonly nodeCount: number;
  readonly cacheSize: number;
  readonly stats: CopcStats;
  zoomTo(): Promise<void>;
  pickPoint(windowPosition: Cesium.Cartesian2, tolerancePixels?: number): PickedPoint | undefined;
  destroy(): void;
}
```

| Member | Description |
| --- | --- |
| `pixelSize` | Get/set. Updates every currently-rendered node's point size immediately, no reload. |
| `pointSizeMode` | Get/set. Switches between fixed and distance-attenuated point sizing immediately, no reload. |
| `attenuationFactor` | Get/set. Throws `RangeError` if not a positive finite number. |
| `minPixelSize` | Get/set. Throws `RangeError` if negative, non-finite, or greater than the current `maxPixelSize`. |
| `maxPixelSize` | Get/set. Throws `RangeError` if non-finite or less than the current `minPixelSize`. |
| `sseThreshold` | Get/set. Triggers an immediate LoD re-selection pass when set. |
| `colorMode` | Get/set. Repaints every loaded node on the next frame — no refetch, no re-decode. |
| `opacity` | Get/set. Updates every currently-rendered node's translucency immediately, no reload. Throws `RangeError` outside 0-1. |
| `eyeDomeLighting` | Get/set. Turns EDL on or off on the next frame, no reload. |
| `eyeDomeLightingStrength` | Get/set. Throws `RangeError` if negative or non-finite. |
| `eyeDomeLightingRadius` | Get/set. Throws `RangeError` if not a positive finite number. |
| `classificationFilter` | Get/set. Assign `undefined` to draw everything again. Throws `RangeError` on a value outside 0-255. |
| `intensityRange` | Get/set. Assign `undefined` to hand the range back to auto. |
| `clipPlanes` / `clipBoxes` | Get/set. Assign `undefined` or `[]` to clear. Copied on assignment, so mutating the objects afterwards has no effect until you assign again. Throws `RangeError` on too many regions, a non-finite plane, or a box with a zero-length axis. |
| `clipMode` | Get/set. |
| `heightOffset` | Get/set. Vertical offset in meters applied to every loaded point, for manually correcting a geoid/vertical-datum mismatch after load — moves the model matrix, not the geometry, so it updates immediately with no reload. Defaults to `0`. |
| `maxDepth` | Read-only. Deepest octree level present in the loaded hierarchy. |
| `nodeCount` | Read-only. Total nodes in the hierarchy (loaded or not). |
| `cacheSize` | Read-only. Nodes currently retained in the LRU cache. |
| `stats` | Read-only. Snapshot of what this data source has transferred and how long each pipeline stage took — see [Measuring transfer](#measuring-transfer). |
| `zoomTo()` | Flies the camera to the dataset's root bounding sphere. Called internally by `load()` when `autoFrame` is enabled; call it again yourself to re-frame later. |
| `pickPoint()` | Finds the nearest currently-visible point under `windowPosition` (screen coordinates, e.g. from a `ScreenSpaceEventHandler`); see [Picking](#picking). |
| `destroy()` | Tears down the Worker pool (unless it was externally provided), the node cache, and every loaded primitive. Idempotent. |

### Picking

`pickPoint()` identifies the nearest on-screen point under a screen position and returns its position and attributes:

```ts
const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
handler.setInputAction((click: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
  const picked = ds.pickPoint(click.position);
  if (picked) {
    console.log(picked.position, picked.classification, picked.intensity);
  }
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);
```

`tolerancePixels` (default `4`) widens the search around the exact pixel — points are near-zero-area dots, so an exact-pixel-only test misses far more often than it would against a filled shape.

**Requires WebGL2.** Identifying which point was hit reads `gl_VertexID`, and fetching its position/classification/intensity reads a few bytes directly off the GPU buffers (`gl.getBufferSubData`) rather than keeping a full CPU copy of every loaded node around just in case it's picked. On a WebGL1 fallback context — an older browser, or a `Viewer` built with `contextOptions: { requestWebgl1: true }` — `pickPoint()` logs one warning and always returns `undefined`; every other part of this library (including rendering) still works fine there.

`pickPoint()` respects the current render set: a point hidden by `classificationFilter`, culled by the view frustum, or belonging to a not-yet-loaded node can't be picked. The returned `nodeKey`/`pointIndex` identify the point only while its node stays cached — they aren't stable across a reload or eviction, so don't persist them.

The pick pass depth-tests only this data source's own points, so a point hidden behind terrain or 3D Tiles can still be picked. If that matters, compare the result against `scene.pickPosition()` (or `scene.pick()`) at the same screen position.

### Measuring

`measureSegment(a, b)` and `measurePath(points)` turn picked positions into distances. They are pure functions, with no scene or drawing involved, so any UI can use them:

```ts
import { measureSegment } from 'copcesium';

const m = measureSegment(first.dataPosition, second.dataPosition);
// m.distance, m.horizontalDistance, m.heightDifference: all in meters
```

| Value | Meaning |
| --- | --- |
| `distance` | Straight line between the two ECEF points. |
| `horizontalDistance` | Geodesic between the points' footprints on the WGS84 ellipsoid. It doesn't depend on their heights. |
| `heightDifference` | Ellipsoidal height of the end point minus the start point. This is not the difference in ECEF Z, and not a geoid (orthometric) height difference. |

`measurePath()` also returns `length`, `horizontalLength`, `totalAscent`/`totalDescent`, and each segment. Use `dataPosition` rather than `position` so a measurement doesn't depend on the live `heightOffset`. A load-time `geoidOffset` shifts every point equally, so it cancels out of `heightDifference`.

### Measuring transfer

`dataSource.stats` returns a `CopcStats` snapshot, so the streaming claim can be measured rather than taken on trust:

```ts
const { fileBytes, transferredBytes, requestCount } = ds.stats;
const pct = ((transferredBytes / fileBytes) * 100).toFixed(2);
console.log(`${pct}% of the file pulled, over ${requestCount} range requests`);
```

| Field | Description |
| --- | --- |
| `fileBytes` | Total size of the COPC file, read from a range response's `Content-Range`. |
| `transferredBytes` | Bytes actually received, across every path: the Range-support probe, the header, hierarchy pages, and node point data. |
| `requestCount` | Range responses received. Fetches merged into one request count once. |
| `pendingNodes` | Nodes in flight — fetching, decoding, or uploading. Zero means the current view is fully resolved, which is the signal a benchmark uses to stop the clock. |
| `waste` | What the totals above leave out, for node point data. Attempts that were aborted (`abortedRequests`, with `abortedAfterHeaders` for those cut off mid-body), attempts that failed (`failedRequests`), and `retries`. The bytes those aborted and failed attempts *asked for* (`abortedBytes`, `failedBytes`). `unusedBytes`: received bytes that no node used, such as merge gaps and nodes cancelled while their request was in flight; these are already part of `transferredBytes`. `cancelledBeforeSend`: requests dropped before anything was sent. |
| `decodeQueue` | `waiting`/`running` decode tasks, the median ms a task waited for a worker (`waitP50`) and ran on one (`runP50`), and `deferredLoads` held back by `decodeBackpressure`. Waiting that stays high, with `waitP50` above `runP50`, means decoding, not the network, is the bottleneck. |
| `cache` | `nodes` held, their `estimatedBytes` (`pointCount × 21`, or `× 15` with `quantizePositions`; the figure `maxCacheBytes` limits), how many are `pinned` on screen (never evicted), and `evictions` so far. With `maxCompressedCacheBytes` set, also `compressedHits` (loads served without a request), and the `compressedNodes` and `compressedBytes` that cache holds. |
| `fetch`, `decode`, `upload` | A `StageTiming` each: `count` of nodes through that stage, plus `p50`/`p95` in milliseconds over a rolling window of recent nodes. |

`upload` is timed on the first frame a node is actually drawn, so `upload.count` trails `decode.count` by however many nodes decoded but never made it on screen — that gap is information, not a dropped sample.

The Benchmark tab in [`examples/advanced-viewer`](./examples/advanced-viewer) is built on this.

## Styling

Every point ships to the GPU with its colour, raw intensity, classification, and
normalized elevation, and the colour is chosen in the vertex shader. Switching
modes or filters is therefore a uniform update — no HTTP request, no LAZ decode,
and the node cache is untouched.

```ts
const ds = await CopcDataSource.load(url, viewer);

ds.colorMode = 'classification';   // 'rgb' | 'intensity' | 'classification' | 'elevation'
ds.classificationFilter = [2, 6];  // draw only ground and buildings
ds.classificationFilter = undefined; // ...and back to everything
ds.opacity = 0.5;                  // 0..1, alpha blending below 1
```

| Mode | What it draws |
| --- | --- |
| `'rgb'` | The file's own Red/Green/Blue. Falls back per point to the classification palette, then to flat grey, when the file has no colour. |
| `'intensity'` | Greyscale over `intensityRange`. |
| `'classification'` | The ASPRS palette below, applied unconditionally — unlike the `'rgb'` fallback, this works on a file that *does* have colour. |
| `'elevation'` | Blue → cyan → green → yellow → red over the file header's full Z range. |

The classification palette covers the ASPRS codes below; anything else draws in
light grey.

| Code | Class | Code | Class |
| --- | --- | --- | --- |
| 2 | Ground | 9 | Water |
| 3 | Low Vegetation | 10 | Rail |
| 4 | Medium Vegetation | 11 | Road Surface |
| 5 | High Vegetation | | |
| 6 | Building | | |

Filtered-out points are discarded in the vertex shader, so filtering hides
points rather than reclaiming their GPU memory.

### Eye-Dome Lighting

Eye-Dome Lighting (EDL) darkens each point by how far its screen neighbours sit
in front of it, which brings out edges and shape — most visibly on clouds with
no colour, or in `'intensity'`/`'classification'` mode.

```ts
ds.eyeDomeLighting = true;
ds.eyeDomeLightingStrength = 1.5; // >= 0, default 1
ds.eyeDomeLightingRadius = 2;     // CSS pixels, default 1
```

- It applies to this data source's points only. Terrain, imagery, and other
  scene objects are not shaded, and still occlude the points.
- Points drawn with `opacity < 1` skip EDL and render as usual.
- It needs WebGL2 (or the `WEBGL_draw_buffers` and `EXT_frag_depth`
  extensions). Without them the points draw unshaded and a warning is logged
  once.
- Each data source with EDL on keeps its own screen-sized offscreen target,
  released when EDL is turned off.
- The points are rendered single-sampled for EDL, as in Cesium's own
  point-cloud EDL, so they lose MSAA edge smoothing while it is on: point
  edges look harder even at `eyeDomeLightingStrength = 0`. With
  `viewer.scene.msaaSamples = 1`, strength `0` matches EDL off exactly.

### Clipping

Clipping planes and boxes isolate a region or cut a section, applied in the
vertex shader to this data source's points only — like a filter, a change is a
uniform update with no refetch of the nodes already loaded.

```ts
const center = Cesium.Cartesian3.fromDegrees(-123.07, 44.05, 120);
const enu = Cesium.Transforms.eastNorthUpToFixedFrame(center);

// A 200 m x 100 m x 80 m box (east x north x up) around `center`.
ds.clipBoxes = [Cesium.Matrix4.multiplyByScale(enu, new Cesium.Cartesian3(200, 100, 80), new Cesium.Matrix4())];

// Keep only what's east of `center`: a plane keeps the side its normal points to.
const east = Cesium.Matrix4.multiplyByPointAsVector(enu, Cesium.Cartesian3.UNIT_X, new Cesium.Cartesian3());
ds.clipPlanes = [Cesium.Plane.fromPointNormal(center, east)];

ds.clipMode = 'outside';  // draw everything *except* that region
ds.clipBoxes = undefined; // clear
```

- Coordinates are world space (ECEF), tested against each point's drawn
  position — after `heightOffset`.
- The region is the points on the kept side of **every** plane and, when any
  box is set, inside **at least one** box. `'inside'` draws that region;
  `'outside'` draws the rest. With no planes or boxes, everything is drawn.
- Boundaries count as inside. Regions are converted to each node's local
  coordinates in double precision, so boundaries stay accurate to centimetres
  rather than snapping to Float32's ~0.5 m steps at Earth-centered magnitudes.
- Up to 6 planes and 4 boxes.
- Nodes the clip drops whole are left out of LoD selection, so they cost no
  request or decode and the node and point budgets go to the region you keep.
  A change to the clip re-runs selection, which loads any nodes it now needs.

## Requirements: HTTP Range Requests and CORS

copcesium fetches only the bytes it needs (COPC header, hierarchy pages, individual node point data) via HTTP Range Requests, not the whole file. Wherever you host `.copc.laz` files, the server must:

- Support `Range` request headers and respond with `206 Partial Content` (Amazon S3, most static hosts, and CDNs do this by default).
- Send CORS headers (`Access-Control-Allow-Origin`) permitting your app's origin, since these are cross-origin `fetch()` calls unless the file is served from the same origin as your app.

For CORS, Range Request, and misplaced-cloud problems, see the [Troubleshooting](https://github.com/Jangmyun/copcesium/wiki/Troubleshooting) wiki page.

## Coordinate systems

`CopcDataSource` auto-detects the source CRS and unit-conversion factors from the COPC file's WKT VLR when present — including compound CRSes (separate horizontal + vertical definitions, e.g. a state-plane CRS in feet with a NAVD88 vertical datum). If detection fails or you need to override it, pass `proj`/`projDef` explicitly (see [Options](#options)).

Full details — the detection flow, the proj4 fallback table, vertical-unit (`zFactor`) handling, and a coordinate-debugging checklist — are on the [Coordinate Systems](https://github.com/Jangmyun/copcesium/wiki/Coordinate-Systems) wiki page.

## Example

[`examples/basic-viewer`](./examples/basic-viewer) is a minimal, standalone project that installs `copcesium` from the npm registry (not from this repo's `src/`) — a URL input, `pixelSize`/`sseThreshold` sliders, a `colorMode` picker, per-class filter checkboxes, a "Remove & reload" button, and an on-screen error area. It loads a public sample dataset ([Autzen Stadium](https://github.com/PDAL/data/tree/main/autzen)) automatically.

[`examples/advanced-viewer`](./examples/advanced-viewer) is the fuller reference built on the same public API — a collapsible icon rail and tabbed sidebar, preset datasets, per-color-mode legends, terrain/imagery pickers, a camera/FPS HUD, and light/dark theming. **This is what [the live demo](https://copcesium.vercel.app/) runs.**

copcesium is framework-agnostic, but a large share of Cesium usage happens through React — two more examples show that integration:

- [`examples/react/react-viewer`](./examples/react/react-viewer) — the same minimal viewer, from a plain React component (`useRef`/`useEffect`, no wrapper library).
- [`examples/react/react-resium-viewer`](./examples/react/react-resium-viewer) — a styled sidebar viewer built on [resium](https://resium.reearth.io/), reaching `copcesium`'s imperative API via resium's `useCesium()` hook.

```bash
git clone https://github.com/Jangmyun/copcesium.git
cd copcesium/examples/basic-viewer
npm install
cp .env.example .env   # optionally set VITE_CESIUM_TOKEN for Cesium Ion imagery
npm run dev
```

Then open the printed local URL in a browser. Each example under `examples/` is run the same way — `npm install && npm run dev` from its own directory.

## Roadmap

- **Auto-tuning cache size and concurrency for very large point clouds, and optimizing for mobile and low-end GPUs.** `maxCacheNodes`/`maxCacheBytes`, `concurrency`, and `maxConcurrentRequests` are static values you currently pick per dataset and per target device.
- **Splitting workers and in-flight requests across several simultaneous data sources is still the caller's job.** The pieces are exposed — `load()` takes a `WorkerPool` as its fourth argument, and `concurrency`/`maxConcurrentRequests` are options — but copcesium applies no policy of its own when more than one source is on screen.
- **Staying a single file that works with no bundler configuration.** Already true of the published package — the Worker and its `laz-perf` WASM are inlined into one `.mjs` at build time — and a constraint we intend to keep as the library grows.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](./.github/CONTRIBUTING.md) for how to build, test, and
submit a pull request. This project follows a [Code of Conduct](./.github/CODE_OF_CONDUCT.md). To report
a security vulnerability, see [SECURITY.md](./.github/SECURITY.md).

## Credits

### Libraries

- [`copc`](https://github.com/connormanning/copc.js) — COPC parsing (header/hierarchy/point data, over HTTP Range Requests)
- [`laz-perf`](https://github.com/hobuinc/laz-perf) — WASM LAZ decompression
- [`proj4`](https://github.com/proj4js/proj4js) — coordinate system transforms
- [CesiumJS](https://cesium.com/platform/cesiumjs/) — 3D globe rendering

### Sample data

The live demo and all four examples stream public lidar surveys that other people flew, processed, and published. Per-dataset attribution, licences, and the method used to verify each origin are in **[`examples/DATA_SOURCES.md`](./examples/DATA_SOURCES.md)**. Where the original capturing organization could not be confirmed, that document says so explicitly rather than guessing.

| Source | Datasets used here |
| --- | --- |
| [Hobu, Inc.](https://hobu.co/) | Rehosts most of these files as COPC in the public `hobu-lidar` S3 bucket, and develops PDAL, COPC, and Entwine |
| [PDAL/data](https://github.com/PDAL/data/tree/main/autzen) · CC-BY-4.0 | Autzen Stadium — captured by Watershed Sciences, Inc. (2010), reclassified by Hobu (2021) |
| [Natural Resources Canada](https://open.canada.ca/data/en/dataset/7069387e-9986-4297-9f55-0288e9676947) · OGL-Canada | Niagara Region — CanElevation Series, Hamilton–Niagara 2021 |
| [USGS 3D Elevation Program (3DEP)](https://www.usgs.gov/3d-elevation-program) | Millsite Reservoir, Eastern Iowa, and the Post-Sandy New York City survey |
| [Ville de Montréal](https://donnees.montreal.ca/dataset/lidar-aerien-2015) · CC-BY-4.0 | Montréal — LiDAR aérien 2015, flown by XEOS Imaging, Inc. |
| NGA and U.S. Army TPO-GEO | Trestle Bridge — Fort Leonard Wood, MO demonstration |

These datasets are used here for demonstration only; copcesium's own MIT licence does not cover them. Check each source's terms before reusing the data.

## License

copcesium is [MIT licensed](./LICENSE). The distributed build bundles third-party open-source code whose licenses and notices are collected in [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md). See [CHANGELOG.md](./CHANGELOG.md) for release history.
