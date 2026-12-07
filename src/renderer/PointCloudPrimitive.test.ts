/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 김선교 (seongyooo), 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Cesium from 'cesium';
import type { NodeRenderData } from '../types';

// `_initGpu()` reaches for Cesium's renderer internals (Buffer, VertexArray,
// ShaderProgram, DrawCommand), all of which need a live WebGL context. Stub
// exactly those, leaving the rest of the module real — the point here is when
// the GPU work is timed, not what it produces.
const vertexArray = vi.fn();
vi.mock('cesium', async (importOriginal) => {
  const actual = await importOriginal<typeof import('cesium')>();
  return {
    ...actual,
    Buffer: { createVertexBuffer: vi.fn(() => ({})) },
    BufferUsage: { STATIC_DRAW: 0 },
    // Regular functions, not arrows: both are called with `new`, and an
    // arrow function is not a constructor.
    VertexArray: vi.fn(function () {
      vertexArray();
      return { destroy: vi.fn() };
    }),
    ShaderProgram: { fromCache: vi.fn(() => ({ destroy: vi.fn() })) },
    DrawCommand: vi.fn(function (opts: {
      framebuffer?: unknown;
      uniformMap?: Record<string, () => unknown>;
    }) {
      return {
        modelMatrix: actual.Matrix4.IDENTITY,
        pass: 0,
        renderState: {},
        framebuffer: opts?.framebuffer,
        uniformMap: opts?.uniformMap,
      };
    }),
    RenderState: { fromCache: vi.fn(() => ({})) },
    Pass: { OPAQUE: 0, TRANSLUCENT: 1 },
    BlendingState: { ALPHA_BLEND: {} },
  };
});

const { PointCloudPrimitive } = await import('./PointCloudPrimitive');
const { createClipState } = await import('./clipping');
const { GpuInitBudget } = await import('./GpuInitBudget');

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

const style = {
  pixelSize: 2,
  sizeMode: 0,
  attenuationFactor: 100,
  minPixelSize: 1,
  maxPixelSize: 6,
  colorMode: 0,
  intensityRange: new Cesium.Cartesian2(0, 65535),
  classMask: [new Cesium.Cartesian4(-1, -1, -1, -1), new Cesium.Cartesian4(-1, -1, -1, -1)],
  opacity: 1,
  heightOffset: 0,
  maxColorSeen: 255,
  clip: createClipState(undefined, undefined, 'inside'),
};

const sphere = new Cesium.BoundingSphere(new Cesium.Cartesian3(6378137, 0, 0), 10);
const frame = () => ({ context: {}, commandList: [] as unknown[] });

describe('PointCloudPrimitive GPU-init timing', () => {
  beforeEach(() => vi.clearAllMocks());

  // The whole point of #194: wrapping the constructor timed an allocation and
  // reported 0 ms, because the buffers do not exist until a frame draws it.
  it('does not report an upload before the first frame', () => {
    const onGpuInit = vi.fn();
    new PointCloudPrimitive(renderData, sphere, style, onGpuInit);

    expect(onGpuInit).not.toHaveBeenCalled();
  });

  it('reports one upload on the first frame and none after', () => {
    const onGpuInit = vi.fn();
    const primitive = new PointCloudPrimitive(renderData, sphere, style, onGpuInit);

    primitive.update(frame());
    expect(onGpuInit).toHaveBeenCalledTimes(1);
    const [startedAt, endedAt] = onGpuInit.mock.calls[0] as [number, number];
    expect(endedAt).toBeGreaterThanOrEqual(startedAt);

    primitive.update(frame());
    primitive.update(frame());
    expect(onGpuInit).toHaveBeenCalledTimes(1);
  });

  // A failed init means nothing reached the GPU; counting it would fold an
  // error path's duration into the upload percentiles.
  it('reports nothing when the GPU init fails', () => {
    vi.mocked(Cesium.VertexArray as unknown as () => void).mockImplementationOnce(() => {
      throw new Error('context lost');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onGpuInit = vi.fn();
    const primitive = new PointCloudPrimitive(renderData, sphere, style, onGpuInit);

    primitive.update(frame());

    expect(onGpuInit).not.toHaveBeenCalled();
  });

  it('hands a GPU init failure to onGpuInitFailed instead of logging it, and stops drawing', () => {
    const lost = new Error('context lost');
    vi.mocked(Cesium.VertexArray as unknown as () => void).mockImplementationOnce(function () {
      throw lost;
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onGpuInitFailed = vi.fn();
    const primitive = new PointCloudPrimitive(renderData, sphere, style, undefined, {
      onGpuInitFailed,
    });
    const commands = frame();

    primitive.update(commands);
    primitive.update(commands);

    expect(onGpuInitFailed).toHaveBeenCalledExactlyOnceWith(lost);
    expect(error).not.toHaveBeenCalled();
    expect(commands.commandList).toHaveLength(0);
  });

  // Before the vertex array owns them, nothing else would ever free them.
  it('frees the buffers it made when the init fails partway', () => {
    const made: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const createVertexBuffer = vi.mocked(
      Cesium.Buffer.createVertexBuffer as unknown as () => unknown,
    );
    createVertexBuffer.mockImplementation(() => {
      if (made.length === 3) throw new Error('out of memory');
      const buffer = { destroy: vi.fn() };
      made.push(buffer);
      return buffer;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      new PointCloudPrimitive(renderData, sphere, style).update(frame());
    } finally {
      createVertexBuffer.mockImplementation(() => ({}));
    }

    expect(made).toHaveLength(3);
    for (const buffer of made) expect(buffer.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('PointCloudPrimitive.preparePickCommand', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns null before the node has reached the GPU', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    expect(primitive.preparePickCommand({}, 1, {})).toBeNull();
  });

  it('returns null while the node is hidden, even after reaching the GPU', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());
    primitive.show = false;
    expect(primitive.preparePickCommand({}, 1, {})).toBeNull();
  });

  it('builds a pick command once GPU-initialized and shown, reading the assigned node slot live', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());

    const cmd = primitive.preparePickCommand({}, 1, {}) as unknown as {
      uniformMap: { u_nodeSlot(): number };
    };
    expect(cmd).not.toBeNull();
    expect(cmd.uniformMap.u_nodeSlot()).toBe(1);

    // Same call reused, not rebuilt, with the new slot reflected live.
    const vertexArrayCallsBefore = vi.mocked(Cesium.VertexArray).mock.calls.length;
    const cmd2 = primitive.preparePickCommand({}, 2, {});
    expect(cmd2).toBe(cmd);
    expect(cmd.uniformMap.u_nodeSlot()).toBe(2);
    expect(vi.mocked(Cesium.VertexArray).mock.calls.length).toBe(vertexArrayCallsBefore);
  });

  it('points the pick command at the given framebuffer, updated on every call', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());

    const fbA = { id: 'a' };
    const fbB = { id: 'b' };
    const cmd = primitive.preparePickCommand({}, 1, fbA) as unknown as { framebuffer: unknown };
    expect(cmd.framebuffer).toBe(fbA);

    primitive.preparePickCommand({}, 1, fbB);
    expect(cmd.framebuffer).toBe(fbB);
  });
});

describe('PointCloudPrimitive.readPointAttributes', () => {
  const PREVIOUS_BUFFER = { previous: true };
  function fakeGpuContext() {
    const gl = {
      ARRAY_BUFFER: 'ARRAY_BUFFER',
      ARRAY_BUFFER_BINDING: 'ARRAY_BUFFER_BINDING',
      getParameter: vi.fn(() => PREVIOUS_BUFFER),
      bindBuffer: vi.fn(),
      getBufferSubData: vi.fn((_target: unknown, _offset: number, dst: ArrayBufferView) => {
        if (dst instanceof Float32Array) {
          dst[0] = 1;
          dst[1] = 2;
          dst[2] = 3;
        } else if (dst instanceof Uint16Array) {
          dst[0] = 500;
        } else if (dst instanceof Uint8Array) {
          dst[0] = 6;
        }
      }),
    };
    return { _gl: gl };
  }

  beforeEach(() => vi.clearAllMocks());

  it('throws for a point index outside the node', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());
    expect(() => primitive.readPointAttributes(-1, fakeGpuContext())).toThrow(RangeError);
    expect(() => primitive.readPointAttributes(renderData.pointCount, fakeGpuContext())).toThrow(
      RangeError,
    );
  });

  it('throws if called before the node has reached the GPU', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    expect(() => primitive.readPointAttributes(0, fakeGpuContext())).toThrow();
  });

  it('reads position (origin + node-relative offset), classification, and intensity off the GPU buffers', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());

    const attrs = primitive.readPointAttributes(0, fakeGpuContext());

    // origin [6378137, 0, 0] + the fake offset [1, 2, 3] read back above, with heightOffset 0.
    expect(attrs.position.x).toBeCloseTo(6378138);
    expect(attrs.position.y).toBeCloseTo(2);
    expect(attrs.position.z).toBeCloseTo(3);
    expect(attrs.classification).toBe(6);
    expect(attrs.intensity).toBe(500);
  });

  it('maps a uint16 position back through its quantization', () => {
    const quantized = {
      ...renderData,
      positions: new Uint16Array(renderData.pointCount * 3),
      quantization: { scale: [0.01, 1, 1], offset: [1, 2, 3] } as NodeRenderData['quantization'],
    };
    const primitive = new PointCloudPrimitive(quantized, sphere, style);
    primitive.update(frame());
    const context = fakeGpuContext();

    const attrs = primitive.readPointAttributes(0, context);

    // Reads 6 bytes per point, and the fake buffer holds [500, 0, 0]: 500 * 0.01 + 1 = 6.
    expect(context._gl.getBufferSubData.mock.calls[0]![2]).toBeInstanceOf(Uint16Array);
    expect(attrs.position.x).toBeCloseTo(6378137 + 6);
    expect(attrs.position.y).toBeCloseTo(2);
    expect(attrs.position.z).toBeCloseTo(3);
  });

  it('reports the point without the live heightOffset as dataPosition', () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, { ...style, heightOffset: 10 });
    primitive.update(frame());

    const attrs = primitive.readPointAttributes(0, fakeGpuContext());

    // The node's "up" at origin [6378137, 0, 0] is +X, so the shift is +10 in X.
    expect(attrs.position.x).toBeCloseTo(6378148);
    expect(attrs.dataPosition.x).toBeCloseTo(6378138);
    expect(attrs.dataPosition.y).toBeCloseTo(2);
    expect(attrs.dataPosition.z).toBeCloseTo(3);
  });

  it("restores the ARRAY_BUFFER binding it found, so Cesium's cached GL state stays accurate", () => {
    const primitive = new PointCloudPrimitive(renderData, sphere, style);
    primitive.update(frame());
    const context = fakeGpuContext();

    primitive.readPointAttributes(0, context);

    expect(context._gl.bindBuffer).toHaveBeenLastCalledWith('ARRAY_BUFFER', PREVIOUS_BUFFER);
  });
});

describe('PointCloudPrimitive clipping uniforms', () => {
  beforeEach(() => vi.clearAllMocks());

  /** The uniformMap handed to the (mocked) DrawCommand constructor. */
  function uniforms(): Record<string, () => unknown> {
    const opts = vi.mocked(
      Cesium.DrawCommand as unknown as (o: { uniformMap: Record<string, () => unknown> }) => void,
    ).mock.calls[0]![0];
    return opts.uniformMap;
  }

  it('re-expresses the clip relative to the node origin, and rebuilds it on change', () => {
    const clipStyle = { ...style, clip: createClipState(undefined, undefined, 'inside') };
    // The DrawCommand mock's model matrix is the identity, so the node origin is (0, 0, 0).
    const primitive = new PointCloudPrimitive(renderData, sphere, clipStyle);
    primitive.update(frame());
    expect(uniforms().u_clipMode!()).toBe(0); // nothing to clip against

    clipStyle.clip.planes = [new Cesium.Plane(Cesium.Cartesian3.UNIT_X, -10)];
    clipStyle.clip.version++;
    primitive.update(frame());
    expect(uniforms().u_clipMode!()).toBe(1);
    expect(uniforms().u_clipPlaneCount!()).toBe(1);
    expect((uniforms().u_clipPlanes!() as Cesium.Cartesian4[])[0]).toEqual(
      new Cesium.Cartesian4(1, 0, 0, -10),
    );
  });

  it('rebuilds the clip uniforms when heightOffset moves the node origin', () => {
    const clipStyle = {
      ...style,
      clip: createClipState([new Cesium.Plane(Cesium.Cartesian3.UNIT_X, -10)], undefined, 'inside'),
    };
    const primitive = new PointCloudPrimitive(renderData, sphere, clipStyle);
    primitive.update(frame());
    const before = (uniforms().u_clipPlanes!() as Cesium.Cartesian4[])[0]!.w;

    clipStyle.heightOffset = 50;
    primitive.update(frame());

    // The mocked DrawCommand started at an identity model matrix (origin 0);
    // heightOffset rebuilt it as the real node origin (6378137, 0, 0) shifted
    // 50 m along its "up" (+X), and the plane's node-local w followed.
    expect((uniforms().u_clipPlanes!() as Cesium.Cartesian4[])[0]!.w).toBeCloseTo(
      before + 6378137 + 50,
    );
  });

  it('moves its bounding sphere with heightOffset, leaving the shared one alone', () => {
    const shiftStyle = { ...style, heightOffset: 20 };
    const shared = Cesium.BoundingSphere.clone(sphere);
    const primitive = new PointCloudPrimitive(renderData, shared, shiftStyle);
    const drawn = (primitive as unknown as { _boundingSphere: Cesium.BoundingSphere })
      ._boundingSphere;
    primitive.update(frame());
    // The node origin is (6378137, 0, 0), so "up" is +X.
    expect(drawn.center.x).toBeCloseTo(6378137 + 20);

    shiftStyle.heightOffset = -30;
    primitive.update(frame());
    expect(drawn.center.x).toBeCloseTo(6378137 - 30);
    expect(drawn.radius).toBe(10);
    expect(shared).toEqual(sphere);
  });

  it('gives the pick command the same clip uniforms, current even without a render in between', () => {
    const clipStyle = { ...style, clip: createClipState(undefined, undefined, 'inside') };
    const primitive = new PointCloudPrimitive(renderData, sphere, clipStyle);
    primitive.update(frame());

    // Changed after the last update(), with no frame rendered before the pick.
    clipStyle.clip.planes = [new Cesium.Plane(Cesium.Cartesian3.UNIT_X, -10)];
    clipStyle.clip.version++;
    const pickCmd = primitive.preparePickCommand({}, 1, {}) as unknown as {
      uniformMap: Record<string, () => unknown>;
    };

    expect(pickCmd.uniformMap.u_clipMode!()).toBe(1);
    expect(pickCmd.uniformMap.u_clipPlaneCount!()).toBe(1);
    expect(pickCmd.uniformMap.u_clipPlanes!()).toBe(uniforms().u_clipPlanes!());
    expect(pickCmd.uniformMap.u_clipBoxCount!()).toBe(0);
    expect(pickCmd.uniformMap.u_clipBoxes!()).toBe(uniforms().u_clipBoxes!());
  });
});

describe('PointCloudPrimitive RGB scale', () => {
  beforeEach(() => vi.clearAllMocks());

  function rgbScale(maxColor: number, maxColorSeen: number): unknown {
    const primitive = new PointCloudPrimitive({ ...renderData, maxColor }, sphere, {
      ...style,
      maxColorSeen,
    });
    primitive.update(frame());
    const opts = vi.mocked(
      Cesium.DrawCommand as unknown as (o: { uniformMap: Record<string, () => unknown> }) => void,
    ).mock.lastCall![0];
    return opts.uniformMap.u_rgbScale!();
  }

  it('leaves the baked colour alone when the node and the file agree', () => {
    expect(rgbScale(255, 255)).toBe(1); // 8-bit file
    expect(rgbScale(65280, 65280)).toBe(1); // 16-bit file
    expect(rgbScale(-1, -1)).toBe(1); // no RGB: baked from the palette already
  });

  // A node whose channels all stay <= 255 was baked as 8-bit, 257x too bright
  // once another node shows the file is 16-bit.
  it('scales an 8-bit-looking node of a 16-bit file back down', () => {
    expect(rgbScale(200, 65280)).toBeCloseTo(1 / 257);
  });

  it('falls back to the classification palette while every RGB seen is zero', () => {
    expect(rgbScale(0, 0)).toBe(0);
    // ...but a black node in a coloured file stays black.
    expect(rgbScale(0, 255)).toBe(1);
  });

  it('follows maxColorSeen as later nodes raise it', () => {
    const liveStyle = { ...style, maxColorSeen: 200 };
    const primitive = new PointCloudPrimitive({ ...renderData, maxColor: 200 }, sphere, liveStyle);
    primitive.update(frame());
    const opts = vi.mocked(
      Cesium.DrawCommand as unknown as (o: { uniformMap: Record<string, () => unknown> }) => void,
    ).mock.calls[0]![0];
    expect(opts.uniformMap.u_rgbScale!()).toBe(1);
    liveStyle.maxColorSeen = 40000;
    expect(opts.uniformMap.u_rgbScale!()).toBeCloseTo(1 / 257);
  });
});

describe('PointCloudPrimitive eye-dome lighting', () => {
  beforeEach(() => vi.clearAllMocks());

  it('submits what EDL returns for an opaque command', () => {
    const derived = {};
    const edl = { apply: vi.fn(() => derived) };
    const primitive = new PointCloudPrimitive(renderData, sphere, style, undefined, {
      edl: edl as never,
    });

    const f = frame();
    primitive.update(f);

    expect(edl.apply).toHaveBeenCalledTimes(1);
    expect(f.commandList).toEqual([derived]);
  });

  // EDL's composite has no per-pixel alpha ordering; translucent points stay
  // on the normal translucent pass.
  it('bypasses EDL while opacity < 1', () => {
    const edl = { apply: vi.fn() };
    const translucent = { ...style, opacity: 0.5 };
    const primitive = new PointCloudPrimitive(renderData, sphere, translucent, undefined, {
      edl: edl as never,
    });

    const f = frame();
    primitive.update(f);

    expect(edl.apply).not.toHaveBeenCalled();
    expect(f.commandList).toHaveLength(1);
  });
});

describe('PointCloudPrimitive pre-upload and GPU init budget', () => {
  beforeEach(() => vi.clearAllMocks());
  const f = (n: number) => ({ context: {}, commandList: [] as unknown[], frameNumber: n });

  it('keeps a hidden primitive un-uploaded by default', () => {
    const p = new PointCloudPrimitive(renderData, sphere, style);
    p.show = false;
    p.update(f(1));
    expect(vertexArray).not.toHaveBeenCalled();
  });

  it('uploads a hidden primitive with preUploadHidden but draws nothing', () => {
    const p = new PointCloudPrimitive(renderData, sphere, style, undefined, {
      preUploadHidden: true,
    });
    p.show = false;
    const fs = f(1);
    p.update(fs);
    p.update(f(2));
    expect(vertexArray).toHaveBeenCalledTimes(1);
    expect(fs.commandList).toHaveLength(0);
    p.show = true;
    const shown = f(3);
    p.update(shown);
    expect(vertexArray).toHaveBeenCalledTimes(1);
    expect(shown.commandList).toHaveLength(1);
  });

  it('defers inits over the budget to the next frame', () => {
    const budget = new GpuInitBudget(2);
    const ps = [0, 1, 2].map(
      () => new PointCloudPrimitive(renderData, sphere, style, undefined, { budget }),
    );
    const f1 = f(1);
    ps.forEach((p) => p.update(f1));
    expect(vertexArray).toHaveBeenCalledTimes(2);
    expect(f1.commandList).toHaveLength(2);
    ps.forEach((p) => p.update(f(2)));
    expect(vertexArray).toHaveBeenCalledTimes(3);
  });

  it('lets hidden pre-uploads take at most one slot per frame', () => {
    const budget = new GpuInitBudget(3);
    const hidden = [0, 1].map(() => {
      const p = new PointCloudPrimitive(renderData, sphere, style, undefined, {
        preUploadHidden: true,
        budget,
      });
      p.show = false;
      return p;
    });
    const visible = new PointCloudPrimitive(renderData, sphere, style, undefined, { budget });
    hidden.forEach((p) => p.update(f(1)));
    visible.update(f(1));
    expect(vertexArray).toHaveBeenCalledTimes(2);
    hidden[1].update(f(2));
    expect(vertexArray).toHaveBeenCalledTimes(3);
  });
});
