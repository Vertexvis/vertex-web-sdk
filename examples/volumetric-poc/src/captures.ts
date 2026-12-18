import type {
  ReceivedFrame,
  ReceivedOrthographicCamera,
  ReceivedPerspectiveCamera,
} from '@vertexvis/viewer';

import { type Box3, sphereOf, v3, type Vec3 } from './math';

export type CaptureKind = 'view' | 'overview' | 'focus' | 'tilted';
export type CaptureProjection = 'orthographic' | 'perspective';

export interface CaptureRequest {
  kind: CaptureKind;
  /** Projection to request from the server; defaults to `'orthographic'`. */
  projection?: CaptureProjection;
  /** Unit view direction. */
  dir: Vec3;
  up: Vec3;
  /** A point the capture should be centred on. */
  target: Vec3;
  /** World height of an orthographic capture's view (or target-plane height for perspective). */
  fovHeight: number;
  /** Eye position when `projection === 'perspective'`. */
  position?: Vec3;
  /** Vertical field of view in degrees when `projection === 'perspective'`. */
  fovY?: number;
  /** Fuse every `stride`-th pixel in each direction. */
  stride: number;
}

/**
 * An orthographic or perspective colour and linear-depth image with everything
 * needed to turn its pixels into world points:
 * - Orthographic: `origin + right * (x * halfW) + up * (y * halfH) + dir * (d * range)`
 * - Perspective:  `origin + right * (x * halfW * z) + up * (y * halfH * z) + dir * z`
 *   where `z = near + d * range`, `halfH = tan(fovY / 2)`, `halfW = halfH * aspect`.
 */
export interface Capture {
  id: string;
  request: CaptureRequest;
  projection: CaptureProjection;
  image: ImageBitmap;
  depth: Uint16Array;
  /** Size of the cropped image (and of the depth image). */
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  rect: { x: number; y: number; width: number; height: number };
  origin: Vec3;
  right: Vec3;
  up: Vec3;
  dir: Vec3;
  halfW: number;
  halfH: number;
  /** Near plane eye-Z for perspective captures; 0 for orthographic (baked into `origin`). */
  near: number;
  range: number;
  bounds: Box3;
  contentKey: string;
  sentAt: number;
  receivedAt: number;
  colorBytes: number;
  depthBytes: number;
  sequence: number;
  /** Share of the cropped image's pixels that have geometry. */
  coverage: number;
}

export interface ReferenceImage {
  image: ImageBitmap;
  frameWidth: number;
  frameHeight: number;
  rect: { x: number; y: number; width: number; height: number };
}

export type CaptureFailure =
  | 'timeout'
  | 'superseded'
  | 'no-depth'
  | 'partial'
  | 'not-orthographic'
  | 'not-perspective'
  | 'no-stream';

export interface FrameLogEntry {
  t: number;
  sequence: number;
  match: 'capture' | 'reference' | 'refinement' | 'other';
  partial: boolean;
  ownsDepth: boolean;
  /** Visible item count the frame's scene summary reports. */
  visible?: number;
  camera: 'orthographic' | 'perspective';
  frame: string;
  rect: string;
  image: string;
}

interface Pending {
  id: string;
  /** Set once the first frame arrives when waiting for the final one. */
  refinementId?: string;
  /** Depth buffer owned by an earlier partial frame of this same sequence. */
  depthBytes?: Uint8Array;
  request: CaptureRequest;
  sentAt: number;
  resolve: (result: Capture | CaptureFailure) => void;
  timer: number;
}

/** Unprojects one cropped-image pixel `(px, py)` with 16-bit depth `d` into world space. */
export function unprojectCapturePixel(
  capture: Pick<
    Capture,
    | 'projection'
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
  >,
  px: number,
  py: number,
  d: number,
  texelOffset: number,
): Vec3 {
  const fx =
    capture.rect.x + (px + texelOffset) * (capture.rect.width / capture.width);
  const fy =
    capture.rect.y +
    (py + texelOffset) * (capture.rect.height / capture.height);
  const x = (2 * fx) / capture.frameWidth - 1;
  const y = 1 - (2 * fy) / capture.frameHeight;
  const z =
    capture.projection === 'perspective'
      ? capture.near + (d / 65535) * capture.range
      : (d / 65535) * capture.range;
  const scale = capture.projection === 'perspective' ? z : 1;
  return v3.add(
    capture.origin,
    v3.add(
      v3.add(
        v3.scale(capture.right, x * capture.halfW * scale),
        v3.scale(capture.up, y * capture.halfH * scale),
      ),
      v3.scale(capture.dir, z),
    ),
  );
}

/**
 * During initial stream load the server can emit 1×1 partial frames while
 * scene geometry is still loading, with incomplete bounding boxes. Wait for
 * the first non-partial frame (or a geometry-bearing frame after a short grace
 * window) before locking the quantisation box and fitting the user's camera.
 */
export function isStartupFrameReady(
  frame: ReceivedFrame,
  elapsedSinceFirstMs: number,
  graceMs = 3000,
): boolean {
  if (!frame.partialFrame) return true;
  const { width, height } = frame.image.imageAttr.imageRect;
  if (width > 16 && height > 16 && elapsedSinceFirstMs >= 500) return true;
  return elapsedSinceFirstMs >= graceMs;
}

/**
 * Stable key for non-camera scene content. Excludes the volatile
 * `sceneViewSummary` (whose visible count flips at start-up) and rounds bounds
 * relative to scene extent so sub-millimetre float jitter does not trigger
 * spurious flushes. Note: `frame.scene.hasChanged` is true on every solicited
 * `replaceCamera` response, so it is only meaningful on unsolicited frames.
 */
export function sceneContentKey(frame: ReceivedFrame): string {
  const box = frame.scene.boundingBox;
  const size = v3.sub(box.max, box.min);
  const step = Math.max(Math.max(size.x, size.y, size.z) * 1e-3, 1e-3);
  const q = (n: number): number => Math.round(n / step);
  return JSON.stringify({
    bounds: [
      q(box.min.x),
      q(box.min.y),
      q(box.min.z),
      q(box.max.x),
      q(box.max.y),
      q(box.max.z),
    ],
    crossSection: frame.scene.crossSection,
    modelView: frame.scene.modelViewId,
  });
}

/**
 * Sends orthographic capture cameras through the viewer's stream and pairs
 * each with the frame that answers it, by frame correlation ID.
 */
export class CaptureClient {
  public onUnsolicited?: (frame: ReceivedFrame) => void;
  public timeoutMs = 4000;
  public sent = 0;
  public received = 0;
  public failed = 0;
  public bytes = 0;
  public refinementFrames = 0;
  public unsolicitedFrames = 0;
  public lastLatencyMs = 0;
  /** Wait for the final (temporally refined) frame instead of the first. */
  public waitForFinal = false;
  /** Why the last capture could not be decoded. */
  public lastError?: string;
  public readonly frameLog: FrameLogEntry[] = [];

  private pending?: Pending;
  private reference?: {
    id: string;
    resolve: (result: ReferenceImage | CaptureFailure) => void;
    timer: number;
  };
  private readonly refinementIds = new Set<string>();
  private lastDepthBytes?: Uint8Array;

  public constructor(private readonly viewer: HTMLVertexViewerElement) {}

  public get busy(): boolean {
    return this.pending != null || this.reference != null;
  }

  /** Cancels any in-flight capture or reference request (e.g. before a lighting toggle). */
  public cancel(): void {
    this.pending?.resolve('superseded');
    this.reference?.resolve('superseded');
  }

  public request(
    request: CaptureRequest,
    bounds: Box3,
  ): Promise<Capture | CaptureFailure> {
    const stream = this.viewer.stream;
    if (stream == null) return Promise.resolve('no-stream');
    this.pending?.resolve('superseded');

    const isPerspective =
      request.projection === 'perspective' &&
      request.position != null &&
      request.fovY != null;

    // The SDK derives an orthographic frame's near and far planes from the
    // bounding sphere around a look-at on the plane through the sphere's
    // centre. Sending the look-at already on that plane keeps the server's
    // depth range and the frame's camera in agreement.
    const sphere = sphereOf(bounds);
    const dir = v3.normalize(request.dir);
    const lookAt = isPerspective
      ? request.target
      : v3.add(
          request.target,
          v3.scale(dir, v3.dot(v3.sub(sphere.center, request.target), dir)),
        );
    const id = crypto.randomUUID();

    return new Promise((resolve) => {
      const pending: Pending = {
        id,
        request,
        sentAt: performance.now(),
        resolve: (result) => {
          window.clearTimeout(pending.timer);
          if (this.pending === pending) this.pending = undefined;
          if (typeof result === 'string') this.failed++;
          resolve(result);
        },
        timer: window.setTimeout(
          () => pending.resolve('timeout'),
          this.timeoutMs,
        ),
      };
      this.pending = pending;
      this.sent++;
      const cameraPayload = isPerspective
        ? {
            perspective: {
              position: request.position!,
              lookAt,
              up: request.up,
              fovY: { value: request.fovY! },
            },
            position: request.position!,
            lookAt,
            up: request.up,
          }
        : {
            orthographic: {
              viewVector: v3.scale(dir, sphere.radius),
              lookAt,
              up: request.up,
              fovHeight: request.fovHeight,
            },
          };
      stream
        .replaceCamera(
          {
            camera: cameraPayload,
            frameCorrelationId: { value: id },
          },
          false,
        )
        .catch(() => undefined);
    });
  }

  /** A perspective frame of `camera`, as the server would draw it today. */
  public requestReference(camera: {
    position: Vec3;
    lookAt: Vec3;
    up: Vec3;
    fovY: number;
  }): Promise<ReferenceImage | CaptureFailure> {
    const stream = this.viewer.stream;
    if (stream == null) return Promise.resolve('no-stream');
    this.reference?.resolve('superseded');
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const reference = {
        id,
        resolve: (result: ReferenceImage | CaptureFailure) => {
          window.clearTimeout(reference.timer);
          if (this.reference === reference) this.reference = undefined;
          resolve(result);
        },
        timer: window.setTimeout(
          () => reference.resolve('timeout'),
          this.timeoutMs,
        ),
      };
      this.reference = reference;
      const { position, lookAt, up } = camera;
      stream
        .replaceCamera(
          {
            camera: {
              perspective: {
                position,
                lookAt,
                up,
                fovY: { value: camera.fovY },
              },
              position,
              lookAt,
              up,
            },
            frameCorrelationId: { value: id },
          },
          false,
        )
        .catch(() => undefined);
    });
  }

  public ingest(frame: ReceivedFrame): void {
    const depthBytes = frame.depthBufferBytes;
    // The SDK hands a frame that came without depth the previous frame's
    // depth bytes, so a depth image belongs to a frame only if it is new.
    const ownsDepth = depthBytes != null && depthBytes !== this.lastDepthBytes;
    if (depthBytes != null) this.lastDepthBytes = depthBytes;

    const pending = this.pending;
    const reference = this.reference;
    const isCapture =
      pending != null &&
      (frame.correlationIds.includes(pending.id) ||
        (pending.refinementId != null &&
          frame.temporalRefinementCorrelationId === pending.refinementId));
    const isReference =
      reference != null && frame.correlationIds.includes(reference.id);
    this.log(
      frame,
      isCapture
        ? 'capture'
        : isReference
          ? 'reference'
          : this.refinementIds.has(frame.temporalRefinementCorrelationId)
            ? 'refinement'
            : 'other',
      ownsDepth,
    );

    if (isReference && reference != null) {
      if (frame.temporalRefinementCorrelationId !== '') {
        this.refinementIds.add(frame.temporalRefinementCorrelationId);
      }
      this.reference = undefined;
      const attr = frame.image.imageAttr;
      void createImageBitmap(
        new Blob([frame.image.imageBytes as BlobPart], { type: 'image/jpeg' }),
      ).then(
        (image) =>
          reference.resolve({
            image,
            frameWidth: attr.frameDimensions.width,
            frameHeight: attr.frameDimensions.height,
            rect: { ...attr.imageRect },
          }),
        () => reference.resolve('no-depth'),
      );
      return;
    }

    if (isCapture && pending != null) {
      if (frame.temporalRefinementCorrelationId !== '') {
        this.refinementIds.add(frame.temporalRefinementCorrelationId);
      }
      if (ownsDepth) {
        pending.depthBytes = depthBytes;
      }
      if (this.waitForFinal && frame.partialFrame) {
        if (frame.temporalRefinementCorrelationId !== '') {
          pending.refinementId = frame.temporalRefinementCorrelationId;
        } else {
          pending.resolve('partial');
        }
        return;
      }
      // ViewerStream reuses Frame 1's depthBufferBytes reference on subsequent
      // temporal refinement frames of the same sequence; accept that reference
      // when an earlier partial frame of this capture owned fresh depth.
      const hasDepth =
        ownsDepth ||
        (pending.depthBytes != null && depthBytes === pending.depthBytes);
      const wantPerspective = pending.request.projection === 'perspective';
      if (wantPerspective && !frame.scene.camera.isPerspective()) {
        pending.resolve('not-perspective');
      } else if (!wantPerspective && !frame.scene.camera.isOrthographic()) {
        pending.resolve('not-orthographic');
      } else if (!hasDepth) {
        pending.resolve('no-depth');
      } else {
        this.pending = undefined;
        void this.decode(frame, pending).then(
          (capture) => pending.resolve(capture),
          (error) => {
            this.lastError = String(error);
            pending.resolve('no-depth');
          },
        );
      }
      return;
    }

    if (this.refinementIds.has(frame.temporalRefinementCorrelationId)) {
      this.refinementFrames++;
      return;
    }
    this.unsolicitedFrames++;
    this.onUnsolicited?.(frame);
  }

  private log(
    frame: ReceivedFrame,
    match: FrameLogEntry['match'],
    ownsDepth: boolean,
  ): void {
    const attr = frame.image.imageAttr;
    this.frameLog.push({
      t: performance.now(),
      sequence: frame.sequenceNumber,
      match,
      partial: frame.partialFrame,
      ownsDepth,
      visible: frame.scene.sceneViewSummary.visibleSummary?.count,
      camera: frame.scene.camera.isOrthographic()
        ? 'orthographic'
        : 'perspective',
      frame: `${attr.frameDimensions.width}x${attr.frameDimensions.height}`,
      rect: `${attr.imageRect.x},${attr.imageRect.y} ${attr.imageRect.width}x${attr.imageRect.height}`,
      image: `scale ${attr.imageScale}`,
    });
    if (this.frameLog.length > 400) this.frameLog.shift();
  }

  /**
   * Turns a frame nobody asked for into a capture, such as the frame a
   * session starts with, which already shows the user's first view.
   */
  public adopt(
    frame: ReceivedFrame,
    kind: CaptureRequest['kind'],
  ): Promise<Capture> | undefined {
    const camera = frame.scene.camera;
    if (frame.depthBufferBytes == null) return undefined;
    if (camera.isOrthographic()) {
      const ortho = camera as ReceivedOrthographicCamera;
      return this.decode(frame, {
        id: crypto.randomUUID(),
        request: {
          kind,
          projection: 'orthographic',
          dir: v3.normalize(ortho.direction),
          up: ortho.up,
          target: ortho.lookAt,
          fovHeight: 2 * ortho.top,
          stride: 1,
        },
        sentAt: performance.now(),
      });
    }
    if (camera.isPerspective()) {
      const persp = camera as ReceivedPerspectiveCamera;
      const dist = v3.dist(persp.position, persp.lookAt);
      return this.decode(frame, {
        id: crypto.randomUUID(),
        request: {
          kind,
          projection: 'perspective',
          dir: v3.normalize(persp.direction),
          up: persp.up,
          target: persp.lookAt,
          position: persp.position,
          fovY: persp.fovY,
          fovHeight: 2 * dist * Math.tan((persp.fovY * Math.PI) / 360),
          stride: 1,
        },
        sentAt: performance.now(),
      });
    }
    return undefined;
  }

  private async decode(
    frame: ReceivedFrame,
    pending: Pick<Pending, 'id' | 'request' | 'sentAt'>,
  ): Promise<Capture> {
    const camera = frame.scene.camera;
    const isPerspective = camera.isPerspective();
    const attr = frame.image.imageAttr;
    const [image, depthBuffer] = await Promise.all([
      createImageBitmap(
        new Blob([frame.image.imageBytes as BlobPart], { type: 'image/jpeg' }),
      ),
      frame.depthBuffer(),
    ]);
    if (depthBuffer == null) throw new Error('No depth');
    const rect = {
      x: attr.imageRect.x,
      y: attr.imageRect.y,
      width: attr.imageRect.width,
      height: attr.imageRect.height,
    };
    const depth = depthBuffer.pixels;
    if (depth.length !== rect.width * rect.height) {
      throw new Error('Depth image does not match the image rectangle');
    }

    const dir = v3.normalize(camera.direction);
    const right = v3.normalize(v3.cross(dir, camera.up));
    const up = v3.cross(right, dir);
    let covered = 0;
    for (let i = 0; i < depth.length; i++) {
      if (depth[i] !== 0xffff) covered++;
    }

    const receivedAt = performance.now();
    this.received++;
    this.lastLatencyMs = receivedAt - pending.sentAt;
    const colorBytes = frame.image.imageBytes.byteLength;
    const depthBytes = frame.depthBufferBytes?.byteLength ?? 0;
    this.bytes += colorBytes + depthBytes;

    let origin: Vec3;
    let halfW: number;
    let halfH: number;
    let near: number;
    if (isPerspective) {
      const persp = camera as ReceivedPerspectiveCamera;
      origin = persp.position;
      halfH = Math.tan((persp.fovY * Math.PI) / 360);
      halfW = halfH * persp.aspectRatio;
      near = persp.near;
    } else {
      const ortho = camera as ReceivedOrthographicCamera;
      origin = v3.add(ortho.lookAt, v3.scale(dir, ortho.near));
      halfW = ortho.right;
      halfH = ortho.top;
      near = 0;
    }

    return {
      id: pending.id,
      request: pending.request,
      projection: isPerspective ? 'perspective' : 'orthographic',
      image,
      depth,
      width: rect.width,
      height: rect.height,
      frameWidth: attr.frameDimensions.width,
      frameHeight: attr.frameDimensions.height,
      rect,
      origin,
      right,
      up,
      dir,
      halfW,
      halfH,
      near,
      range: camera.far - camera.near,
      bounds: frame.scene.boundingBox,
      contentKey: sceneContentKey(frame),
      sentAt: pending.sentAt,
      receivedAt,
      colorBytes,
      depthBytes,
      sequence: frame.sequenceNumber,
      coverage: covered / Math.max(depth.length, 1),
    };
  }
}
