import type { ReceivedFrame } from '@vertexvis/viewer';

import { type CameraModel, cameraModel, sameView } from './camera';
import { v3 } from './math';
import { buildMesh, chooseStep } from './mesh';
import type {
  GpuKeyframe,
  ImageGeometry,
  KeyframeDepth,
  WarpRenderer,
} from './renderer';

const NO_GEOMETRY = 65535;
/** Texels read for the background colour, and their distance from geometry. */
const PROBES = 12;
const CLEARANCE = 12;

export interface Keyframe {
  /**
   * The server's sequence number. It was seen to go backwards once, so frames
   * are ordered by arrival instead.
   */
  readonly seq: number;
  /** Order of arrival in this page. */
  readonly arrival: number;
  readonly receivedAt: number;
  readonly usedAt: number;
  readonly camera: CameraModel;
  readonly geometry: ImageGeometry;
  readonly gpu: GpuKeyframe;
  readonly image: ImageBitmap;
  readonly depth?: KeyframeDepth;
  /** Where the depth sits in the frame it was rendered for. */
  readonly depthGeometry: ImageGeometry;
  /** Set when the depth was taken from an earlier frame of the same view. */
  readonly depthFromSeq?: number;
  readonly background: [number, number, number];
  readonly partial: boolean;
  /** Rendered for a camera that local input was moving at the time. */
  readonly interactive: boolean;
  readonly jpegBytes: number;
  /** Changes whenever the frames report different scene contents. */
  readonly sceneEpoch: number;
  /** Why this keyframe carries no usable depth, if it does not. */
  readonly depthProblem?: string;
  /** How old the view was when the frame arrived, if it was a local view. */
  readonly viewAgeAtArrival?: number;
  /** Time spent decoding the image and depth and building the mesh. */
  readonly prepareMs: number;
}

/** One row per frame the SDK delivered, whether or not it was used. */
export interface FrameRecord {
  seq: number;
  t: number;
  interactive: boolean;
  used: boolean;
  frameWidth: number;
  frameHeight: number;
  imageWidth: number;
  imageHeight: number;
  jpegBytes: number;
  /** Depth bytes the SDK exposes on the frame; may be a reused older buffer. */
  sdkDepthBytes: number | null;
  /** Depth bytes actually present in the server's message for this frame. */
  wireDepthBytes?: number | null;
  /** The frame whose depth this frame carries, as far as can be told. */
  depthFromSeq?: number;
  viewAgeAtArrival?: number;
  partial: boolean;
  /** The server's `hasChanged` flag, which camera moves also set. */
  sceneChanged: boolean;
  /** What the frame says about the scene's contents differs from before. */
  contentChanged: boolean;
}

interface DepthOwner {
  seq: number;
  arrival: number;
  geometry: ImageGeometry;
  camera: CameraModel;
  sceneEpoch: number;
  /** Decoded on first use and shared by every frame that reuses it. */
  depth?: KeyframeDepth;
}

export interface DepthPresence {
  frames: number;
  withDepth: number;
}

export interface KeyframeStoreOptions {
  /** Keyframes per second to accept while interacting; undefined accepts all. */
  rateLimit?: number;
  cacheSize: number;
  /** Smallest view change, in degrees, between two cached keyframes. */
  cacheMinAngle: number;
  /** Mesh step in texels; 0 picks the smallest step within `cellBudget`. */
  meshStep: number;
  cellBudget: number;
  /** Depth jump, in mesh-cell footprints, that counts as a discontinuity. */
  discontinuity: number;
  /** See `MeshParameters.keepSteepSurfaces`. */
  keepSteepSurfaces: boolean;
}

export class KeyframeStore {
  /** Most recent accepted frame; drawn as is when the camera matches it. */
  public latest?: Keyframe;
  /** Most recent accepted frame that has usable depth; the warp source. */
  public warpSource?: Keyframe;
  public cache: Keyframe[] = [];

  public readonly records: FrameRecord[] = [];
  public readonly depthOnWire = {
    interactive: { frames: 0, withDepth: 0 } as DepthPresence,
    settled: { frames: 0, withDepth: 0 } as DepthPresence,
  };
  private frozen = false;
  private heldFrame?: [ReceivedFrame, boolean, number | undefined];
  public droppedByLimiter = 0;
  public droppedStale = 0;
  /** Frames whose depth, as the SDK exposes it, belongs to a different image. */
  public depthMismatches = 0;
  /** Of those, frames given the depth of an earlier frame of the same view. */
  public depthReused = 0;

  public onKeyframe?: (keyframe: Keyframe, previous?: Keyframe) => void;

  private nextAllowed = 0;
  private arrivals = 0;
  private sceneEpoch = 0;
  private contentKey?: string;
  private cacheEpoch = 0;
  private lastDepthBytes?: Uint8Array;
  /** The frame the SDK's current depth bytes were actually sent with. */
  private depthOwner?: DepthOwner;
  private background: [number, number, number] = [1, 1, 1];
  private readonly wireDepth = new Map<number, number | null>();
  private readonly probe = new OffscreenCanvas(PROBES, 1).getContext('2d', {
    willReadFrequently: true,
  });

  public constructor(
    private readonly renderer: WarpRenderer,
    public options: KeyframeStoreOptions,
  ) {}

  /** Records what the server's draw-frame message itself contained. */
  public recordWire(seq: number, depthBytes: number | null): void {
    const record = this.findRecord(seq);
    if (record != null) {
      record.wireDepthBytes = depthBytes;
      this.countDepth(record);
    } else {
      this.wireDepth.set(seq, depthBytes);
      if (this.wireDepth.size > 256) {
        const oldest = this.wireDepth.keys().next().value;
        if (oldest != null) this.wireDepth.delete(oldest);
      }
    }
  }

  public async ingest(
    frame: ReceivedFrame,
    interactive: boolean,
    viewAgeAtArrival?: number,
  ): Promise<void> {
    const now = performance.now();
    const arrival = ++this.arrivals;
    const { frameDimensions, imageRect } = frame.image.imageAttr;
    const geometry: ImageGeometry = {
      frameWidth: frameDimensions.width,
      frameHeight: frameDimensions.height,
      rectX: imageRect.x,
      rectY: imageRect.y,
      rectWidth: imageRect.width,
      rectHeight: imageRect.height,
    };
    const camera = cameraModel(frame.scene.camera);
    const contentKey = sceneContentKey(frame);
    const contentChanged = contentKey !== this.contentKey;
    if (contentChanged) {
      this.contentKey = contentKey;
      this.sceneEpoch++;
    }

    // A frame sent without depth is given the previous frame's depth bytes by
    // the SDK (the same array), although that depth was cropped for the
    // earlier frame. Remember which frame each buffer really belongs to.
    const depthBytes = frame.depthBufferBytes;
    if (depthBytes != null && depthBytes !== this.lastDepthBytes) {
      this.lastDepthBytes = depthBytes;
      this.depthOwner = {
        seq: frame.sequenceNumber,
        arrival,
        geometry,
        camera,
        sceneEpoch: this.sceneEpoch,
      };
    }
    const owner = depthBytes != null ? this.depthOwner : undefined;
    const ownsDepth = owner?.arrival === arrival;

    const record: FrameRecord = {
      seq: frame.sequenceNumber,
      t: now,
      interactive,
      used: false,
      frameWidth: frameDimensions.width,
      frameHeight: frameDimensions.height,
      imageWidth: imageRect.width,
      imageHeight: imageRect.height,
      jpegBytes: frame.image.imageBytes.byteLength,
      sdkDepthBytes: depthBytes?.byteLength ?? null,
      wireDepthBytes: this.wireDepth.get(frame.sequenceNumber),
      depthFromSeq: owner?.seq,
      partial: frame.partialFrame,
      sceneChanged: frame.scene.hasChanged,
      contentChanged,
      viewAgeAtArrival,
    };
    this.wireDepth.delete(frame.sequenceNumber);
    this.records.push(record);
    if (record.wireDepthBytes !== undefined) this.countDepth(record);
    if (this.records.length > 4000) this.records.splice(0, 1000);

    if (this.frozen) {
      this.heldFrame = [frame, interactive, viewAgeAtArrival];
      return;
    }
    if (!this.accept(now, interactive)) {
      this.droppedByLimiter++;
      return;
    }

    const [image, depthBuffer] = await Promise.all([
      createImageBitmap(
        new Blob([frame.image.imageBytes as BlobPart], { type: 'image/jpeg' }),
      ),
      owner != null && owner.depth == null
        ? frame.depthBuffer().catch(() => undefined)
        : undefined,
    ]);

    // Decoding is asynchronous, so a later frame can be ready first.
    if (this.latest != null && arrival < this.latest.arrival) {
      image.close();
      this.droppedStale++;
      return;
    }

    let depth: KeyframeDepth | undefined;
    let depthProblem: string | undefined;
    if (owner == null) {
      depthProblem = 'no depth';
    } else {
      if (owner.depth == null && depthBuffer != null) {
        owner.depth = this.prepareDepth(depthBuffer.pixels, owner);
      }
      if (owner.depth == null) {
        depthProblem =
          'depth does not match the size of the image it came with';
      } else if (ownsDepth) {
        depth = owner.depth;
      } else {
        this.depthMismatches++;
        const mismatch =
          owner.sceneEpoch !== this.sceneEpoch
            ? 'the scene has changed since'
            : !sameView(owner.camera, camera)
              ? 'shows a different view'
              : !sameRange(owner.camera, camera)
                ? 'has different near and far planes'
                : !sameRegion(owner.geometry, geometry)
                  ? 'is cropped differently'
                  : undefined;
        if (mismatch == null) {
          depth = owner.depth;
          this.depthReused++;
        } else {
          depthProblem = `the SDK attached depth from frame ${owner.seq}, which ${mismatch}`;
        }
      }
    }
    const depthGeometry =
      depth != null && owner != null ? owner.geometry : geometry;
    const depthFromSeq = depth != null && !ownsDepth ? owner?.seq : undefined;

    const keyframe: Keyframe = {
      seq: frame.sequenceNumber,
      arrival,
      receivedAt: now,
      usedAt: performance.now(),
      camera,
      geometry,
      gpu: this.renderer.createKeyframe(image, depth),
      image,
      depth,
      depthGeometry,
      depthFromSeq,
      background: this.estimateBackground(
        image,
        ownsDepth && depth?.width === image.width ? depth.pixels : undefined,
      ),
      partial: frame.partialFrame,
      interactive,
      jpegBytes: record.jpegBytes,
      sceneEpoch: this.sceneEpoch,
      depthProblem,
      viewAgeAtArrival,
      prepareMs: performance.now() - now,
    };
    record.used = true;
    this.commit(keyframe);
  }

  private countDepth(record: FrameRecord): void {
    const bucket = record.interactive
      ? this.depthOnWire.interactive
      : this.depthOnWire.settled;
    bucket.frames++;
    if (record.wireDepthBytes != null) bucket.withDepth++;
  }

  private prepareDepth(
    pixels: Uint16Array,
    owner: DepthOwner,
  ): KeyframeDepth | undefined {
    const { geometry, camera } = owner;
    const width = geometry.rectWidth;
    const height = geometry.rectHeight;
    if (pixels.length !== width * height) return undefined;
    return {
      pixels,
      width,
      height,
      mesh: buildMesh(pixels, width, height, {
        step:
          this.options.meshStep > 0
            ? this.options.meshStep
            : chooseStep(pixels, this.options.cellBudget),
        z0: camera.z0,
        zRange: camera.zRange,
        texelWorldSize: camera.pixelWorldSize(geometry.frameHeight),
        ortho: camera.ortho,
        discontinuity: this.options.discontinuity,
        keepSteepSurfaces: this.options.keepSteepSurfaces,
        frameEdges: {
          left: geometry.rectX < 1,
          top: geometry.rectY < 1,
          right: geometry.rectX + width > geometry.frameWidth - 1,
          bottom: geometry.rectY + height > geometry.frameHeight - 1,
        },
      }),
    };
  }

  /**
   * While frozen, incoming frames are set aside so a warped view can be held
   * still and inspected. Unfreezing applies the newest frame that was set
   * aside.
   */
  public setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    const held = this.heldFrame;
    this.heldFrame = undefined;
    if (!frozen && held != null) void this.ingest(...held);
  }

  public flushCache(): void {
    this.cache.forEach((keyframe) => this.release(keyframe));
    this.cache = [];
  }

  /** Frames per second received and used over the trailing window. */
  public rates(windowMs = 2000): { received: number; used: number } {
    const since = performance.now() - windowMs;
    let received = 0;
    let used = 0;
    for (let i = this.records.length - 1; i >= 0; i--) {
      const record = this.records[i];
      if (record.t < since) break;
      received++;
      if (record.used) used++;
    }
    return {
      received: (received * 1000) / windowMs,
      used: (used * 1000) / windowMs,
    };
  }

  private accept(now: number, interactive: boolean): boolean {
    const rate = this.options.rateLimit;
    if (rate == null || !interactive) {
      this.nextAllowed = now;
      return true;
    }
    const period = 1000 / rate;
    if (now + 2 < this.nextAllowed) {
      return false;
    }
    this.nextAllowed = Math.max(this.nextAllowed, now - period) + period;
    return true;
  }

  private commit(keyframe: Keyframe): void {
    const previousLatest = this.latest;
    const previousSource = this.warpSource;

    this.latest = keyframe;
    if (keyframe.depth != null) {
      this.warpSource = keyframe;
    } else if (
      !keyframe.interactive &&
      !(
        previousSource != null &&
        previousSource.sceneEpoch === keyframe.sceneEpoch &&
        sameView(previousSource.camera, keyframe.camera)
      )
    ) {
      // A frame at rest with no usable depth replaces what is on screen. An
      // older keyframe of the same view is still the best thing to warp from
      // when the camera next moves; one of another view is not.
      this.warpSource = undefined;
    }

    if (keyframe.sceneEpoch !== this.cacheEpoch) {
      // Cached keyframes show the old scene state.
      this.flushCache();
      this.cacheEpoch = keyframe.sceneEpoch;
    } else if (
      keyframe.depth != null &&
      previousSource != null &&
      this.options.cacheSize > 0
    ) {
      this.offerToCache(previousSource);
    }
    while (this.cache.length > this.options.cacheSize) {
      const evicted = this.cache.shift();
      if (evicted != null) this.release(evicted);
    }

    if (previousLatest != null) this.release(previousLatest);
    if (previousSource != null) this.release(previousSource);

    this.onKeyframe?.(keyframe, previousSource);
  }

  private offerToCache(candidate: Keyframe): void {
    const similar = this.cache.findIndex(
      (cached) =>
        viewDifference(cached.camera, candidate.camera) <
        this.options.cacheMinAngle,
    );
    if (similar >= 0) {
      // Keep the newer of two keyframes that show nearly the same view.
      const [replaced] = this.cache.splice(similar, 1);
      this.cache.push(candidate);
      this.release(replaced);
    } else {
      this.cache.push(candidate);
    }
  }

  /** Frees a keyframe's GPU resources unless something still refers to it. */
  private release(keyframe: Keyframe): void {
    if (
      keyframe === this.latest ||
      keyframe === this.warpSource ||
      this.cache.includes(keyframe)
    ) {
      return;
    }
    this.renderer.destroyKeyframe(keyframe.gpu);
    keyframe.image.close();
  }

  private findRecord(seq: number): FrameRecord | undefined {
    for (
      let i = this.records.length - 1;
      i >= 0 && i > this.records.length - 64;
      i--
    ) {
      if (this.records[i].seq === seq) return this.records[i];
    }
    return undefined;
  }

  /**
   * Reads the colour of texels the depth buffer marks as empty. The image is
   * cropped to the geometry, so its corners and edges are often within a
   * compression block of a silhouette and tinted by it: only texels well clear
   * of geometry are read, and the median of several is taken.
   */
  private estimateBackground(
    image: ImageBitmap,
    depth: Uint16Array | undefined,
  ): [number, number, number] {
    if (depth == null || this.probe == null) return this.background;
    const { width, height } = image;
    const clear = (x: number, y: number): boolean => {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const sx = Math.min(width - 1, Math.max(0, x + dx * CLEARANCE));
          const sy = Math.min(height - 1, Math.max(0, y + dy * CLEARANCE));
          if (depth[sy * width + sx] !== NO_GEOMETRY) return false;
        }
      }
      return true;
    };

    const texels: [number, number][] = [];
    const stride = Math.max(1, Math.floor(Math.min(width, height) / 24));
    for (let y = 0; y < height && texels.length < PROBES; y += stride) {
      for (let x = 0; x < width; x += stride) {
        if (clear(x, y)) {
          texels.push([x, y]);
          break;
        }
      }
    }
    if (texels.length < 3) return this.background;

    texels.forEach(([x, y], i) =>
      this.probe?.drawImage(image, x, y, 1, 1, i, 0, 1, 1),
    );
    const data = this.probe.getImageData(0, 0, texels.length, 1).data;
    const median = (channel: number): number => {
      const values = texels.map((_, i) => data[i * 4 + channel]);
      values.sort((p, q) => p - q);
      return values[values.length >> 1] / 255;
    };
    this.background = [median(0), median(1), median(2)];
    return this.background;
  }
}

/**
 * The frame's `hasChanged` flag is also set by camera moves, so it cannot say
 * when cached keyframes went stale. This compares what else a frame reports
 * about the scene. It misses changes that leave all of these alone, such as a
 * colour override.
 */
function sceneContentKey(frame: ReceivedFrame): string {
  const { boundingBox, crossSection, sceneViewSummary, modelViewId } =
    frame.scene;
  return JSON.stringify([
    boundingBox,
    crossSection,
    sceneViewSummary,
    modelViewId,
  ]);
}

function sameRange(a: CameraModel, b: CameraModel): boolean {
  const tolerance = Math.abs(a.far - a.near) * 1e-5;
  return (
    Math.abs(a.near - b.near) < tolerance && Math.abs(a.far - b.far) < tolerance
  );
}

/** True when two image rectangles cover the same part of the frame. */
function sameRegion(a: ImageGeometry, b: ImageGeometry): boolean {
  const edges = (g: ImageGeometry): number[] => [
    g.rectX / g.frameWidth,
    g.rectY / g.frameHeight,
    (g.rectX + g.rectWidth) / g.frameWidth,
    (g.rectY + g.rectHeight) / g.frameHeight,
  ];
  const ea = edges(a);
  const eb = edges(b);
  return ea.every((edge, i) => Math.abs(edge - eb[i]) < 0.006);
}

/**
 * How far apart two views are, in degrees: the angle the eye moved as seen
 * from the look-at point, or the angle the look-at point moved as seen from
 * the eye, whichever is larger.
 */
export function viewDifference(a: CameraModel, b: CameraModel): number {
  const distance = Math.max(v3.dist(a.position, a.lookAt), 1e-9);
  const moved = Math.max(
    v3.dist(a.position, b.position),
    v3.dist(a.lookAt, b.lookAt),
  );
  return (Math.atan2(moved, distance) * 180) / Math.PI;
}
