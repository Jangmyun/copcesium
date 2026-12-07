/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun), 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import type * as Cesium from 'cesium';
import { PointCloudPrimitive, type PointStyle } from '../renderer/PointCloudPrimitive';
import type { EyeDomeLighting } from '../renderer/EyeDomeLighting';
import type { NodeRenderData } from '../types';
import type { GpuInitBudget } from '../renderer/GpuInitBudget';

/**
 * Turns a node's render-ready buffers into a GPU `PointCloudPrimitive`.
 *
 * A thin wrapper around the constructor. It is `async` but awaits nothing:
 * `LoadScheduler.load` has already resolved `renderData` from `WorkerPool`
 * before calling this, and the primitive is returned as soon as it is built.
 *
 * `onGpuInit` fires once, on the first frame this node is actually drawn,
 * with the span the GPU buffer/shader creation took. Nothing here can time
 * that: the constructor only allocates, and the upload needs a rendering
 * context that exists only inside `update()` (#194).
 */
export async function createNodePrimitive(
  renderData: NodeRenderData,
  boundingSphere: Cesium.BoundingSphere,
  style: PointStyle,
  onGpuInit?: (startedAt: number, endedAt: number) => void,
  gpu?: {
    preUploadHidden?: boolean;
    budget?: GpuInitBudget;
    edl?: EyeDomeLighting;
    onGpuInitFailed?: (err: unknown) => void;
  },
): Promise<PointCloudPrimitive> {
  return new PointCloudPrimitive(renderData, boundingSphere, style, onGpuInit, gpu);
}
