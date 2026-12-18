import { type Box3, sphereOf, v3, type Vec3 } from './math';

export interface UserCamera {
  position: Vec3;
  lookAt: Vec3;
  up: Vec3;
  /** Vertical field of view in degrees. */
  fovY: number;
}

export type AutoMotion =
  | { kind: 'orbit'; degPerSec: number }
  | { kind: 'swing'; degPerSec: number; amplitudeDeg: number };

interface Sample {
  t: number;
  camera: UserCamera;
}

const ROTATE_PER_PIXEL = 0.006;
/** The camera counts as moving for this long after its last change. */
const SETTLE_MS = 200;

/**
 * The user's camera, entirely local: input moves it at display rate and
 * nothing is sent to the server for it.
 */
export class UserCameraController {
  public camera?: UserCamera;
  public motion?: AutoMotion;
  public worldUp: Vec3 = { x: 0, y: 1, z: 0 };
  /** True once the user (or script) moves the camera away from the initial fit. */
  public hasInteracted = false;

  private history: Sample[] = [];
  private dragging?: { x: number; y: number; pan: boolean };
  private lastChangeAt = -Infinity;
  private motionStartedAt = 0;
  private swingBase?: UserCamera;

  public constructor(private readonly element: HTMLElement) {
    element.addEventListener('pointerdown', this.handleDown);
    element.addEventListener('pointermove', this.handleMove);
    element.addEventListener('pointerup', this.handleUp);
    element.addEventListener('pointercancel', this.handleUp);
    element.addEventListener('wheel', this.handleWheel, { passive: false });
    element.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  public get interacting(): boolean {
    return this.dragging != null || this.motion != null;
  }

  public moving(now = performance.now()): boolean {
    return this.interacting || now - this.lastChangeAt < SETTLE_MS;
  }

  public set(camera: UserCamera): void {
    this.camera = camera;
    this.changed();
  }

  /** Frames the bounds from the current direction, or from a default one. */
  public fit(bounds: Box3, aspect: number): void {
    const sphere = sphereOf(bounds);
    const fovY = this.camera?.fovY ?? 45;
    const dir =
      this.camera != null
        ? v3.normalize(v3.sub(this.camera.lookAt, this.camera.position))
        : v3.normalize({ x: -1, y: -0.6, z: -1.2 });
    const up = this.camera?.up ?? this.worldUp;
    const halfFov = Math.min(
      (fovY * Math.PI) / 360,
      Math.atan(Math.tan((fovY * Math.PI) / 360) * aspect),
    );
    const distance = (sphere.radius / Math.sin(halfFov)) * 1.05;
    this.set({
      position: v3.sub(sphere.center, v3.scale(dir, distance)),
      lookAt: sphere.center,
      up: orthogonalUp(dir, up),
      fovY,
    });
  }

  public setMotion(motion: AutoMotion | undefined): void {
    this.motion = motion;
    if (motion != null) this.hasInteracted = true;
    this.motionStartedAt = performance.now();
    this.swingBase = this.camera;
  }

  /** Advances scripted motion and records the camera for prediction. */
  public tick(now: number, dtMs: number): void {
    const camera = this.camera;
    if (camera == null) return;
    if (this.motion?.kind === 'orbit') {
      this.camera = orbit(
        camera,
        this.worldUp,
        (this.motion.degPerSec * dtMs) / 1000,
      );
      this.changed(now);
    } else if (this.motion?.kind === 'swing' && this.swingBase != null) {
      const { degPerSec, amplitudeDeg } = this.motion;
      const period = (4 * amplitudeDeg) / degPerSec;
      const phase =
        ((now - this.motionStartedAt) / 1000 / period) * 2 * Math.PI;
      this.camera = orbit(
        this.swingBase,
        this.worldUp,
        amplitudeDeg * Math.sin(phase),
      );
      this.changed(now);
    }
    this.history.push({ t: now, camera: this.camera! });
    while (this.history.length > 2 && now - this.history[0].t > 400) {
      this.history.shift();
    }
  }

  /**
   * Where the camera will be in `leadMs` if it keeps turning, panning and
   * zooming as it has over the last ~120 ms.
   */
  public predict(
    leadMs: number,
    now = performance.now(),
  ): UserCamera | undefined {
    const current = this.camera;
    if (current == null || !this.moving(now)) return current;
    const past = this.history.find((s) => now - s.t <= 120) ?? this.history[0];
    if (past == null || past.camera === current) return current;
    const dt = Math.max(now - past.t, 1);
    const k = Math.min(leadMs / dt, 20);

    const o0 = v3.sub(past.camera.position, past.camera.lookAt);
    const o1 = v3.sub(current.position, current.lookAt);
    const l0 = v3.len(o0);
    const l1 = v3.len(o1);
    const n0 = v3.normalize(o0);
    const n1 = v3.normalize(o1);
    const axisRaw = v3.cross(n0, n1);
    const angle = Math.atan2(v3.len(axisRaw), v3.dot(n0, n1));
    const axis = v3.normalize(axisRaw);
    const turn = Math.min(angle * k, Math.PI / 4);
    const rotated = v3.len(axisRaw) > 1e-9 ? v3.rotate(n1, axis, turn) : n1;
    const up =
      v3.len(axisRaw) > 1e-9 ? v3.rotate(current.up, axis, turn) : current.up;
    // Clamp zoom and pan prediction so rapid wheel/pan bursts cannot overshoot.
    const zoomFactor = Math.min(
      2,
      Math.max(0.5, Math.pow(l1 / Math.max(l0, 1e-9), k)),
    );
    const distance = l1 * zoomFactor;
    const rawPan = v3.scale(v3.sub(current.lookAt, past.camera.lookAt), k);
    const maxPan = Math.max(l1, 1e-6) * 0.5;
    const panLen = v3.len(rawPan);
    const pan = panLen > maxPan ? v3.scale(rawPan, maxPan / panLen) : rawPan;
    const lookAt = v3.add(current.lookAt, pan);
    return {
      position: v3.add(lookAt, v3.scale(rotated, distance)),
      lookAt,
      up,
      fovY: current.fovY,
    };
  }

  private changed(now = performance.now()): void {
    this.lastChangeAt = now;
  }

  private readonly handleDown = (e: PointerEvent): void => {
    if (this.camera == null) return;
    this.hasInteracted = true;
    this.element.setPointerCapture(e.pointerId);
    this.dragging = {
      x: e.clientX,
      y: e.clientY,
      pan: e.shiftKey || e.button === 2 || e.button === 1,
    };
    this.motion = undefined;
  };

  private readonly handleMove = (e: PointerEvent): void => {
    const drag = this.dragging;
    const camera = this.camera;
    if (drag == null || camera == null) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (drag.pan) {
      const offset = v3.sub(camera.position, camera.lookAt);
      const dir = v3.normalize(v3.scale(offset, -1));
      const right = v3.normalize(v3.cross(dir, camera.up));
      const up = v3.cross(right, dir);
      const perPixel =
        (2 * v3.len(offset) * Math.tan((camera.fovY * Math.PI) / 360)) /
        Math.max(this.element.clientHeight, 1);
      const shift = v3.add(
        v3.scale(right, -dx * perPixel),
        v3.scale(up, dy * perPixel),
      );
      this.camera = {
        ...camera,
        position: v3.add(camera.position, shift),
        lookAt: v3.add(camera.lookAt, shift),
      };
    } else {
      let next = orbit(
        camera,
        this.worldUp,
        (-dx * ROTATE_PER_PIXEL * 180) / Math.PI,
      );
      const offset = v3.sub(next.position, next.lookAt);
      const right = v3.normalize(v3.cross(next.up, offset));
      const pitched = v3.rotate(offset, right, -dy * ROTATE_PER_PIXEL);
      const pitchedUp = v3.rotate(next.up, right, -dy * ROTATE_PER_PIXEL);
      if (Math.abs(v3.dot(v3.normalize(pitched), this.worldUp)) < 0.995) {
        next = {
          ...next,
          position: v3.add(next.lookAt, pitched),
          up: pitchedUp,
        };
      }
      this.camera = next;
    }
    this.changed();
  };

  private readonly handleUp = (e: PointerEvent): void => {
    if (this.element.hasPointerCapture(e.pointerId)) {
      this.element.releasePointerCapture(e.pointerId);
    }
    this.dragging = undefined;
    this.changed();
  };

  private readonly handleWheel = (e: WheelEvent): void => {
    const camera = this.camera;
    if (camera == null) return;
    this.hasInteracted = true;
    e.preventDefault();
    const offset = v3.sub(camera.position, camera.lookAt);
    const scale = Math.exp(e.deltaY * 0.0015);
    this.camera = {
      ...camera,
      position: v3.add(camera.lookAt, v3.scale(offset, scale)),
    };
    this.changed();
  };
}

function orbit(camera: UserCamera, axis: Vec3, degrees: number): UserCamera {
  const angle = (degrees * Math.PI) / 180;
  const offset = v3.sub(camera.position, camera.lookAt);
  return {
    ...camera,
    position: v3.add(camera.lookAt, v3.rotate(offset, axis, angle)),
    up: v3.rotate(camera.up, axis, angle),
  };
}

export function orthogonalUp(dir: Vec3, up: Vec3): Vec3 {
  const right = v3.cross(dir, up);
  if (v3.len(right) < 1e-6) {
    return v3.normalize(v3.cross(v3.cross(dir, { x: 1, y: 0, z: 0 }), dir));
  }
  return v3.normalize(v3.cross(v3.normalize(right), dir));
}
