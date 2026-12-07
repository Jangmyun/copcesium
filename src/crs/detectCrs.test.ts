/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import proj4 from 'proj4';
import { describe, expect, it } from 'vitest';
import { detectCrs } from './detectCrs';

const SAMPLE_URL = 'https://example.com/sample.copc.laz';

describe('detectCrs', () => {
  it('returns null when wkt is missing', () => {
    expect(detectCrs(undefined, SAMPLE_URL)).toBeNull();
  });

  it('detects a plain geographic CRS as EPSG:4326', () => {
    const wkt =
      'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
      'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]';

    expect(detectCrs(wkt, SAMPLE_URL)).toEqual({
      proj: 'EPSG:4326',
      projDef: null,
      zFactor: 1.0,
      xyFactor: 111320,
    });
  });

  it('parses a well-formed projected WKT directly via proj4', () => {
    const wkt =
      'PROJCS["WGS 84 / UTM zone 33N",' +
      'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
      'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
      'PROJECTION["Transverse_Mercator"],' +
      'PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",15],' +
      'PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],' +
      'PARAMETER["false_northing",0],UNIT["metre",1]]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    expect(result!.projDef).toBe(wkt);
    expect(result!.zFactor).toBe(1);
    expect(result!.xyFactor).toBe(1);
  });

  it('falls back to the local EPSG table when the WKT cannot be parsed directly (meter units)', () => {
    // The GARBAGE token makes this invalid WKT syntax, so direct proj4 parsing
    // fails and it falls back to a local table lookup via ID[...] (EPSG:5186, meter unit).
    const wkt = 'PROJCS["Korea 2000 / Central Belt 2010", GARBAGE, ID["EPSG",5186]], UNIT["metre",1]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    expect(result!.projDef).toBe(
      '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    );
    expect(result!.zFactor).toBe(1);
    expect(result!.xyFactor).toBe(1);
  });

  it('falls back to the local EPSG table with US survey foot units', () => {
    const wkt =
      'PROJCS["NAD83 / California zone 5", GARBAGE, ID["EPSG",2229]], ' +
      'LENGTHUNIT["US survey foot",0.304800609601219]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    expect(result!.zFactor).toBeCloseTo(0.3048006096, 8);
    expect(result!.xyFactor).toBeCloseTo(0.3048006096, 8);
  });

  it('extracts the horizontal CRS EPSG code from a COMPD_CS (horizontal + vertical) WKT', () => {
    const wkt =
      'COMPD_CS["NAD83 / UTM zone 17N + NAVD88 height", ' +
      'PROJCS["Horiz", GARBAGE, ID["EPSG",5186]], ' +
      'VERT_CS["Vert", GARBAGE, ID["EPSG",5703]]]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    // 5186 (horizontal CRS) should be selected, not the 5703 (vertical CRS) definition.
    expect(result!.projDef).toBe(
      '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    );
  });

  // The first LENGTHUNIT in a WKT2 PROJCRS is the ellipsoid's metre; the
  // axes' unit is the last one.
  it('reads the axis unit of a WKT2 projected CRS, not its ellipsoid unit', () => {
    const wkt =
      'PROJCRS["NAD83 / California zone 5 (ftUS)",BASEGEOGCRS["NAD83",DATUM["North American Datum 1983",' +
      'ELLIPSOID["GRS 1980",6378137,298.257222101,LENGTHUNIT["metre",1]]],' +
      'PRIMEM["Greenwich",0,ANGLEUNIT["degree",0.0174532925199433]]],GARBAGE,' +
      'CS[Cartesian,2],AXIS["easting (X)",east,ORDER[1],LENGTHUNIT["US survey foot",0.304800609601219]],' +
      'AXIS["northing (Y)",north,ORDER[2],LENGTHUNIT["US survey foot",0.304800609601219]],ID["EPSG",2229]]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    expect(result!.xyFactor).toBeCloseTo(0.3048006096, 8);
    expect(result!.zFactor).toBeCloseTo(0.3048006096, 8);
  });

  it('takes xyFactor from the horizontal CRS and zFactor from the vertical one in a COMPD_CS', () => {
    const metresOverFeet =
      'COMPD_CS["Korea 2000 / Central Belt 2010 + height (ft)", ' +
      'PROJCS["Horiz", GARBAGE, UNIT["metre",1], AUTHORITY["EPSG","5186"]], ' +
      'VERT_CS["Vert", VERT_DATUM["d",2005], UNIT["foot",0.3048]]]';
    const feetOverMetres =
      'COMPD_CS["NAD83 / California zone 5 (ftUS) + height (m)", ' +
      'PROJCS["Horiz", GARBAGE, UNIT["US survey foot",0.304800609601219], AUTHORITY["EPSG","2229"]], ' +
      'VERT_CS["Vert", VERT_DATUM["d",2005], UNIT["metre",1]]]';

    const a = detectCrs(metresOverFeet, SAMPLE_URL)!;
    expect(a.xyFactor).toBe(1);
    expect(a.zFactor).toBe(0.3048);

    const b = detectCrs(feetOverMetres, SAMPLE_URL)!;
    expect(b.xyFactor).toBeCloseTo(0.3048006096, 8);
    expect(b.zFactor).toBe(1);
  });

  it('takes the projected CRS code, not the spheroid code that comes first in WKT1', () => {
    // GARBAGE keeps proj4 from parsing it, so this goes through the table
    // lookup; the first AUTHORITY in the string is the SPHEROID's (7019).
    const wkt =
      'PROJCS["Korea 2000 / Central Belt 2010",' +
      'GEOGCS["Korea 2000",DATUM["Geocentric_datum_of_Korea",' +
      'SPHEROID["GRS 1980",6378137,298.257222101,AUTHORITY["EPSG","7019"]],AUTHORITY["EPSG","6737"]],' +
      'AUTHORITY["EPSG","4737"]],GARBAGE,AUTHORITY["EPSG","5186"]]';

    const result = detectCrs(wkt, SAMPLE_URL);

    expect(result).not.toBeNull();
    expect(result!.projDef).toBe(
      '+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +units=m +no_defs',
    );
  });

  describe('datum shift', () => {
    const bessel = 'SPHEROID["Bessel 1841",6377397.155,299.1528128,AUTHORITY["EPSG","7004"]]';
    const tmerc = (lon0: number, y0: number) =>
      'PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",38],' +
      `PARAMETER["central_meridian",${lon0}],PARAMETER["scale_factor",1],` +
      `PARAMETER["false_easting",200000],PARAMETER["false_northing",${y0}],UNIT["metre",1]`;

    it('uses the local table definition when the WKT parses but leaves out a known TOWGS84', () => {
      // Korean 1985 / Modified Central Belt as many writers emit it: no
      // TOWGS84, so proj4 alone would apply no shift (~360 m off).
      const wkt =
        `PROJCS["Korean 1985 / Modified Central Belt",GEOGCS["Korean 1985",DATUM["Korean_Datum_1985",${bessel}],` +
        'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
        `${tmerc(127.0028902777778, 500000)},AUTHORITY["EPSG","5174"]]`;

      const result = detectCrs(wkt, SAMPLE_URL);

      expect(result!.projDef).toContain('+towgs84=-115.80,474.99,674.11');
      expect(result!.warning).toBeUndefined();
    });

    it('warns when the datum shift is in neither the WKT nor the local table', () => {
      const wkt =
        `PROJCS["Tokyo / Japan Plane Rectangular CS IX",GEOGCS["Tokyo",DATUM["Tokyo",${bessel}],` +
        'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
        `${tmerc(139.8333333333333, 0)},AUTHORITY["EPSG","30169"]]`;

      const result = detectCrs(wkt, SAMPLE_URL);

      expect(result!.projDef).toBe(wkt);
      expect(result!.warning).toMatch(/no datum shift/);
    });

    it('does not warn for a datum on the WGS84/GRS80 ellipsoid, which needs no shift', () => {
      const wkt =
        'PROJCS["Korea 2000 / Central Belt 2010",GEOGCS["Korea 2000",DATUM["Geocentric_datum_of_Korea",' +
        'SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
        `${tmerc(127, 600000)},AUTHORITY["EPSG","5186"]]`;

      const result = detectCrs(wkt, SAMPLE_URL);

      expect(result!.projDef).toBe(wkt);
      expect(result!.warning).toBeUndefined();
    });
  });

  describe('WKT2 compound CRS', () => {
    // `projinfo EPSG:5186+5193 -o WKT2_2019 --single-line` (PROJ 9).
    const kgd2002PlusKvd1964 =
      'COMPOUNDCRS["KGD2002 / Central Belt 2010 + KVD1964 height",PROJCRS["KGD2002 / Central Belt 2010",' +
      'BASEGEOGCRS["KGD2002",DATUM["Korean Geodetic Datum 2002",ELLIPSOID["GRS 1980",6378137,298.257222101,' +
      'LENGTHUNIT["metre",1]]],PRIMEM["Greenwich",0,ANGLEUNIT["degree",0.0174532925199433]],ID["EPSG",4737]],' +
      'CONVERSION["Korea Central Belt 2010",METHOD["Transverse Mercator",ID["EPSG",9807]],' +
      'PARAMETER["Latitude of natural origin",38,ANGLEUNIT["degree",0.0174532925199433],ID["EPSG",8801]],' +
      'PARAMETER["Longitude of natural origin",127,ANGLEUNIT["degree",0.0174532925199433],ID["EPSG",8802]],' +
      'PARAMETER["Scale factor at natural origin",1,SCALEUNIT["unity",1],ID["EPSG",8805]],' +
      'PARAMETER["False easting",200000,LENGTHUNIT["metre",1],ID["EPSG",8806]],' +
      'PARAMETER["False northing",600000,LENGTHUNIT["metre",1],ID["EPSG",8807]]],CS[Cartesian,2],' +
      'AXIS["northing (X)",north,ORDER[1],LENGTHUNIT["metre",1]],AXIS["easting (Y)",east,ORDER[2],' +
      'LENGTHUNIT["metre",1]],USAGE[SCOPE["Cadastre, topographic mapping."],' +
      'AREA["Republic of Korea (South Korea) - onshore between 126°E and 128°E."],BBOX[33.14,126,38.33,128]],' +
      'ID["EPSG",5186]],VERTCRS["KVD1964 height",VDATUM["Korean Vertical Datum 1964"],CS[vertical,1],' +
      'AXIS["gravity-related height (H)",up,LENGTHUNIT["metre",1]],USAGE[SCOPE["Geodesy, engineering survey."],' +
      'AREA["Republic of Korea (South Korea) - onshore."],BBOX[33.14,124.53,38.64,131.01]],ID["EPSG",5193]]]';

    it('detects the projected part of a WKT2 COMPOUNDCRS', () => {
      const result = detectCrs(kgd2002PlusKvd1964, SAMPLE_URL);

      expect(result).not.toBeNull();
      expect(result!.projDef).not.toContain('COMPOUNDCRS');
      expect(result!.xyFactor).toBe(1);
      expect(result!.zFactor).toBe(1);
      // Easting/northing in, longitude/latitude out (PROJ `cs2cs` reference).
      const [lon, lat] = proj4(result!.proj, 'EPSG:4326', [210000, 620000]);
      expect(lon).toBeCloseTo(127.114132838, 6);
      expect(lat).toBeCloseTo(38.180127666, 6);
    });

    // `projinfo EPSG:4269+6360 -o WKT2_2019 --single-line`, USAGE blocks removed.
    const nad83PlusNavd88Ft =
      'COMPOUNDCRS["NAD83 + NAVD88 height (ftUS)",GEOGCRS["NAD83",DATUM["North American Datum 1983",' +
      'ELLIPSOID["GRS 1980",6378137,298.257222101,LENGTHUNIT["metre",1]]],' +
      'PRIMEM["Greenwich",0,ANGLEUNIT["degree",0.0174532925199433]],CS[ellipsoidal,2],' +
      'AXIS["geodetic latitude (Lat)",north,ORDER[1],ANGLEUNIT["degree",0.0174532925199433]],' +
      'AXIS["geodetic longitude (Lon)",east,ORDER[2],ANGLEUNIT["degree",0.0174532925199433]],ID["EPSG",4269]],' +
      'VERTCRS["NAVD88 height (ftUS)",VDATUM["North American Vertical Datum 1988"],CS[vertical,1],' +
      'AXIS["gravity-related height (H)",up,LENGTHUNIT["US survey foot",0.304800609601219]],ID["EPSG",6360]]]';

    it('recognises a WKT2 compound over GEOGCRS as geographic and keeps its vertical unit', () => {
      const result = detectCrs(nad83PlusNavd88Ft, SAMPLE_URL);

      expect(result).toEqual({ proj: 'EPSG:4326', projDef: null, zFactor: 0.304800609601219, xyFactor: 111320 });
    });

    it('keeps a WKT1 COMPD_CS geographic CRS vertical unit too', () => {
      const wkt =
        'COMPD_CS["WGS 84 + height (ft)",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],' +
        'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
        'VERT_CS["height (ft)",VERT_DATUM["d",2005],UNIT["foot",0.3048]]]';

      expect(detectCrs(wkt, SAMPLE_URL)!.zFactor).toBe(0.3048);
    });
  });

  describe('geographic datum', () => {
    it.each([
      [
        'NAD27',
        'GEOGCRS["NAD27",DATUM["North American Datum 1927",ELLIPSOID["Clarke 1866",6378206.4,294.978698213898,' +
          'LENGTHUNIT["metre",1]]],PRIMEM["Greenwich",0,ANGLEUNIT["degree",0.0174532925199433]],ID["EPSG",4267]]',
      ],
      [
        'Tokyo',
        'GEOGCS["Tokyo",DATUM["Tokyo",SPHEROID["Bessel 1841",6377397.155,299.1528128]],' +
          'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4301"]]',
      ],
      [
        'a TOWGS84 shift',
        'GEOGCS["X",DATUM["X",SPHEROID["GRS 1980",6378137,298.257222101],TOWGS84[1,2,3,0,0,0,0]],' +
          'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]',
      ],
    ])('still reads %s as EPSG:4326 but warns that no datum shift is applied', (_name, wkt) => {
      const result = detectCrs(wkt, SAMPLE_URL)!;

      expect(result.proj).toBe('EPSG:4326');
      expect(result.warning).toMatch(/no datum shift/);
    });

    it('does not warn for WGS84 or a GRS80 datum', () => {
      const nad83 =
        'GEOGCS["NAD83",DATUM["North_American_Datum_1983",SPHEROID["GRS 1980",6378137,298.257222101],' +
        'TOWGS84[0,0,0,0,0,0,0]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';

      expect(detectCrs(nad83, SAMPLE_URL)!.warning).toBeUndefined();
    });
  });

  it('returns null when the CRS cannot be determined at all', () => {
    const wkt = 'NOT A REAL WKT STRING WITHOUT ANY EPSG MARKERS';

    expect(detectCrs(wkt, SAMPLE_URL)).toBeNull();
  });
});
