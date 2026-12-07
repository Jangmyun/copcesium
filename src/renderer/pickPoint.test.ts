/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The pick pass needs a live WebGL context. Stub the two Cesium internals
// pick() reaches for directly, and swap PickFramebuffer for a fake whose
// readPixels() serves a hand-placed set of hits, so what's under test is the
// bookkeeping around the draw: slots, the readback rect, hit selection, the
// frustum it loads, and the occlusion check.
vi.mock('cesium', async (importOriginal) => {
  const actual = await importOriginal<typeof import('cesium')>();
  return {
    ...actual,
    FeatureDetection: { ...actual.FeatureDetection, supportsWebgl2: () => true },
    SceneTransforms: {
      // Window -> drawing buffer is a plain scale by the device pixel ratio.
      transformWindowToDrawingBuffer: vi.fn(
        (scene: { pixelRatio?: number }, p: { x: number; y: number }) =>
          new actual.Cartesian2(p.x * (scene.pixelRatio ?? 1), p.y * (scene.pixelRatio ?? 1)),
      ),
    },
  };
});

/** GL (bottom-left origin) "x,y" -> [nodeSlot, pointIndex] drawn there. */
const hits = new Map<string, [number, number]>();
const readPixels = vi.fn((_ctx: unknown, x: number, y: number, w: number, h: number) => {
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const hit = hits.get(`${x + col},${y + row}`);
      if (!hit) continue;
      const [slot, index] = hit;
      const o = (row * w + col) * 4;
      out[o] = index & 255;
      out[o + 1] = (index >> 8) & 255;
      out[o + 2] = (index >> 16) & 255;
      out[o + 3] = slot;
    }
  }
  return out;
});
vi.mock('./PickFramebuffer', () => ({
  PickFramebuffer: class {
    ensure = vi.fn(() => ({ framebuffer: {}, passState: {} }));
    clear = vi.fn();
    readPixels = readPixels;
    destroy = vi.fn();
  },
}));

const Cesium = await import('cesium');
const { PointPicker, tightenPickFrustum, isOccluded } = await import('./pickPoint');
const { MAX_PICKABLE_NODE_SLOTS, MAX_PICKABLE_POINT_INDEX } = await import('./shaders');

// Camera at the origin looking down +X, so a sphere's view depth is its x.
function makeScene(opts: { pixelRatio?: number; mode?: Cesium.SceneMode } = {}) {
  const pixelRatio = opts.pixelRatio ?? 1;
  const frustum = new Cesium.PerspectiveFrustum({
    fov: 1,
    aspectRatio: 2,
    near: 0.1,
    far: 1e10,
  });
  const context = {
    draw: vi.fn(),
    uniformState: { updateCamera: vi.fn(), updateFrustum: vi.fn() },
  };
  const scene = {
    mode: opts.mode ?? Cesium.SceneMode.SCENE3D,
    pixelRatio,
    drawingBufferWidth: 200,
    drawingBufferHeight: 100,
    canvas: { clientWidth: 200 / pixelRatio, clientHeight: 100 / pixelRatio },
    camera: {
      positionWC: new Cesium.Cartesian3(0, 0, 0),
      directionWC: new Cesium.Cartesian3(1, 0, 0),
      frustum,
    },
    context,
    pickPositionSupported: true,
    useDepthPicking: true,
    pickPosition: vi.fn((): Cesium.Cartesian3 | undefined => undefined),
  };
  return { scene, context, frustum };
}
type MockScene = ReturnType<typeof makeScene>['scene'];
const asScene = (s: MockScene) => s as unknown as Cesium.Scene;

const HIT_POSITION = new Cesium.Cartesian3(100, 0, 0);
function makeNode(opts: { pointCount?: number; show?: boolean } = {}) {
  return {
    pointCount: opts.pointCount ?? 10,
    primitive: {
      show: opts.show ?? true,
      preparePickCommand: vi.fn((_ctx: unknown, slot: number) => ({ slot })),
      readPointAttributes: vi.fn(() => ({
        position: HIT_POSITION,
        dataPosition: HIT_POSITION,
        classification: 2,
        intensity: 7,
      })),
    },
  };
}
type MockNode = ReturnType<typeof makeNode>;

function pickWith(scene: MockScene, nodes: Map<string, MockNode>, x: number, y: number, tol = 2) {
  return new PointPicker().pick(
    {
      scene: asScene(scene),
      selectedKeys: new Set(nodes.keys()),
      peekNode: (key) => nodes.get(key) as never,
      getSphere: () => new Cesium.BoundingSphere(HIT_POSITION, 10),
    },
    new Cesium.Cartesian2(x, y),
    tol,
  );
}

const sphereAt = (x: number, r: number) =>
  new Cesium.BoundingSphere(new Cesium.Cartesian3(x, 0, 0), r);
function lastFrustum(context: ReturnType<typeof makeScene>['context']) {
  return context.uniformState.updateFrustum.mock.calls.at(-1)?.[0] as {
    near: number;
    far: number;
  };
}

beforeEach(() => {
  hits.clear();
  vi.clearAllMocks();
});

describe('tightenPickFrustum', () => {
  it('narrows near/far to the spheres along the view direction', () => {
    const { scene, context, frustum } = makeScene();
    const spheres: Record<string, Cesium.BoundingSphere> = {
      a: sphereAt(100, 10),
      b: sphereAt(500, 50),
    };
    tightenPickFrustum(asScene(scene), context, ['a', 'b'], (k) => spheres[k]!);
    expect(lastFrustum(context)).toMatchObject({ near: 90, far: 550 });
    // A clone is tightened, never the camera's own frustum.
    expect(frustum.near).toBe(0.1);
    expect(frustum.far).toBe(1e10);
  });

  it('floors near when the camera is inside a node', () => {
    const { scene, context } = makeScene();
    tightenPickFrustum(asScene(scene), context, ['a'], () => sphereAt(5, 10));
    expect(lastFrustum(context)).toMatchObject({ near: 1, far: 15 });
  });

  it('floors near for a node behind the camera without touching far', () => {
    const { scene, context } = makeScene();
    const spheres: Record<string, Cesium.BoundingSphere> = {
      behind: sphereAt(-100, 10),
      ahead: sphereAt(50, 5),
    };
    tightenPickFrustum(asScene(scene), context, ['behind', 'ahead'], (k) => spheres[k]!);
    expect(lastFrustum(context)).toMatchObject({ near: 1, far: 55 });
  });

  it("clamps far to the camera frustum's own far", () => {
    const { scene, context } = makeScene();
    tightenPickFrustum(asScene(scene), context, ['a'], () => sphereAt(9e9, 5e9));
    expect(lastFrustum(context)).toMatchObject({ near: 4e9, far: 1e10 });
  });

  it('keeps far at least 1 m beyond near when every node is behind the camera', () => {
    const { scene, context } = makeScene();
    tightenPickFrustum(asScene(scene), context, ['a'], () => sphereAt(-100, 10));
    expect(lastFrustum(context)).toMatchObject({ near: 1, far: 2 });
  });

  it("loads the camera's own frustum in a non-3D scene mode", () => {
    const { scene, context, frustum } = makeScene({ mode: Cesium.SceneMode.SCENE2D });
    tightenPickFrustum(asScene(scene), context, ['a'], () => sphereAt(100, 10));
    // Not left alone: the uniforms may hold an earlier scene.pick()'s narrow frustum.
    expect(context.uniformState.updateFrustum).toHaveBeenCalledTimes(1);
    expect(context.uniformState.updateFrustum).toHaveBeenCalledWith(frustum);
  });
});

describe('PointPicker.pick', () => {
  it('stops assigning node slots at MAX_PICKABLE_NODE_SLOTS', () => {
    const { scene, context } = makeScene();
    const nodes = new Map<string, MockNode>();
    for (let i = 0; i < MAX_PICKABLE_NODE_SLOTS + 5; i++) nodes.set(`k${i}`, makeNode());
    pickWith(scene, nodes, 10, 10);

    const prepared = [...nodes.values()].filter(
      (n) => n.primitive.preparePickCommand.mock.calls.length,
    );
    expect(prepared).toHaveLength(MAX_PICKABLE_NODE_SLOTS);
    expect(context.draw).toHaveBeenCalledTimes(MAX_PICKABLE_NODE_SLOTS);
    const slots = prepared.map((n) => n.primitive.preparePickCommand.mock.calls[0]![1]);
    expect(slots[0]).toBe(1); // slot 0 is reserved for "no hit"
    expect(slots.at(-1)).toBe(MAX_PICKABLE_NODE_SLOTS);
  });

  it('skips hidden nodes and nodes too large for the 24-bit point index', () => {
    const { scene } = makeScene();
    const hidden = makeNode({ show: false });
    const huge = makeNode({ pointCount: MAX_PICKABLE_POINT_INDEX + 2 });
    const ok = makeNode({ pointCount: MAX_PICKABLE_POINT_INDEX + 1 });
    pickWith(
      scene,
      new Map([
        ['hidden', hidden],
        ['huge', huge],
        ['ok', ok],
      ]),
      10,
      10,
    );
    expect(hidden.primitive.preparePickCommand).not.toHaveBeenCalled();
    expect(huge.primitive.preparePickCommand).not.toHaveBeenCalled();
    // The first node actually drawn gets slot 1, whatever was skipped before it.
    expect(ok.primitive.preparePickCommand.mock.calls[0]![1]).toBe(1);
  });

  it('flips window Y into GL readback space and reads a tolerance-sized rect', () => {
    const { scene } = makeScene();
    pickWith(scene, new Map([['a', makeNode()]]), 10, 20, 2);
    // GL y = 100 - 20 = 80, so the rect spans 78..82.
    expect(readPixels).toHaveBeenCalledWith(expect.anything(), 8, 78, 5, 5);
  });

  it('clips the rect at the drawing-buffer edges', () => {
    const { scene } = makeScene();
    pickWith(scene, new Map([['a', makeNode()]]), 0, 0, 2);
    // Top-left window corner = GL (0, 100): only x 0..2 and y 98..99 exist.
    expect(readPixels).toHaveBeenCalledWith(expect.anything(), 0, 98, 3, 2);
  });

  it('reads nothing for a click farther than the tolerance outside the canvas', () => {
    const { scene } = makeScene();
    hits.set('0,50', [1, 0]);
    expect(pickWith(scene, new Map([['a', makeNode()]]), -10, 50, 2)).toBeUndefined();
    expect(readPixels).not.toHaveBeenCalled();
  });

  it('returns the hit nearest the click within the window', () => {
    const { scene } = makeScene();
    const a = makeNode();
    const b = makeNode();
    hits.set('12,80', [1, 3]); // 2 px away, node a
    hits.set('10,81', [2, 9]); // 1 px away, node b
    const picked = pickWith(
      scene,
      new Map([
        ['a', a],
        ['b', b],
      ]),
      10,
      20,
      2,
    );
    expect(picked).toMatchObject({ nodeKey: 'b', pointIndex: 9, classification: 2, intensity: 7 });
    expect(b.primitive.readPointAttributes).toHaveBeenCalledWith(9, expect.anything());
  });

  it('returns undefined when nothing was drawn under the click', () => {
    const { scene } = makeScene();
    expect(pickWith(scene, new Map([['a', makeNode()]]), 10, 20)).toBeUndefined();
  });

  describe('occlusion', () => {
    it('rejects a hit with scene geometry well in front of it', () => {
      const { scene } = makeScene();
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(60, 0, 0));
      hits.set('10,80', [1, 0]);
      expect(pickWith(scene, new Map([['a', makeNode()]]), 10, 20)).toBeUndefined();
    });

    it('keeps a hit whose scene depth is the point itself, or behind it', () => {
      const { scene } = makeScene();
      hits.set('10,80', [1, 0]);
      const nodes = new Map([['a', makeNode()]]);
      // Within tolerance: the point's own depth in the last frame.
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(99.8, 0, 0));
      expect(pickWith(scene, nodes, 10, 20)).toBeDefined();
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(500, 0, 0));
      expect(pickWith(scene, nodes, 10, 20)).toBeDefined();
      // No depth at that pixel (sky / nothing opaque rendered there).
      scene.pickPosition.mockReturnValue(undefined);
      expect(pickWith(scene, nodes, 10, 20)).toBeDefined();
    });

    it('skips the check when depth picking is unavailable', () => {
      const { scene } = makeScene();
      scene.pickPositionSupported = false;
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(60, 0, 0));
      hits.set('10,80', [1, 0]);
      expect(pickWith(scene, new Map([['a', makeNode()]]), 10, 20)).toBeDefined();
      expect(scene.pickPosition).not.toHaveBeenCalled();
    });

    it('treats a throwing pickPosition as not occluded', () => {
      const { scene } = makeScene();
      scene.pickPosition.mockImplementation(() => {
        throw new Error('no depth texture');
      });
      expect(isOccluded(asScene(scene), 10, 80, HIT_POSITION)).toBe(false);
    });

    it('is skipped outside 3D scene mode', () => {
      const { scene } = makeScene({ mode: Cesium.SceneMode.COLUMBUS_VIEW });
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(60, 0, 0));
      expect(isOccluded(asScene(scene), 10, 80, HIT_POSITION)).toBe(false);
      expect(scene.pickPosition).not.toHaveBeenCalled();
    });

    it('samples the hit pixel, not the click, in window coordinates', () => {
      const { scene } = makeScene({ pixelRatio: 2 });
      // Click at window (5, 10) -> drawing buffer (10, 20) -> GL (10, 80);
      // the only hit is 1 px right of it.
      hits.set('11,80', [1, 0]);
      pickWith(scene, new Map([['a', makeNode()]]), 5, 10);
      const windowPos = scene.pickPosition.mock.calls[0]![0] as unknown as Cesium.Cartesian2;
      // Pixel centre (11.5, 100 - 80 - 0.5) / pixelRatio.
      expect(windowPos.x).toBeCloseTo(5.75);
      expect(windowPos.y).toBeCloseTo(9.75);
    });

    it('runs after the pick draws, so it cannot disturb the tightened frustum', () => {
      const { scene, context } = makeScene();
      scene.pickPosition.mockReturnValue(new Cesium.Cartesian3(100, 0, 0));
      hits.set('10,80', [1, 0]);
      pickWith(scene, new Map([['a', makeNode()]]), 10, 20);
      const pickOrder = scene.pickPosition.mock.invocationCallOrder[0]!;
      expect(context.draw.mock.invocationCallOrder.every((o) => o < pickOrder)).toBe(true);
      expect(readPixels.mock.invocationCallOrder[0]!).toBeLessThan(pickOrder);
    });
  });
});
