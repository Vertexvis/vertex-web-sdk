import type { FrameCameraBase } from '@vertexvis/viewer';

import { mat4Diagonal, mat4Multiply, type Vec3, v3 } from './math';

/**
 * Everything the warp needs from one camera, taken from the SDK's own
 * `FrameCameraBase`: its matrices, and the near and far planes it derives from
 * the frame's bounding box. Nothing here is recomputed from scratch, so the
 * warp is only as right as those SDK values are.
 */
export interface CameraModel {
  readonly source: FrameCameraBase;
  readonly ortho: boolean;
  readonly position: Vec3;
  readonly lookAt: Vec3;
  readonly up: Vec3;
  readonly near: number;
  readonly far: number;
  /** Linear view depth for a normalized depth `d` is `z0 + d * zRange`. */
  readonly z0: number;
  readonly zRange: number;
  /** World from `vec4(ndc.xy * s, z, 1)`; `s` is `z`, or 1 when orthographic. */
  readonly zspaceToWorld: number[];
  /** Clip from world (the SDK's `projectionViewMatrix`). */
  readonly projView: number[];
  /** Normalized linear depth is `a * clip.w + b * clip.z + c`. */
  readonly linearDepth: [number, number, number];
  /** World size of one frame pixel, per unit depth (or absolute when ortho). */
  readonly pixelWorldSize: (frameHeight: number) => number;
}

export function cameraModel(camera: FrameCameraBase): CameraModel {
  const { near, far, aspectRatio } = camera;
  const world = [...camera.worldMatrix];
  const projView = [...camera.projectionViewMatrix];

  if (camera.isOrthographic()) {
    // The SDK reads orthographic depth as a distance from the camera plane of
    // `d * (far - near)`, with near = -radius and far = +radius.
    const scale = mat4Diagonal(camera.right, camera.top, -1, 1);
    return {
      source: camera,
      ortho: true,
      position: camera.position,
      lookAt: camera.lookAt,
      up: camera.up,
      near,
      far,
      z0: 0,
      zRange: far - near,
      zspaceToWorld: mat4Multiply(world, scale),
      projView,
      linearDepth: [0, 0.5, 0],
      pixelWorldSize: (frameHeight) => camera.fovHeight / frameHeight,
    };
  }

  const fovY = camera.isPerspective() ? camera.fovY : 45;
  const tanY = Math.tan((fovY * Math.PI) / 360);
  const scale = mat4Diagonal(tanY * aspectRatio, tanY, -1, 1);
  return {
    source: camera,
    ortho: false,
    position: camera.position,
    lookAt: camera.lookAt,
    up: camera.up,
    near,
    far,
    z0: near,
    zRange: far - near,
    zspaceToWorld: mat4Multiply(world, scale),
    projView,
    linearDepth: [1 / (far - near), 0, -near / (far - near)],
    pixelWorldSize: (frameHeight) => (2 * tanY) / frameHeight,
  };
}

/**
 * True when two cameras are the same view to within what a round trip through
 * the server's 32-bit floats can change.
 */
export function sameView(a: CameraModel, b: CameraModel): boolean {
  if (a.ortho !== b.ortho) return false;
  const scale = Math.max(v3.dist(a.position, a.lookAt), 1e-9);
  const tolerance = scale * 2e-5;
  return (
    v3.dist(a.position, b.position) < tolerance &&
    v3.dist(a.lookAt, b.lookAt) < tolerance &&
    v3.dist(screenUp(a), screenUp(b)) < 2e-5 &&
    Math.abs(a.source.aspectRatio - b.source.aspectRatio) < 1e-6
  );
}

function screenUp(camera: CameraModel): Vec3 {
  const dir = v3.normalize(v3.sub(camera.lookAt, camera.position));
  const up = v3.normalize(camera.up);
  return v3.normalize(v3.sub(up, v3.scale(dir, v3.dot(dir, up))));
}

/** Angle in degrees between the view directions of two cameras. */
export function viewAngleBetween(a: CameraModel, b: CameraModel): number {
  const da = v3.normalize(v3.sub(a.lookAt, a.position));
  const db = v3.normalize(v3.sub(b.lookAt, b.position));
  const cos = Math.min(1, Math.max(-1, v3.dot(da, db)));
  return (Math.acos(cos) * 180) / Math.PI;
}
