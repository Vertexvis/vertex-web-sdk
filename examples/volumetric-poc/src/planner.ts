import type { CaptureRequest } from './captures';
import { type Box3, perpendicular, sphereOf, v3, type Vec3 } from './math';
import type { Score } from './surfels';
import { orthogonalUp, type UserCamera } from './userCamera';

/** What the cloud lacks for one view, from a scoring render. */
export interface Analysis {
  width: number;
  height: number;
  covered: number;
  holes: number;
  coarse: number;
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
  overviewStride: 2,
  maxTiltDeg: 45,
};

/** A window whose surface faces the user's line of sight this well is not tilted. */
const TILT_BELOW_FACING = Math.cos((50 * Math.PI) / 180);
/** Normals spread wider than this (mean length) give no direction to tilt to. */
const MIN_NORMAL_AGREEMENT = 0.5;

const HOLE_REACH = 6;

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
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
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
      // An empty pixel walled in by surfels on three or four sides is a hole
      // rather than background.
      let sides = 0;
      let nearDepth = NaN;
      let nearNormal = 0;
      for (const [dx, dy] of dirs) {
        for (let k = 1; k <= HOLE_REACH; k++) {
          const xx = x + dx * k;
          const yy = y + dy * k;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) break;
          const j = yy * w + xx;
          if (isCovered[j] === 1) {
            sides++;
            if (Number.isNaN(nearDepth)) {
              nearDepth = depth[j];
              nearNormal = normal[j];
            }
            break;
          }
        }
      }
      if (sides >= 3) {
        need[i] = 1;
        depth[i] = nearDepth;
        normal[i] = nearNormal;
        holes++;
      }
    }
  }
  return {
    width: w,
    height: h,
    covered,
    holes,
    coarse,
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
  dir: Vec3;
  fovHeight: number;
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
  private tried: Tried[] = [];
  private triedFor?: UserCamera;
  private lastEmptyRebootstrap = -Infinity;

  public get bootstrapping(): boolean {
    return this.bootstrapQueue.length > 0;
  }

  public reset(): void {
    this.bootstrapQueue = [];
    this.tried = [];
    this.triedFor = undefined;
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
      this.lastReason = `overview ${6 - this.bootstrapQueue.length}/6`;
      return queued;
    }
    if (context == null) {
      this.lastReason = 'waiting for score';
      return undefined;
    }
    this.forgetTriedIfViewChanged(context.view);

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

    const request = this.focusRequest(context);
    if (request == null) {
      this.lastReason = 'converged (rest already tried)';
      return undefined;
    }
    this.tried.push({ dir: request.dir, fovHeight: request.fovHeight });
    this.lastReason = `${request.kind} (${(analysis.needFraction * 100).toFixed(1)}% need)`;
    return request;
  }

  private forgetTriedIfViewChanged(view: UserCamera): void {
    const last = this.triedFor;
    if (last != null) {
      const d0 = v3.normalize(v3.sub(last.lookAt, last.position));
      const d1 = v3.normalize(v3.sub(view.lookAt, view.position));
      const dist0 = v3.dist(last.position, last.lookAt);
      const dist1 = v3.dist(view.position, view.lookAt);
      const moved =
        v3.dist(last.position, view.position) / Math.max(dist0, 1e-9);
      if (
        v3.dot(d0, d1) > Math.cos((2 * Math.PI) / 180) &&
        Math.abs(Math.log(dist1 / dist0)) < 0.1 &&
        moved < 0.03
      ) {
        return;
      }
    }
    this.tried = [];
    this.triedFor = view;
  }

  private focusRequest(context: PlanContext): CaptureRequest | undefined {
    const { analysis, view, aspect } = context;
    const { width: w, height: h } = analysis;

    // A capture at matched detail spans this share of the view's height.
    const span = Math.min(1, context.captureHeight / context.viewHeight);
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
    const boxSum = (x0: number, y0: number): number => {
      const x1 = x0 + winW;
      const y1 = y0 + winH;
      return (
        sum[y1 * (w + 1) + x1] -
        sum[y0 * (w + 1) + x1] -
        sum[y1 * (w + 1) + x0] +
        sum[y0 * (w + 1) + x0]
      );
    };

    const candidates: { x: number; y: number; need: number }[] = [];
    const stepX = Math.max(1, Math.round(w / 16));
    const stepY = Math.max(1, Math.round(h / 16));
    for (let y = 0; y + winH <= h; y += stepY) {
      for (let x = 0; x + winW <= w; x += stepX) {
        candidates.push({ x, y, need: boxSum(x, y) });
      }
    }
    candidates.sort((a, b) => b.need - a.need);

    const eye = view.position;
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    const right = v3.normalize(v3.cross(dir, view.up));
    const up = v3.cross(right, dir);
    const tanHalf = Math.tan((view.fovY * Math.PI) / 360);
    const sphere = sphereOf(context.bounds);

    const isSeen = (captureDir: Vec3, fovHeight: number): boolean =>
      this.tried.some(
        (t) =>
          v3.dot(t.dir, captureDir) > Math.cos(Math.PI / 180) &&
          Math.abs(Math.log(t.fovHeight / fovHeight)) < 0.2,
      );

    for (const c of candidates) {
      if (c.need < this.options.minNeedPixels) break;
      let pixels: { x: number; y: number; depth: number; i: number }[] = [];
      for (let y = c.y; y < c.y + winH; y++) {
        for (let x = c.x; x < c.x + winW; x++) {
          const i = y * w + x;
          if (analysis.need[i] === 0) continue;
          const d = analysis.depth[i];
          if (Number.isFinite(d) && d > 0) pixels.push({ x, y, depth: d, i });
        }
      }
      if (pixels.length === 0) continue;
      pixels.sort((a, b) => a.depth - b.depth);
      const windowPixels = pixels;
      let straight: CaptureRequest | undefined;

      // A capture matched to the median depth leaves nearer surfaces coarse.
      // When that capture has been tried, aim one matched to the nearer half.
      for (let level = 0; level < 3; level++) {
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
          level === 0 ? ((c.x + winW / 2) * 0.5 + mx * 0.5) / w : mx / w;
        const cy =
          level === 0 ? ((c.y + winH / 2) * 0.5 + my * 0.5) / h : my / h;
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
          (2 * tanHalf * depth * context.captureHeight) / context.viewHeight,
        );
        const request: CaptureRequest = {
          kind: 'focus',
          dir: captureDir,
          up: orthogonalUp(captureDir, view.up),
          target,
          fovHeight,
          stride: 1,
        };
        if (level === 0) straight = request;
        if (isSeen(captureDir, fovHeight)) continue;
        return request;
      }

      const tilted =
        straight != null
          ? this.tilt(straight, windowPixels, analysis)
          : undefined;
      if (tilted != null && !isSeen(tilted.dir, tilted.fovHeight)) {
        return tilted;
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
    if (count < this.options.minNeedPixels) return undefined;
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
        Math.min(Math.acos(facing), maxTilt),
      ),
    );
    return {
      ...straight,
      kind: 'tilted',
      dir,
      up: orthogonalUp(dir, straight.up),
    };
  }
}
