import '@vertexvis/viewer/viewer.css';

import type { ReceivedFrame } from '@vertexvis/viewer';
import { defineCustomElements } from '@vertexvis/viewer/loader';

import {
  type Capture,
  CaptureClient,
  isStartupFrameReady,
  type ReferenceImage,
  sceneContentKey,
  unprojectCapturePixel,
} from './captures';
import { loadConfig } from './config';
import { type Box3, sphereOf, v3, type Vec3 } from './math';
import { computeReferenceMetrics, type ReferenceMetrics } from './metrics';
import {
  type Analysis,
  analyse,
  CapturePlanner,
  defaultPlannerOptions,
} from './planner';
import {
  type AdapterCapacityInfo,
  boxContains,
  type CloudStats,
  quantBoxFor,
  resolveAutoCapacity,
  SURFEL_BYTES,
  SurfelCloud,
  type View,
  ViewMode,
} from './surfels';
import {
  type AutoMotion,
  type UserCamera,
  UserCameraController,
} from './userCamera';

const params = new URLSearchParams(location.search);
let BACKGROUND: [number, number, number] = [1, 1, 1];

function scoreWidthFor(software: boolean): number {
  const requested = Number(params.get('score'));
  if (Number.isFinite(requested) && requested >= 64) return requested;
  return software ? 128 : 256;
}

const viewer = document.getElementById('viewer') as HTMLVertexViewerElement;
const stage = document.getElementById('stage') as HTMLElement;
const canvas = document.getElementById('cloud') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLElement;
const message = document.getElementById('message') as HTMLElement;
const inset = document.getElementById('inset') as HTMLCanvasElement;
const insetLabel = document.getElementById('inset-label') as HTMLElement;
const insetPane = document.getElementById('inset-pane') as HTMLElement;

interface CaptureRecord {
  t: number;
  kind: string;
  width: number;
  height: number;
  stride: number;
  latencyMs: number;
  bytes: number;
  coverage: number;
  /** Share of sampled pixels that unproject inside the scene bounds. */
  inBounds: number;
  /** Extent of the unprojected samples over the bounds' extent, per axis. */
  span: [number, number, number];
}

/**
 * Plain JSON, so `copy(poc.state.lastCapture.camera)` in devtools gives text
 * that `poc.setCamera()` accepts to reproduce the view.
 */
interface CaptureCameras {
  /** The user's perspective view when the capture was planned. */
  view: UserCamera;
  /** The orthographic capture: pixel rays start at `origin`, see `Capture`. */
  capture: {
    kind: string;
    target: Vec3;
    dir: Vec3;
    up: Vec3;
    right: Vec3;
    origin: Vec3;
    fovHeight: number;
    halfW: number;
    halfH: number;
    range: number;
  };
}

const state = {
  cloud: undefined as SurfelCloud | undefined,
  software: false,
  adapter: '',
  client: undefined as CaptureClient | undefined,
  planner: new CapturePlanner(),
  controller: new UserCameraController(stage),
  bounds: undefined as Box3 | undefined,
  contentKey: undefined as string | undefined,
  mode: ViewMode.Colour,
  lit: params.get('lit') === '1',
  rate: Number(params.get('rate') ?? 4),
  captureSize: 0,
  texelOffset: Number(params.get('texel') ?? 0.5),
  showInset: true,
  reference: false,
  lastSendAt: -Infinity,
  latencyEma: 400,
  scoreMs: 0,
  analysis: undefined as Analysis | undefined,
  stats: undefined as CloudStats | undefined,
  prevStats: undefined as CloudStats | undefined,
  /** Captures fused, and how many had been when stats were last read. */
  fused: 0,
  fusedAtStats: 0,
  /** Surfels a capture asks to insert, averaged over recent captures. */
  insertDemand: 0,
  /** The cloud's dropped count when the planner last retried the view. */
  droppedAtRetry: 0,
  records: [] as CaptureRecord[],
  lastCapture: undefined as (Capture & { camera: CaptureCameras }) | undefined,
  lastFailure: undefined as string | undefined,
  failures: [] as string[],
  /** Keep surfels no finer than the user's view needs (`match=0` turns it off). */
  matchView: params.get('match') !== '0',
  /** What the view level was last built for. */
  levelKey: '',
  levelDistance: 0,
  levelBusy: false,
  flushLog: [] as string[],
  referenceFor: undefined as UserCamera | undefined,
  flushes: 0,
  loadError: undefined as string | undefined,
  rendererError: undefined as string | undefined,
  displayFps: 0,
  framesDrawn: [] as number[],
  renderInFlight: false,
  renderSubmittedAt: 0,
  renderMs: 0,
  planning: false,
  lightingPending: false,
  ready: false,
};

function showMessage(text: string | undefined): void {
  message.hidden = text == null;
  message.textContent = text ?? '';
}

function capacityFor(info: AdapterCapacityInfo): number {
  const requested = Number(params.get('capacity'));
  return resolveAutoCapacity(
    info,
    Number.isFinite(requested) && requested > 0 ? requested : undefined,
  );
}

function captureSizeFor(software: boolean): number {
  const requested = Number(params.get('capture'));
  if (Number.isFinite(requested) && requested >= 128) return requested;
  // 1440 × 1440 = 2,073,600 px matches the viewer's maxPixelCount cap.
  return software ? 768 : 1440;
}

function setCaptureSize(size: number): void {
  state.captureSize = size;
  viewer.style.width = `${size}px`;
  viewer.style.height = `${size}px`;
}

function viewFor(camera: UserCamera, bounds: Box3): View {
  const sphere = sphereOf(bounds);
  const distance = v3.dist(camera.position, sphere.center);
  const far = distance + sphere.radius * 1.1;
  const near = Math.max(far * 1e-4, distance - sphere.radius * 1.1);
  return { ...camera, near, far };
}

function aspect(): number {
  return canvas.width / Math.max(canvas.height, 1);
}

function flush(reason: string, have?: Capture): void {
  const { cloud, bounds } = state;
  if (cloud == null || bounds == null) return;
  state.flushes++;
  state.flushLog.push(`${Math.round(performance.now())} ms: ${reason}`);
  if (state.flushLog.length > 20) state.flushLog.shift();
  cloud.reset(quantBoxFor(bounds));
  state.planner.reset();
  state.droppedAtRetry = 0;
  const camera = state.controller.camera;
  state.planner.queueOverviews(
    bounds,
    state.controller.worldUp,
    camera != null
      ? v3.normalize(v3.sub(camera.lookAt, camera.position))
      : undefined,
  );
  if (camera != null && have?.request.kind !== 'view') {
    state.planner.queueView(
      camera,
      bounds,
      state.captureSize,
      canvas.height,
      state.analysis,
    );
  }
  state.analysis = undefined;
  state.insertDemand = 0;
  console.info(`Cloud flushed: ${reason}`);
}

/** Checks the unprojection on the CPU against the scene's bounds. */
function checkUnprojection(
  capture: Capture,
): Pick<CaptureRecord, 'inBounds' | 'span'> {
  const { bounds } = capture;
  const size = v3.sub(bounds.max, bounds.min);
  const tol = Math.max(size.x, size.y, size.z) * 0.01;
  let inside = 0;
  let total = 0;
  const lo = { x: Infinity, y: Infinity, z: Infinity };
  const hi = { x: -Infinity, y: -Infinity, z: -Infinity };
  const step = Math.max(1, Math.floor(capture.depth.length / 4000));
  for (let i = 0; i < capture.depth.length; i += step) {
    const d = capture.depth[i];
    if (d === 0xffff) continue;
    const px = i % capture.width;
    const py = Math.floor(i / capture.width);
    const p = unprojectCapturePixel(capture, px, py, d, state.texelOffset);
    total++;
    if (
      p.x >= bounds.min.x - tol &&
      p.x <= bounds.max.x + tol &&
      p.y >= bounds.min.y - tol &&
      p.y <= bounds.max.y + tol &&
      p.z >= bounds.min.z - tol &&
      p.z <= bounds.max.z + tol
    ) {
      inside++;
    }
    lo.x = Math.min(lo.x, p.x);
    lo.y = Math.min(lo.y, p.y);
    lo.z = Math.min(lo.z, p.z);
    hi.x = Math.max(hi.x, p.x);
    hi.y = Math.max(hi.y, p.y);
    hi.z = Math.max(hi.z, p.z);
  }
  const ratio = (a: number, b: number): number => (b > 0 ? a / b : 0);
  return {
    inBounds: ratio(inside, total),
    span: [
      ratio(hi.x - lo.x, size.x),
      ratio(hi.y - lo.y, size.y),
      ratio(hi.z - lo.z, size.z),
    ],
  };
}

function drawInset(
  image: ImageBitmap,
  label: string,
  rect?: ReferenceImage['rect'],
  frame?: { width: number; height: number },
): void {
  const ctx = inset.getContext('2d');
  if (ctx == null) return;
  const fw = frame?.width ?? image.width;
  const fh = frame?.height ?? image.height;
  inset.width = fw;
  inset.height = fh;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, fw, fh);
  ctx.drawImage(
    image,
    rect?.x ?? 0,
    rect?.y ?? 0,
    rect?.width ?? image.width,
    rect?.height ?? image.height,
  );
  insetLabel.textContent = label;
}

async function planOnce(): Promise<void> {
  const { cloud, client, bounds, controller } = state;
  const camera = controller.camera;
  if (
    !state.ready ||
    cloud == null ||
    client == null ||
    bounds == null ||
    camera == null
  )
    return;
  if (client.busy || state.lightingPending || state.rate <= 0) return;
  const now = performance.now();
  if (now - state.lastSendAt < 1000 / state.rate) return;

  const moving = controller.moving(now);
  const lead = moving ? state.latencyEma + 500 / state.rate : 0;
  const view = controller.predict(lead, now) ?? camera;
  const scoreWidth = scoreWidthFor(state.software);
  const scoreHeight = Math.max(16, Math.round(scoreWidth / aspect()));

  let analysis: Analysis | undefined;
  if (!state.planner.bootstrapping) {
    const scoreStart = performance.now();
    const score = await cloud.score(
      viewFor(view, bounds),
      scoreWidth,
      scoreHeight,
      canvas.height,
    );
    if (score == null) return;
    state.scoreMs =
      state.scoreMs * 0.7 + (performance.now() - scoreStart) * 0.3;
    analysis = analyse(score, state.planner.options.coarseDeficit);
    state.analysis = analysis;
  }

  const request = state.planner.next(
    analysis != null
      ? {
          view,
          aspect: aspect(),
          viewHeight: canvas.height,
          captureHeight: state.captureSize,
          bounds,
          analysis,
          occupancy:
            state.stats != null
              ? {
                  alive: state.stats.alive,
                  inView: state.stats.inView,
                  finerThanView: state.stats.finerThanView,
                  capacity: cloud.capacity,
                }
              : undefined,
        }
      : undefined,
  );

  if (request == null) {
    if (state.reference && !moving && state.referenceFor !== camera) {
      state.referenceFor = camera;
      state.lastSendAt = now;
      const result = await client.requestReference(camera);
      if (typeof result !== 'string') {
        drawInset(result.image, 'Server, perspective (today)', result.rect, {
          width: result.frameWidth,
          height: result.frameHeight,
        });
      }
    }
    return;
  }

  state.lastSendAt = now;
  const result = await client.request(request, bounds);
  if (typeof result === 'string') {
    state.lastFailure = result;
    state.failures.push(`${request.kind}: ${result}`);
    if (state.failures.length > 20) state.failures.shift();
    state.planner.retry(request);
    return;
  }
  const nowAfter = performance.now();
  const liveCamera = state.controller.camera ?? view;
  const fuseView = state.controller.moving(nowAfter)
    ? (state.controller.predict(state.latencyEma, nowAfter) ?? liveCamera)
    : liveCamera;
  ingestCapture(result, fuseView);
}

function ingestCapture(capture: Capture, view: UserCamera): void {
  const { cloud } = state;
  if (cloud == null) return;
  if (state.contentKey != null && capture.contentKey !== state.contentKey) {
    // The capture that reveals a change already shows the new content, so
    // it is fused into the emptied cloud rather than asked for again.
    state.contentKey = capture.contentKey;
    state.bounds = capture.bounds;
    flush('scene content changed', capture);
  } else if (cloud.box != null && !boxContains(cloud.box, capture.bounds)) {
    state.bounds = capture.bounds;
    if (!state.controller.hasInteracted) {
      state.controller.fit(capture.bounds, aspect());
    }
    flush('scene grew beyond the quantisation box', capture);
  }
  state.latencyEma =
    state.latencyEma * 0.7 + (capture.receivedAt - capture.sentAt) * 0.3;
  makeRoom();
  state.fused++;
  cloud.fuse(capture, capture.request.stride, {
    lit: state.lit,
    coarse: capture.request.kind === 'overview',
    texelOffset: state.texelOffset,
    match: state.matchView
      ? {
          eye: view.position,
          pixelAngle:
            (2 * Math.tan((view.fovY * Math.PI) / 360)) / canvas.height,
        }
      : undefined,
  });
  state.planner.observe(capture);
  state.lastCapture = {
    ...capture,
    camera: {
      view,
      capture: {
        kind: capture.request.kind,
        target: capture.request.target,
        dir: capture.dir,
        up: capture.up,
        right: capture.right,
        origin: capture.origin,
        fovHeight: capture.request.fovHeight,
        halfW: capture.halfW,
        halfH: capture.halfH,
        range: capture.range,
      },
    },
  };
  state.lastFailure = undefined;
  state.records.push({
    t: capture.receivedAt,
    kind: capture.request.kind,
    width: capture.width,
    height: capture.height,
    stride: capture.request.stride,
    latencyMs: capture.receivedAt - capture.sentAt,
    bytes: capture.colorBytes + capture.depthBytes,
    coverage: capture.coverage,
    ...checkUnprojection(capture),
  });
  if (state.records.length > 500) state.records.shift();
  if (state.showInset && !state.reference) {
    drawInset(
      capture.image,
      `Last capture: ${capture.request.kind}`,
      capture.rect,
      {
        width: capture.frameWidth,
        height: capture.frameHeight,
      },
    );
  }
}

function handleUnsolicited(frame: ReceivedFrame): void {
  // Ignore partial progressive-load frames streamed before scene load completes.
  if (frame.partialFrame) return;
  const key = sceneContentKey(frame);
  if (state.contentKey == null) {
    state.contentKey = key;
    return;
  }
  if (
    (frame.scene.hasChanged || key !== state.contentKey) &&
    !state.controller.moving()
  ) {
    // Drag means the scene is static, so only act on changes seen at rest.
    state.contentKey = key;
    state.bounds = frame.scene.boundingBox;
    flush('unsolicited frame with new scene content');
  }
}

async function maintain(): Promise<void> {
  const { cloud } = state;
  if (cloud == null) return;
  const { bounds, controller } = state;
  const view =
    controller.camera != null && bounds != null
      ? viewFor(controller.camera, bounds)
      : undefined;
  const stats = await cloud.readStats(view, aspect(), canvas.height);
  if (stats == null) return;
  // The view level is rebuilt as the view and the cloud change, once at a
  // time, and only while a share of the view is finer than it can show.
  if (view != null && !state.levelBusy) {
    const wanted =
      cloud.levelOfDetail && stats.finerThanView > 0.02 * stats.inView;
    const key = wanted
      ? JSON.stringify([view, canvas.width, canvas.height, cloud.captureId])
      : '';
    if (key !== state.levelKey) {
      state.levelKey = key;
      state.levelDistance = wanted ? v3.dist(view.position, view.lookAt) : 0;
      state.levelBusy = true;
      cloud.buildViewLevel(
        wanted ? view : undefined,
        canvas.width,
        canvas.height,
      );
      void cloud.finished().then(() => {
        state.levelBusy = false;
      });
    }
  }
  state.prevStats = state.stats;
  state.stats = stats;
  const prev = state.prevStats;
  const fused = state.fused - state.fusedAtStats;
  state.fusedAtStats = state.fused;
  if (prev != null && fused > 0 && stats.inserted >= prev.inserted) {
    const asked =
      (stats.inserted - prev.inserted + stats.dropped - prev.dropped) / fused;
    state.insertDemand = Math.max(asked, state.insertDemand * 0.7);
  }
  // Captures dropped surfels for want of room, and the planner gave up on
  // what they would have filled; eviction makes room before the next one.
  if (
    stats.dropped > state.droppedAtRetry &&
    state.planner.lastReason.startsWith('converged (') &&
    state.planner.retryAfterEviction()
  ) {
    state.droppedAtRetry = stats.dropped;
  }
}

/**
 * Before a capture is fused, frees room for as many surfels as recent
 * captures asked to insert, if the cloud has less.
 */
function makeRoom(): void {
  const { cloud, bounds, controller, stats } = state;
  if (cloud == null || stats == null) return;
  const room = Math.min(
    cloud.capacity * 0.5,
    Math.max(cloud.capacity * 0.05, state.insertDemand * 1.25),
  );
  // The stats lag behind the captures since, so near full the GPU decides.
  if (stats.highWater + 2 * room < cloud.capacity) return;
  cloud.evict(Math.round(room), {
    view:
      controller.camera != null && bounds != null
        ? viewFor(controller.camera, bounds)
        : undefined,
    width: canvas.width,
    height: canvas.height,
    keepCoarse: true,
  });
}

function resizeCanvas(): void {
  const dpr = window.devicePixelRatio || 1;
  const scale = Number(params.get('scale') ?? (state.software ? 0.5 : 1));
  const w = Math.max(1, Math.round(stage.clientWidth * dpr * scale));
  const h = Math.max(1, Math.round(stage.clientHeight * dpr * scale));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

let lastTick = performance.now();
let lastHud = 0;
function tick(now: number): void {
  const dt = Math.min(now - lastTick, 100);
  lastTick = now;
  while (state.framesDrawn.length > 0 && now - state.framesDrawn[0] > 1000) {
    state.framesDrawn.shift();
  }
  state.displayFps = state.framesDrawn.length;
  state.controller.tick(now, dt);
  resizeCanvas();
  const { cloud, bounds, controller } = state;
  // Skip display frames while the GPU is behind rather than queueing them.
  if (
    cloud != null &&
    bounds != null &&
    controller.camera != null &&
    !state.renderInFlight
  ) {
    // Drop a stale view-level LOD immediately when zooming closer so full
    // detail shows right away instead of waiting for the 500 ms rebuild tick.
    if (
      state.levelDistance > 0 &&
      v3.dist(controller.camera.position, controller.camera.lookAt) <
        state.levelDistance * 0.85
    ) {
      cloud.clearViewLevel();
      state.levelKey = '';
      state.levelDistance = 0;
    }
    state.renderInFlight = true;
    state.renderSubmittedAt = now;
    cloud.render(
      viewFor(controller.camera, bounds),
      canvas.width,
      canvas.height,
      state.mode,
      state.lit,
      BACKGROUND,
    );
    void cloud.finished().then(() => {
      state.renderInFlight = false;
      state.renderMs =
        state.renderMs * 0.8 +
        (performance.now() - state.renderSubmittedAt) * 0.2;
      state.framesDrawn.push(performance.now());
    });
  }
  if (now - lastHud > 250) {
    lastHud = now;
    updateHud(now);
  }
  requestAnimationFrame(tick);
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function updateHud(now: number): void {
  const { cloud, client, stats, prevStats, analysis } = state;
  const recent = state.records.filter((r) => now - r.t < 5000);
  const last = state.records[state.records.length - 1];
  const rows: [string, string][] = [
    [
      'Display',
      `${state.displayFps} fps at ${canvas.width}×${canvas.height}, ${state.renderMs.toFixed(1)} ms per frame`,
    ],
    ['Adapter', `${state.adapter}${state.software ? ' (software)' : ''}`],
  ];
  if (cloud != null && stats != null) {
    rows.push(
      [
        'Surfels',
        `${stats.alive.toLocaleString()} of ${cloud.capacity.toLocaleString()} (${mib(stats.alive * SURFEL_BYTES)} of ${mib(cloud.memoryBytes)})`,
      ],
      [
        'Covered',
        `${stats.covered.toLocaleString()} coarse surfels behind finer ones`,
      ],
      [
        'In view',
        `${stats.inView.toLocaleString()} facing the eye, ${stats.finerThanView.toLocaleString()} of them under half a display pixel`,
      ],
      [
        'View level',
        cloud.levelOfDetail
          ? `${stats.viewLevel.toLocaleString()} pixel-sized surfels drawn for ${stats.absorbed.toLocaleString()} finer ones`
          : 'off',
      ],
      [
        'Slots',
        `high water ${stats.highWater.toLocaleString()}, free ${stats.freeCount.toLocaleString()}, dropped ${stats.dropped.toLocaleString()}`,
      ],
    );
    if (prevStats != null) {
      rows.push([
        'Fusion',
        `+${(stats.inserted - prevStats.inserted).toLocaleString()} inserted, ${(stats.confirmed - prevStats.confirmed).toLocaleString()} confirmed, ${(stats.carved - prevStats.carved).toLocaleString()} carved (last 0.5 s)`,
      ]);
    }
  }
  if (client != null) {
    const bytes = recent.reduce((sum, r) => sum + r.bytes, 0);
    rows.push(
      [
        'Captures',
        `${client.received} received, ${client.failed} failed of ${client.sent} sent; ${(recent.length / 5).toFixed(1)}/s over 5 s`,
      ],
      [
        'Bandwidth',
        `${((bytes * 8) / 5 / 1e6).toFixed(1)} Mbit/s over 5 s; ${recent.length > 0 ? (bytes / recent.length / 1024).toFixed(0) : '–'} KiB per capture`,
      ],
      [
        'Latency',
        `${client.lastLatencyMs.toFixed(0)} ms last, ${state.latencyEma.toFixed(0)} ms average`,
      ],
      [
        'Cycle',
        `${recent.length > 1 ? ((recent[recent.length - 1].t - recent[0].t) / (recent.length - 1)).toFixed(0) : '–'} ms per capture over 5 s; ${state.scoreMs.toFixed(0)} ms of it scoring the view`,
      ],
      [
        'Other frames',
        `${client.refinementFrames} refinement, ${client.unsolicitedFrames} unsolicited`,
      ],
    );
  }
  if (last != null) {
    rows.push(
      [
        'Last capture',
        `${last.kind} ${last.width}×${last.height} stride ${last.stride}, ${(last.coverage * 100).toFixed(0)}% geometry`,
      ],
      [
        'Unprojection',
        `${(last.inBounds * 100).toFixed(1)}% in bounds; span ${last.span.map((s) => s.toFixed(2)).join(' / ')}`,
      ],
    );
  }
  rows.push([
    'Planner',
    state.lastFailure != null
      ? `${state.planner.lastReason}; last capture failed: ${state.lastFailure}`
      : state.planner.lastReason,
  ]);
  if (analysis != null) {
    rows.push([
      'Need',
      `${(analysis.needFraction * 100).toFixed(1)}% (${analysis.holes} hole, ${analysis.coarse} coarse of ${analysis.covered} px at ${analysis.width}×${analysis.height}; ${analysis.empty} gaps seen empty)`,
    ]);
  }
  if (state.flushes > 0) {
    rows.push([
      'Flushes',
      `${state.flushes}; last at ${state.flushLog[state.flushLog.length - 1]}`,
    ]);
  }
  hud.replaceChildren(
    ...rows.map(([k, v]) => {
      const row = document.createElement('div');
      const key = document.createElement('span');
      key.className = 'key';
      key.textContent = k;
      const value = document.createElement('span');
      value.textContent = v;
      row.append(key, value);
      return row;
    }),
  );
}

function bindToolbar(): void {
  document
    .querySelectorAll<HTMLButtonElement>('button[data-mode]')
    .forEach((button) =>
      button.addEventListener('click', () => {
        state.mode = Number(button.dataset.mode) as ViewMode;
        document
          .querySelectorAll('button[data-mode]')
          .forEach((b) => b.classList.toggle('active', b === button));
      }),
    );
  const rate = document.getElementById('rate') as HTMLSelectElement;
  rate.value = String(state.rate);
  rate.addEventListener('change', () => {
    state.rate = Number(rate.value);
  });
  const lit = document.getElementById('lit') as HTMLInputElement;
  lit.checked = state.lit;
  let lightingVersion = 0;
  lit.addEventListener('change', () => {
    state.lit = lit.checked;
    state.lightingPending = true;
    const version = ++lightingVersion;
    state.client?.cancel();
    viewer.noDefaultLights = !state.lit;
    // vertex-viewer throttles updateStreamAttributes() by 50 ms; wait past
    // that window so updateStream is queued ahead of the post-flush captures.
    window.setTimeout(() => {
      if (lightingVersion !== version) return;
      state.lightingPending = false;
      flush('lighting changed');
    }, 100);
  });
  const motion = document.getElementById('motion') as HTMLSelectElement;
  motion.addEventListener('change', () => {
    const [kind, speed] = motion.value.split(':');
    const m: AutoMotion | undefined =
      kind === 'orbit'
        ? { kind: 'orbit', degPerSec: Number(speed) }
        : kind === 'swing'
          ? { kind: 'swing', degPerSec: Number(speed), amplitudeDeg: 25 }
          : undefined;
    state.controller.setMotion(m);
  });
  document.getElementById('fit')?.addEventListener('click', () => {
    if (state.bounds != null) state.controller.fit(state.bounds, aspect());
  });
  document
    .getElementById('flush')
    ?.addEventListener('click', () => flush('flush button'));
  const tilt = document.getElementById('tilt') as HTMLInputElement;
  tilt.addEventListener('change', () => {
    state.planner.options.maxTiltDeg = tilt.checked
      ? defaultPlannerOptions.maxTiltDeg
      : 0;
  });
  const smooth = document.getElementById('smooth') as HTMLInputElement | null;
  if (smooth != null) {
    smooth.addEventListener('change', () => {
      if (state.cloud != null) state.cloud.smoothSplats = smooth.checked;
    });
  }
  const reference = document.getElementById('reference') as HTMLInputElement;
  reference.addEventListener('change', () => {
    state.reference = reference.checked;
    state.referenceFor = undefined;
    insetPane.hidden = !state.reference && !state.showInset;
  });
  const showInset = document.getElementById('show-capture') as HTMLInputElement;
  showInset.addEventListener('change', () => {
    state.showInset = showInset.checked;
    insetPane.hidden = !state.reference && !state.showInset;
  });
  for (const id of ['capacity', 'capture']) {
    const select = document.getElementById(id) as HTMLSelectElement;
    select.value = params.get(id) ?? '0';
    select.addEventListener('change', () => {
      const next = new URLSearchParams(location.search);
      if (select.value === '0') next.delete(id);
      else next.set(id, select.value);
      location.search = next.toString();
    });
  }
}

async function start(): Promise<void> {
  bindToolbar();
  requestAnimationFrame(tick);

  const config = await loadConfig();
  if (config.streamKey == null || config.streamKey === '') {
    state.loadError =
      'No stream key. Start this example with:\nnode examples/volumetric-poc/start.mjs --stream-key <key>';
    showMessage(state.loadError);
    return;
  }

  try {
    const created = await SurfelCloud.create(canvas, capacityFor);
    state.cloud = created.cloud;
    state.cloud.levelOfDetail = params.get('lod') !== '0';
    state.software = created.software;
    state.adapter = created.adapter;
    const ewaParam = params.get('ewa');
    const useSmooth = ewaParam != null ? ewaParam !== '0' : !state.software;
    state.cloud.smoothSplats = useSmooth;
    const smoothEl = document.getElementById(
      'smooth',
    ) as HTMLInputElement | null;
    if (smoothEl != null) smoothEl.checked = useSmooth;
  } catch (error) {
    state.rendererError = String((error as Error).message ?? error);
    showMessage(`This example needs WebGPU: ${state.rendererError}`);
    return;
  }
  setCaptureSize(captureSizeFor(state.software));

  await defineCustomElements(window);
  await customElements.whenDefined('vertex-viewer');
  const waitForFinal = params.get('final') === '1';
  viewer.configEnv = config.env;
  viewer.config = JSON.stringify({
    ...(config.network != null ? { network: config.network } : {}),
    flags: {
      adaptiveRendering: false,
      throttleFrameDelivery: false,
    },
    EXPERIMENTAL_adaptiveRendering: {
      imageMinScale: 1,
      imageMaxScale: 1,
      jpegMinQuality: 95,
      jpegMaxQuality: 100,
    },
  });
  viewer.enableTemporalRefinement = waitForFinal;
  viewer.noDefaultLights = !state.lit;

  const client = new CaptureClient(viewer);
  client.waitForFinal = waitForFinal;
  client.onUnsolicited = handleUnsolicited;
  state.client = client;

  let firstFrameAt: number | undefined;
  viewer.addEventListener('frameReceived', (event) => {
    const frame = (event as CustomEvent<ReceivedFrame>).detail;
    client.ingest(frame);
    if (!state.ready) {
      const now = performance.now();
      if (firstFrameAt == null) firstFrameAt = now;
      if (isStartupFrameReady(frame, now - firstFrameAt)) {
        begin(frame);
      }
    }
  });

  try {
    await viewer.load(`urn:vertex:stream-key:${config.streamKey}`, {
      cameraType: 'orthographic',
    });
  } catch (error) {
    state.loadError = `The viewer could not load the stream (env ${config.env}).\n${String((error as Error)?.stack ?? error)}`;
    showMessage(state.loadError);
    return;
  }

  window.setInterval(() => {
    if (state.planning) return;
    state.planning = true;
    planOnce()
      .catch((error) => console.error('Planner failed', error))
      .finally(() => {
        state.planning = false;
      });
  }, 30);
  window.setInterval(() => void maintain(), 500);
}

/** Starts the session from the first frame: bounds, user camera, overviews. */
function begin(frame: ReceivedFrame): void {
  const { cloud } = state;
  if (cloud == null) return;
  state.ready = true;
  state.bounds = frame.scene.boundingBox;
  state.contentKey = sceneContentKey(frame);
  const camera = frame.scene.camera;
  const dir = v3.normalize(camera.direction);
  state.controller.worldUp = v3.normalize(camera.up);
  state.controller.set({
    position: v3.sub(camera.lookAt, dir),
    lookAt: camera.lookAt,
    up: camera.up,
    fovY: 45,
  });
  resizeCanvas();
  state.controller.fit(frame.scene.boundingBox, aspect());
  cloud.reset(quantBoxFor(frame.scene.boundingBox));
  state.planner.queueOverviews(
    frame.scene.boundingBox,
    state.controller.worldUp,
    dir,
  );
  // The session's first frame is already the view the user starts with, unless
  // it is a degenerate 1×1 placeholder from progressive start-up.
  const view = state.controller.camera;
  const { width: rectW, height: rectH } = frame.image.imageAttr.imageRect;
  const first =
    rectW > 1 && rectH > 1 ? state.client?.adopt(frame, 'view') : undefined;
  if (first != null && view != null) {
    first.then(
      (capture) => ingestCapture(capture, view),
      () => undefined,
    );
  }
}

/** Hooks for scripted measurement from the console or a driver script. */
Object.assign(window, {
  poc: {
    state,
    get stats() {
      return state.stats;
    },
    get records() {
      return state.records;
    },
    get frameLog() {
      return state.client?.frameLog;
    },
    flush,
    setMotion: (m: AutoMotion | undefined) => state.controller.setMotion(m),
    setMode: (mode: ViewMode) => {
      state.mode = mode;
    },
    setCamera: (camera: UserCamera | CaptureCameras) => {
      state.controller.hasInteracted = true;
      state.controller.set('view' in camera ? camera.view : camera);
    },
    setBackground: (rgb: [number, number, number]) => {
      BACKGROUND = rgb;
    },
    async bench(frames = 20): Promise<number | undefined> {
      const { cloud, bounds, controller } = state;
      if (cloud == null || bounds == null || controller.camera == null)
        return undefined;
      await cloud.finished();
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        cloud.render(
          viewFor(controller.camera, bounds),
          canvas.width,
          canvas.height,
          state.mode,
          state.lit,
          BACKGROUND,
        );
      }
      await cloud.finished();
      return (performance.now() - t0) / frames;
    },
    async compareReference(): Promise<ReferenceMetrics | string> {
      const { cloud, client, bounds, controller } = state;
      const camera = controller.camera;
      if (cloud == null || client == null || bounds == null || camera == null) {
        return 'not-ready';
      }
      const ref = await client.requestReference(camera);
      if (typeof ref === 'string') return ref;
      const refAspect = ref.frameWidth / Math.max(ref.frameHeight, 1);
      const canvasAspect = canvas.width / Math.max(canvas.height, 1);
      const sharedAspect = Math.min(refAspect, canvasAspect);
      const h = Math.min(canvas.height, ref.frameHeight, 512);
      const w = Math.max(1, Math.round(h * sharedAspect));

      const refCanvas = document.createElement('canvas');
      refCanvas.width = w;
      refCanvas.height = h;
      const rctx = refCanvas.getContext('2d');
      const cloudCanvas = document.createElement('canvas');
      cloudCanvas.width = w;
      cloudCanvas.height = h;
      const cctx = cloudCanvas.getContext('2d');
      if (rctx == null || cctx == null) return 'no-2d-context';

      rctx.fillStyle = `rgb(${Math.round(BACKGROUND[0] * 255)}, ${Math.round(BACKGROUND[1] * 255)}, ${Math.round(BACKGROUND[2] * 255)})`;
      rctx.fillRect(0, 0, w, h);
      const s = h / ref.frameHeight;
      const refCropX = (ref.frameWidth - ref.frameHeight * sharedAspect) / 2;
      rctx.drawImage(
        ref.image,
        (ref.rect.x - refCropX) * s,
        ref.rect.y * s,
        ref.rect.width * s,
        ref.rect.height * s,
      );

      // Render and copy synchronously before the WebGPU swapchain presents/clears.
      cloud.render(
        viewFor(camera, bounds),
        canvas.width,
        canvas.height,
        state.mode,
        state.lit,
        BACKGROUND,
      );
      const cloudCropW = canvas.height * sharedAspect;
      const cloudCropX = (canvas.width - cloudCropW) / 2;
      cctx.drawImage(
        canvas,
        cloudCropX,
        0,
        cloudCropW,
        canvas.height,
        0,
        0,
        w,
        h,
      );

      const bg: [number, number, number] = [
        Math.round(BACKGROUND[0] * 255),
        Math.round(BACKGROUND[1] * 255),
        Math.round(BACKGROUND[2] * 255),
      ];
      return computeReferenceMetrics(
        cctx.getImageData(0, 0, w, h).data,
        rctx.getImageData(0, 0, w, h).data,
        w,
        h,
        bg,
      );
    },
  },
});

void start();
