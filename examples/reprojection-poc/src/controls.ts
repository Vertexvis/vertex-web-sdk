import type { InteractionHandler } from '@vertexvis/viewer';

import { type Vec3, v3 } from './math';

/** The SDK passes this to interaction handlers but does not export its name. */
export type InteractionApi = Parameters<InteractionHandler['initialize']>[1];

/** A perspective look-at camera the browser owns between server frames. */
export interface LocalCamera {
  position: Vec3;
  lookAt: Vec3;
  up: Vec3;
  fovY: number;
}

export type AutoMotion =
  | { kind: 'off' }
  | { kind: 'orbit'; degreesPerSecond: number }
  | { kind: 'swing'; degreesPerSecond: number; amplitude: number };

interface CameraSample {
  t: number;
  camera: LocalCamera;
}

/**
 * How the camera moved between two moments, as the parts a drag is made of:
 * a turn of the eye about the look-at point (a rotation vector), a shift of
 * the look-at point (in eye distances) and a change of distance (as a log).
 */
interface Motion {
  turn: Vec3;
  shift: Vec3;
  zoom: number;
}

/** A prediction waiting for the moment it was made for. */
interface Forecast {
  due: number;
  from: LocalCamera;
  recent: Motion;
  earlier: Motion;
}

interface SentCamera {
  t: number;
  position: Vec3;
  timed: boolean;
}

const WHEEL_IDLE_MS = 350;
const HISTORY_MS = 6000;
const VIEW_AGE_WINDOW_MS = 2000;
/**
 * The prediction is built from the camera's motion over the last stretch of
 * this length and over the one before it.
 */
const STRETCH_MS = 60;
/** How long the outcome of a prediction counts towards the weights. */
const LEARNING_MS = 3000;
/** Pull of the weights towards plain extrapolation, as a share of the evidence. */
const PRIOR = 0.05;
const MAX_LEAD_MS = 500;
/** Round trips the typical one is the median of. */
const ROUND_TRIP_SAMPLES = 9;
const MAX_PREDICTED_TURN = Math.PI / 6;

/**
 * Moves a local camera from pointer input (or a scripted motion) on every
 * display frame, and forwards it to the server through the SDK's public
 * `InteractionApi` exactly as a custom interaction handler would. The server
 * is told about every camera; what is drawn never waits for it.
 */
export class CameraController {
  public camera?: LocalCamera;
  public interacting = false;
  public interactionEndedAt = 0;
  /** The camera the current interaction started from. */
  public startedFrom?: LocalCamera;
  /** Camera updates handed to the SDK since the page loaded. */
  public camerasSent = 0;
  /**
   * Ask the server for the view the camera is heading for, not the one it has
   * now. A frame takes `roundTripMs` to come back, by which time the camera
   * has moved on, and is then shown until the next one is ready. Asking ahead
   * by the round trip plus half the time between keyframes puts each keyframe
   * in the middle of the views it is warped to.
   */
  public predict = false;
  /**
   * How much of the last stretch of motion, and of the one before it, the
   * prediction carries on. Equal halves is plain extrapolation, which is right
   * for a steady orbit and overshoots a drag that keeps changing. The weights
   * are the ones that would have best predicted the last few seconds.
   */
  public weights: [number, number] = [0.5, 0.5];
  /** Learn `weights` from how earlier predictions turned out. */
  public adaptive = true;
  /**
   * Typical time from sending a camera to having its keyframe ready, while
   * the camera moves.
   */
  public roundTripMs?: number;
  /** Smoothed time between keyframes while the camera moves. */
  public keyframeIntervalMs?: number;

  private api?: InteractionApi;
  private queue: Promise<void> = Promise.resolve();
  private dirty = false;
  private sending = false;
  private pointer?: { id: number; x: number; y: number; pan: boolean };
  private wheelTimer?: number;
  private motion: AutoMotion = { kind: 'off' };
  private motionState?: {
    axis: Vec3;
    centre: Vec3;
    lastT: number;
    startT: number;
    lastAngle: number;
  };
  private readonly history: CameraSample[] = [];
  private readonly sent: SentCamera[] = [];
  private readonly roundTrips: number[] = [];
  private readonly forecasts: Forecast[] = [];
  /** Sums of the least-squares fit of `weights`, fading with time. */
  private readonly evidence = { rr: 0, re: 0, ee: 0, ry: 0, ey: 0, t: 0 };
  /** The camera the server was last given. */
  private lastSent?: LocalCamera;
  private lastKeyframeAt = 0;

  public constructor(
    private readonly element: HTMLElement,
    private readonly sceneCentre: () => Vec3 | undefined,
  ) {
    element.addEventListener('pointerdown', this.handlePointerDown);
    element.addEventListener('pointermove', this.handlePointerMove);
    element.addEventListener('pointerup', this.handlePointerUp);
    element.addEventListener('pointercancel', this.handlePointerUp);
    element.addEventListener('wheel', this.handleWheel, { passive: false });
    element.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  public setApi(api: InteractionApi): void {
    this.api = api;
  }

  public get autoMotion(): AutoMotion {
    return this.motion;
  }

  public setAutoMotion(motion: AutoMotion): void {
    this.motion = motion;
    this.motionState = undefined;
    if (motion.kind === 'off') {
      if (this.pointer == null) this.end();
    } else {
      this.begin();
    }
  }

  /** Replaces the local camera, as one interaction step. */
  public moveTo(camera: LocalCamera): void {
    this.begin();
    this.camera = camera;
    this.dirty = true;
  }

  public finishMove(): void {
    if (this.pointer == null && this.motion.kind === 'off') this.end();
  }

  /** Advances any scripted motion and sends the newest camera to the server. */
  public update(now: number): void {
    if (this.camera != null && this.motion.kind !== 'off' && this.interacting) {
      this.advanceMotion(now);
    }
    if (this.camera != null) {
      this.history.push({ t: now, camera: this.camera });
      while (this.history.length > 0 && now - this.history[0].t > HISTORY_MS) {
        this.history.shift();
      }
      if (this.interacting && this.predict) this.learn(now);
    }
    this.flush(now);
  }

  /** How far ahead of the camera the server is being asked to draw. */
  public get leadMs(): number {
    if (!this.predict || this.roundTripMs == null) return 0;
    return Math.min(
      this.roundTripMs + (this.keyframeIntervalMs ?? 0) / 2,
      MAX_LEAD_MS,
    );
  }

  /**
   * Call when a keyframe is ready to draw. Times the round trip of the camera
   * update the keyframe was drawn for.
   */
  public noteKeyframe(position: Vec3, now: number): void {
    // Frames that follow the end of an interaction are refined at leisure and
    // say nothing about how long a frame takes while the camera moves.
    if (this.camera == null || !this.interacting) return;
    const interval = now - this.lastKeyframeAt;
    this.lastKeyframeAt = now;
    if (interval < 1000) {
      this.keyframeIntervalMs =
        this.keyframeIntervalMs == null
          ? interval
          : this.keyframeIntervalMs +
            0.2 * (interval - this.keyframeIntervalMs);
    }
    const tolerance = v3.dist(this.camera.position, this.camera.lookAt) * 1e-4;
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const sent = this.sent[i];
      if (v3.dist(sent.position, position) >= tolerance) continue;
      // A camera that is held still gets several frames; only the first
      // measures the round trip.
      if (sent.timed) return;
      sent.timed = true;
      this.roundTrips.push(now - sent.t);
      if (this.roundTrips.length > ROUND_TRIP_SAMPLES) this.roundTrips.shift();
      const sorted = [...this.roundTrips].sort((a, b) => a - b);
      this.roundTripMs = sorted[sorted.length >> 1];
      return;
    }
  }

  /**
   * How long ago the local camera was where `position` is: the age of the view
   * a keyframe shows. Undefined when the camera was never near that position.
   */
  public ageOfView(position: Vec3, now: number): number | undefined {
    let best: CameraSample | undefined;
    let bestDistance = Infinity;
    for (let i = this.history.length - 1; i >= 0; i--) {
      // A camera that swings back passes the same place twice.
      if (now - this.history[i].t > VIEW_AGE_WINDOW_MS) break;
      const distance = v3.dist(this.history[i].camera.position, position);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = this.history[i];
      }
    }
    if (best == null || this.camera == null) return undefined;
    const scale = v3.dist(this.camera.position, this.camera.lookAt);
    return bestDistance < scale * 0.02 ? now - best.t : undefined;
  }

  private begin(): void {
    if (this.interacting) return;
    this.interacting = true;
    this.startedFrom = this.camera;
    this.lastKeyframeAt = 0;
    this.forecasts.length = 0;
    this.lastSent = this.camera;
    this.enqueue(async () => {
      await this.api?.beginInteraction();
    });
  }

  private end(): void {
    if (!this.interacting) return;
    this.interacting = false;
    this.interactionEndedAt = performance.now();
    const camera = this.camera;
    // The last camera sent may have been a prediction; the interaction has to
    // end on the camera that is actually shown.
    const send =
      this.dirty ||
      (camera != null &&
        this.lastSent != null &&
        !sameCamera(camera, this.lastSent));
    this.dirty = false;
    this.lastSent = camera;
    this.enqueue(async () => {
      if (send && camera != null) await this.send(camera);
      await this.api?.endInteraction();
    });
  }

  private flush(now: number): void {
    if (this.sending || !this.interacting || this.camera == null) return;
    const camera = this.predicted(now);
    // A prediction keeps changing for a moment after the camera stops, and
    // has to be followed by the camera itself.
    const stale =
      this.predict &&
      this.lastSent != null &&
      !sameCamera(camera, this.lastSent);
    if (!this.dirty && !stale) return;
    this.dirty = false;
    this.lastSent = camera;
    this.sending = true;
    this.enqueue(async () => {
      try {
        await this.send(camera);
      } finally {
        this.sending = false;
      }
    });
  }

  /** Where the camera is expected to be `leadMs` from now. */
  private predicted(now: number): LocalCamera {
    const camera = this.camera as LocalCamera;
    const lead = this.leadMs;
    const stretches = lead > 0 ? this.stretches(now, lead) : undefined;
    if (stretches == null) return camera;

    const [recent, earlier] = this.adaptive ? this.weights : [0.5, 0.5];
    let motion = combine(stretches.recent, recent, stretches.earlier, earlier);
    // Never further than the faster of the two stretches carried on.
    const limit = Math.max(size(stretches.recent), size(stretches.earlier));
    const amount = size(motion);
    if (amount < 1e-9) return camera;
    if (amount > limit) motion = combine(motion, limit / amount, motion, 0);

    const offset = v3.sub(camera.position, camera.lookAt);
    const angle = v3.len(motion.turn);
    let turned = offset;
    let up = camera.up;
    if (angle > 1e-7) {
      const axis = v3.scale(motion.turn, 1 / angle);
      const turn = Math.min(angle, MAX_PREDICTED_TURN);
      turned = v3.rotate(offset, axis, turn);
      up = v3.rotate(up, axis, turn);
    }
    const stretch = Math.min(2, Math.max(0.5, Math.exp(motion.zoom)));
    const lookAt = v3.add(
      camera.lookAt,
      v3.scale(motion.shift, v3.len(offset)),
    );
    return {
      ...camera,
      position: v3.add(lookAt, v3.scale(turned, stretch)),
      lookAt,
      up,
    };
  }

  /**
   * The camera's motion over the last stretch and over the one before it,
   * each scaled to what it would amount to over `lead`.
   */
  private stretches(
    now: number,
    lead: number,
  ): { recent: Motion; earlier: Motion } | undefined {
    const camera = this.camera as LocalCamera;
    const middle = this.cameraAt(now - STRETCH_MS);
    const start = this.cameraAt(now - 2 * STRETCH_MS);
    if (middle == null || start == null) return undefined;
    const ahead = lead / STRETCH_MS;
    return {
      recent: scaled(motionBetween(middle, camera), ahead),
      earlier: scaled(motionBetween(start, middle), ahead),
    };
  }

  /** The local camera at an earlier moment, between the recorded ones. */
  private cameraAt(t: number): LocalCamera | undefined {
    const history = this.history;
    for (let i = history.length - 1; i > 0; i--) {
      const before = history[i - 1];
      if (before.t > t) continue;
      const after = history[i];
      const span = after.t - before.t;
      const f = span > 0 ? Math.min(1, (t - before.t) / span) : 1;
      const mix = (a: Vec3, b: Vec3): Vec3 =>
        v3.add(a, v3.scale(v3.sub(b, a), f));
      return {
        ...after.camera,
        position: mix(before.camera.position, after.camera.position),
        lookAt: mix(before.camera.lookAt, after.camera.lookAt),
      };
    }
    return undefined;
  }

  /**
   * Notes what would be predicted now, and scores the predictions whose
   * moment has come against what the camera actually did.
   */
  private learn(now: number): void {
    const camera = this.camera as LocalCamera;
    const lead = this.leadMs;
    const stretches = lead > 0 ? this.stretches(now, lead) : undefined;
    if (stretches != null) {
      this.forecasts.push({ due: now + lead, from: camera, ...stretches });
    }

    const sums = this.evidence;
    const fade = Math.exp(-(now - sums.t) / LEARNING_MS);
    sums.t = now;
    sums.rr *= fade;
    sums.re *= fade;
    sums.ee *= fade;
    sums.ry *= fade;
    sums.ey *= fade;
    while (this.forecasts.length > 0 && this.forecasts[0].due <= now) {
      const forecast = this.forecasts.shift() as Forecast;
      const reached = this.cameraAt(forecast.due);
      if (reached == null) continue;
      const actual = motionBetween(forecast.from, reached);
      sums.rr += dot(forecast.recent, forecast.recent);
      sums.re += dot(forecast.recent, forecast.earlier);
      sums.ee += dot(forecast.earlier, forecast.earlier);
      sums.ry += dot(forecast.recent, actual);
      sums.ey += dot(forecast.earlier, actual);
    }

    const prior = (PRIOR * (sums.rr + sums.ee)) / 2;
    const a = sums.rr + prior;
    const d = sums.ee + prior;
    const determinant = a * d - sums.re * sums.re;
    if (!(prior > 1e-12) || !(determinant > 0)) {
      this.weights = [0.5, 0.5];
      return;
    }
    const y1 = sums.ry + prior / 2;
    const y2 = sums.ey + prior / 2;
    this.weights = [
      (d * y1 - sums.re * y2) / determinant,
      (a * y2 - sums.re * y1) / determinant,
    ];
  }

  private async send(camera: LocalCamera): Promise<void> {
    this.camerasSent++;
    this.sent.push({
      t: performance.now(),
      position: camera.position,
      timed: false,
    });
    if (this.sent.length > 240) this.sent.splice(0, 120);
    await this.api?.transformCamera(({ camera: sdkCamera }) =>
      sdkCamera.update({
        position: camera.position,
        lookAt: camera.lookAt,
        up: camera.up,
      }),
    );
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error) => {
      console.warn('Camera update failed', error);
    });
  }

  private basis(camera: LocalCamera): { dir: Vec3; right: Vec3; up: Vec3 } {
    const dir = v3.normalize(v3.sub(camera.lookAt, camera.position));
    const right = v3.normalize(v3.cross(dir, camera.up));
    return { dir, right, up: v3.cross(right, dir) };
  }

  private orbit(dx: number, dy: number): void {
    if (this.camera == null) return;
    const { right, up } = this.basis(this.camera);
    const k = (1.5 * Math.PI) / this.element.clientHeight;
    const offset = v3.sub(this.camera.position, this.camera.lookAt);
    const yawed = v3.rotate(offset, up, -dx * k);
    const yawedRight = v3.rotate(right, up, -dx * k);
    const pitched = v3.rotate(yawed, yawedRight, -dy * k);
    this.camera = {
      ...this.camera,
      position: v3.add(this.camera.lookAt, pitched),
      up: v3.rotate(up, yawedRight, -dy * k),
    };
    this.dirty = true;
  }

  private pan(dx: number, dy: number): void {
    if (this.camera == null) return;
    const { right, up } = this.basis(this.camera);
    const distance = v3.dist(this.camera.position, this.camera.lookAt);
    const perPixel =
      (2 * distance * Math.tan((this.camera.fovY * Math.PI) / 360)) /
      this.element.clientHeight;
    const shift = v3.add(
      v3.scale(right, -dx * perPixel),
      v3.scale(up, dy * perPixel),
    );
    this.camera = {
      ...this.camera,
      position: v3.add(this.camera.position, shift),
      lookAt: v3.add(this.camera.lookAt, shift),
    };
    this.dirty = true;
  }

  private dolly(deltaY: number): void {
    if (this.camera == null) return;
    const offset = v3.sub(this.camera.position, this.camera.lookAt);
    this.camera = {
      ...this.camera,
      position: v3.add(
        this.camera.lookAt,
        v3.scale(offset, Math.exp(deltaY * 0.001)),
      ),
    };
    this.dirty = true;
  }

  private advanceMotion(now: number): void {
    if (this.camera == null || this.motion.kind === 'off') return;
    if (this.motionState == null) {
      this.motionState = {
        axis: this.basis(this.camera).up,
        centre: this.sceneCentre() ?? this.camera.lookAt,
        lastT: now,
        startT: now,
        lastAngle: 0,
      };
      return;
    }
    const state = this.motionState;
    const speed = (this.motion.degreesPerSecond * Math.PI) / 180;
    let delta: number;
    if (this.motion.kind === 'orbit') {
      delta = (speed * (now - state.lastT)) / 1000;
    } else {
      const amplitude = (this.motion.amplitude * Math.PI) / 180;
      const angle =
        amplitude *
        Math.sin((speed / amplitude) * ((now - state.startT) / 1000));
      delta = angle - state.lastAngle;
      state.lastAngle = angle;
    }
    state.lastT = now;

    const turn = (p: Vec3): Vec3 =>
      v3.add(
        state.centre,
        v3.rotate(v3.sub(p, state.centre), state.axis, delta),
      );
    this.camera = {
      ...this.camera,
      position: turn(this.camera.position),
      lookAt: turn(this.camera.lookAt),
      up: v3.rotate(this.camera.up, state.axis, delta),
    };
    this.dirty = true;
  }

  private handlePointerDown = (event: PointerEvent): void => {
    if (this.camera == null || this.pointer != null) return;
    this.element.setPointerCapture(event.pointerId);
    this.pointer = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      pan: event.button !== 0 || event.shiftKey,
    };
    this.begin();
  };

  private handlePointerMove = (event: PointerEvent): void => {
    if (this.pointer == null || event.pointerId !== this.pointer.id) return;
    const dx = event.clientX - this.pointer.x;
    const dy = event.clientY - this.pointer.y;
    this.pointer.x = event.clientX;
    this.pointer.y = event.clientY;
    if (this.pointer.pan) {
      this.pan(dx, dy);
    } else {
      this.orbit(dx, dy);
    }
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (this.pointer == null || event.pointerId !== this.pointer.id) return;
    this.pointer = undefined;
    if (this.motion.kind === 'off' && this.wheelTimer == null) this.end();
  };

  private handleWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (this.camera == null) return;
    this.begin();
    this.dolly(event.deltaY);
    window.clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      this.wheelTimer = undefined;
      if (this.pointer == null && this.motion.kind === 'off') this.end();
    }, WHEEL_IDLE_MS);
  };
}

function motionBetween(a: LocalCamera, b: LocalCamera): Motion {
  const before = v3.sub(a.position, a.lookAt);
  const after = v3.sub(b.position, b.lookAt);
  const lengthBefore = v3.len(before);
  const length = v3.len(after);
  if (lengthBefore <= 0 || length <= 0) return STILL;
  const normal = v3.cross(before, after);
  const sine = v3.len(normal);
  const angle = Math.atan2(sine, v3.dot(before, after));
  return {
    turn:
      sine > 0 && angle > 1e-9 ? v3.scale(normal, angle / sine) : STILL.turn,
    shift: v3.scale(v3.sub(b.lookAt, a.lookAt), 1 / length),
    zoom: Math.log(length / lengthBefore),
  };
}

const STILL: Motion = {
  turn: { x: 0, y: 0, z: 0 },
  shift: { x: 0, y: 0, z: 0 },
  zoom: 0,
};

function scaled(motion: Motion, by: number): Motion {
  return combine(motion, by, motion, 0);
}

function combine(a: Motion, wa: number, b: Motion, wb: number): Motion {
  return {
    turn: v3.add(v3.scale(a.turn, wa), v3.scale(b.turn, wb)),
    shift: v3.add(v3.scale(a.shift, wa), v3.scale(b.shift, wb)),
    zoom: a.zoom * wa + b.zoom * wb,
  };
}

function dot(a: Motion, b: Motion): number {
  return v3.dot(a.turn, b.turn) + v3.dot(a.shift, b.shift) + a.zoom * b.zoom;
}

function size(motion: Motion): number {
  return Math.sqrt(dot(motion, motion));
}

function sameCamera(a: LocalCamera, b: LocalCamera): boolean {
  if (a === b) return true;
  const tolerance = v3.dist(a.position, a.lookAt) * 1e-9;
  return (
    v3.dist(a.position, b.position) <= tolerance &&
    v3.dist(a.lookAt, b.lookAt) <= tolerance &&
    v3.dist(a.up, b.up) <= 1e-9
  );
}
