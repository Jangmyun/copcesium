# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.4.4] - 2026-12-12

### Added

- The advanced viewer gains a **Measure** tab: click points on the cloud to
  get the path's straight-line and horizontal length and its ellipsoidal
  height difference, with each segment labelled on the map. The markers
  follow `heightOffset`, and the tool takes turns with the Clip tab's. (#215)
- `maxCompressedCacheBytes` (default `0`, off) keeps nodes' compressed point
  data after they leave the node cache, so coming back to an evicted node
  costs a decode instead of a request. For point formats 6 and 7 only the LAZ
  layers copcesium decodes are kept (typically 60-90% of a chunk's bytes), so
  more nodes fit in the same budget than with whole chunks. `stats.cache` adds
  `compressedHits`, `compressedNodes` and `compressedBytes`.
- `quantizePositions` (default `false`) stores point positions as uint16 per
  axis over each node's extent instead of Float32, so a node takes 15 bytes
  per point instead of 21 in GPU memory and in `maxCacheBytes`. The workers
  quantize and the vertex shader maps positions back; each axis is off by at
  most 1/131070 of the node's extent. Picking and clipping work unchanged.
- **Eye-Dome Lighting for this data source's points.** `eyeDomeLighting`
  (default off), `eyeDomeLightingStrength` (default `1`) and
  `eyeDomeLightingRadius` (CSS pixels, default `1`) darken each point by how
  far its screen neighbours sit in front of it, which brings out edges and
  shape on clouds without colour. Only these points are shaded; terrain and
  other scene objects still occlude them. Points drawn with `opacity < 1`
  skip it, and without WebGL2 (or `WEBGL_draw_buffers` + `EXT_frag_depth`)
  the points draw unshaded with one warning. Like Cesium's own point-cloud
  EDL, the points render single-sampled while it is on, so they lose MSAA
  edge smoothing. Clipping applies on the EDL path as well. (#210)
- Opt-in GPU upload options, both off by default: `preUploadHidden` uploads
  a node's vertex buffers while it is still hidden (prefetched), and
  `maxGpuInitsPerFrame` caps uploads per frame, with hidden pre-uploads
  limited to one slot per frame so visible nodes keep priority.
- `skipIdleLoD` option (default `false`). When on, the throttled LoD pass is
  skipped while the camera, viewport, loads, hierarchy pages, cache and
  options are unchanged since the last pass, so an idle scene under
  continuous rendering stops re-running selection every `debounceMs`.
  A skipped tick still counts as a pass for `debounceMs`, so passes keep
  the same cadence as with the option off.
- `prefetchLookaheadMs` (opt-in, off by default): while the camera moves,
  prefetch is built around the pose it is predicted to have that far ahead
  (damped constant-velocity, capped at 250 ms), candidates load nearest to
  that pose first, and a prefetch load that drops out of the prefetch set is
  cancelled only after 300 ms. Offline on a recorded human camera path this
  prediction beat holding the pose only up to 250 ms. Recommended: `250`.

### Changed

- `prefetchIdleOnly` is now on by default: prefetch waits until every load
  for the current view has finished. In controlled-network replays the
  whole walk at 20 Mbps took 5-25% less time to show its visible nodes on
  Autzen (two replays) and 18% less on SoFi, and gaps on the SoFi pan route
  were 14-22% shorter at 20, 50 and 100 Mbps. The one case it lost was the
  Millsite pan route at 50 Mbps: visible nodes 7.5% (50 ms, one measurement
  step) later, within run-to-run spread; no other case was more than 1%
  slower. Up to 5% more bytes are fetched. Pass `prefetchIdleOnly: false`
  for the previous behaviour.
- `adaptiveMergeGap` is now on by default. In controlled-network replays
  it matched the best fixed gap on every dataset and link, was up to 17%
  faster than contiguous-only merging (Millsite, 100 ms), and did not slow
  the pan route. Pass `adaptiveMergeGap: false` for the previous behaviour.
- **Clipping now saves loading, not just drawing.** Nodes that the clip planes
  and boxes drop whole are left out of LoD selection, with their subtrees, so
  they are no longer fetched, decoded or counted against `maxVisibleNodes`
  and `maxPoints`. A small clip box now gets the detail the whole view used
  to spend the budget on. The test is conservative: a node that straddles a
  boundary is kept. (#228)
- **`load()` checks every option before it fetches anything.** The checks
  the live setters make now also run on `load()`'s options, before the
  hierarchy is read or a worker is spawned, and throw the same `RangeError`.
  Newly rejected: `concurrency` that is not a positive integer or `'auto'`
  (`0` left the data source with no workers, so nothing ever loaded;
  ignored, and not checked, with an external pool), and a non-finite or
  non-positive `sseThreshold` or `pixelSize`. `undefined` still means the
  default.
- Setting `sseThreshold` no longer runs a LoD pass on the spot; like the clip
  setters, it marks the selection stale and requests a frame, and the next
  throttled pass (at most `debounceMs` later) applies it. A slider bound to
  it no longer runs one full pass per input event.
- A node whose decode fails in the worker (a corrupt chunk) is no longer
  retried; it is given up on like a settled 4xx. Worker timeouts, crashed
  workers, allocation failures (`RangeError`) and a failed laz-perf init are
  still retried with backoff, and a worker whose laz-perf init failed now
  tries it again on its next task instead of failing every later decode.
- The 30 s decode timeout now counts from when a task reaches a worker, not
  from when it was queued, so a long decode backlog no longer times out
  healthy tasks before they run.

### Fixed

- **A node whose GPU upload failed stayed a hole until evicted.** The failed
  node stayed in the cache, undrawn, and was never loaded again while the
  view kept it selected. It now leaves the cache and is loaded again with the
  same backoff as a failed fetch (1 s, doubling to 30 s, reset only once an
  upload succeeds). Buffers made before the failure are freed instead of
  leaked.
- **Dark parts of 16-bit RGB files drawn up to 257x too bright.** Whether a
  file's colour is 8- or 16-bit was guessed per node, from that node's
  brightest channel, so a node whose colour all stayed at or below 255 in a
  16-bit file was scaled as 8-bit. Nodes are now corrected in the shader once
  any node shows the file is 16-bit, with no re-decode.
- **Files with RGB fields that are all zero drawn black in `'rgb'` mode.**
  These now get the classification palette, like files without RGB, until a
  node with non-zero colour arrives.
- **Points culled or clipped by the near/far planes after a large `heightOffset`.**
  Cesium culls each node, and the Eye-Dome Lighting composite, by a bounding
  sphere, and LoD selection, the per-frame visibility pass and the pick
  frustum use the same spheres. None of them moved with `heightOffset`, so
  points shifted far enough could be on screen while their sphere was not.
  The spheres now move with it. (#229)
- **LoD lagging half a second behind the camera under `requestRenderMode`.**
  The LoD pass runs at most once per `debounceMs`, on a rendered frame. When
  the camera stopped inside that window (the end of a flight, a drag, or a
  `setView` shortly after another frame), no further frame was rendered, and
  the pass for the final view waited for Cesium's `moveEnd`, 500 ms later.
  The data source now requests one frame when the window closes, so that pass
  runs about `debounceMs` after the camera stops.
- **A node whose load failed was requested again on every LoD pass.** After
  the fetcher's own retries, a node still selected went straight back out on
  the next pass, up to every `debounceMs` for as long as it stayed on screen,
  with an error logged each time; a 404 or 403 never stopped. Under
  `requestRenderMode` the opposite happened: nothing rendered the next pass,
  so the node stayed missing until the camera moved. A failed node now waits
  1 s before the next attempt, doubling up to 30 s, with a frame requested
  when the wait ends; a settled 4xx gives up on the node for the session. The
  error is logged once per run of failures. A load cancelled just after a pass
  selected its node again also requests a frame, so the node is reloaded.
- **Under `decodeBackpressure`, a prefetched node that came on screen while
  loading decoded last.** Its decode kept the prefetch priority, behind every
  other visible node. It now moves up to visible priority as soon as a pass
  selects it.
- `stats.waste.cancelledBeforeSend` no longer counts a zero-length range as
  cancelled.
- **`CopcDataSource.load()` never resolved if the initial flight was
  interrupted.** With `autoFrame` on (the default), `load()` waits for the
  camera flight to the dataset. A drag, a scroll or another camera call
  during that flight cancels it, and Cesium then calls the flight's `cancel`
  callback rather than `complete`, which `zoomTo()` did not listen for. The
  promise never settled, the data source never started listening, and
  nothing loaded. `zoomTo()` now resolves on either.
- **Prefetch fetched the same nodes over and over when on-screen nodes filled
  the cache.** With the nodes on screen alone at `maxCacheNodes` or
  `maxCacheBytes` (for example `maxCacheNodes` below `maxVisibleNodes`), a
  prefetched node was the only one eviction could take, so it left the cache
  as it arrived and the next pass requested it again. Prefetch now waits
  while there is no room it could keep.
- **Korean 1985 EPSG:5175 and 5176 placed points about 4° of longitude
  off.** The built-in table had the East Belt under 5175 and the West Belt
  under 5176. Per the EPSG registry, 5176 is the Modified East Belt (central
  meridian 129.0029°) and 5175 the Modified Central Belt Jeju (127.0029°,
  false northing 550 km). A file in 5176 landed about 350 km west, one in
  5175 about 175 km east. 5173 (Modified West Belt) was missing and is
  added.
- **Wrong `zFactor`/`xyFactor` for WKT2 CRSs in feet and for compound CRSs
  with mixed units.** The unit was the first `LENGTHUNIT` in the WKT, which
  in WKT2 is the ellipsoid's metre, so a WKT2 CRS in feet read as metres
  (heights 3.28× too tall). For a compound CRS the vertical CRS's unit was
  used for both factors, so UTM metres over a height in feet shrank every
  node's bounding sphere 3.28× (nodes culled while on screen, LoD too
  coarse), and feet over metres inflated them. `xyFactor` now comes from the
  horizontal CRS and `zFactor` from the vertical one, each from its axes'
  unit.
- **Nodes held back by `maxGpuInitsPerFrame` stayed unuploaded under
  `requestRenderMode`.** Only the arrival asked for a frame, so when several
  nodes arrived together the ones over the per-frame cap (and hidden
  pre-uploads past their one slot) waited for the camera to move, and the
  coarser nodes they replace stayed on screen. A turned-away upload now asks
  for another frame.
- **An option passed as `undefined` replaced its default.** `load()` spread
  the options over the defaults, so `{ pixelSize: undefined }` (typical when
  forwarding a config or UI object) left `pixelSize`, `debounceMs` and the
  like undefined and threw or misbehaved later. `undefined` now means "not
  set".
- The `heightOffset`, `pixelSize` and `sseThreshold` setters throw a
  `RangeError` for NaN or Infinity (and the last two for values ≤ 0)
  instead of blanking the cloud with no error.
- `PointSizeMode` is exported from the package entry point.
- **`load()` left a worker pool running when an option was invalid.** The
  pool was spawned before the options it was built with were checked, and a
  `RangeError` from the constructor (e.g. `eyeDomeLightingRadius: 0`) left
  its workers alive. Options are now checked first, and a pool `load()`
  created itself is destroyed if construction or the initial camera framing
  still throws. A pool passed in is never touched.
- **`destroy()` left decode tasks queued in a shared `WorkerPool`.** They
  ran for nobody and held the pool's workers; they are now cancelled.
- **`destroy()` after `viewer.destroy()` threw and stopped half-way.**
  Removing primitives from the destroyed scene raised a `DeveloperError`, and
  the EDL and picking resources were never released. Nodes are now destroyed
  directly when the viewer is gone, and every teardown step runs even if an
  earlier one throws.
- With `maxCompressedCacheBytes` at its default `0`, every fetched chunk was
  still copied into the compressed-bytes cache and dropped; it is no longer
  copied.
- **Setting `intensityRange = undefined` after loading saturated the
  intensity colouring.** Returning to the automatic range restarted it at
  `[0, 1]` and only widened it for nodes decoded afterwards, so nodes already
  on screen stayed white until a brighter one arrived. The automatic range now
  restarts from the brightest intensity loaded so far.
- **`pickPoint()` returned points hidden behind terrain or 3D Tiles.** The
  pick pass draws only the point cloud, so anything else in front of a point
  never took part in it. The hit is now checked against the scene depth at
  its pixel (`scene.pickPosition()`, where depth picking is supported, in 3D
  mode) and `undefined` is returned when other geometry sits in front of it.
  Points within 1 m or 0.5% of their distance of the scene depth still count
  as visible. A click more than `tolerancePixels` outside the canvas no
  longer reads back the nearest edge pixel.
- **`pickPoint()` in 2D and Columbus view could draw with a stale
  projection.** Outside 3D mode the pick pass skipped loading a frustum, so
  it kept whatever the last draw left, such as the narrow frustum of a
  `scene.pick()` just before. It now loads the camera's own frustum.

### Examples

- **Picking another dataset while one was still loading left the first one
  streaming.** Both loads finished, the later one replaced the reference, and
  the earlier data source kept fetching with nothing pointing at it; its
  status or error text could also overwrite the newer load's. All four
  viewers now number their loads and destroy a load's result when a newer
  load, or an unmount, has superseded it. In the resium example this also
  covers React StrictMode's double mount.
- The resium example keeps side effects out of `setState` updaters, stops the
  page scrolling under the height-offset control's wheel handler (React's
  `onWheel` is passive, so `preventDefault()` did nothing), and requests the
  Ion satellite imagery only when it is selected, instead of at startup.
- **Nodes culled too early when horizontal and vertical units differ.** Node
  bounding spheres took their radius from `xyFactor` alone, but heights are
  scaled by `zFactor`. With US-foot horizontal and metre vertical units the
  sphere was about half the size of the node's box, so nodes at the edge of
  the view were culled while still on screen and screen-space error came out
  low. The radius now covers the box for any `xyFactor`/`zFactor`; datasets
  where the two are equal get exactly the previous spheres.
- **LoD with a `PerspectiveOffCenterFrustum`.** Screen-space error used a
  fixed 60° field of view for it instead of the one its `top`, `bottom` and
  `near` give, and with `skipIdleLoD` a change to only its
  `left`/`right`/`top`/`bottom` did not count as a view change, so no LoD
  pass followed it.
- **Wrong definitions in the built-in EPSG table.** Checked against PROJ's
  `projinfo`, 26 entries did not match their code. Most US State Plane (m)
  codes in them held a neighbouring zone: 32118 had Connecticut instead of
  New York Long Island, 32137-32139 had Utah instead of Texas, and likewise
  32153-32155, 32158-32161, 26971-26972, 26979-26983, 26988-26989 and 32112.
  2226 held California zone 1, 26931 (Alaska zone 1) used transverse instead
  of oblique Mercator, and 2993, 26961-26962 and 28992 had wrong parameters.
  The zones those entries meant are added under their own codes (26956,
  26957, 26973-26974, 26984, 32142-32144, 32152, 32156-32157). 32160 (no
  such CRS) and 6693-6696 (vertical/compound CRSs, not JGD2011 UTM) are
  removed.
- **WKT2 compound CRSs were not detected.** A `COMPOUNDCRS[PROJCRS[...],
  VERTCRS[...]]` was handed to proj4 whole and failed, so the load needed a
  manual `projDef`. Its horizontal part is now used, as for WKT1 `COMPD_CS`,
  and a compound over `GEOGCRS` is recognised as geographic.
- **A geographic compound CRS ignored its vertical unit.** NAD83 + NAVD88
  height (ftUS) put heights 3.28 times too high; `zFactor` now comes from the
  vertical CRS. A geographic CRS on another datum (NAD27, Tokyo, Korean 1985)
  is still read as WGS84, but now logs a warning that no datum shift is
  applied.
- **An explicit `proj` without `projDef` was replaced by the detected CRS.**
  It now overrides detection, as documented. An `EPSG:` code in the built-in
  table gets its `projDef` from there; a name neither proj4 nor the table
  knows fails the load with an error asking for `projDef`.
- **Decode workers kept a stale definition for a reused `proj` name.** Two
  data sources sharing a worker pool with the same `proj` but different
  `projDef`s both decoded with whichever was registered first.
- **One 429 from a throttling CDN could drop a node or a hierarchy subtree for
  the session.** 408 and 429 counted as settled 4xx answers, so a node gave up
  for good and a hierarchy page was dropped with everything under it. Both are
  now retried like a 5xx, and a `Retry-After` in seconds (capped at 30 s) is
  waited out before the next attempt.
- **A range past the end of the file was retried as if transient.** A `206`
  whose body ended short of the range now fails the node at once. A
  connection dropped mid-body is still retried.
- **A stalled hierarchy page load hid its subtree for the session.** Page
  requests had no timeout, so a connection that stopped sending kept the page
  marked as loading and it was never asked for again. They now get the same
  20 s idle timeout as node requests, ending as a retryable failure, and
  `destroy()` aborts the ones in flight.
- **A failed hierarchy page was not retried under `requestRenderMode` while
  the camera stood still.** Nothing rendered the pass that would retry it. The
  data source now requests a frame when the page's backoff ends, as it does
  for failed nodes.

## [1.4.3] - 2026-11-16

### Added

- **Opt-in network, decode and cache options, all off by default.** With
  them off, requests and decode calls are unchanged.
  - `adaptiveMergeGap`: while requests queue for a fetch slot, nearby ranges
    are merged across gaps sized from the measured time to first byte and
    link rate (0–256 KiB).
  - `prefetchIdleOnly`: prefetch waits until every load for the current view
    has finished.
  - `decodeBackpressure`: while a full round of decoding waits for a worker,
    further loads are held back and resume in load order; prefetch decodes
    after visible nodes.
  - `concurrency: 'auto'`: worker count from `hardwareConcurrency − 1`,
    clamped to 2–5. The default stays `5`.
  - `strictCacheBudget`: re-applies `maxCacheNodes`/`maxCacheBytes` after
    every LoD pass, so nodes that just left the screen are evicted right away
    when the cache is over budget.
  - `stats.decodeQueue` and `stats.cache` report decode-queue wait/run times
    and cache size, pinned nodes and evictions.

  (#258)

- **Distance measurement between picked points.** `measureSegment(a, b)`
  returns the straight-line distance, the horizontal (geodesic) distance and
  the ellipsoidal height difference, and `measurePath(points)` sums them
  along a path with total ascent and descent. `PickedPoint.dataPosition`
  gives the picked point without the display `heightOffset`, so measurements
  reflect the data. The advanced viewer's measuring UI is not wired up yet.
  (#215)

### Changed

- **The centre of the view is refined first when a budget cuts the
  selection.** Selection ranked nodes by screen-space error alone, which only
  knows how near a node is. Looking out at a shallow angle, the ground under
  the camera filled `maxVisibleNodes` before the distant middle of the screen,
  so the centre stayed coarse even after loading settled. The traversal order
  now scales a node's priority from `1 + viewAxisBias` on the view axis down
  to 1 at the screen corner (`viewAxisBias`, default `2`; `0` restores the old
  order). The SSE threshold is unchanged, so a view that fits the budget
  selects the same nodes. On a recorded low-pitch pass over Montréal, the
  centre half of the screen went from 0.50 to 0.97 SSIM against an
  unbudgeted reference, at the same bytes. (#263)

### Examples

- The advanced viewer gains a **Clip** tab: click a point to place a box or a
  plane, switch inside/outside, and clear it. (#264)
- Values interpolated into the advanced viewer's HTML are escaped, and the
  React examples' `dompurify` is patched to 3.4.17. (#262)

## [1.4.2] - 2026-11-14

1.4.1 also shipped three changes its notes left out: point-level picking with
coordinate and attribute lookup (#213), plane and box clipping (#214), and
holding on-screen nodes across budget cuts while the camera moves, which
stopped LoD flicker during tilts (#192).

### Added

- **`stats.waste` counts work that was thrown away.** `requestCount` and
  `transferredBytes` only ever counted completed responses. `CopcStats.waste`
  (`FetchWaste`) now also reports, for node point data:
  - attempts aborted by `cancel()`/`destroy()`, before or after the headers;
  - attempts that failed, and the retries actually sent;
  - bytes inside completed responses that no node used (merge gaps, members
    cancelled in flight);
  - requests dropped before any fetch.

  Byte counts for incomplete attempts are the requested span. Hierarchy page
  fetches are not covered yet.

### Changed

- **Nodes are requested shallowest first, then closest to the screen centre.**
  Screen-space error says how large a node appears but not where, so within a
  depth the part of the view filling in first had nothing to do with where a
  viewer was looking. Selection, budgets, and bytes transferred are unchanged;
  only the order of one pass's requests is.
- **Reprojection in the decode worker is about twice as fast, with identical
  output.** `proj4(...).forward()` cost nearly as much as the LAZ decode itself, almost
  none of it projection math: every point was cloned, checked, and copied into
  a fresh object at each step, then passed through a datum step that did
  nothing. For a projected CRS whose datum needs no shift to WGS84, the worker
  now calls the projection's own `inverse()` directly; any other CRS still goes
  through `forward()`. On 5.1M points from five public datasets the results
  match `forward()` bit for bit, and the decode stage's median per node drops
  14-16% in the browser.
- **First points one or two round trips sooner.** Opening a file sent the
  Range probe, then (in a browser, where `Content-Range` is unreadable) a
  HEAD, then the header read, then the root hierarchy page, each waiting for
  the last. The probe and the header read now go out together and the HEAD
  runs off the critical path, so only the header and the root page are in
  series. At 50 ms per request the hierarchy loads in 157 ms instead of
  261 ms. The probe's error for a server that ignores `Range` is unchanged,
  and a non-206 body is now cancelled instead of left streaming.

### Fixed

- **Nodes loaded in file order instead of the order the view needed them.**
  `selectNodes()` ranks nodes by screen-space error, but `RangeFetcher` sorted
  each batch by byte offset to find mergeable neighbors and then queued the
  merged groups in that order. Once the batch exceeded `maxConcurrent`, the
  file's layout decided what appeared first, so fine nodes could land before
  the coarse nodes covering the same view, showing up as scattered patches.
  Groups now dispatch in request order, each placed by its earliest member;
  which ranges get merged is unchanged.
- **A stalled Range request held its fetch slot forever.** Each attempt is now
  abandoned and retried after 20 s with no data from the server — measured
  from the last chunk received, so a large group that keeps arriving is never
  cut off.
- **A non-206 response's body was left open.** A server ignoring `Range`
  answers 200 with the whole file; that stream is now cancelled.
- **A short body reached the decoder.** A response with fewer bytes than the
  requested range is now rejected (and retried) instead of being decoded as a
  truncated chunk.
- **A worker that timed out was handed the next task.** It was still busy
  with the one that timed out, so the next task queued behind it. It is now
  replaced, like a crashed worker.
- **Points hundreds of meters off on datums proj4 does not know.** A WKT
  that names such a datum without a TOWGS84 (common for Korean 1985, Tokyo,
  DHDN) was converted with no datum shift at all: 362 m, 463 m and 144 m off
  respectively. The local EPSG table's definition, which carries the
  published shift, is now used when it has one; otherwise `load()` warns.
  Datums on the WGS84/GRS80 ellipsoid (NAD83, ETRS89, Korea 2000) are
  unaffected.
- **A file with no detectable CRS was read as degrees.** Projected
  coordinates then landed nowhere near the data, with no error. `load()` now
  throws when the CRS is unknown and the extent cannot be longitude/latitude,
  asking for `proj`/`projDef`.
- **The EPSG-table fallback looked up the spheroid's code.** In WKT1 the first
  `AUTHORITY` is the SPHEROID's (e.g. 7019), so the projected CRS was never
  found. Only the root node's own `AUTHORITY`/`ID` is used now.
- **A CRS proj4 can define but not evaluate failed node by node.** A
  `+nadgrids` definition whose grid was never registered turned every point
  into NaN. `load()` now transforms the middle of the data once and throws if
  that is not finite.
- **A non-finite `geoidOffset` blanked the cloud silently.** It is now rejected
  before anything is fetched.
- **Corrupt hierarchy entries reached the decoder.** An entry with more points
  than the whole file, or with points but no bytes, is now treated as empty
  (its children stay reachable) and logged.
- **Geoid heights placed on the ellipsoid without notice.** A file whose CRS
  includes a vertical datum, loaded without `geoidOffset`, now logs that its
  heights will be off by the local geoid height.
- **A range inside another one cut the outer one's bytes short.**
  `RangeFetcher` ended a merged group at its last member in offset order, so
  a request lying wholly inside an earlier one shortened the earlier one's
  bytes. The group now ends at its furthest-ending member. An empty range on
  its own is resolved without a request instead of being sent as an invalid
  `Range` and failing with 416. Neither happens with a well-formed COPC file.

## [1.4.1] - 2026-11-10

### Added

- **Distance-based point sizing.** `gl_PointSize` was always the fixed
  `pixelSize`, so gaps opened up between points as the camera approached the
  cloud. `pointSizeMode: 'attenuated'` scales size with camera distance —
  `attenuationFactor / sqrt(dist_m)`, clamped to `[minPixelSize,
  maxPixelSize]` (defaults `100`, `1`, `6`) — so near points grow to cover
  the gaps while distant, already-dense nodes don't overdraw. All four are
  options and live setters, validated on both paths (`RangeError` for a
  non-positive `attenuationFactor` or `minPixelSize > maxPixelSize`). The
  default `'fixed'` keeps the previous behaviour. (#209)
- **Prefetching of nodes just outside the view.** Selection only ever looked
  inside the actual camera frustum, so a fast pan revealed regions whose
  nodes hadn't started loading. `selectNodes()` now also walks a frustum
  widened by `prefetchFrustumFactor` (default `1.8`, scaling the near-plane
  projected width and height rather than the raw FOV angle), and reports
  populated nodes found only there as prefetch candidates, at the same SSE
  rule the visible walk uses — up to `maxPrefetchNodes` (default `50`) per
  pass, outside the `maxVisibleNodes`/`maxPoints` budget. They're loaded and
  cached but never shown until a later pass finds them on screen. Visible
  loads are dispatched first, and prefetch loads only fill spare worker-pool
  capacity, so they never delay on-screen detail; a pending prefetch load
  isn't cancelled for being off-screen. Prefetched nodes get an LRU recency
  bump rather than a pin, so they stay evictable and the cache still honours
  `maxCacheNodes`/`maxCacheBytes`. Set `prefetchFrustumFactor: 1` to
  disable. Prefetching costs bandwidth: on the example viewer's benchmark
  routes it transferred 26–65% more bytes, in exchange for 42% less missing
  detail during a pan on a 2 GB file and nearly none on an 81 MB one. (#212)

### Changed

- **The README documents bundler-free usage via an import map**, resolving
  `cesium` and `copcesium` to their published jsDelivr `/npm/` files. ESM
  CDNs that rebuild packages are called out as unsupported: esm.sh resolves
  Cesium's `@cesium/engine` to the latest release, so an older Cesium fails
  to load with a `SyntaxError` about a missing export. (#199)

## [1.4.0] - 2026-08-18

### Added

- **`stats` reports transferred bytes, file size, and per-stage load timing.**
  A read-only getter on `CopcDataSource` — `fileBytes`, `requestCount`,
  `transferredBytes`, `pendingNodes`, and `fetch`/`decode`/`upload` breakdowns
  (`count`/`p50`/`p95`, over a rolling window of the most recent 256 nodes) —
  so the project's core claim (only streaming what the camera needs) is a
  number instead of an assertion. Byte counting previously only covered
  `RangeFetcher`, missing the probe, header, and hierarchy-page requests;
  `Copc.create()` and the root `loadHierarchyPage()` now go through a shared
  status-checked, counting `Getter`, which incidentally fixes a 404 on those
  paths being read as ordinary body bytes instead of a classifiable error (the
  same class of bug #139 had already fixed for hierarchy sub-pages).
  `RangeFetcher` also now counts a response's actual received length rather
  than its declared length at header time, so a request cancelled mid-download
  (routine once a node falls out of view) is no longer counted as a full
  transfer. (#181)

### Fixed

- **The point cloud vanished entirely after `camera.lookAt()`, with no error
  or warning.** Culling and screen-space-error calculations read
  `camera.position`/`direction`/`up`, which are relative to `camera.transform`
  — normally identical to their world-coordinate counterparts because the
  transform is the identity, which is why this went unnoticed. `lookAt()` sets
  the transform to the target's east-north-up frame, so `camera.position`
  becomes a short local offset (e.g. `(0, -500, 300)`) while node bounding
  spheres stay in ECEF coordinates on the order of 6.4e6 — the culling volume
  ends up built hundreds of meters from Earth's center, with every node
  falling outside it. `getCullingVolume()` and the screen-space-error
  calculation now read `positionWC`/`directionWC`/`upWC` instead, which are
  always world coordinates regardless of the active transform.
  `zoomTo()`/`flyHome()`/mouse navigation were unaffected, since
  `flyToBoundingSphere()` resets the transform to identity before moving.
  (#183)
- **Three `stats` figures reported something other than their name.**
  `StageTiming.count` returned the length of the rolling percentile window,
  capped at 256 — an 81 MB dataset and a 26.5 GB one both reported the same
  "nodes loaded 256" past that point. The `upload` stage timed
  `createNodePrimitive()`, which only allocates an object; the actual GPU work
  (`Buffer.createVertexBuffer`, `VertexArray`, `ShaderProgram`) happens in
  `PointCloudPrimitive`'s first drawn frame, the only point a rendering
  context exists, so `upload.p50` dutifully reported 0 ms. And the fixed
  walk's per-stop percentiles were snapshots of the same session-wide rolling
  window, so consecutive stops repeated values and a stop that transferred
  nothing still showed a latency. `count` is now tracked separately from the
  bounded window; upload timing is measured via a callback fired once, only on
  a successful first-frame GPU init; and the benchmark's per-stop fields are
  renamed `session*` to make their scope explicit, joined by genuinely
  per-stop `nodesDelta` and `bytesPerSec`. (#194)

## [1.3.1] - 2026-08-17

### Fixed

- **Lowering `opacity` below 1 stopped rendering entirely.** The fragment
  shader declared its output as `out vec4 fragColor;`, but Cesium's shader
  pipeline recognizes the literal name `out_FragColor` — it auto-injects
  `layout(location = 0) out vec4 out_FragColor;` when a fragment shader
  references that name and doesn't already declare it. A differently named
  output was invisible to that step, so once `opacity < 1` switched the draw
  command to `Pass.TRANSLUCENT` and Cesium's order-independent-translucency
  pass added its own multi-render-target outputs, the shader was left with an
  output carrying no explicit location — which WebGL rejects, failing
  compilation and halting the render. The output is now referenced as
  `out_FragColor` and left undeclared, so Cesium's own declaration is the only
  one. Declaring it here would break the derived shaders instead:
  `PointCloudEyeDomeLighting` rewrites this shader for `POINTS` commands (which
  ours are) by prepending its own `out_FragData_0` and replacing every
  `out_FragColor` in the source, which would turn a local declaration into a
  duplicate. (#173)
- **A hierarchy page that answered with a permanent 4xx burned the whole retry
  budget.** `_loadPage()` treated every `Copc.loadHierarchyPage()` failure the
  same, so a 404 on a removed page (or a 416 on a bad range) spent all three
  attempts and both backoff delays before giving up on an answer that was never
  going to change. The cause sat one layer deeper than it looked: `_loadPage()`
  passed the raw URL to `Copc.loadHierarchyPage()`, and the `copc` package's
  default HTTP getter never inspects the response status — a 404 comes back as
  ordinary body bytes rather than a classifiable error, so no `status` ever
  reached the catch block to classify. `_loadPage()` now passes a
  single-attempt, status-checked getter (strictly 206, matching
  `RangeFetcher`'s convention from #117) and gives up immediately when
  `isRetryable()` says the failure is settled. Transient and 5xx-shaped
  failures keep the full retry budget. (#139)

## [1.3.0] - 2026-08-17

### Added

- **`maxCacheBytes` bounds the node cache by estimated memory, not just node
  count.** `maxCacheNodes` alone is a poor proxy for actual memory since
  nodes vary in point count. `maxCacheBytes` (unset by default) evicts on
  whichever of the two limits is hit first, estimating each node's size as
  `pointCount * 21` (the fixed per-point buffer layout). (#120)

## [1.2.1] - 2026-08-16

### Fixed

- **A multi-page hierarchy with enough nodes could throw a stack overflow
  instead of rendering.** `loadCopcHierarchy()` and `CopcDataSource` computed
  `maxDepth` via `Math.max(...keys.map(getDepth))`, spreading every node key
  as an individual call argument, which throws `RangeError` once the node
  count passes V8's call-stack argument limit (~124k). `maxDepth` is now
  tracked incrementally as sub-pages merge into the node map, and the
  one-off computation in `loadCopcHierarchy()` uses a manual loop instead of
  a spread. (#131)
- **A hierarchy sub-page that failed to load could be retried forever, or
  permanently dropped by a brief blip.** `_loadPage()` previously either
  retried a failing sub-page indefinitely on every LoD pass, or (after an
  earlier fix capped retries at 3 attempts) could burn through that cap
  within a few hundred milliseconds — a page is only re-requested when the
  next LoD pass rediscovers it, as often as every `debounceMs` (100ms by
  default) while the camera moves — permanently dropping the subtree over a
  one-second network blip, since give-up deletes the page's entry point and
  nothing puts it back. Retries are now spaced out with a per-attempt
  backoff (1s then 2s) before giving up after 3 attempts, and a failure more
  than 60s after the previous one resets the counter as a new incident
  rather than a continuation. Attempts below the cap now warn instead of
  staying silent. (#127)

### Changed

- **LoD replacement checks now bucket selected nodes by depth**, letting a
  deselected node skip same-depth candidates outright — neither an ancestor
  nor descendant relationship is possible there — instead of re-splitting
  every candidate key on every `isAncestorOf()` call. Selection behaviour
  (which nodes get hidden/shown, and when) is unchanged. (#133)
- **`convertNode()` reads each point's RGB attributes once instead of
  twice.** Color conversion scanned Red/Green/Blue once to compute
  `maxColor` and again during the real conversion, doubling the
  bounds-checked `DataView` reads per point. Raw RGB is now read into a
  scratch buffer while tracking `maxColor` in one pass, then rescaled into
  the output colors array with pure arithmetic in a second pass. (#134)

## [1.2.0] - 2026-08-14

### Added

- **`heightOffset` manually corrects a geoid/vertical-datum mismatch between
  the point cloud and the globe surface.** Live property on `CopcDataSource`
  (meters, default `0`), applied by shifting each node's model matrix along
  its local "up" (the ECEF direction from Earth's center through the node
  origin) rather than touching the shader or geometry, so it's a per-frame
  translation update, not a re-decode.
- **`maxPoints` option bounds the LoD render set by total point count, not
  just node count.** `maxVisibleNodes` caps how many nodes `selectNodes()`
  picks, but `Hierarchy.Node.pointCount` isn't uniform across a hierarchy, so
  the same node budget could mean very different actual point counts on
  different datasets — no way to reason directly about rendering cost (draw
  calls, GPU memory, points on screen). `selectNodes()` now also accumulates
  selected nodes' point counts and stops once `maxPoints` (default
  5,000,000) is reached, whichever of the two limits comes first.
  `maxVisibleNodes` is unchanged and still applies. (#118)
- **Opacity/translucency control.** `opacity` (`CopcDataSourceOptions.opacity`
  / live `dataSource.opacity`, `0`-`1`, default `1`, validated at both load
  time and on every assignment) is an alpha multiplier applied to every
  point's colour via a `u_opacity` uniform — a style change, not a re-decode,
  matching `pixelSize`/`colorMode`. Below `1`, the primitive switches to
  alpha blending (`Pass.TRANSLUCENT`, `depthMask: false`) only when opacity
  actually crosses the opaque threshold, not every frame. There's no
  per-point depth sort, so overlapping translucent points may blend out of
  order — sorted transparency would be a separate, larger feature. (#119)

### Fixed

- **Adjacent node fetches are coalesced into fewer HTTP Range Requests, and
  Range Request support is verified up front.** Each node's fetch moved out
  of its worker task and onto the main thread, ahead of the worker handoff —
  requests queued in the same microtask tick are exactly the sibling nodes a
  COPC writer already lays out contiguously, so sibling nodes selected in the
  same LoD pass now share one merged Range Request (capped at 512 KiB per
  group, so one slow response can't block an unbounded batch) instead of each
  firing its own. That move also dropped the concurrency limit `WorkerPool`
  used to provide implicitly (the fetch used to run inside the worker task it
  throttled); merged group fetches are now capped at the worker pool's own
  concurrency so fetch throughput can't outrun decode throughput. A server
  that ignores `Range` and returns the whole file as `200 OK` is now caught
  with a clear error up front (`loadCopcHierarchy()` probes for `206 Partial
  Content`) instead of a confusing parse failure deep inside `Copc.create()`.
  (#86)
- **COPC files whose hierarchy spans multiple pages now subdivide past
  whatever depth the root hierarchy page covered.** `loadCopcHierarchy()`
  previously read only the root page and discarded the sub-page entry points
  it returns, so zooming in on such a file silently stopped revealing more
  detail once the root page's depth was exhausted. `CopcDataSource` now
  lazily loads a needed sub-page mid-traversal, merges it into the live node
  map, and re-runs LoD selection; `maxDepth` is computed live from the
  current node map so it grows as sub-pages load instead of staying pinned
  at the root page's depth. (#116)
- **`RangeFetcher` now checks the HTTP response status and retries transient
  failures.** A non-206 response — a `5xx`, a `416`, a CDN error page, an
  expired pre-signed URL's `403`, or even a `200` from a server that ignored
  the `Range` header and sent the whole file — was previously sliced at
  range-relative offsets and handed to the decoder as if it were point data,
  so the real cause surfaced several layers down as an opaque LAZ decode
  error. `5xx` and network-level failures are now retried up to 3 times with
  cancellable exponential backoff; a `4xx` fails immediately, since an
  expired URL or a bad range won't fix itself on retry. (#117)

## [1.1.1] - 2026-08-07

### Fixed

- **In-flight node fetches are now cancelled when they fall out of the LoD
  selection.** A load still in flight for a key the camera had moved past
  kept decoding data nobody would show, holding a worker slot the current
  selection needed. `WorkerPool.run()` tasks now expose a `cancel()`, and
  `CopcDataSource` calls it for any pending key that drops out of the new
  selection each update; the resulting `AbortError` is treated as expected
  and not logged as a failure. (#86)
- **`THIRD_PARTY_LICENSES.md` no longer lists packages that aren't actually
  bundled.** `node-fetch`, `whatwg-url`, `tr46`, and `webidl-conversions`
  were listed as bundled because they're `cross-fetch`'s dependencies — but
  only for its Node.js entry point. This is a browser build, so Vite
  resolves `cross-fetch`'s browser field instead, a self-contained
  XHR-based polyfill with no dependency on that chain.

## [1.1.0] - 2026-08-03

### Added

- **Point styling API: colour by RGB, intensity, classification, or
  elevation, and filter by classification.** Colour was previously decided
  in the worker and baked into a `Uint8Array` before the main thread saw
  it, so restyling a cached node would have meant re-running `convertNode()`
  — a fresh Range Request and LAZ decode per node. The worker now ships the
  raw per-point attributes alongside the baked colour (Intensity as
  `Uint16`, Classification as `Uint8`, elevation normalized over the header
  range as `Uint16`), and the vertex shader picks the colour from a
  `u_colorMode` uniform. `colorMode`, `classificationFilter`, and
  `intensityRange` are exposed as both `CopcDataSourceOptions` and live
  setters; the classification filter is a 256-bit allow-list, and
  `intensityRange` auto-grows to the highest intensity seen unless pinned.
  `'rgb'` keeps the existing baked colour untouched, so the default path is
  unchanged. `ColorMode` is now exported from the package entry point. (#84)
- **`examples/basic-viewer` gained `colorMode` and classification-filter
  controls.** A colour-mode picker and a per-ASPRS-class checkbox row sit
  alongside the existing `pixelSize`/`sseThreshold` sliders, wired to the
  live setters so the styling API is demonstrable without a console. (#84)

### Fixed

- **`NodeCache` evicted FIFO by load time instead of LRU.** Nothing ever
  bumped an entry's recency — every read went through `peek()`, which
  deliberately doesn't bump — so the backing `Map` never left insertion
  order and `_evictOverBudget()` systematically targeted the shallow
  ancestors a zoom-out needs back. `pin()` now refreshes the recency of the
  keys it pins (the on-screen set `_updateLoD()` already hands it), making
  eviction least-recently-selected at `debounceMs` granularity. (#68)
- **`laz-perf` was an undeclared direct dependency.** `src/worker/worker.ts`
  imports `laz-perf/lib/worker` directly but relied on it resolving as
  `copc`'s transitive dependency. It's now declared explicitly so the build
  can't silently break if `copc`'s own dependency changes, and so it's
  accurately identified for license auditing. (#81)

### Changed

- **Node positions are emitted as node-relative `Float32` offsets with a
  double-precision origin baked into the primitive's model matrix.**
  Positions now leave the worker as `Float32` offsets from the node origin
  (the first point's ECEF), with the origin carried separately. This halves
  the worker→main transfer (12 vs 24 bytes/point) and removes the
  main-thread RTE high/low split (`EncodedCartesian3.encode`, run 3n times
  per node) entirely — precision now lives in the origin rather than in a
  per-coordinate split. (#85)
- Added `THIRD_PARTY_LICENSES.md` documenting the notices for `copc`,
  `laz-perf`, `proj4`, and their transitive dependencies bundled into
  `dist/copc-cesium.mjs`, as MIT/BSD-2-Clause/Apache-2.0 require on
  redistribution. (#80)

## [1.0.3] - 2026-08-03

### Fixed

- **LoD selection could still leave a gap on multi-level camera jumps.**
  `_isReplacementReady()` only checked a node's direct parent/children for
  its replacement; a camera jump that moved the selection cut two or more
  levels in a single pass matched neither, reproducing the #58 gap the
  check was meant to close. Replacement matching now uses octree
  containment at any depth via a new `isAncestorOf()`. (#66)
- **LoD selection dropped ancestor nodes, thinning the visible cloud.**
  `selectNodes()` returned only the frontier nodes it stopped subdividing
  at, discarding every ancestor on the way down. A COPC octree's node
  points are not a coarse copy of its children's — they're distinct points
  partitioning the same volume — so the visible cloud is the union of the
  root down through the current cut, not just the frontier. The full
  root-to-cut path is now rendered. (#76)
- **`examples/basic-viewer`'s lockfile pointed at a local tarball.**
  `package-lock.json` resolved `copcesium` to a leftover
  `file:../../copcesium-1.0.1.tgz` from local `npm pack` testing, which
  isn't in the repository, so `npm ci` failed with ENOENT on a fresh
  clone. Regenerated against the registry (`^1.0.2`). (#69)
- **Release workflow's regression guards never ran.**
  `.github/workflows/publish.yml` ran `npm test` before `npm run build`,
  so the two `dist/`-output regression guards in `src/build.test.ts`
  (gated on `dist/` existing) silently skipped on every CI run instead of
  catching a repeat of the worker-404 bug from #54. `npm run build` now
  runs before `npm test`. (#71)

### Changed

- Added `.github/workflows/publish.yml`, publishing to npm on GitHub
  Release via OIDC trusted publishing instead of a long-lived token. (#63)
- Added a `dev:src` mode to `examples/basic-viewer` that aliases the
  `copcesium` import to `../../src`, so source changes are visible via
  Vite HMR without a build/pack/publish step. (#72)
- Slimmed the README, moving deep-dive content to the wiki.

## [1.0.2] - 2026-07-31

### Fixed

- **`WorkerPool` could wedge or permanently fail after a bad worker.**
  `run()` now rejects (and frees its worker/queue slot) if no response
  arrives within `timeoutMs` (default 30s), so a hung Range Request or a
  wasm decode that never returns no longer leaves that node stuck forever. A
  worker that throws (`onerror`) is now terminated and replaced instead of
  being returned to the pool, so a single crashed worker doesn't fail every
  task subsequently routed to it; replacement is capped at 10 to avoid
  spinning forever against a structurally broken worker. (#44)
- **`selectNodes()` could drop visible nodes and hide populated subtrees.**
  Traversal now expands the highest screen-space-error node first (a
  max-heap keyed on SSE) instead of a FIFO queue, so when `maxVisibleNodes`
  is hit, the nodes that survive are the most visually important ones found
  so far rather than whatever order a pass happened to reach them in —
  previously, minor camera movement during zoom could reshuffle traversal
  order enough to drop a clearly-visible node from one pass to the next.
  Nodes with zero points are no longer selected as leaves regardless of
  SSE — they now always descend into their children if any exist, instead of
  a mask potentially hiding a populated child subtree behind an empty
  parent. (#45, #48)
- **LoD transitions could leave a visible gap.** `_updateLoD()` no longer
  hides a deselected node immediately; it now waits until the node's actual
  replacement (children on subdivision, parent on merge) is cached and
  shown before hiding it, keeping it visible and cache-pinned in the
  meantime. A deselected node with no such replacement in the new selection
  (e.g. it left the frustum) is still hidden immediately, as before. This
  fixed a visible flash-to-empty during zoom, most noticeable looking
  straight down at the data. (#58)

## [1.0.1] - 2026-07-31

### Fixed

- **Worker/wasm 404s in consumer builds.** `CopcDataSource.load()` previously
  constructed its Worker via `new Worker(new URL('./worker/worker.ts',
  import.meta.url))`. Our own build resolved this into a separately emitted
  chunk plus a hardcoded, root-absolute URL string
  (`new URL("/assets/worker-<hash>.js", import.meta.url)`) baked into
  `dist/copc-cesium.mjs`. That broke any real consumer in two independent
  ways:
  - A consumer's own bundler has no static import to trace through an
    already-built dependency, so it never copied the worker chunk or
    `laz-perf.wasm` into its own output — the files simply didn't exist at
    the referenced path after `vite build` (or equivalent) in a fresh app.
  - Even when the files were present (e.g. serving this repo's own `dist/`
    directly at the site root, which is how the original `npm pack`
    consumer-install check was performed), the leading `/` made the URL
    resolve from the origin root, breaking the moment the app was deployed
    under any sub-path.
  - Fix: the worker is now compiled into a Blob at our own build time
    (`?worker&inline`), and `laz-perf.wasm` is embedded inside that worker as
    a base64 string decoded to raw bytes and handed to
    `LazPerf.create({ wasmBinary })`, bypassing emscripten's `locateFile`/
    `fetch` path entirely. The published package now ships a single
    self-contained `dist/copc-cesium.mjs` with no separate worker chunk, no
    `dist/assets/`, and no runtime-fetched asset of any kind — nothing for a
    consumer's bundler or deploy path to break.
  - Added a regression test (`src/build.test.ts`) asserting the built output
    contains no `dist/assets` directory and no root-absolute `/assets/`
    reference.

### Changed

- Restructured `demo/` into `examples/basic-viewer/`, a standalone npm
  project that installs `copcesium` from the registry (not from this repo's
  `src/`), so it exercises the package the same way a real consumer does.
- Removed the now-unnecessary demo-specific dev/build wiring from the root
  `vite.config.ts` and `package.json` (`dev`/`preview` scripts,
  `vite-plugin-cesium` devDependency) — the root project now only builds the
  library.

## [1.0.0] - 2026-07-31

Initial release.

- `CopcDataSource`: COPC metadata/hierarchy loading, CRS auto-detection with
  manual `proj`/`projDef`/`geoidOffset` override, camera-driven screen-space-error
  LoD selection, a reusable `WorkerPool` for off-main-thread LAZ decoding, and
  node caching.
- ESM-only distribution (`dist/copc-cesium.mjs` + `.d.ts`); no CJS build,
  since `import.meta.url`-based Worker construction has no CJS equivalent.
- Published to npm and verified end-to-end via `npm pack` into a separate
  consumer project (ESM import, type resolution, asset presence).
