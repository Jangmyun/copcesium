/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type * as Cesium from 'cesium';
import { CopcDataSource } from 'copcesium';
import type { CopcDataSourceOptions } from 'copcesium';

export interface CopcStats {
  maxDepth: number;
  nodeCount: number;
  cacheSize: number;
}

// `CopcDataSource` isn't a Cesium.Entity/DataSource/Primitive, so resium has
// no component for it — it's a mutable imperative object, created once via
// `CopcDataSource.load()` and mutated directly through `dataSourceRef`, not
// through React state or props. This hook only wraps its lifecycle (create,
// destroy-on-reload, destroy-on-unmount) and polls its read-only stats into
// state so a stats panel can re-render.
export function useCopcDataSource(viewer: Cesium.Viewer | undefined) {
  const dataSourceRef = useRef<CopcDataSource | null>(null);
  // Bumped on every load() and on unmount. CopcDataSource.load() awaits the
  // header and the autoFrame camera flight, so another dataset can be picked —
  // or the component unmounted (StrictMode's dev-mode double mount does exactly
  // that) — before it resolves; a load that finds the generation has moved on
  // destroys what it just built (otherwise it would stream forever,
  // unreferenced) and leaves state to the newer load.
  const loadGenerationRef = useRef(0);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [stats, setStats] = useState<CopcStats | null>(null);

  const load = useCallback(
    async (url: string, options: CopcDataSourceOptions = {}) => {
      if (!viewer) return;
      const generation = ++loadGenerationRef.current;

      dataSourceRef.current?.destroy();
      dataSourceRef.current = null;
      setStats(null);
      setError('');
      setStatus('Loading…');
      setLoading(true);

      try {
        const ds = await CopcDataSource.load(url, viewer, options);
        if (generation !== loadGenerationRef.current) {
          ds.destroy();
          return;
        }
        dataSourceRef.current = ds;
        setStatus('Loaded');
      } catch (err) {
        if (generation !== loadGenerationRef.current) return;
        setStatus('');
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generation === loadGenerationRef.current) setLoading(false);
      }
    },
    [viewer],
  );

  useEffect(() => {
    return () => {
      // Marks any load still in flight as stale, so it destroys its result.
      loadGenerationRef.current++;
      dataSourceRef.current?.destroy();
      dataSourceRef.current = null;
    };
  }, [viewer]);

  useEffect(() => {
    const id = setInterval(() => {
      const ds = dataSourceRef.current;
      if (ds) {
        setStats({ maxDepth: ds.maxDepth, nodeCount: ds.nodeCount, cacheSize: ds.cacheSize });
      }
    }, 500);
    return () => clearInterval(id);
  }, []);

  return { dataSourceRef, load, status, error, loading, stats };
}
