import '@vertexvis/viewer/viewer.css';

import {
  FrameCameraBase,
  type InteractionHandler,
  type ReceivedFrame,
} from '@vertexvis/viewer';
import { defineCustomElements } from '@vertexvis/viewer/loader';

import {
  type CameraModel,
  cameraModel,
  sameView,
  viewAngleBetween,
} from './camera';
import { loadConfig } from './config';
import {
  checkConsistency,
  type ConsistencyResult,
  type DepthView,
} from './consistency';
import {
  type AutoMotion,
  CameraController,
  type LocalCamera,
} from './controls';
import { type Keyframe, KeyframeStore, viewDifference } from './keyframes';
import { median, v3 } from './math';
import {
  type Coverage,
  type RenderInfo,
  type RenderOptions,
  WarpRenderer,
} from './renderer';

type Mode = 'sdk' | 'reproject' | 'split';

/** One row per coverage readback; the raw material for the notes' tables. */
interface Sample {
  t: number;
  mode: Mode;
  rateLimit: number | 'all';
  motion: string;
  interacting: boolean;
  displayFps: number;
  receivedPerSecond: number;
  usedPerSecond: number;
  viewAgeMs?: number;
  sinceArrivalMs: number;
  warpAngle: number;
  /** How far ahead of the camera the server was being asked to draw. */
  leadMs: number;
  roundTripMs?: number;
  plain: boolean;
  coverage: Coverage;
  frameWidth: number;
  frameHeight: number;
  serverScale: number;
}

const CACHE_SIZE = 3;
const SETTLE_TIMEOUT_MS = 3000;

const viewer = document.getElementById('viewer') as HTMLVertexViewerElement;
const stage = document.getElementById('stage') as HTMLElement;
const hud = document.getElementById('hud') as HTMLElement;
const message = document.getElementById('message') as HTMLElement;
const warpCanvas = document.getElementById('warp-canvas') as HTMLCanvasElement;
const todayCanvas = document.getElementById(
  'today-canvas',
) as HTMLCanvasElement;
const sdkLabel = document.getElementById('sdk-label') as HTMLElement;

const DISCONTINUITY = 6;
const renderOptions: RenderOptions = {
  holeViz: false,
  neighbourFill: true,
  discontinuity: DISCONTINUITY,
  smoothFill: true,
  extendEdges: true,
  cacheEmpty: false,
};

let mode: Mode = 'reproject';
/** Output resolution of the reprojected view relative to the pane. */
let outputScale = 1;
let outputScaleChoice = 0;
let renderer: WarpRenderer | undefined;
let store: KeyframeStore | undefined;
let controller: CameraController | undefined;

let lastFrame: ReceivedFrame | undefined;
let currentModel: CameraModel | undefined;
let currentModelFor: LocalCamera | undefined;
let currentModelBounds: unknown;
/** When a server frame last showed exactly the local camera's view. */
let matchedAt = 0;

let displayFps = 0;
let tickTimes: number[] = [];
let rendererError: string | undefined;
let lastCoverage: Coverage | undefined;
let lastCoverageAt = 0;
let lastRenderInfo: RenderInfo | undefined;
let lastHudAt = 0;
let lastConsistencyAt = 0;
let loadError: string | undefined;

const samples: Sample[] = [];
const consistency: ConsistencyResult[] = [];
const captures: DepthView[] = [];

function showMessage(text: string | undefined): void {
  message.hidden = text == null;
  message.textContent = text ?? '';
}

function localFromFrame(camera: FrameCameraBase): LocalCamera | undefined {
  if (!camera.isPerspective()) return undefined;
  return {
    position: camera.position,
    lookAt: camera.lookAt,
    up: camera.up,
    fovY: camera.fovY,
  };
}

/** The camera to draw from right now, built the way the SDK builds its own. */
function resolveCurrentCamera(): CameraModel | undefined {
  const local = controller?.camera;
  if (local == null || lastFrame == null) return currentModel;

  const bounds = lastFrame.scene.boundingBox;
  if (local !== currentModelFor || bounds !== currentModelBounds) {
    currentModel = cameraModel(
      FrameCameraBase.fromBoundingBox(
        local,
        bounds,
        lastFrame.scene.camera.aspectRatio,
      ),
    );
    currentModelFor = local;
    currentModelBounds = bounds;
  }
  return currentModel;
}

/**
 * True from the end of a local interaction until the server has caught up
 * with it. Frames still in flight from during the interaction show older
 * cameras and must not pull the local camera back.
 */
function awaitingSettle(): boolean {
  if (controller == null || controller.interacting) return false;
  const endedAt = controller.interactionEndedAt;
  return matchedAt < endedAt && performance.now() - endedAt < SETTLE_TIMEOUT_MS;
}

function adoptFrameCamera(keyframe: Keyframe): void {
  if (controller == null) return;
  const local = localFromFrame(keyframe.camera.source);
  controller.camera = local;
  currentModel = keyframe.camera;
  currentModelFor = local;
  currentModelBounds = lastFrame?.scene.boundingBox;
}

/**
 * False for frames of the view the camera rested at, which keep arriving for
 * a moment after an interaction starts.
 */
function isForCurrentInteraction(frame: ReceivedFrame): boolean {
  if (controller == null || !controller.interacting) return false;
  const start = controller.startedFrom;
  if (start == null) return true;
  const { position, lookAt } = frame.scene.camera;
  const tolerance = v3.dist(start.position, start.lookAt) * 2e-5;
  return (
    v3.dist(position, start.position) > tolerance ||
    v3.dist(lookAt, start.lookAt) > tolerance
  );
}

function handleKeyframe(keyframe: Keyframe, previous?: Keyframe): void {
  controller?.noteKeyframe(keyframe.camera.position, performance.now());
  if (controller != null && !controller.interacting) {
    const current = resolveCurrentCamera();
    if (current == null || sameView(current, keyframe.camera)) {
      matchedAt = performance.now();
      adoptFrameCamera(keyframe);
    } else if (!awaitingSettle()) {
      // The camera moved for a reason other than local input (for example a
      // fly-to animation), so follow the server.
      adoptFrameCamera(keyframe);
    }
  }

  drawToday(keyframe);
  probeConsistency(keyframe, previous);
}

/**
 * The left pane's stand-in for the SDK canvas when the keyframe limiter is on:
 * the same image at the same rectangle, but only for frames that were kept.
 */
function drawToday(keyframe: Keyframe): void {
  if (todayCanvas.hidden) return;
  const context = todayCanvas.getContext('2d');
  if (context == null) return;
  resizeCanvas(todayCanvas);
  const { geometry, background } = keyframe;
  const scaleX = todayCanvas.width / geometry.frameWidth;
  const scaleY = todayCanvas.height / geometry.frameHeight;
  const [r, g, b] = background.map((c) => Math.round(c * 255));
  context.fillStyle = `rgb(${r} ${g} ${b})`;
  context.fillRect(0, 0, todayCanvas.width, todayCanvas.height);
  context.drawImage(
    keyframe.image,
    geometry.rectX * scaleX,
    geometry.rectY * scaleY,
    geometry.rectWidth * scaleX,
    geometry.rectHeight * scaleY,
  );
}

function toDepthView(keyframe: Keyframe): DepthView | undefined {
  if (keyframe.depth == null) return undefined;
  return {
    seq: keyframe.seq,
    camera: keyframe.camera,
    geometry: keyframe.depthGeometry,
    width: keyframe.depth.width,
    height: keyframe.depth.height,
    depth: keyframe.depth.pixels,
  };
}

function probeConsistency(keyframe: Keyframe, previous?: Keyframe): void {
  const now = performance.now();
  if (previous == null || now - lastConsistencyAt < 300) return;
  const a = toDepthView(previous);
  const b = toDepthView(keyframe);
  if (a == null || b == null) return;
  if (viewDifference(a.camera, b.camera) < 0.5) return;

  lastConsistencyAt = now;
  const result = checkConsistency(a, b, 6000);
  if (result != null) {
    consistency.push(result);
    if (consistency.length > 500) consistency.splice(0, 100);
  }
}

function resizeCanvas(canvas: HTMLCanvasElement, scale = 1): void {
  const ratio = (window.devicePixelRatio || 1) * scale;
  const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function serverScale(frameWidth: number): number {
  const width = viewer.viewport?.width ?? 0;
  return width > 0 ? frameWidth / width : NaN;
}

function tick(now: number): void {
  requestAnimationFrame(tick);

  tickTimes.push(now);
  while (tickTimes.length > 0 && now - tickTimes[0] > 1000) tickTimes.shift();
  displayFps = tickTimes.length;

  if (controller != null && store != null) {
    controller.update(now);
    if (
      !controller.interacting &&
      matchedAt < controller.interactionEndedAt &&
      !awaitingSettle() &&
      store.latest != null
    ) {
      // The server never showed the camera the interaction ended on.
      matchedAt = performance.now();
      adoptFrameCamera(store.latest);
    }

    const latest = store.latest;
    const current = resolveCurrentCamera();
    if (
      renderer != null &&
      latest != null &&
      current != null &&
      mode !== 'sdk'
    ) {
      resizeCanvas(warpCanvas, outputScale);
      const identity = sameView(current, latest.camera);
      const source = identity ? latest : (store.warpSource ?? latest);
      const cache = store.cache.filter((keyframe) => keyframe !== source);
      const wantCoverage = now - lastCoverageAt > 180;
      if (wantCoverage) lastCoverageAt = now;

      const info = renderer.render(
        identity ? undefined : current,
        source,
        cache,
        renderOptions,
        wantCoverage
          ? (coverage) => recordSample(coverage, source, current, info, now)
          : undefined,
      );
      lastRenderInfo = info;
    }
  }

  if (now - lastHudAt > 250) {
    lastHudAt = now;
    updateHud(now);
  }
}

function recordSample(
  coverage: Coverage,
  source: Keyframe,
  current: CameraModel,
  info: RenderInfo,
  t: number,
): void {
  if (store == null || controller == null) return;
  lastCoverage = coverage;
  const rates = store.rates();
  samples.push({
    t,
    mode,
    rateLimit: store.options.rateLimit ?? 'all',
    motion: describeMotion(controller.autoMotion),
    interacting: controller.interacting,
    displayFps,
    receivedPerSecond: rates.received,
    usedPerSecond: rates.used,
    viewAgeMs: controller.ageOfView(source.camera.position, t),
    sinceArrivalMs: t - source.receivedAt,
    warpAngle: viewDifference(current, source.camera),
    leadMs: controller.leadMs,
    roundTripMs: controller.roundTripMs,
    plain: info.plain,
    coverage,
    frameWidth: source.geometry.frameWidth,
    frameHeight: source.geometry.frameHeight,
    serverScale: serverScale(source.geometry.frameWidth),
  });
  if (samples.length > 20000) samples.splice(0, 5000);
}

function describeMotion(motion: AutoMotion): string {
  return motion.kind === 'off'
    ? 'pointer'
    : `${motion.kind}:${motion.degreesPerSecond}`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(value < 0.0995 ? 2 : 1)}%`;
}

function updateHud(now: number): void {
  if (loadError != null) {
    hud.textContent = '';
    return;
  }
  if (rendererError != null) {
    hud.textContent = `Reprojection is unavailable: ${rendererError}\nShowing the plain SDK image.`;
    return;
  }
  if (store == null || controller == null) {
    hud.textContent = 'Connecting…';
    return;
  }

  const lines: string[] = [];
  const row = (label: string, value: string): void => {
    lines.push(`${label.padEnd(19)}${value}`);
  };
  const latest = store.latest;
  const current = resolveCurrentCamera();
  const rates = store.rates();
  const warping = mode !== 'sdk';
  const todayFps = `${rates.used.toFixed(1)} fps`;

  if (mode === 'split') {
    row('Display', `${displayFps} fps reprojected, ${todayFps} today`);
  } else if (warping) {
    row('Display', `${displayFps} fps`);
  } else {
    row('Display', `${todayFps} (one image per keyframe)`);
  }
  row(
    'Keyframes',
    `${rates.received.toFixed(1)}/s received, ${rates.used.toFixed(1)}/s used`,
  );

  if (latest != null && current != null) {
    const identity = sameView(current, latest.camera);
    const shown = identity ? latest : (store.warpSource ?? latest);
    const viewAge = controller.ageOfView(shown.camera.position, now);
    const sinceArrival = `${(now - shown.receivedAt).toFixed(0)} ms since it arrived`;
    if (identity) {
      row('Keyframe age', 'shows the current view');
    } else {
      row(
        'Keyframe age',
        viewAge != null
          ? `${viewAge.toFixed(0)} ms behind the camera, ${sinceArrival}`
          : sinceArrival,
      );
    }
    if (warping) {
      row(
        'Warp',
        identity
          ? 'none, server image shown as sent'
          : !shown.gpu.hasDepth
            ? 'none, the keyframe has no usable depth'
            : `${viewDifference(current, shown.camera).toFixed(1)}° from frame ${shown.seq}`,
      );
      const roundTrip =
        controller.roundTripMs != null
          ? `a camera's frame is ready ${controller.roundTripMs.toFixed(0)} ms after it is sent`
          : 'no round trip timed yet';
      row(
        'Prediction',
        controller.predict
          ? `asks for the view ${controller.leadMs.toFixed(0)} ms ahead, carrying on ${percent(controller.weights[0] + controller.weights[1])} of the current motion; ${roundTrip}`
          : `off; ${roundTrip}`,
      );
    }

    const { geometry } = latest;
    const scale = serverScale(geometry.frameWidth);
    row(
      'Server frame',
      `${geometry.frameWidth}x${geometry.frameHeight}, scale ${Number.isFinite(scale) ? scale.toFixed(2) : '?'}`,
    );
    const depthBytes = store.records[store.records.length - 1]?.wireDepthBytes;
    row(
      'Image',
      `${latest.gpu.width}x${latest.gpu.height}, ${(latest.jpegBytes / 1024).toFixed(1)} kB colour + ${depthBytes != null ? `${(depthBytes / 1024).toFixed(1)} kB depth` : 'no depth'}`,
    );
  }

  if (!warping) {
    row('Holes', 'none (nothing is reprojected)');
  } else if (lastCoverage != null) {
    const c = lastCoverage;
    const disoccluded = c.fillBackground + c.fillInterior;
    row(
      'Holes',
      `${percent(1 - c.latest)} of pixels not in the latest keyframe`,
    );
    row('  cache, geometry', percent(c.cache));
    row('  cache, empty', percent(c.cacheBackground));
    row(
      renderOptions.neighbourFill ? '  neighbour fill' : '  left unfilled',
      percent(disoccluded),
    );
    row(
      '  off frame',
      `${percent(c.uncovered + c.edgeExtended)} in no keyframe, drawn ${
        c.edgeExtended > 0 && renderOptions.neighbourFill
          ? "from the frame's edge"
          : 'as background'
      }`,
    );
    if (renderOptions.holeViz) {
      row(
        '',
        "cyan cache, orange and red fill, magenta off frame (pale: frame's edge)",
      );
    }
    const mesh = store.warpSource?.gpu.meshStats;
    if (mesh != null && mesh.geometry > 0) {
      row(
        'Surfaces',
        `${percent(mesh.steepKept / mesh.geometry)} of the mesh steep but kept, ${percent(mesh.jump / mesh.geometry)} cut at depth jumps`,
      );
    }
  }

  const { interactive, settled } = store.depthOnWire;
  row(
    'Depth sent',
    `${interactive.withDepth}/${interactive.frames} frames while moving, ${settled.withDepth}/${settled.frames} at rest`,
  );

  const recent = consistency.slice(-20);
  if (recent.length > 0) {
    row(
      'Depth agreement',
      `${median(recent.map((r) => r.medianPixelError)).toFixed(2)} px between keyframes`,
    );
  }

  if (renderer != null && lastRenderInfo != null && warping) {
    row(
      'Renderer',
      `${warpCanvas.width}x${warpCanvas.height}, ${
        lastRenderInfo.plain
          ? 'no warp'
          : `${lastRenderInfo.keyframesDrawn} keyframes, ${(lastRenderInfo.triangles / 1000).toFixed(0)}k triangles`
      }`,
    );
    row('', `WebGPU on ${renderer.adapterDescription}`);
  }
  row(
    'Limiter',
    store.options.rateLimit != null
      ? `${store.options.rateLimit} keyframes/s while moving`
      : 'off',
  );

  hud.textContent = lines.join('\n');
}

function setMode(next: Mode): void {
  mode = next;
  stage.dataset.mode = next;
  document
    .querySelectorAll<HTMLButtonElement>('button[data-mode]')
    .forEach((button) =>
      button.classList.toggle('active', button.dataset.mode === next),
    );
}

function setRateLimit(rate: number | undefined): void {
  if (store != null) store.options.rateLimit = rate;
  todayCanvas.hidden = rate == null;
  sdkLabel.textContent =
    rate == null
      ? 'Today: SDK image'
      : `Today: SDK image, ${rate} frames/s kept while moving`;
  if (rate != null && store?.latest != null) drawToday(store.latest);
  document
    .querySelectorAll<HTMLButtonElement>('button[data-rate]')
    .forEach((button) =>
      button.classList.toggle(
        'active',
        button.dataset.rate === (rate == null ? 'all' : String(rate)),
      ),
    );
}

function setMotion(value: string): void {
  if (controller == null) return;
  const [kind, speed] = value.split(':');
  if (kind === 'orbit') {
    controller.setAutoMotion({ kind, degreesPerSecond: Number(speed) });
  } else if (kind === 'swing') {
    controller.setAutoMotion({
      kind,
      degreesPerSecond: Number(speed),
      amplitude: 25,
    });
  } else {
    controller.setAutoMotion({ kind: 'off' });
  }
  (document.getElementById('motion') as HTMLSelectElement).value = value;
}

/** `choice` 0 picks full resolution on a GPU and half on a CPU rasterizer. */
function setOutputScale(choice: number): void {
  outputScaleChoice = choice;
  outputScale = choice > 0 ? choice : renderer?.software === true ? 0.5 : 1;
  (document.getElementById('output-scale') as HTMLSelectElement).value =
    String(choice);
}

/**
 * The changes made for views from close to the model, switched together so
 * the same build shows the view with and without them. The mesh is built when
 * a keyframe arrives, so that part applies from the next keyframe.
 */
function setCloseRangeFixes(enabled: boolean): void {
  renderOptions.smoothFill = enabled;
  renderOptions.extendEdges = enabled;
  renderOptions.cacheEmpty = !enabled;
  if (store != null) store.options.keepSteepSurfaces = enabled;
  (document.getElementById('close-range') as HTMLInputElement).checked =
    enabled;
}

function setPrediction(enabled: boolean): void {
  if (controller != null) controller.predict = enabled;
  (document.getElementById('prediction') as HTMLInputElement).checked = enabled;
}

function setCacheEnabled(enabled: boolean): void {
  if (store == null) return;
  store.options.cacheSize = enabled ? CACHE_SIZE : 0;
  if (!enabled) store.flushCache();
  (document.getElementById('fill-cache') as HTMLInputElement).checked = enabled;
}

function bindToolbar(): void {
  document
    .querySelectorAll<HTMLButtonElement>('button[data-mode]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        setMode(button.dataset.mode as Mode),
      ),
    );
  document
    .querySelectorAll<HTMLButtonElement>('button[data-rate]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        setRateLimit(
          button.dataset.rate === 'all'
            ? undefined
            : Number(button.dataset.rate),
        ),
      ),
    );

  const holeViz = document.getElementById('hole-viz') as HTMLInputElement;
  holeViz.addEventListener('change', () => {
    renderOptions.holeViz = holeViz.checked;
  });
  const fillCache = document.getElementById('fill-cache') as HTMLInputElement;
  fillCache.addEventListener('change', () =>
    setCacheEnabled(fillCache.checked),
  );
  const fillNeighbour = document.getElementById(
    'fill-neighbour',
  ) as HTMLInputElement;
  fillNeighbour.addEventListener('change', () => {
    renderOptions.neighbourFill = fillNeighbour.checked;
  });

  const closeRange = document.getElementById('close-range') as HTMLInputElement;
  closeRange.addEventListener('change', () =>
    setCloseRangeFixes(closeRange.checked),
  );
  const prediction = document.getElementById('prediction') as HTMLInputElement;
  prediction.addEventListener('change', () =>
    setPrediction(prediction.checked),
  );

  const motion = document.getElementById('motion') as HTMLSelectElement;
  motion.addEventListener('change', () => setMotion(motion.value));
  const meshStep = document.getElementById('mesh-step') as HTMLSelectElement;
  meshStep.addEventListener('change', () => {
    if (store != null) store.options.meshStep = Number(meshStep.value);
  });
  const output = document.getElementById('output-scale') as HTMLSelectElement;
  output.addEventListener('change', () => setOutputScale(Number(output.value)));
  document.getElementById('fit')?.addEventListener('click', () => {
    void fit();
  });
}

async function fit(): Promise<void> {
  const scene = await viewer.scene();
  await scene
    .camera()
    .viewAll()
    .render({ animation: { milliseconds: 500 } });
}

async function start(): Promise<void> {
  bindToolbar();
  requestAnimationFrame(tick);

  const config = await loadConfig();
  if (config.streamKey == null || config.streamKey === '') {
    loadError =
      'No stream key. Start this example with:\nnode examples/reprojection-poc/start.mjs --stream-key <key>';
    showMessage(loadError);
    return;
  }

  try {
    renderer = await WarpRenderer.create(warpCanvas);
  } catch (error) {
    rendererError = String((error as Error).message ?? error);
    setMode('sdk');
  }

  setOutputScale(outputScaleChoice);

  await defineCustomElements(window);
  await customElements.whenDefined('vertex-viewer');
  viewer.configEnv = config.env;
  if (config.network != null) {
    viewer.config = JSON.stringify({ network: config.network });
  }

  controller = new CameraController(stage, () => {
    const bounds = lastFrame?.scene.boundingBox;
    return bounds != null
      ? {
          x: (bounds.min.x + bounds.max.x) / 2,
          y: (bounds.min.y + bounds.max.y) / 2,
          z: (bounds.min.z + bounds.max.z) / 2,
        }
      : undefined;
  });
  controller.predict = true;

  if (renderer != null) {
    store = new KeyframeStore(renderer, {
      rateLimit: undefined,
      cacheSize: CACHE_SIZE,
      cacheMinAngle: 6,
      meshStep: 0,
      // A CPU rasterizer spends its time on vertices; a GPU does not.
      cellBudget: renderer.software ? 25_000 : 4_000_000,
      discontinuity: DISCONTINUITY,
      keepSteepSurfaces: true,
    });
    store.onKeyframe = handleKeyframe;
  }

  viewer.addEventListener('frameReceived', (event) => {
    const frame = (event as CustomEvent<ReceivedFrame>).detail;
    lastFrame = frame;
    void store?.ingest(
      frame,
      isForCurrentInteraction(frame),
      controller?.ageOfView(frame.scene.camera.position, performance.now()),
    );
  });

  const handler: InteractionHandler = {
    initialize: (_element, api) => controller?.setApi(api),
    dispose: () => undefined,
  };

  try {
    await viewer.load(`urn:vertex:stream-key:${config.streamKey}`);
  } catch (error) {
    loadError = `The viewer could not load the stream (env ${config.env}).\n${String((error as Error)?.stack ?? error)}`;
    showMessage(loadError);
    return;
  }

  await viewer.registerInteractionHandler(handler);

  // The frame object hides whether its depth was sent or reused, so read the
  // server's own message as well.
  viewer.stream?.onRequest((msg) => {
    const drawFrame = msg.request.drawFrame;
    if (drawFrame != null) {
      store?.recordWire(
        Number(drawFrame.sequenceNumber),
        drawFrame.depthBuffer?.value?.byteLength ?? null,
      );
    }
  });
}

/** Hooks for scripted measurement from the console or a driver script. */
Object.assign(window, {
  poc: {
    get store() {
      return store;
    },
    get controller() {
      return controller;
    },
    get renderer() {
      return renderer;
    },
    get lastFrame() {
      return lastFrame;
    },
    get loadError() {
      return loadError;
    },
    samples,
    consistency,
    captures,
    renderOptions,
    setOutputScale,
    /** GPU time per warped display frame, with the camera turned by `degrees`. */
    async bench(degrees = 5, frames = 20): Promise<number | undefined> {
      const source = store?.warpSource;
      const local = controller?.camera;
      if (
        renderer == null ||
        source == null ||
        local == null ||
        lastFrame == null
      ) {
        return undefined;
      }
      const turned = v3.add(
        local.lookAt,
        v3.rotate(
          v3.sub(local.position, local.lookAt),
          v3.normalize(local.up),
          (degrees * Math.PI) / 180,
        ),
      );
      const camera = cameraModel(
        FrameCameraBase.fromBoundingBox(
          { ...local, position: turned },
          lastFrame.scene.boundingBox,
          lastFrame.scene.camera.aspectRatio,
        ),
      );
      const cache = (store?.cache ?? []).filter((k) => k !== source);
      await renderer.finished();
      const start = performance.now();
      for (let i = 0; i < frames; i++) {
        renderer.render(camera, source, cache, renderOptions);
      }
      await renderer.finished();
      return (performance.now() - start) / frames;
    },
    setMode,
    setRateLimit,
    setMotion,
    setCacheEnabled,
    setCloseRangeFixes,
    setPrediction,
    fit,
    isSettled(): boolean {
      const current = resolveCurrentCamera();
      return (
        controller != null &&
        !controller.interacting &&
        store?.latest != null &&
        current != null &&
        sameView(current, store.latest.camera)
      );
    },
    /** Keeps the current warp source for later pairwise comparison. */
    capture(): number {
      const view =
        store?.warpSource != null ? toDepthView(store.warpSource) : undefined;
      if (view == null) return -1;
      captures.push({ ...view, depth: view.depth.slice() });
      return captures.length - 1;
    },
    compare(
      i: number,
      j: number,
      texelCentre = 0,
    ): ConsistencyResult | undefined {
      return checkConsistency(captures[i], captures[j], 40000, texelCentre);
    },
    viewAngleBetween,
  },
});

void start();
