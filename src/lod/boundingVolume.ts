/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun), 김선교 (seongyooo)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import * as Cesium from 'cesium';
import { parseKey } from '../copc/key';
import { DEFAULT_FOVY } from './screenSpaceError';

/** A camera pose in world coordinates; what the culling volumes need besides the frustum. */
export interface CameraPose {
  positionWC: Cesium.Cartesian3;
  directionWC: Cesium.Cartesian3;
  upWC: Cesium.Cartesian3;
}

/** The part of `Cesium.Camera` the LoD pass reads: a pose and the frustum. */
export interface CameraView extends CameraPose {
  frustum: Cesium.Camera['frustum'];
}

export type ProjectToCartesian = (x: number, y: number, z: number) => Cesium.Cartesian3;

/**
 * The sphere around node `key`'s cube. `xyFactor` and `zFactor` convert the
 * cube's horizontal and vertical half-size from data units to metres; they
 * are independent (US-ft horizontal over metre vertical is common), so the
 * cube is a box in metres and the radius is its half-diagonal,
 * `h * sqrt(2 * xyFactor^2 + zFactor^2)`. `zFactor` defaults to `xyFactor`,
 * which gives the cube's `h * xyFactor * sqrt(3)`.
 */
export function getNodeBoundingSphere(
  key: string,
  rootCenter: { x: number; y: number; z: number },
  rootHalfSize: number,
  project: ProjectToCartesian,
  xyFactor = 1,
  zFactor = xyFactor,
): Cesium.BoundingSphere {
  const [level, xi, yi, zi] = parseKey(key);
  const nodeHalfSize = rootHalfSize / Math.pow(2, level);

  const cx = rootCenter.x - rootHalfSize + (2 * xi + 1) * nodeHalfSize;
  const cy = rootCenter.y - rootHalfSize + (2 * yi + 1) * nodeHalfSize;
  const cz = rootCenter.z - rootHalfSize + (2 * zi + 1) * nodeHalfSize;

  const center = project(cx, cy, cz);
  const radius =
    xyFactor === zFactor
      ? nodeHalfSize * xyFactor * Math.sqrt(3)
      : nodeHalfSize * Math.sqrt(2 * xyFactor * xyFactor + zFactor * zFactor);

  return new Cesium.BoundingSphere(center, radius);
}

/**
 * `sphere` as drawn with `heightOffset`: moved that many meters along
 * geocentric up, which is how every node primitive applies it (along its own
 * origin's up). Those directions differ from the sphere center's by at most
 * about `radius / |center|` radians, so the radius grows by `|heightOffset|`
 * times that to keep every shifted point inside.
 */
export function shiftSphereUp(
  sphere: Cesium.BoundingSphere,
  heightOffset: number,
): Cesium.BoundingSphere {
  const distance = Cesium.Cartesian3.magnitude(sphere.center);
  const up = Cesium.Cartesian3.normalize(sphere.center, new Cesium.Cartesian3());
  const center = Cesium.Cartesian3.multiplyByScalar(up, distance + heightOffset, up);
  const slack = distance > sphere.radius ? sphere.radius / (distance - sphere.radius) : 1;
  return new Cesium.BoundingSphere(center, sphere.radius + Math.abs(heightOffset) * slack);
}

export function getCullingVolume(camera: CameraView): Cesium.CullingVolume {
  // The `WC` variants, not `position`/`direction`/`up`: those are relative to
  // `camera.transform`, which is the identity only until something calls
  // `camera.lookAt()` — a routine way to orbit a target. Under a lookAt the
  // unqualified vectors are local to the target's frame, so a volume built
  // from them sits near the Earth's centre and culls every node, blanking the
  // point cloud until the transform is released.
  return camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
}

export function isInFrustum(sphere: Cesium.BoundingSphere, cullingVolume: Cesium.CullingVolume): boolean {
  return cullingVolume.computeVisibility(sphere) !== Cesium.Intersect.OUTSIDE;
}

/**
 * Builds the culling volume for a frustum widened by `factor`, for
 * prefetching nodes just outside the actual display frustum (#212).
 *
 * `factor` scales the frustum's near-plane projected width and height, not
 * its raw field-of-view angle: a `PerspectiveFrustum`'s `fov` is remapped
 * through `2*atan(factor*tan(fov/2))`, which grows both dimensions by
 * exactly `factor` regardless of aspect ratio (a plain multiply on the angle
 * itself would widen a narrow FOV less than a wide one, for the same
 * on-screen margin). The two off-center frustum types already store their
 * near-plane extents directly (`left`/`right`/`top`/`bottom`, or `width`), so
 * those are scaled as-is.
 */
export function getExpandedCullingVolume(
  camera: CameraView,
  factor: number,
  pose: CameraPose = camera,
): Cesium.CullingVolume {
  const frustum = camera.frustum;
  let expanded:
    Cesium.PerspectiveFrustum | Cesium.PerspectiveOffCenterFrustum | Cesium.OrthographicFrustum;

  if (frustum instanceof Cesium.PerspectiveFrustum) {
    expanded = frustum.clone();
    const fov = frustum.fov ?? DEFAULT_FOVY;
    expanded.fov = 2 * Math.atan(factor * Math.tan(fov / 2));
  } else if (frustum instanceof Cesium.PerspectiveOffCenterFrustum) {
    expanded = frustum.clone();
    expanded.left = (frustum.left ?? 0) * factor;
    expanded.right = (frustum.right ?? 0) * factor;
    expanded.top = (frustum.top ?? 0) * factor;
    expanded.bottom = (frustum.bottom ?? 0) * factor;
  } else {
    expanded = frustum.clone();
    expanded.width = (frustum.width ?? 0) * factor;
  }

  // See getCullingVolume() above for why these are the `WC` variants.
  // `pose` places the cloned frustum elsewhere (a predicted camera); the clone
  // also keeps computeCullingVolume's internal scratch object off the real one.
  return expanded.computeCullingVolume(pose.positionWC, pose.directionWC, pose.upWC);
}
