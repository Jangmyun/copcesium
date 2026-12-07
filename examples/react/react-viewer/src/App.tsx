/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun), 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

// Minimal example of copcesium's public API from a plain React component —
// no wrapper library, just useRef/useEffect. Everything a consumer needs is
// `CopcDataSource.load()`, a handful of live properties on the returned
// instance (`pixelSize`, `sseThreshold`, ...), and `destroy()`. COPC (Cloud
// Optimized Point Cloud) files stream in over HTTP range requests; load()
// resolves once the initial hierarchy is fetched and the camera has finished
// flying to the dataset (`autoFrame`, default true — see CopcDataSourceOptions
// for this and every other option, only a few of which are used below).
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import { CopcDataSource } from 'copcesium';
import type { ColorMode, CopcDataSourceOptions } from 'copcesium';
import { CLASSES, SAMPLE_DATASETS } from './datasets';
import './App.css';

Cesium.Ion.defaultAccessToken = import.meta.env.VITE_CESIUM_TOKEN ?? '';

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const dsRef = useRef<CopcDataSource | null>(null);
  // Bumped on every load() and on unmount. CopcDataSource.load() awaits the
  // header and the autoFrame camera flight, so another dataset can be picked —
  // or the component unmounted (StrictMode's dev-mode double mount does exactly
  // that) — before it resolves; a load that finds the generation has moved on
  // destroys what it just built (otherwise it would stream forever,
  // unreferenced) and leaves state to the newer load.
  const loadGenerationRef = useRef(0);

  const [datasetIndex, setDatasetIndex] = useState(0);
  const [url, setUrl] = useState(SAMPLE_DATASETS[0].url);
  const [pixelSize, setPixelSize] = useState(2);
  const [sseThreshold, setSseThreshold] = useState(250);
  const [colorMode, setColorMode] = useState<ColorMode>('intensity');
  const [opacity, setOpacity] = useState(1);
  const [heightOffset, setHeightOffset] = useState(0);
  const [checkedClasses, setCheckedClasses] = useState<Set<number>>(
    () => new Set(CLASSES.map(([code]) => code)),
  );
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // All boxes ticked means "no filter" rather than "these nine codes" — a
  // file may carry codes this panel doesn't list, and they shouldn't vanish
  // just because nothing was unticked.
  const classificationFilter =
    checkedClasses.size === CLASSES.length ? undefined : [...checkedClasses];

  const load = useCallback(
    async (loadUrl: string, options: CopcDataSourceOptions = {}) => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      const generation = ++loadGenerationRef.current;

      dsRef.current?.destroy();
      dsRef.current = null;

      setError('');
      setStatus('Loading…');
      setLoading(true);

      try {
        const ds = await CopcDataSource.load(loadUrl, viewer, {
          ...options,
          pixelSize,
          sseThreshold,
          colorMode,
          opacity,
          classificationFilter,
        });
        if (generation !== loadGenerationRef.current) {
          ds.destroy();
          return;
        }
        // heightOffset is a live property only — it isn't part of
        // CopcDataSourceOptions, so it's applied after load rather than
        // passed in.
        ds.heightOffset = heightOffset;
        dsRef.current = ds;
        setStatus('Loaded');
      } catch (err) {
        if (generation !== loadGenerationRef.current) return;
        setStatus('');
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generation === loadGenerationRef.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pixelSize, sseThreshold, colorMode, opacity, heightOffset, classificationFilter],
  );

  // Runs once: create the viewer and load the initial dataset. Live property
  // changes below go straight to `dsRef.current`, not through this effect.
  useEffect(() => {
    if (!containerRef.current) return;

    const viewer = new Cesium.Viewer(containerRef.current, {
      // No Cesium Ion token required: the plain WGS84 ellipsoid plus OpenStreetMap
      // tiles. Cesium's own default base layer is an Ion asset, so leaving these
      // out makes a blank VITE_CESIUM_TOKEN fail with an error panel over the
      // canvas. baseLayerPicker and geocoder are Ion-backed too.
      baseLayer: new Cesium.ImageryLayer(
        new Cesium.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' }),
      ),
      baseLayerPicker: false,
      geocoder: false,
    });
    viewerRef.current = viewer;
    void load(SAMPLE_DATASETS[0].url, SAMPLE_DATASETS[0].options);

    return () => {
      // Marks any load still in flight as stale, so it destroys its result.
      loadGenerationRef.current++;
      dsRef.current?.destroy();
      dsRef.current = null;
      viewer.destroy();
      viewerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleDatasetChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const index = Number(e.target.value);
    const dataset = SAMPLE_DATASETS[index];
    setDatasetIndex(index);
    setUrl(dataset.url);
    void load(dataset.url, dataset.options);
  }

  function handleLoadClick() {
    void load(url.trim());
  }

  function handlePixelSizeChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = Number(e.target.value);
    setPixelSize(value);
    if (dsRef.current) dsRef.current.pixelSize = value;
  }

  function handleSseThresholdChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = Number(e.target.value);
    setSseThreshold(value);
    if (dsRef.current) dsRef.current.sseThreshold = value;
  }

  function handleOpacityChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = Number(e.target.value);
    setOpacity(value);
    if (dsRef.current) dsRef.current.opacity = value;
  }

  // Corrects a geoid/vertical-datum mismatch that leaves the cloud floating
  // above or buried under the globe surface. A model-matrix shift per node,
  // so dragging this costs nothing beyond a re-render.
  function handleHeightOffsetChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = Number(e.target.value);
    setHeightOffset(value);
    if (dsRef.current) dsRef.current.heightOffset = value;
  }

  function handleColorModeChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const value = e.target.value as ColorMode;
    setColorMode(value);
    if (dsRef.current) dsRef.current.colorMode = value;
  }

  function handleClassToggle(code: number) {
    setCheckedClasses((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      if (dsRef.current) {
        dsRef.current.classificationFilter = next.size === CLASSES.length ? undefined : [...next];
      }
      return next;
    });
  }

  return (
    <>
      <div ref={containerRef} className="cesiumContainer" />

      <div className="panel">
        <label className="datasetLabel">
          sample data:
          <select value={datasetIndex} onChange={handleDatasetChange}>
            {SAMPLE_DATASETS.map((dataset, i) => (
              <option key={dataset.url} value={i}>
                {dataset.label}
              </option>
            ))}
          </select>
        </label>
        <div className="sources">
          Sample COPC files hosted by Hobu, Inc. —{' '}
          <a
            href="https://github.com/Jangmyun/copcesium/blob/main/examples/DATA_SOURCES.md"
            target="_blank"
            rel="noopener noreferrer"
          >
            data credits ↗
          </a>
        </div>
        <input
          className="urlInput"
          type="text"
          placeholder="COPC URL"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <div>
          <button disabled={loading} onClick={handleLoadClick}>
            Load
          </button>
          <button disabled={loading || !dsRef.current} onClick={handleLoadClick}>
            Remove &amp; reload
          </button>
        </div>
        <label>
          pixelSize: <span>{pixelSize}</span>
          <input
            type="range"
            min={1}
            max={10}
            step={1}
            value={pixelSize}
            onChange={handlePixelSizeChange}
          />
        </label>
        <label>
          sseThreshold: <span>{sseThreshold}</span>
          <input
            type="range"
            min={50}
            max={1000}
            step={10}
            value={sseThreshold}
            onChange={handleSseThresholdChange}
          />
        </label>
        <label>
          opacity: <span>{opacity.toFixed(2)}</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={opacity}
            onChange={handleOpacityChange}
          />
        </label>
        <label>
          heightOffset (m): <span>{heightOffset.toFixed(1)}</span>
          <input
            type="range"
            min={-100}
            max={100}
            step={0.5}
            value={heightOffset}
            onChange={handleHeightOffsetChange}
          />
        </label>
        <hr />
        <label>
          colorMode:
          <select value={colorMode} onChange={handleColorModeChange}>
            <option value="rgb">rgb</option>
            <option value="intensity">intensity</option>
            <option value="classification">classification</option>
            <option value="elevation">elevation</option>
          </select>
        </label>
        <div>classificationFilter:</div>
        <div className="classChecks">
          {CLASSES.map(([code, name]) => (
            <label key={code}>
              <input
                type="checkbox"
                checked={checkedClasses.has(code)}
                onChange={() => handleClassToggle(code)}
              />
              {code} {name}
            </label>
          ))}
        </div>
        <hr />
        <div className="status">{status}</div>
        <div className="error">{error}</div>
      </div>
    </>
  );
}
