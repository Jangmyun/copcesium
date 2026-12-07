/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it } from 'vitest';
import proj4 from 'proj4';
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

describe('EPSG_TABLE US State Plane entries', () => {
  // Pinned against PROJ 9 `projinfo`. These codes used to hold a neighbouring zone's
  // definition (32118 had Connecticut, 2226 had California zone 1) or the wrong method.
  it('defines EPSG:32118 as New York Long Island, not Connecticut', () => {
    const def = EPSG_TABLE[32118]!;
    expect(param(def, 'lat_0')).toBeCloseTo(40.1666666666667, 9);
    expect(param(def, 'lon_0')).toBe(-74);
    expect(param(def, 'x_0')).toBe(300000);
    expect(EPSG_TABLE[26956]).toContain('+lon_0=-72.75'); // Connecticut lives here
  });

  it('defines EPSG:2226 as California zone 2', () => {
    const def = EPSG_TABLE[2226]!;
    expect(param(def, 'lat_0')).toBeCloseTo(37.6666666666667, 9);
    expect(param(def, 'lat_1')).toBeCloseTo(39.8333333333333, 9);
    expect(param(def, 'lat_2')).toBeCloseTo(38.3333333333333, 9);
  });

  it('defines EPSG:26931 (Alaska zone 1) as Hotine oblique Mercator', () => {
    const def = EPSG_TABLE[26931]!;
    expect(def).toContain('+proj=omerc');
    expect(param(def, 'lonc')).toBeCloseTo(-133.6666666666667, 9);
    expect(param(def, 'alpha')).toBeCloseTo(323.1301023611111, 9);
  });

  it.each([
    [32137, 34, -101.5], // Texas North, not Utah North
    [32142, 40.3333333333333, -111.5], // Utah North
    [32155, 40.5, -105.1666666666667], // Wyoming East, not Wisconsin South
    [26971, 36.6666666666667, -88.3333333333333], // Illinois East, not Indiana East
    [26980, 36.3333333333333, -85.75], // Kentucky South, not Louisiana North
    [32112, 31, -104.3333333333333], // New Mexico East, not Delaware
  ])('defines EPSG:%i with the registered origin', (code, lat0, lon0) => {
    const def = EPSG_TABLE[code]!;
    expect(param(def, 'lat_0')).toBeCloseTo(lat0, 9);
    expect(param(def, 'lon_0')).toBeCloseTo(lon0, 9);
  });

  it('has no entry for codes EPSG does not define as projected CRSs', () => {
    for (const code of [32160, 6693, 6694, 6695, 6696]) expect(EPSG_TABLE[code]).toBeUndefined();
  });

  // Reference coordinates from PROJ `cs2cs EPSG:4269 EPSG:<code>`.
  it.each([
    [26931, -133.5, 57.5, 828668.031, 630786.958],
    [32118, -73.5, 40.8, 342194.068, 70449.676],
    [2226, -122, 38.5, 6561666.667, 1943911.118],
  ])('projects into EPSG:%i like PROJ does', (code, lon, lat, x, y) => {
    const [px, py] = proj4(EPSG_TABLE[4269]!, EPSG_TABLE[code]!, [lon, lat]);
    expect(px).toBeCloseTo(x, 2);
    expect(py).toBeCloseTo(y, 2);
  });
});
