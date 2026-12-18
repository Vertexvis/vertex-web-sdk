import type { Capture, CaptureProjection, CaptureRequest } from './captures';
import {
  type Box3,
  percentile,
  perpendicular,
  sphereOf,
  v3,
  type Vec3,
} from './math';
import type { Score } from './surfels';
import { orthogonalUp, type UserCamera } from './userCamera';

/** What the cloud lacks for one view, from a scoring render. */
export interface Analysis {
  width: number;
  height: number;
  covered: number;
  holes: number;
  coarse: number;
  /** Holes dropped because captures saw clear through them. */
  empty: number;
  /** (holes + coarse) / (covered + holes). */
  needFraction: number;
  /** Per pixel: 0 fine or empty, 1 hole, 2 coarse. */
  need: Uint8Array;
  /** Per pixel view depth, with holes given a neighbour's depth. */
  depth: Float32Array;
  /** Per pixel score normal code, with holes given a neighbour's; 0 none. */
  normal: Uint32Array;
}

export interface PlannerOptions {
  /** Detail deficit above which a surfel counts as too coarse. */
  coarseDeficit: number;
  /** Need below this share of the view counts as converged. */
  needThreshold: number;
  /** Fewest need pixels (at scoring size) worth a capture. */
  minNeedPixels: number;
  /**
   * Focus captures in a row that may fail to lower the view's need by a
   * tenth before the planner stops; moving the view starts it again.
   */
  stallCaptures: number;
  overviewStride: number;
  /**
   * Once a window's straight-on captures are tried, aim one more at its
   * surface's normal, turned at most this many degrees from the user's line
   * of sight. 0 turns tilted captures off.
   */
  maxTiltDeg: number;
}

export const defaultPlannerOptions: PlannerOptions = {
  coarseDeficit: 1.6,
  needThreshold: 0.01,
  minNeedPixels: 12,
  stallCaptures: 3,
  overviewStride: 2,
  maxTiltDeg: 45,
};

/** A window whose surface faces the user's line of sight this well is not tilted. */
const TILT_BELOW_FACING = Math.cos((50 * Math.PI) / 180);
/** Normals spread wider than this (mean length) give no direction to tilt to. */
const MIN_NORMAL_AGREEMENT = 0.5;

const HOLE_REACH = 6;
/** Captures whose depth images are kept to tell gaps from holes. */
const MAX_SEEN = 16;
/** Retries of one view after eviction made room for dropped surfels. */
const MAX_REFILLS = 3;
/** Steps along a view ray through the scene's AABB when testing for a gap. */
const GAP_STEPS = 192;

/** Ray-AABB intersection interval `[tNear, tFar]` clamped to `t >= 0`, or `undefined` on miss. */
export function rayBoxInterval(
  origin: Vec3,
  dir: Vec3,
  box: Box3,
): [number, number] | undefined {
  let tMin = 0;
  let tMax = Infinity;
  const axes: ['x', 'y', 'z'] = ['x', 'y', 'z'];
  for (const a of axes) {
    const o = origin[a];
    const d = dir[a];
    if (Math.abs(d) < 1e-12) {
      if (o < box.min[a] || o > box.max[a]) return undefined;
    } else {
      let t1 = (box.min[a] - o) / d;
      let t2 = (box.max[a] - o) / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return undefined;
    }
  }
  return tMax > 0 ? [tMin, tMax] : undefined;
}

/** The part of a capture that says where it saw empty space. */
type Seen = Pick<
  Capture,
  | 'request'
  | 'projection'
  | 'depth'
  | 'width'
  | 'height'
  | 'frameWidth'
  | 'frameHeight'
  | 'rect'
  | 'origin'
  | 'right'
  | 'up'
  | 'dir'
  | 'halfW'
  | 'halfH'
  | 'near'
  | 'range'
> & {
  /** World size of one depth pixel (per unit eye-Z when perspective). */
  pixelWorldFactor: number;
};

/** Whether the user's eye should use perspective captures (inside/near bounds or deep frustum). */
export function shouldUsePerspectiveCapture(
  eye: Vec3,
  bounds: Box3,
  depthSpreadRatio = 1,
): boolean {
  const sphere = sphereOf(bounds);
  if (v3.dist(eye, sphere.center) < sphere.radius * 1.05) return true;
  const size = v3.sub(bounds.max, bounds.min);
  const pad = Math.max(size.x, size.y, size.z) * 0.05;
  if (
    eye.x >= bounds.min.x - pad &&
    eye.x <= bounds.max.x + pad &&
    eye.y >= bounds.min.y - pad &&
    eye.y <= bounds.max.y + pad &&
    eye.z >= bounds.min.z - pad &&
    eye.z <= bounds.max.z + pad
  ) {
    return true;
  }
  return depthSpreadRatio > 2.2;
}

function seenPixelWorld(
  capture: Seen,
  x: number,
  y: number,
  z: number,
): number {
  if (capture.projection !== 'perspective') return capture.pixelWorldFactor;
  const depth =
    (x - capture.origin.x) * capture.dir.x +
    (y - capture.origin.y) * capture.dir.y +
    (z - capture.origin.z) * capture.dir.z;
  return capture.pixelWorldFactor * Math.max(depth, capture.near, 1e-6);
}

/** Whether `capture` saw empty space at the world point (x, y, z). */
function sawEmpty(capture: Seen, x: number, y: number, z: number): boolean {
  const rx = x - capture.origin.x;
  const ry = y - capture.origin.y;
  const rz = z - capture.origin.z;
  const { right, up, dir } = capture;
  const depth = rx * dir.x + ry * dir.y + rz * dir.z;
  const isPersp = capture.projection === 'perspective';
  if (isPersp && depth <= capture.near) return false;
  const scale = isPersp ? depth : 1;
  const fx =
    (((rx * right.x + ry * right.y + rz * right.z) / (capture.halfW * scale) +
      1) /
      2) *
    capture.frameWidth;
  const fy =
    ((1 - (rx * up.x + ry * up.y + rz * up.z) / (capture.halfH * scale)) / 2) *
    capture.frameHeight;
  if (fx < 0 || fy < 0 || fx >= capture.frameWidth || fy >= capture.frameHeight)
    return false;
  // The image is cropped to the geometry, so the rest of the frame is empty.
  const { rect } = capture;
  const ix = Math.floor(((fx - rect.x) * capture.width) / rect.width);
  const iy = Math.floor(((fy - rect.y) * capture.height) / rect.height);
  if (ix < 0 || iy < 0 || ix >= capture.width || iy >= capture.height)
    return true;
  const d = capture.depth[iy * capture.width + ix];
  if (d === 0xffff) return true;
  const pixel = capture.pixelWorldFactor * scale;
  const surface = (isPersp ? capture.near : 0) + (d / 65535) * capture.range;
  return depth < surface - 2 * pixel - (4 * capture.range) / 65535;
}

export function analyse(score: Score, coarseDeficit: number): Analysis {
  const { width: w, height: h, data } = score;
  const n = w * h;
  const isCovered = new Uint8Array(n);
  const depth = new Float32Array(n);
  const normal = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    isCovered[i] = data[i * 4] > 0.5 ? 1 : 0;
    depth[i] = isCovered[i] === 1 ? data[i * 4 + 2] : NaN;
    normal[i] = isCovered[i] === 1 ? data[i * 4 + 3] : 0;
  }
  const need = new Uint8Array(n);
  let covered = 0;
  let holes = 0;
  let coarse = 0;
  // First 4 are cardinal (used to test whether a pixel is walled in); all 8
  // are searched to estimate hole depth from the nearest surrounding surface.
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  const holeReach = Math.max(HOLE_REACH, Math.round(w / 16));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (isCovered[i] === 1) {
        covered++;
        if (data[i * 4 + 1] > coarseDeficit) {
          need[i] = 2;
          coarse++;
        }
        continue;
      }
      // An empty pixel walled in by surfels on three or four cardinal sides
      // is a hole rather than background; take min(depth) across 8 directions.
      let sides = 0;
      let nearDepth = Infinity;
      let nearNormal = 0;
      for (let dIdx = 0; dIdx < dirs.length; dIdx++) {
        const [dx, dy] = dirs[dIdx];
        for (let k = 1; k <= holeReach; k++) {
          const xx = x + dx * k;
          const yy = y + dy * k;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) break;
          const j = yy * w + xx;
          if (isCovered[j] === 1) {
            if (dIdx < 4) sides++;
            const dj = depth[j];
            if (Number.isFinite(dj) && dj > 0 && dj < nearDepth) {
              nearDepth = dj;
              nearNormal = normal[j];
            }
            break;
          }
        }
      }
      if (sides >= 3 && Number.isFinite(nearDepth)) {
        need[i] = 1;
        depth[i] = nearDepth;
        normal[i] = nearNormal;
        holes++;
      }
    }
  }
  // A lone need pixel is one sample of a sliver a few display pixels wide,
  // usually something coarse seen through a gap. No capture aimed at a window
  // of the view fixes those, and chasing them never ends.
  const lone: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (need[i] === 0) continue;
      let neighbours = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if ((dx === 0 && dy === 0) || xx < 0 || yy < 0 || xx >= w || yy >= h)
            continue;
          if (need[yy * w + xx] !== 0) neighbours++;
        }
      }
      if (neighbours === 0) lone.push(i);
    }
  }
  for (const i of lone) {
    if (need[i] === 1) holes--;
    else coarse--;
    need[i] = 0;
  }
  return {
    width: w,
    height: h,
    covered,
    holes,
    coarse,
    empty: 0,
    needFraction: (holes + coarse) / Math.max(covered + holes, 1),
    need,
    depth,
    normal,
  };
}

/** Decodes a score normal code; undefined for 0. */
export function decodeScoreNormal(code: number): Vec3 | undefined {
  if (code === 0) return undefined;
  const v = code - 1;
  let x = (Math.floor(v / 2048) / 2047) * 2 - 1;
  let y = ((v % 2048) / 2047) * 2 - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const t = -z;
    x += x >= 0 ? -t : t;
    y += y >= 0 ? -t : t;
  }
  return v3.normalize({ x, y, z });
}

interface Tried {
  projection: CaptureProjection;
  dir: Vec3;
  fovHeight: number;
}

export interface CloudOccupancy {
  alive: number;
  inView: number;
  /** Sub-pixel in-view surfels that are evictable (rank 1) and LOD-absorbed. */
  finerThanView?: number;
  capacity: number;
}

export interface CapturePressure {
  stride: number;
  effectiveViewHeight: number;
  clampPerspectiveFov: boolean;
}

/**
 * Throttles capture density when non-evictable in-view cloud occupancy is high
 * so extreme close-ups do not churn millions of dropped surfels against the
 * capacity ceiling, while leaving zoomed-out orbit views (whose inView count
 * mostly holds evictable sub-pixel close-up surfels) at full sharpness.
 */
export function capturePressure(
  occupancy: CloudOccupancy | undefined,
  viewHeight: number,
  captureHeight: number,
): CapturePressure {
  if (occupancy == null || occupancy.capacity <= 0) {
    return {
      stride: 1,
      effectiveViewHeight: viewHeight,
      clampPerspectiveFov: false,
    };
  }
  const aliveRatio = occupancy.alive / occupancy.capacity;
  const protectedInView = Math.max(
    0,
    occupancy.inView - (occupancy.finerThanView ?? 0),
  );
  const inViewRatio = protectedInView / occupancy.capacity;
  if (inViewRatio >= 0.7 || (aliveRatio >= 0.9 && inViewRatio >= 0.6)) {
    return {
      stride: 2,
      effectiveViewHeight: Math.min(
        viewHeight,
        Math.round(captureHeight * 1.25),
      ),
      clampPerspectiveFov: true,
    };
  }
  if (inViewRatio >= 0.55 || (aliveRatio >= 0.85 && inViewRatio >= 0.5)) {
    return {
      stride: 1,
      effectiveViewHeight: Math.min(
        viewHeight,
        Math.max(captureHeight, Math.round(viewHeight / 1.3)),
      ),
      clampPerspectiveFov: true,
    };
  }
  return {
    stride: 1,
    effectiveViewHeight: viewHeight,
    clampPerspectiveFov: false,
  };
}

export interface PlanContext {
  view: UserCamera;
  aspect: number;
  /** Height in pixels of the displayed view. */
  viewHeight: number;
  /** Height in pixels of a capture. */
  captureHeight: number;
  bounds: Box3;
  analysis: Analysis;
  /** Current cloud occupancy, used for high-pressure capture throttling. */
  occupancy?: CloudOccupancy;
}

/**
 * Chooses the next capture: overview captures until the scene has a coarse
 * layer, then focus captures aimed at the part of the view that most lacks
 * surfels or detail, sized so a capture pixel matches a display pixel there,
 * and tilted towards surfaces the user's line of sight meets at a grazing angle.
 */
export class CapturePlanner {
  public options: PlannerOptions = { ...defaultPlannerOptions };
  public lastReason = 'idle';

  private bootstrapQueue: CaptureRequest[] = [];
  private seen: Seen[] = [];
  private retries = new WeakMap<CaptureRequest, number>();
  private bestNeed = Infinity;
  private stalled = 0;
  private tried: Tried[] = [];
  private triedFor?: UserCamera;
  /** Near-surface depth (p10) when `triedFor` was recorded. */
  private triedNearDepth?: number;
  private triedViewHeight?: number;
  private refills = 0;
  private lastEmptyRebootstrap = -Infinity;

  public get bootstrapping(): boolean {
    return this.bootstrapQueue.length > 0;
  }

  public reset(): void {
    this.bootstrapQueue = [];
    this.seen = [];
    this.tried = [];
    this.triedFor = undefined;
    this.triedNearDepth = undefined;
    this.triedViewHeight = undefined;
    this.bestNeed = Infinity;
    this.stalled = 0;
    this.refills = 0;
  }

  /**
   * Tries the view again after the cloud dropped surfels for want of space
   * and eviction has since made room: the captures that stalled may have
   * stalled only because their surfels were dropped. Bounded per view, since
   * a view needing more surfels than the cloud holds never converges.
   */
  public retryAfterEviction(): boolean {
    if (this.refills >= MAX_REFILLS) return false;
    this.refills++;
    this.tried = [];
    this.bestNeed = Infinity;
    this.stalled = 0;
    return true;
  }

  /** Puts back a start-up capture that failed; the cloud's base needs it. */
  public retry(request: CaptureRequest): void {
    if (request.kind !== 'overview' && request.kind !== 'view') return;
    const attempts = (this.retries.get(request) ?? 0) + 1;
    this.retries.set(request, attempts);
    if (attempts <= 2) this.bootstrapQueue.push(request);
  }

  /** Remembers where a fused capture saw empty space. */
  public observe(capture: Capture): void {
    const pixelWorldFactor =
      ((2 * capture.halfH) / capture.frameHeight) *
      (capture.rect.height / capture.height);
    this.seen.push({
      request: capture.request,
      projection: capture.projection,
      depth: capture.depth,
      width: capture.width,
      height: capture.height,
      frameWidth: capture.frameWidth,
      frameHeight: capture.frameHeight,
      rect: capture.rect,
      origin: capture.origin,
      right: capture.right,
      up: capture.up,
      dir: capture.dir,
      halfW: capture.halfW,
      halfH: capture.halfH,
      near: capture.near,
      range: capture.range,
      pixelWorldFactor,
    });
    if (this.seen.length > MAX_SEEN) {
      // Overviews see the whole scene, so the oldest of the others goes first.
      const oldest = this.seen.findIndex((s) => s.request.kind !== 'overview');
      this.seen.splice(Math.max(oldest, 0), 1);
    }
  }

  /**
   * Queues, ahead of anything else, one capture straight along the user's
   * view at the display's detail, so what the user is looking at arrives first.
   * `last` is the view's analysis from before the cloud was emptied.
   */
  public queueView(
    view: UserCamera,
    bounds: Box3,
    captureHeight: number,
    viewHeight: number,
    last?: Analysis,
  ): void {
    const sphere = sphereOf(bounds);
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    // Matched to the depth of what the view showed last, when that is known:
    // the scene's centre can be far behind what a close view looks at.
    const depths = last != null ? last.depth.filter((d) => d > 0).sort() : [];
    const depth =
      depths.length > 0
        ? depths[depths.length >> 1]
        : Math.max(
            v3.dot(v3.sub(sphere.center, view.position), dir),
            sphere.radius * 0.25,
          );
    const tanHalf = Math.tan((view.fovY * Math.PI) / 360);
    const usePerspective = shouldUsePerspectiveCapture(view.position, bounds);
    const fovHeight = Math.min(
      2 * sphere.radius,
      (2 * tanHalf * depth * captureHeight) / viewHeight,
    );
    const capFovY = Math.min(
      120,
      Math.max(
        view.fovY,
        (2 *
          Math.atan((tanHalf * captureHeight) / Math.max(viewHeight, 1)) *
          180) /
          Math.PI,
      ),
    );
    const request: CaptureRequest = {
      kind: 'view',
      projection: usePerspective ? 'perspective' : 'orthographic',
      dir,
      up: orthogonalUp(dir, view.up),
      target: v3.add(view.position, v3.scale(dir, depth)),
      fovHeight,
      ...(usePerspective ? { position: view.position, fovY: capFovY } : {}),
      stride: 1,
    };
    this.bootstrapQueue.unshift(request);
    this.tried = [
      {
        projection: request.projection ?? 'orthographic',
        dir,
        fovHeight: request.fovHeight,
      },
    ];
    this.triedFor = view;
    this.triedNearDepth =
      last != null ? this.nearSurfaceDepth(last) : undefined;
  }

  /**
   * Queues overview captures along the six axis directions, starting with the
   * one nearest `viewDir`, the user's viewing direction (look-at minus eye).
   */
  public queueOverviews(bounds: Box3, worldUp: Vec3, viewDir?: Vec3): void {
    const sphere = sphereOf(bounds);
    const axes: Vec3[] = [
      { x: 1, y: 0, z: 0 },
      { x: -1, y: 0, z: 0 },
      { x: 0, y: 0, z: 1 },
      { x: 0, y: 0, z: -1 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: -1, z: 0 },
    ];
    // Start from the axis nearest the user's view so the first image appears
    // where the user is looking.
    if (viewDir != null) {
      axes.sort((a, b) => v3.dot(b, viewDir) - v3.dot(a, viewDir));
    }
    this.bootstrapQueue = axes.map((dir) => ({
      kind: 'overview',
      dir,
      up:
        Math.abs(v3.dot(dir, worldUp)) > 0.9
          ? perpendicular(dir)
          : orthogonalUp(dir, worldUp),
      target: sphere.center,
      fovHeight: 2 * sphere.radius,
      stride: this.options.overviewStride,
    }));
  }

  public next(context?: PlanContext): CaptureRequest | undefined {
    const queued = this.bootstrapQueue.shift();
    if (queued != null) {
      this.lastReason =
        queued.kind === 'overview'
          ? `overview ${6 - this.bootstrapQueue.length}/6`
          : queued.kind;
      return queued;
    }
    if (context == null) {
      this.lastReason = 'waiting for score';
      return undefined;
    }
    this.forgetTriedIfViewChanged(
      context.view,
      context.analysis,
      context.viewHeight,
    );
    this.dismissGaps(context);

    const { analysis } = context;
    if (analysis.covered === 0) {
      const now = performance.now();
      if (now - this.lastEmptyRebootstrap > 10_000) {
        this.lastEmptyRebootstrap = now;
        this.queueOverviews(context.bounds, context.view.up);
        return this.next(context);
      }
      this.lastReason = 'nothing in view';
      return undefined;
    }
    const needPixels = analysis.holes + analysis.coarse;
    if (
      analysis.needFraction < this.options.needThreshold ||
      needPixels < this.options.minNeedPixels
    ) {
      this.lastReason = 'converged';
      return undefined;
    }

    // What is left after a few straight captures that changed nothing is out of
    // a straight capture's reach (e.g. grazing surfaces); still allow untried
    // tilted captures before stopping.
    if (needPixels < 0.9 * this.bestNeed) {
      this.bestNeed = needPixels;
      this.stalled = 0;
    }
    const stalled = this.stalled >= this.options.stallCaptures;
    if (this.stalled >= this.options.stallCaptures + 2) {
      this.lastReason = 'converged (captures stopped helping)';
      return undefined;
    }
    const request = this.focusRequest(context, stalled);
    if (request == null) {
      this.lastReason = stalled
        ? 'converged (captures stopped helping)'
        : 'converged (rest already tried)';
      return undefined;
    }
    this.stalled++;
    this.tried.push({
      projection: request.projection ?? 'orthographic',
      dir: request.dir,
      fovHeight: request.fovHeight,
    });
    this.lastReason = `${request.kind} (${(analysis.needFraction * 100).toFixed(1)}% need)`;
    return request;
  }

  /**
   * A hole is an empty pixel walled in by surfels, which is also what a gap
   * between parts looks like. Drops the holes whose view ray every step of
   * the way lies where some capture of comparable or finer resolution saw
   * empty space: no capture can fill those, and chasing them keeps the planner
   * busy, while coarse overviews cannot falsely dismiss fine close-up holes.
   */
  private dismissGaps(context: PlanContext): void {
    const { analysis, view, aspect } = context;
    if (analysis.holes === 0 || this.seen.length === 0) return;
    const { width: w, height: h } = analysis;
    const eye = view.position;
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    const right = v3.normalize(v3.cross(dir, view.up));
    const up = v3.cross(right, dir);
    const tanHalf = Math.tan((view.fovY * Math.PI) / 360);
    const viewPixelAngle = (2 * tanHalf) / Math.max(context.viewHeight, 1);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (analysis.need[i] !== 1) continue;
        const holeDepth = analysis.depth[i];
        if (!Number.isFinite(holeDepth) || holeDepth <= 0) continue;
        const maxPixel = 2 * viewPixelAngle * holeDepth;
        const ray = v3.normalize(
          v3.add(
            dir,
            v3.add(
              v3.scale(right, (((x + 0.5) / w) * 2 - 1) * tanHalf * aspect),
              v3.scale(up, (1 - ((y + 0.5) / h) * 2) * tanHalf),
            ),
          ),
        );
        const hx = eye.x + ray.x * holeDepth;
        const hy = eye.y + ray.y * holeDepth;
        const hz = eye.z + ray.z * holeDepth;
        let latest = -1;
        for (let s = this.seen.length - 1; s >= 0; s--) {
          if (seenPixelWorld(this.seen[s], hx, hy, hz) <= maxPixel) {
            latest = s;
            break;
          }
        }
        if (latest < 0) continue;
        const hit = rayBoxInterval(eye, ray, context.bounds);
        let gap = true;
        if (hit != null) {
          const [t0, t1] = hit;
          const step = (t1 - t0) / GAP_STEPS;
          for (let k = 0; k <= GAP_STEPS && gap; k++) {
            const t = t0 + k * step;
            const px = eye.x + ray.x * t;
            const py = eye.y + ray.y * t;
            const pz = eye.z + ray.z * t;
            // The capture that cleared the last step usually clears this one.
            gap = sawEmpty(this.seen[latest], px, py, pz);
            for (let s = this.seen.length - 1; s >= 0 && !gap; s--) {
              if (
                s !== latest &&
                seenPixelWorld(this.seen[s], hx, hy, hz) <= maxPixel &&
                sawEmpty(this.seen[s], px, py, pz)
              ) {
                gap = true;
                latest = s;
              }
            }
          }
        }
        if (gap) {
          analysis.need[i] = 0;
          analysis.holes--;
          analysis.empty++;
        }
      }
    }
    analysis.needFraction =
      (analysis.holes + analysis.coarse) /
      Math.max(analysis.covered + analysis.holes, 1);
  }

  private nearSurfaceDepth(analysis: Analysis): number | undefined {
    const depths: number[] = [];
    for (let i = 0; i < analysis.depth.length; i++) {
      const d = analysis.depth[i];
      if (Number.isFinite(d) && d > 0) depths.push(d);
    }
    return depths.length > 0 ? percentile(depths, 0.1) : undefined;
  }

  private forgetTriedIfViewChanged(
    view: UserCamera,
    analysis: Analysis,
    viewHeight: number,
  ): void {
    const last = this.triedFor;
    const p10 = this.nearSurfaceDepth(analysis);
    if (last != null) {
      const d0 = v3.normalize(v3.sub(last.lookAt, last.position));
      const d1 = v3.normalize(v3.sub(view.lookAt, view.position));
      const dist0 = v3.dist(last.position, last.lookAt);
      const dist1 = v3.dist(view.position, view.lookAt);
      const refDepth = Math.max(this.triedNearDepth ?? p10 ?? dist0, 1e-9);
      const moved = v3.dist(last.position, view.position) / refDepth;
      const heightSame =
        this.triedViewHeight == null ||
        Math.abs(
          Math.log(Math.max(viewHeight, 1) / Math.max(this.triedViewHeight, 1)),
        ) < 0.15;
      if (
        heightSame &&
        v3.dot(d0, d1) > Math.cos((2 * Math.PI) / 180) &&
        Math.abs(Math.log(dist1 / Math.max(dist0, 1e-9))) < 0.1 &&
        moved < 0.03
      ) {
        if (this.triedNearDepth == null && p10 != null) {
          this.triedNearDepth = p10;
        }
        return;
      }
    }
    this.tried = [];
    this.triedFor = view;
    this.triedNearDepth = p10;
    this.triedViewHeight = viewHeight;
    this.bestNeed = Infinity;
    this.stalled = 0;
    this.refills = 0;
  }

  private focusRequest(
    context: PlanContext,
    tiltedOnly = false,
  ): CaptureRequest | undefined {
    const { analysis, view, aspect } = context;
    const { width: w, height: h } = analysis;
    const { stride, effectiveViewHeight, clampPerspectiveFov } =
      capturePressure(
        context.occupancy,
        context.viewHeight,
        context.captureHeight,
      );

    // A capture at matched detail spans this share of the view's height.
    const span = Math.min(
      1,
      context.captureHeight / Math.max(effectiveViewHeight, 1),
    );
    const winH = Math.max(4, Math.round(h * span));
    const winW = Math.max(
      4,
      Math.min(w, Math.round(winH * (aspect >= 1 ? 1 : aspect))),
    );

    // Integral image of need.
    const sum = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += analysis.need[y * w + x] !== 0 ? 1 : 0;
        sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
      }
    }
    const boxSum = (x0: number, y0: number, cw: number, ch: number): number => {
      const x1 = x0 + cw;
      const y1 = y0 + ch;
      return (
        sum[y1 * (w + 1) + x1] -
        sum[y0 * (w + 1) + x1] -
        sum[y1 * (w + 1) + x0] +
        sum[y0 * (w + 1) + x0]
      );
    };

    const candidates: {
      x: number;
      y: number;
      w: number;
      h: number;
      need: number;
      localized: boolean;
    }[] = [];
    const stepX = Math.max(1, Math.round(w / 16));
    const stepY = Math.max(1, Math.round(h / 16));
    const addScale = (cw: number, ch: number, localized: boolean): void => {
      const scaleCandidates: {
        x: number;
        y: number;
        w: number;
        h: number;
        need: number;
        localized: boolean;
      }[] = [];
      for (let y = 0; y + ch <= h; y += stepY) {
        for (let x = 0; x + cw <= w; x += stepX) {
          scaleCandidates.push({
            x,
            y,
            w: cw,
            h: ch,
            need: boxSum(x, y, cw, ch),
            localized,
          });
        }
      }
      scaleCandidates.sort((a, b) => b.need - a.need);
      candidates.push(...scaleCandidates);
    };
    addScale(winW, winH, false);
    // When captureHeight >= viewHeight the primary window covers the whole
    // viewport, so opposing surface normals cancel out and grazing tilt cannot
    // target localized unfilled patches. Follow up with localized sub-windows.
    if (span > 0.55) {
      const subSpan = Math.min(0.45, span * 0.5);
      const subH = Math.max(4, Math.round(h * subSpan));
      const subW = Math.max(
        4,
        Math.min(w, Math.round(subH * (aspect >= 1 ? 1 : aspect))),
      );
      if (subW < winW || subH < winH) addScale(subW, subH, true);
    }

    const eye = view.position;
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    const right = v3.normalize(v3.cross(dir, view.up));
    const up = v3.cross(right, dir);
    const tanHalf = Math.tan((view.fovY * Math.PI) / 360);
    const sphere = sphereOf(context.bounds);

    const isSeen = (
      projection: CaptureProjection,
      captureDir: Vec3,
      fovHeight: number,
    ): boolean =>
      this.tried.some(
        (t) =>
          t.projection === projection &&
          v3.dot(t.dir, captureDir) > Math.cos(Math.PI / 180) &&
          Math.abs(Math.log(t.fovHeight / fovHeight)) < 0.2,
      );

    const hasTriedStraight = this.tried.length > 0;
    const localizedTiltMin = Math.min(this.options.minNeedPixels, 6);

    for (const c of candidates) {
      const allowLocalizedTilt = c.localized && hasTriedStraight;
      const tiltMinPixels = allowLocalizedTilt
        ? localizedTiltMin
        : this.options.minNeedPixels;
      if (
        c.need <
        (allowLocalizedTilt ? tiltMinPixels : this.options.minNeedPixels)
      ) {
        continue;
      }
      let pixels: { x: number; y: number; depth: number; i: number }[] = [];
      for (let y = c.y; y < c.y + c.h; y++) {
        for (let x = c.x; x < c.x + c.w; x++) {
          const i = y * w + x;
          if (analysis.need[i] === 0) continue;
          const d = analysis.depth[i];
          if (Number.isFinite(d) && d > 0) pixels.push({ x, y, depth: d, i });
        }
      }
      if (pixels.length === 0) continue;
      pixels.sort((a, b) => a.depth - b.depth);
      const windowPixels = pixels;
      const p10Depth = pixels[Math.floor((pixels.length - 1) * 0.1)].depth;
      const p90Depth = pixels[Math.floor((pixels.length - 1) * 0.9)].depth;
      const depthSpread = p90Depth / Math.max(p10Depth, 1e-6);
      const usePerspective = shouldUsePerspectiveCapture(
        eye,
        context.bounds,
        depthSpread,
      );
      const projection: CaptureProjection = usePerspective
        ? 'perspective'
        : 'orthographic';
      const rawCapFovY = Math.min(
        120,
        Math.max(
          4,
          (2 *
            Math.atan(
              (tanHalf * context.captureHeight) /
                Math.max(effectiveViewHeight, 1),
            ) *
            180) /
            Math.PI,
        ),
      );
      const capFovY = clampPerspectiveFov
        ? Math.min(rawCapFovY, view.fovY * 1.05)
        : rawCapFovY;
      // Perspective captures already match display pixel density across all
      // depths in the window, so only one level is needed; orthographic
      // captures refine nearer depth slices on retries.
      const maxLevels = usePerspective ? 1 : 3;

      for (let level = 0; level < maxLevels; level++) {
        if (level > 0) {
          if (pixels.length < this.options.minNeedPixels) break;
          pixels = pixels.slice(0, Math.ceil(pixels.length / 2));
        }
        const depth = pixels[pixels.length >> 1].depth;
        let sx = 0;
        let sy = 0;
        for (const p of pixels) {
          sx += p.x;
          sy += p.y;
        }
        const mx = sx / pixels.length + 0.5;
        const my = sy / pixels.length + 0.5;
        const cx =
          level === 0 ? ((c.x + c.w / 2) * 0.5 + mx * 0.5) / w : mx / w;
        const cy =
          level === 0 ? ((c.y + c.h / 2) * 0.5 + my * 0.5) / h : my / h;
        const ndcX = cx * 2 - 1;
        const ndcY = 1 - cy * 2;
        const ray = v3.normalize(
          v3.add(
            dir,
            v3.add(
              v3.scale(right, ndcX * tanHalf * aspect),
              v3.scale(up, ndcY * tanHalf),
            ),
          ),
        );
        const target = v3.add(
          eye,
          v3.scale(ray, depth / Math.max(v3.dot(ray, dir), 0.2)),
        );
        const captureDir = v3.normalize(v3.sub(target, eye));
        const fovHeight = Math.min(
          2 * sphere.radius,
          (2 * tanHalf * depth * context.captureHeight) /
            Math.max(effectiveViewHeight, 1),
        );
        const request: CaptureRequest = {
          kind: 'focus',
          projection,
          dir: captureDir,
          up: orthogonalUp(captureDir, view.up),
          target,
          fovHeight,
          ...(usePerspective ? { position: eye, fovY: capFovY } : {}),
          stride,
        };
        if (level === 0) {
          const straightAllowed =
            !tiltedOnly && c.need >= this.options.minNeedPixels;
          if (straightAllowed && !isSeen(projection, captureDir, fovHeight))
            return request;
          // Once the median straight capture has been tried, attempt tilt
          // recovery on grazing windows before spending more straight captures
          // (and before stallCaptures stops planning).
          const tilted = this.tilt(
            request,
            windowPixels,
            analysis,
            tiltMinPixels,
          );
          if (
            tilted != null &&
            !isSeen(
              tilted.projection ?? projection,
              tilted.dir,
              tilted.fovHeight,
            )
          ) {
            return tilted;
          }
          if (!straightAllowed) break;
          continue;
        }
        if (isSeen(projection, captureDir, fovHeight)) continue;
        return request;
      }
    }
    return undefined;
  }

  /**
   * A surface seen at a grazing angle is sampled sparsely along its slope, and
   * not at all below facing 0.15, so straight-on captures leave it holey. Turns
   * the window's straight capture towards the mean normal of its need.
   */
  private tilt(
    straight: CaptureRequest,
    pixels: { i: number }[],
    analysis: Analysis,
    minPixels = this.options.minNeedPixels,
  ): CaptureRequest | undefined {
    const maxTilt = (this.options.maxTiltDeg * Math.PI) / 180;
    if (maxTilt <= 0) return undefined;
    let sum: Vec3 = { x: 0, y: 0, z: 0 };
    let count = 0;
    for (const p of pixels) {
      const n = decodeScoreNormal(analysis.normal[p.i]);
      if (n == null) continue;
      sum = v3.add(sum, n);
      count++;
    }
    if (count < minPixels) return undefined;
    const mean = v3.scale(sum, 1 / count);
    if (v3.len(mean) < MIN_NORMAL_AGREEMENT) return undefined;
    const towards = v3.scale(v3.normalize(mean), -1);
    const facing = v3.dot(straight.dir, towards);
    if (facing <= 0 || facing >= TILT_BELOW_FACING) return undefined;
    const axis = v3.cross(straight.dir, towards);
    if (v3.len(axis) < 1e-6) return undefined;
    const dir = v3.normalize(
      v3.rotate(
        straight.dir,
        v3.normalize(axis),
        Math.min(
          Math.acos(facing),
          straight.projection === 'perspective'
            ? Math.min(maxTilt, (25 * Math.PI) / 180)
            : maxTilt,
        ),
      ),
    );
    const position =
      straight.projection === 'perspective' && straight.position != null
        ? v3.sub(
            straight.target,
            v3.scale(dir, v3.dist(straight.position, straight.target)),
          )
        : straight.position;
    return {
      ...straight,
      kind: 'tilted',
      dir,
      up: orthogonalUp(dir, straight.up),
      ...(position != null ? { position } : {}),
    };
  }
}
