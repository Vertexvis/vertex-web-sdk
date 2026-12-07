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
  position: Vec3;
}

const WHEEL_IDLE_MS = 350;
const HISTORY_MS = 6000;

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
      this.history.push({ t: now, position: this.camera.position });
      while (this.history.length > 0 && now - this.history[0].t > HISTORY_MS) {
        this.history.shift();
      }
    }
    this.flush();
  }

  /**
   * How long ago the local camera was where `position` is: the age of the view
   * a keyframe shows. Undefined when the camera was never near that position.
   */
  public ageOfView(position: Vec3, now: number): number | undefined {
    let best: CameraSample | undefined;
    let bestDistance = Infinity;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const distance = v3.dist(this.history[i].position, position);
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
    this.enqueue(async () => {
      await this.api?.beginInteraction();
    });
  }

  private end(): void {
    if (!this.interacting) return;
    this.interacting = false;
    this.interactionEndedAt = performance.now();
    const camera = this.camera;
    const send = this.dirty;
    this.dirty = false;
    this.enqueue(async () => {
      if (send && camera != null) await this.send(camera);
      await this.api?.endInteraction();
    });
  }

  private flush(): void {
    if (
      !this.dirty ||
      this.sending ||
      !this.interacting ||
      this.camera == null
    ) {
      return;
    }
    const camera = this.camera;
    this.dirty = false;
    this.sending = true;
    this.enqueue(async () => {
      try {
        await this.send(camera);
      } finally {
        this.sending = false;
      }
    });
  }

  private async send(camera: LocalCamera): Promise<void> {
    this.camerasSent++;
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
