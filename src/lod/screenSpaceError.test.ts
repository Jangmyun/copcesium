/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import * as Cesium from 'cesium';
import { DEFAULT_FOVY, getFovy, sseScale } from './screenSpaceError';

describe('getFovy', () => {
  it("reads a PerspectiveFrustum's fovy", () => {
    const frustum = new Cesium.PerspectiveFrustum({ fov: 1, aspectRatio: 0.5, near: 1, far: 10 });
    expect(getFovy(frustum)).toBe(frustum.fovy);
  });

  it('derives an off-center frustum fovy from top, bottom and near', () => {
    const frustum = new Cesium.PerspectiveOffCenterFrustum({
      left: -2,
      right: 2,
      top: 1,
      bottom: -1,
      near: 2,
      far: 100,
    });
    // Symmetric: the half-angle is atan(top / near).
    expect(getFovy(frustum)).toBeCloseTo(2 * Math.atan(1 / 2), 12);
  });

  it('gives an asymmetric off-center frustum the pixels per unit of its vertical extent', () => {
    const near = 1;
    const frustum = new Cesium.PerspectiveOffCenterFrustum({
      left: -1,
      right: 1,
      top: 0.9,
      bottom: -0.1,
      near,
      far: 100,
    });
    // A view 1 unit tall at distance `near` over 1000 px is 1000 px per unit.
    expect(sseScale(1000, getFovy(frustum))).toBeCloseTo(1000 / (0.9 - -0.1), 9);
  });

  it('falls back to the default for an orthographic frustum', () => {
    const frustum = new Cesium.OrthographicFrustum({
      width: 100,
      aspectRatio: 1,
      near: 1,
      far: 10,
    });
    expect(getFovy(frustum)).toBe(DEFAULT_FOVY);
  });
});
