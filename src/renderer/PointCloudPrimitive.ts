/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun), 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

/**
 * Rendering stage. Not a `Cesium.Primitive` subclass — a standalone class
 * built on Cesium's low-level DrawCommand API (custom vertex/fragment
 * shaders from `./shaders`) that uploads one loaded node's decoded points as
 * a single GPU buffer instead of the per-point JS objects `Cesium.Primitive`
 * would allocate. Exposes the live-tunable style uniforms (`pixelSize`,
 * `colorMode`, `opacity`, ...) that `CopcDataSource`'s setters mutate in
 * place.
 */
import * as Cesium from 'cesium';
import {
  vertexShaderSource,
  fragmentShaderSource,
  pickVertexShaderSource,
  pickFragmentShaderSource,
} from './shaders';
import {
  MAX_CLIP_BOXES,
  MAX_CLIP_PLANES,
  writeLocalClipUniforms,
  type ClipState,
} from './clipping';
import type { EyeDomeLighting } from './EyeDomeLighting';
import type { NodeRenderData } from '../types';
import type { GpuInitBudget } from './GpuInitBudget';

/**
 * Style state shared live by every loaded primitive. Mutated in place by
 * `CopcDataSource`'s setters and read through each primitive's `uniformMap`,
 * so a style change is a uniform update on the next frame — no cache
 * invalidation, no refetch, no re-decode.
 */
export interface PointStyle {
  pixelSize: number;
  /** One of `SIZE_MODE`'s values. */
  sizeMode: number;
  /** Numerator of `attenuationFactor / sqrt(dist_m)`; only read when `sizeMode` is `attenuated`. */
  attenuationFactor: number;
  /** Lower clamp (pixels) for attenuated point size. */
  minPixelSize: number;
  /** Upper clamp (pixels) for attenuated point size. */
  maxPixelSize: number;
  /** One of `COLOR_MODE`'s values. */
  colorMode: number;
  /** Raw LAS intensity units at the two ends of the intensity ramp. */
  intensityRange: Cesium.Cartesian2;
  /** The 256-bit classification allow-list, as the 2 ivec4s `buildClassMask` packs. */
  classMask: Cesium.Cartesian4[];
  /** Alpha multiplier applied to every point's colour, 0..1. */
  opacity: number;
  /**
   * Highest raw RGB of any node decoded so far, or -1 before any node with
   * colour. The worker can only guess 8- vs 16-bit from one node, so a dark
   * node of a 16-bit file comes out 257x too bright until this says the
   * dataset is 16-bit; the shader then scales that node back down.
   */
  maxColorSeen: number;
  /**
   * Meters to shift every point along its node's local "up" (the ECEF
   * direction from Earth's center through the node origin), for correcting a
   * vertical-datum/geoid mismatch between the point cloud and the globe.
   * Applied to the model matrix, not the shader — points move, the geometry
   * doesn't need touching.
   */
  heightOffset: number;
  /** Spatial clip regions in world (ECEF) coordinates — see `./clipping`. */
  clip: ClipState;
}

/** A Cesium `Buffer` (vertex buffer wrapper); `_buffer` is its raw
 *  `WebGLBuffer`, read directly by `readPointAttributes()`'s `getBufferSubData`
 *  calls — Cesium's own wrapper exposes no public readback method. */
interface CesiumBufferLike {
  _buffer: WebGLBuffer;
  destroy(): void;
}

/** The subset of Cesium's `Context` this file reaches into directly for
 *  `readPointAttributes()`'s raw `gl.getBufferSubData` calls. */
interface CesiumContextLike {
  _gl: WebGL2RenderingContext;
}

/** One point's attributes as read back by `readPointAttributes()`. */
export interface PickedPointAttributes {
  /** World-space (ECEF) position, including the live `heightOffset` shift. */
  position: Cesium.Cartesian3;
  /** The same point with `heightOffset` at 0: where the data itself puts it. */
  dataPosition: Cesium.Cartesian3;
  /** Raw LAS classification code (0-255). */
  classification: number;
  /** Raw LAS intensity, or 0 for a file with no such dimension. */
  intensity: number;
}

// Cesium's low-level GPU API (Buffer/VertexArray/ShaderProgram/DrawCommand) has no
// public type declarations, so only the members this file uses are declared here.
interface CesiumInternal {
  Buffer: {
    createVertexBuffer(opts: {
      context: unknown;
      typedArray: ArrayBufferView;
      usage: unknown;
    }): CesiumBufferLike;
  };
  BufferUsage: { STATIC_DRAW: unknown };
  VertexArray: new (opts: { context: unknown; attributes: unknown[] }) => { destroy(): void };
  ShaderProgram: {
    fromCache(opts: {
      context: unknown;
      vertexShaderSource: string;
      fragmentShaderSource: string;
      attributeLocations: Record<string, number>;
    }): { destroy(): void };
  };
  DrawCommand: new (opts: Record<string, unknown>) => unknown;
  RenderState: { fromCache(opts: Record<string, unknown>): unknown };
  Pass: { OPAQUE: unknown; TRANSLUCENT: unknown };
  BlendingState: { ALPHA_BLEND: unknown };
}
const CesiumAny = Cesium as unknown as CesiumInternal;

// The subset of a constructed DrawCommand's own fields (as opposed to its
// constructor options) this file mutates in place after construction.
interface DrawCommandLike {
  modelMatrix: Cesium.Matrix4;
  pass: unknown;
  renderState: unknown;
  /** Off-screen target; only set on the pick command, and re-set on every
   *  pick call since `CopcDataSource`'s shared `PickFramebuffer` is rebuilt
   *  (a new Cesium `Framebuffer` object) whenever the canvas resizes. */
  framebuffer: unknown;
}

/** Position attribute (node-relative offset), shared by the main and pick vertex
 *  arrays: Float32, or uint16 per axis that the shaders' u_qScale/u_qOffset map back. */
function positionAttribute(vertexBuffer: unknown, quantized: boolean) {
  return {
    index: 0,
    vertexBuffer,
    componentsPerAttribute: 3,
    componentDatatype: quantized
      ? Cesium.ComponentDatatype.UNSIGNED_SHORT
      : Cesium.ComponentDatatype.FLOAT,
    normalize: false,
    offsetInBytes: 0,
    strideInBytes: quantized ? 6 : 12,
  };
}

/** Classification attribute; its slot differs between the main (3) and pick (1) vertex arrays. */
function classificationAttribute(index: number, vertexBuffer: unknown) {
  return {
    index,
    vertexBuffer,
    componentsPerAttribute: 1,
    componentDatatype: Cesium.ComponentDatatype.UNSIGNED_BYTE,
    normalize: true,
    offsetInBytes: 0,
    strideInBytes: 1,
  };
}

// Cesium.Primitive allocates a JS object per point; this DrawCommand-based
// wrapper instead uploads the node's TypedArrays as a single GPU buffer.
//
// GPU resources (VertexArray, ShaderProgram) are created lazily on the first
// update() call, since frameState.context is only available there.
export class PointCloudPrimitive {
  private _positions: Float32Array | Uint16Array | null;
  /** Whether `_positions` is uint16; the shaders map it back with these. */
  private readonly _quantized: boolean;
  private readonly _qScale = new Cesium.Cartesian3(1, 1, 1);
  private readonly _qOffset = new Cesium.Cartesian3(0, 0, 0);
  private _origin: [number, number, number];
  private _up: Cesium.Cartesian3;
  private _appliedHeightOffset: number;
  private _appliedOpaque: boolean;
  /** `-1` forces the first build; then the `clip.version` last applied. */
  private _appliedClipVersion: number;
  // Node-local clip uniforms, rebuilt whenever the clip regions or this
  // node's origin (heightOffset) change. Fixed-length: the shader declares
  // MAX_* slots and reads only the first `count`.
  private readonly _clipPlanes = Array.from(
    { length: MAX_CLIP_PLANES },
    () => new Cesium.Cartesian4(),
  );
  private readonly _clipBoxes = Array.from({ length: MAX_CLIP_BOXES }, () => new Cesium.Matrix4());
  private _clipUniforms = { mode: 0, planeCount: 0, boxCount: 0 };
  private _colors: Uint8Array | null;
  private _intensities: Uint16Array | null;
  private _classifications: Uint8Array | null;
  private _elevations: Uint16Array | null;
  private _pointCount: number;
  /** `NodeRenderData.maxColor`: kept after upload for `_rgbScale()`. */
  private readonly _maxColor: number;
  /** The node's sphere as drawn, shifted in place along `_up` with
   *  `heightOffset` like the points; `_baseCenter` is where the data puts it. */
  private readonly _boundingSphere: Cesium.BoundingSphere;
  private readonly _baseCenter: Cesium.Cartesian3;
  private _style: PointStyle;
  private _edl: EyeDomeLighting | null;
  public show: boolean;
  private _destroyed: boolean;
  private _cmd: DrawCommandLike | null;
  private _va: { destroy(): void } | null;
  private _sp: { destroy(): void } | null;
  /** Fired once, after the first successful `_initGpu()`, then dropped. */
  private _onGpuInit: ((startedAt: number, endedAt: number) => void) | null;
  private readonly _preUploadHidden: boolean;
  private readonly _gpuBudget: GpuInitBudget | null;
  /** Told when `_initGpu()` throws, so the node can be loaded again later;
   *  without it the failure is only logged and the node stays undrawn. */
  private readonly _onGpuInitFailed: ((err: unknown) => void) | null;
  // Raw buffer handles retained past `_initGpu()` (unlike the CPU TypedArrays,
  // which are freed) so `readPointAttributes()` can read a single point's
  // worth of bytes back from the GPU on demand, without keeping a full CPU
  // copy of every loaded node around for the sake of picking.
  private _positionBuffer: CesiumBufferLike | null;
  private _intensityBuffer: CesiumBufferLike | null;
  private _classificationBuffer: CesiumBufferLike | null;
  // Built lazily on first pick, from a WebGL2-only shader (reads
  // `gl_VertexID`) — see CopcDataSource.pickPoint().
  private _pickVa: { destroy(): void } | null;
  private _pickSp: { destroy(): void } | null;
  private _pickCmd: DrawCommandLike | null;
  /** Set by `preparePickCommand()` just before the caller draws it; read by
   *  the pick command's own `u_nodeSlot` uniform. */
  private _pickNodeSlot: number;

  constructor(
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
  ) {
    this._positions = renderData.positions;
    this._quantized = renderData.quantization !== undefined;
    if (renderData.quantization) {
      Cesium.Cartesian3.fromArray(renderData.quantization.scale, 0, this._qScale);
      Cesium.Cartesian3.fromArray(renderData.quantization.offset, 0, this._qOffset);
    }
    this._origin = renderData.origin;
    this._up = Cesium.Cartesian3.normalize(
      new Cesium.Cartesian3(renderData.origin[0], renderData.origin[1], renderData.origin[2]),
      new Cesium.Cartesian3(),
    );
    this._appliedHeightOffset = 0;
    this._appliedOpaque = true;
    this._appliedClipVersion = -1;
    this._colors = renderData.colors;
    this._intensities = renderData.intensities;
    this._classifications = renderData.classifications;
    this._elevations = renderData.elevations;
    this._pointCount = renderData.pointCount;
    this._maxColor = renderData.maxColor;
    this._boundingSphere = Cesium.BoundingSphere.clone(boundingSphere);
    this._baseCenter = Cesium.Cartesian3.clone(boundingSphere.center);
    this._style = style;
    this._edl = gpu?.edl ?? null;
    this.show = true;
    this._destroyed = false;
    this._cmd = null;
    this._va = null;
    this._sp = null;
    this._onGpuInit = onGpuInit ?? null;
    this._preUploadHidden = gpu?.preUploadHidden ?? false;
    this._gpuBudget = gpu?.budget ?? null;
    this._onGpuInitFailed = gpu?.onGpuInitFailed ?? null;
    this._positionBuffer = null;
    this._intensityBuffer = null;
    this._classificationBuffer = null;
    this._pickVa = null;
    this._pickSp = null;
    this._pickCmd = null;
    this._pickNodeSlot = 0;
  }

  // Called by PrimitiveCollection every frame.
  update(frameState: { context: unknown; commandList: unknown[]; frameNumber?: number }): void {
    if (this._destroyed || (!this.show && !(this._preUploadHidden && !this._cmd))) return;
    if (!this._cmd) {
      // Over the per-frame budget: stay un-uploaded and retry next frame.
      if (this._gpuBudget && !this._gpuBudget.tryAcquire(frameState.frameNumber ?? 0, !this.show))
        return;
      // A GPU init failure (context loss, out of VRAM, ...) must not throw here:
      // that would abort Cesium's whole frame loop. Skip just this node instead.
      try {
        const startedAt = performance.now();
        this._initGpu(frameState.context);
        // Only on success: a node excluded below never reached the GPU, and
        // counting its failed attempt as an upload would skew the percentiles
        // with a number that measures an error path.
        this._onGpuInit?.(startedAt, performance.now());
        this._onGpuInit = null;
      } catch (err) {
        this._destroyed = true;
        if (this._onGpuInitFailed) this._onGpuInitFailed(err);
        else
          console.error(
            '[PointCloudPrimitive] GPU initialization failed; excluding this node from rendering:',
            err,
          );
        return;
      }
    } else {
      // Cheap enough to compare every frame; the underlying rebuilds only
      // happen on the frames where the relevant style field actually changed.
      this._syncOriginAndClip();
      const opaque = this._style.opacity >= 1;
      if (opaque !== this._appliedOpaque) {
        this._cmd.pass = opaque ? CesiumAny.Pass.OPAQUE : CesiumAny.Pass.TRANSLUCENT;
        this._cmd.renderState = PointCloudPrimitive._renderState(opaque);
        this._appliedOpaque = opaque;
      }
    }
    // A hidden pre-upload stops here: the buffers are ready, nothing is drawn.
    if (!this.show) return;
    frameState.commandList.push(
      this._edl && this._appliedOpaque ? this._edl.apply(frameState, this._cmd!) : this._cmd,
    );
  }

  /**
   * Multiplier on the baked RGB in `'rgb'` mode, or 0 for the classification
   * palette. A node with every channel <= 255 was baked as 8-bit; in a file
   * that turns out 16-bit its true value is the baked one / 257. A file whose
   * colour is zero everywhere so far has none worth showing.
   */
  private _rgbScale(): number {
    if (this._maxColor < 0) return 1; // no RGB: already baked from the palette
    const seen = this._style.maxColorSeen;
    if (seen === 0) return 0;
    return this._maxColor <= 255 && seen > 255 ? 1 / 257 : 1;
  }

  // RenderState.fromCache memoizes by contents, so this is cheap to call on
  // every opacity threshold crossing rather than caching the result here too.
  private static _renderState(opaque: boolean): unknown {
    return opaque
      ? CesiumAny.RenderState.fromCache({ depthTest: { enabled: true }, depthMask: true })
      : CesiumAny.RenderState.fromCache({
          depthTest: { enabled: true },
          depthMask: false,
          blending: CesiumAny.BlendingState.ALPHA_BLEND,
        });
  }

  /** Applies a changed `heightOffset` to the main command's origin, then
   *  rebuilds the node-local clip uniforms if either it or the clip changed. */
  private _syncOriginAndClip(): void {
    if (this._style.heightOffset !== this._appliedHeightOffset) {
      this._cmd!.modelMatrix = this._modelMatrix(this._style.heightOffset);
      this._shiftBounds(this._style.heightOffset);
      this._appliedHeightOffset = this._style.heightOffset;
      this._appliedClipVersion = -1; // the node origin moved under the clip
    }
    if (this._style.clip.version !== this._appliedClipVersion) this._updateClipUniforms();
  }

  /** Re-expresses the world-space clip regions relative to this node's current origin. */
  private _updateClipUniforms(): void {
    const origin = Cesium.Matrix4.getTranslation(this._cmd!.modelMatrix, new Cesium.Cartesian3());
    this._clipUniforms = writeLocalClipUniforms(
      this._style.clip,
      origin,
      this._clipPlanes,
      this._clipBoxes,
    );
    this._appliedClipVersion = this._style.clip.version;
  }

  /** Uniforms the main and pick shaders both read. */
  private _sharedUniforms(style: PointStyle) {
    return {
      u_pixelSize: () => style.pixelSize,
      u_sizeMode: () => style.sizeMode,
      u_attenuationFactor: () => style.attenuationFactor,
      u_minPixelSize: () => style.minPixelSize,
      u_maxPixelSize: () => style.maxPixelSize,
      u_classMask: () => style.classMask,
      u_clipMode: () => this._clipUniforms.mode,
      u_clipPlaneCount: () => this._clipUniforms.planeCount,
      u_clipPlanes: () => this._clipPlanes,
      u_clipBoxCount: () => this._clipUniforms.boxCount,
      u_clipBoxes: () => this._clipBoxes,
      u_qScale: () => this._qScale,
      u_qOffset: () => this._qOffset,
    };
  }

  /** Moves the bounding sphere the commands share by the same shift as the
   *  model matrix, so Cesium culls and assigns frustums where the points are
   *  drawn (#229). */
  private _shiftBounds(heightOffset: number): void {
    const shift = Cesium.Cartesian3.multiplyByScalar(
      this._up,
      heightOffset,
      new Cesium.Cartesian3(),
    );
    Cesium.Cartesian3.add(this._baseCenter, shift, this._boundingSphere.center);
  }

  /** Node origin shifted `heightOffset` meters along the node's local "up". */
  private _modelMatrix(heightOffset: number): Cesium.Matrix4 {
    const origin = new Cesium.Cartesian3(this._origin[0], this._origin[1], this._origin[2]);
    const shift = Cesium.Cartesian3.multiplyByScalar(
      this._up,
      heightOffset,
      new Cesium.Cartesian3(),
    );
    return Cesium.Matrix4.fromTranslation(Cesium.Cartesian3.add(origin, shift, origin));
  }

  private _initGpu(context: unknown): void {
    const mkVBuf = (arr: ArrayBufferView) =>
      CesiumAny.Buffer.createVertexBuffer({
        context,
        typedArray: arr,
        usage: CesiumAny.BufferUsage.STATIC_DRAW,
      });

    let va: { destroy(): void } | null = null;
    let sp: { destroy(): void } | null = null;
    // Until `va` owns them, a throw would leak the buffers made so far.
    const buffers: { destroy(): void }[] = [];
    try {
      // Retained on `this` (not just local vars) for position/intensity/
      // classification — readPointAttributes() reads them back directly by
      // pointIndex on a pick hit, instead of keeping a full CPU copy of every
      // loaded node around just in case it's picked.
      const positionBuffer = mkVBuf(this._positions!);
      buffers.push(positionBuffer);
      const colorBuffer = mkVBuf(this._colors!);
      buffers.push(colorBuffer);
      const intensityBuffer = mkVBuf(this._intensities!);
      buffers.push(intensityBuffer);
      const classificationBuffer = mkVBuf(this._classifications!);
      buffers.push(classificationBuffer);
      const elevationBuffer = mkVBuf(this._elevations!);
      buffers.push(elevationBuffer);

      va = new CesiumAny.VertexArray({
        context,
        attributes: [
          positionAttribute(positionBuffer, this._quantized),
          {
            index: 1, // color
            vertexBuffer: colorBuffer,
            componentsPerAttribute: 4,
            componentDatatype: Cesium.ComponentDatatype.UNSIGNED_BYTE,
            normalize: true,
            offsetInBytes: 0,
            strideInBytes: 4,
          },
          {
            index: 2, // intensity
            vertexBuffer: intensityBuffer,
            componentsPerAttribute: 1,
            componentDatatype: Cesium.ComponentDatatype.UNSIGNED_SHORT,
            normalize: true,
            offsetInBytes: 0,
            strideInBytes: 2,
          },
          classificationAttribute(3, classificationBuffer),
          {
            index: 4, // elevation
            vertexBuffer: elevationBuffer,
            componentsPerAttribute: 1,
            componentDatatype: Cesium.ComponentDatatype.UNSIGNED_SHORT,
            normalize: true,
            offsetInBytes: 0,
            strideInBytes: 2,
          },
        ],
      });
      this._positionBuffer = positionBuffer;
      this._intensityBuffer = intensityBuffer;
      this._classificationBuffer = classificationBuffer;

      const style = this._style;

      sp = CesiumAny.ShaderProgram.fromCache({
        context,
        vertexShaderSource,
        fragmentShaderSource,
        attributeLocations: {
          position: 0,
          color: 1,
          intensity: 2,
          classification: 3,
          elevation: 4,
        },
      });

      this._va = va;
      this._sp = sp;
      const opaque = style.opacity >= 1;
      this._cmd = new CesiumAny.DrawCommand({
        vertexArray: va,
        primitiveType: Cesium.PrimitiveType.POINTS,
        shaderProgram: sp,
        renderState: PointCloudPrimitive._renderState(opaque),
        boundingVolume: this._boundingSphere,
        count: this._pointCount,
        pass: opaque ? CesiumAny.Pass.OPAQUE : CesiumAny.Pass.TRANSLUCENT,
        // Carries the node origin (shifted by the live heightOffset) the
        // worker subtracted off; the vertex shader reconstructs absolute
        // ECEF from this plus the node-relative offsets.
        modelMatrix: this._modelMatrix(this._style.heightOffset),
        uniformMap: {
          ...this._sharedUniforms(style),
          u_colorMode: () => style.colorMode,
          u_intensityRange: () => style.intensityRange,
          u_rgbScale: () => this._rgbScale(),
          u_opacity: () => style.opacity,
        },
      }) as DrawCommandLike;
      this._shiftBounds(this._style.heightOffset);
      this._appliedHeightOffset = this._style.heightOffset;
      this._appliedOpaque = opaque;
      this._updateClipUniforms();
    } catch (err) {
      for (const owner of va ? [va] : buffers) {
        try {
          owner.destroy();
        } catch {
          /* ignore */
        }
      }
      try {
        if (sp) sp.destroy();
      } catch {
        /* ignore */
      }
      this._destroyed = true;
      throw err;
    }

    // CPU-side arrays are no longer needed once uploaded to the GPU. Every
    // style change is a uniform update, so nothing here has to be re-read.
    this._positions = null;
    this._colors = null;
    this._intensities = null;
    this._classifications = null;
    this._elevations = null;
  }

  /**
   * Builds (once) and returns this node's pick-pass `DrawCommand`, or `null`
   * if the node isn't currently showing — a hidden/off-screen node has
   * nothing on screen to click, so it must not be pickable (matches the main
   * pass's rendered visibility). `nodeSlot` must be `>= 1`; the caller assigns
   * one per currently-visible primitive for a single `pickPoint()` call (see
   * `decodePickColor()` in `./shaders` for why `0` is reserved).
   *
   * WebGL2-only: the pick vertex shader reads `gl_VertexID`. Callers must
   * check `Cesium.FeatureDetection.supportsWebgl2(scene)` before ever reaching
   * this (`CopcDataSource.pickPoint()` does).
   */
  preparePickCommand(
    context: unknown,
    nodeSlot: number,
    framebuffer: unknown,
  ): DrawCommandLike | null {
    if (
      !this.show ||
      this._destroyed ||
      !this._cmd ||
      !this._positionBuffer ||
      !this._classificationBuffer
    ) {
      return null;
    }
    this._pickNodeSlot = nodeSlot;
    // The pick pass shares the main pass's clip uniforms, so bring them up to
    // date in case the clip or heightOffset changed since the last render.
    this._syncOriginAndClip();
    if (this._pickCmd) {
      this._pickCmd.framebuffer = framebuffer;
      // heightOffset may have changed since this command was built; update()
      // keeps _cmd's modelMatrix in sync the same way for the main pass.
      this._pickCmd.modelMatrix = this._modelMatrix(this._style.heightOffset);
      return this._pickCmd;
    }

    const pickVa = new CesiumAny.VertexArray({
      context,
      attributes: [
        // Same buffers as the main VA's; classification for the same allow-list cull.
        positionAttribute(this._positionBuffer, this._quantized),
        classificationAttribute(1, this._classificationBuffer),
      ],
    });
    const pickSp = CesiumAny.ShaderProgram.fromCache({
      context,
      vertexShaderSource: pickVertexShaderSource,
      fragmentShaderSource: pickFragmentShaderSource,
      attributeLocations: { position: 0, classification: 1 },
    });

    const style = this._style;
    this._pickVa = pickVa;
    this._pickSp = pickSp;
    this._pickCmd = new CesiumAny.DrawCommand({
      vertexArray: pickVa,
      primitiveType: Cesium.PrimitiveType.POINTS,
      shaderProgram: pickSp,
      // Always opaque depth test/write, independent of the style's live
      // opacity: blending two points' encoded IDs together would decode to
      // neither, and a decisive nearest-wins hit is exactly what picking wants.
      renderState: CesiumAny.RenderState.fromCache({
        depthTest: { enabled: true },
        depthMask: true,
      }),
      boundingVolume: this._boundingSphere,
      count: this._pointCount,
      modelMatrix: this._modelMatrix(this._style.heightOffset),
      framebuffer,
      uniformMap: {
        ...this._sharedUniforms(style),
        u_nodeSlot: () => this._pickNodeSlot,
      },
    }) as DrawCommandLike;
    return this._pickCmd;
  }

  /**
   * Reads one point's position/classification/intensity directly off the
   * GPU buffers via `gl.getBufferSubData` (WebGL2-only) — a targeted few-byte
   * read, not a full-buffer download, since the CPU-side copies were freed
   * once uploaded (see `_initGpu()`). `pointIndex` is `gl_VertexID` as decoded
   * from a pick hit; out-of-range values throw.
   */
  readPointAttributes(pointIndex: number, context: unknown): PickedPointAttributes {
    if (pointIndex < 0 || pointIndex >= this._pointCount) {
      throw new RangeError(
        `pointIndex ${pointIndex} is out of range for a node with ${this._pointCount} points`,
      );
    }
    if (!this._positionBuffer || !this._intensityBuffer || !this._classificationBuffer) {
      throw new Error('readPointAttributes() called before this node reached the GPU');
    }
    const gl = (context as CesiumContextLike)._gl;
    // Restored below: Cesium caches its own GL bindings, and a binding changed
    // behind its back could otherwise leak into its next draw.
    const previousBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;

    const positionBytes = this._quantized ? new Uint16Array(3) : new Float32Array(3);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._positionBuffer._buffer);
    gl.getBufferSubData(gl.ARRAY_BUFFER, pointIndex * (this._quantized ? 6 : 12), positionBytes);

    const intensityBytes = new Uint16Array(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._intensityBuffer._buffer);
    gl.getBufferSubData(gl.ARRAY_BUFFER, pointIndex * 2, intensityBytes);

    const classificationBytes = new Uint8Array(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._classificationBuffer._buffer);
    gl.getBufferSubData(gl.ARRAY_BUFFER, pointIndex, classificationBytes);
    gl.bindBuffer(gl.ARRAY_BUFFER, previousBuffer);

    const offset = new Cesium.Cartesian3(
      positionBytes[0]! * this._qScale.x + this._qOffset.x,
      positionBytes[1]! * this._qScale.y + this._qOffset.y,
      positionBytes[2]! * this._qScale.z + this._qOffset.z,
    );
    const position = Cesium.Matrix4.multiplyByPoint(
      this._modelMatrix(this._style.heightOffset),
      offset,
      new Cesium.Cartesian3(),
    );
    // The shift is applied per node along that node's own "up", so only this
    // primitive can undo it exactly; a caller holding just `position` could
    // only guess the direction.
    const dataPosition = Cesium.Matrix4.multiplyByPoint(
      this._modelMatrix(0),
      offset,
      new Cesium.Cartesian3(),
    );

    return {
      position,
      dataPosition,
      classification: classificationBytes[0]!,
      intensity: intensityBytes[0]!,
    };
  }

  /** The shared style object this primitive's uniforms read through. */
  get style(): PointStyle {
    return this._style;
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): void {
    if (!this._destroyed) {
      if (this._va) this._va.destroy();
      if (this._sp) this._sp.destroy();
      // _pickVa shares its position/classification buffers with _va, already
      // destroyed above; VertexArray.destroy() skips an already-destroyed
      // buffer, so this is safe to call unconditionally after it.
      if (this._pickVa) this._pickVa.destroy();
      if (this._pickSp) this._pickSp.destroy();
      this._destroyed = true;
    }
    return Cesium.destroyObject(this);
  }
}
