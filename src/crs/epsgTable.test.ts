/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import { EPSG_TABLE } from './epsgTable';

const param = (def: string, name: string): number => Number(def.match(new RegExp(`\\+${name}=([-\\d.]+)`))![1]);

describe('EPSG_TABLE', () => {
  // Central meridian and false northing per the EPSG registry (PROJ 9 `projinfo`).
  // 5175 and 5176 used to hold the East and West belts, 4° off either way.
  it.each([
    [5173, 125.0028902777778, 500000], // Korean 1985 / Modified West Belt
    [5174, 127.0028902777778, 500000], // Modified Central Belt
    [5175, 127.0028902777778, 550000], // Modified Central Belt Jeju
    [5176, 129.0028902777778, 500000], // Modified East Belt
    [5177, 131.0028902777778, 500000], // Modified East Sea Belt
  ])('defines Korean 1985 EPSG:%i on its own belt', (code, lon0, y0) => {
    const def = EPSG_TABLE[code]!;
    expect(param(def, 'lon_0')).toBeCloseTo(lon0, 9);
    expect(param(def, 'y_0')).toBe(y0);
    expect(param(def, 'x_0')).toBe(200000);
    expect(def).toContain('+ellps=bessel');
  });
});
