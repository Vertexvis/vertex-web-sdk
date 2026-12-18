import type { ReceivedFrame } from '@vertexvis/viewer';
import { describe, expect, it, vi } from 'vitest';

import {
  type Capture,
  CaptureClient,
  isStartupFrameReady,
  unprojectCapturePixel,
} from '../captures';
import { v3, type Vec3 } from '../math';
import { computeReferenceMetrics } from '../metrics';
import {
  analyse,
  CapturePlanner,
  capturePressure,
  rayBoxInterval,
  shouldUsePerspectiveCapture,
} from '../planner';
import { resolveAutoCapacity } from '../surfels';

function startupFrame(
  partialFrame: boolean,
  width: number,
  height: number,
): ReceivedFrame {
  return {
    partialFrame,
    image: {
      imageAttr: {
        imageRect: { x: 0, y: 0, width, height },
      },
    },
  } as unknown as ReceivedFrame;
}

describe('Phase 2 volumetric-poc fixes', () => {
  describe('isStartupFrameReady', () => {
    it('defers 1x1 partial progressive-load frames until non-partial or grace timeout', () => {
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 0)).toBe(false);
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 1500)).toBe(false);
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 3000)).toBe(true);
    });

    it('accepts non-partial frames immediately regardless of rect size', () => {
      expect(isStartupFrameReady(startupFrame(false, 1, 1), 0)).toBe(true);
      expect(isStartupFrameReady(startupFrame(false, 1024, 768), 0)).toBe(true);
    });

    it('accepts geometry-bearing partial frames after the short 500 ms wait', () => {
      expect(isStartupFrameReady(startupFrame(true, 640, 480), 200)).toBe(
        false,
      );
      expect(isStartupFrameReady(startupFrame(true, 640, 480), 500)).toBe(true);
    });
  });

  describe('perspective capture transport and unprojection', () => {
    it('unprojectCapturePixel matches linear eye-Z perspective geometry', () => {
      const fovY = 90;
      const halfH = Math.tan((fovY * Math.PI) / 360); // 1.0
      const cap = {
        projection: 'perspective' as const,
        width: 100,
        height: 100,
        frameWidth: 100,
        frameHeight: 100,
        rect: { x: 0, y: 0, width: 100, height: 100 },
        origin: { x: 0, y: 0, z: 10 },
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        dir: { x: 0, y: 0, z: -1 },
        halfW: halfH,
        halfH,
        near: 1,
        range: 9,
      };
      // Centre pixel (49.5 + 0.5 = 50 -> ndc = 0,0) at mid depth (z = 1 + 0.5 * 9 = 5.5)
      const center = unprojectCapturePixel(cap, 49.5, 49.5, 32767.5, 0.5);
      expect(center.x).toBeCloseTo(0, 4);
      expect(center.y).toBeCloseTo(0, 4);
      expect(center.z).toBeCloseTo(4.5, 4);

      // Top-right corner (fx = 100, fy = 0 -> ndc = +1, +1) at z = 5.5 -> (+5.5, +5.5, 4.5)
      const corner = unprojectCapturePixel(cap, 99.5, -0.5, 32767.5, 0.5);
      expect(corner.x).toBeCloseTo(5.5, 4);
      expect(corner.y).toBeCloseTo(5.5, 4);
      expect(corner.z).toBeCloseTo(4.5, 4);
    });

    it('CaptureClient sends perspective replaceCamera and decodes perspective frames', async () => {
      const replaceCamera = vi.fn((_req: unknown, _withResp?: boolean) =>
        Promise.resolve(),
      );
      const viewer = {
        stream: { replaceCamera },
      } as unknown as HTMLVertexViewerElement;
      const client = new CaptureClient(viewer);

      const origWindow = (globalThis as unknown as { window?: unknown }).window;
      const origCreateImageBitmap = globalThis.createImageBitmap;
      (globalThis as unknown as { window: unknown }).window = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
      globalThis.createImageBitmap = vi.fn(() =>
        Promise.resolve({ width: 4, height: 4 } as ImageBitmap),
      );
      try {
        const bounds = {
          min: { x: -10, y: -10, z: -10 },
          max: { x: 10, y: 10, z: 10 },
        };
        const promise = client.request(
          {
            kind: 'focus',
            projection: 'perspective',
            position: { x: 0, y: 0, z: 2 },
            target: { x: 0, y: 0, z: 0 },
            dir: { x: 0, y: 0, z: -1 },
            up: { x: 0, y: 1, z: 0 },
            fovY: 45,
            fovHeight: 2,
            stride: 1,
          },
          bounds,
        );

        expect(replaceCamera).toHaveBeenCalledTimes(1);
        const sentArg = replaceCamera.mock.calls[0][0] as {
          camera: { perspective?: { fovY: { value: number } } };
          frameCorrelationId: { value: string };
        };
        expect(sentArg.camera.perspective?.fovY.value).toBe(45);

        const depthPixels = new Uint16Array(16).fill(32768);
        const frame = {
          correlationIds: [sentArg.frameCorrelationId.value],
          temporalRefinementCorrelationId: '',
          sequenceNumber: 7,
          partialFrame: false,
          depthBufferBytes: new Uint8Array([1, 2, 3]),
          depthBuffer: () => Promise.resolve({ pixels: depthPixels }),
          image: {
            imageBytes: new Uint8Array([4, 5]),
            imageAttr: {
              frameDimensions: { width: 100, height: 100 },
              imageRect: { x: 10, y: 20, width: 4, height: 4 },
              imageScale: 1,
            },
          },
          scene: {
            hasChanged: true,
            boundingBox: bounds,
            crossSection: { sectionPlanes: [] },
            modelViewId: undefined,
            sceneViewSummary: { visibleSummary: { count: 1 } },
            camera: {
              isOrthographic: () => false,
              isPerspective: () => true,
              position: { x: 0, y: 0, z: 2 },
              lookAt: { x: 0, y: 0, z: 0 },
              direction: { x: 0, y: 0, z: -1 },
              up: { x: 0, y: 1, z: 0 },
              near: 0.5,
              far: 12.5,
              fovY: 45,
              aspectRatio: 1,
            },
          },
        } as unknown as ReceivedFrame;

        client.ingest(frame);
        const result = await promise;
        expect(typeof result).toBe('object');
        const cap = result as Capture;
        expect(cap.projection).toBe('perspective');
        expect(cap.origin).toEqual({ x: 0, y: 0, z: 2 });
        expect(cap.near).toBe(0.5);
        expect(cap.range).toBe(12);
        expect(cap.halfH).toBeCloseTo(Math.tan((45 * Math.PI) / 360), 6);
        expect(cap.halfW).toBeCloseTo(cap.halfH, 6);
      } finally {
        globalThis.createImageBitmap = origCreateImageBitmap;
        if (origWindow == null) {
          delete (globalThis as unknown as { window?: unknown }).window;
        }
      }
    });
  });

  describe('planner perspective selection for interiors and deep frustums', () => {
    const carBounds = {
      min: { x: -2000, y: -1000, z: -200 },
      max: { x: 2000, y: 1000, z: 1000 },
    };

    it('uses perspective when eye is inside or close to bounds, and orthographic from afar', () => {
      // Interior cockpit camera
      expect(
        shouldUsePerspectiveCapture({ x: -325, y: 42, z: 951 }, carBounds),
      ).toBe(true);
      // Far exterior camera
      expect(
        shouldUsePerspectiveCapture({ x: 0, y: 0, z: 7000 }, carBounds),
      ).toBe(false);
      // Far exterior camera with deep frustum depth spread (> 2.2x)
      expect(
        shouldUsePerspectiveCapture({ x: 0, y: 0, z: 7000 }, carBounds, 3.0),
      ).toBe(true);
    });

    it('emits perspective focus capture rooted at user eye when inside scene bounds', () => {
      const planner = new CapturePlanner();
      const w = 16;
      const h = 16;
      const data = new Float32Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = 1;
        data[i * 4 + 1] = 3.0; // coarse
        data[i * 4 + 2] = 600;
        data[i * 4 + 3] = 0;
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      const interiorView = {
        position: { x: -325, y: 42, z: 951 },
        lookAt: { x: 436, y: -150, z: 377 },
        up: { x: 0, y: 0, z: 1 },
        fovY: 45,
      };
      const req = planner.next({
        view: interiorView,
        aspect: 1,
        viewHeight: 1000,
        captureHeight: 1440,
        bounds: carBounds,
        analysis,
      });
      expect(req).toBeDefined();
      expect(req?.projection).toBe('perspective');
      expect(req?.position).toEqual(interiorView.position);
      expect(req?.fovY).toBeGreaterThan(45);
    });

    it('queueView keeps perspective capture fovY at least view.fovY on high-DPR viewports', () => {
      const planner = new CapturePlanner();
      const interiorView = {
        position: { x: -100, y: 200, z: 700 },
        lookAt: { x: 600, y: -150, z: 350 },
        up: { x: 0, y: 0, z: 1 },
        fovY: 50,
      };
      planner.queueView(interiorView, carBounds, 2136, 1440);
      const req = planner.next();
      expect(req).toBeDefined();
      expect(req?.projection).toBe('perspective');
      expect(req?.fovY).toBeGreaterThanOrEqual(50);
    });

    it('rayBoxInterval clips rays tightly to the scene AABB', () => {
      const box = {
        min: { x: -1, y: -1, z: -1 },
        max: { x: 1, y: 1, z: 1 },
      };
      const hit = rayBoxInterval(
        { x: 0, y: 0, z: 5 },
        { x: 0, y: 0, z: -1 },
        box,
      );
      expect(hit).toEqual([4, 6]);
      // Ray starting inside box starts at tNear = 0
      const inside = rayBoxInterval(
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        box,
      );
      expect(inside).toEqual([0, 1]);
      // Miss returns undefined
      expect(
        rayBoxInterval({ x: 5, y: 5, z: 5 }, { x: 0, y: 0, z: -1 }, box),
      ).toBeUndefined();
    });
  });

  describe('computeReferenceMetrics', () => {
    it('computes PSNR, MAE, and pinhole percentage over non-background reference pixels', () => {
      // 2x2 image: 2 background pixels (255,255,255), 2 model pixels (100,100,100)
      const ref = new Uint8ClampedArray([
        255, 255, 255, 255, 255, 255, 255, 255, 100, 100, 100, 255, 100, 100,
        100, 255,
      ]);
      // Cloud matches 1st model pixel exactly, has a white pinhole on 2nd model pixel
      const cloud = new Uint8ClampedArray([
        255, 255, 255, 255, 255, 255, 255, 255, 100, 100, 100, 255, 255, 255,
        255, 255,
      ]);
      const m = computeReferenceMetrics(cloud, ref, 2, 2);
      expect(m.modelPixels).toBe(2);
      expect(m.pinholePct).toBeCloseTo(50, 4);
      expect(m.mae).toBeCloseTo(155 / 2, 4);
      expect(m.psnr).toBeGreaterThan(0);

      // Identical buffers yield Infinity PSNR, 0 MAE, 0% pinholes
      const exact = computeReferenceMetrics(ref, ref, 2, 2);
      expect(exact.psnr).toBe(Infinity);
      expect(exact.mae).toBe(0);
      expect(exact.pinholePct).toBe(0);
    });
  });

  describe('adapter-limit auto capacity gating and high-occupancy pressure relief', () => {
    const GiB = 1024 * 1024 * 1024;
    const MiB = 1024 * 1024;

    it('gates 4M Auto capacity on non-software adapters with >=1 GiB buffer and >=256 MiB storage binding', () => {
      // Software / fallback renderer stays at 400k regardless of reported limits
      expect(
        resolveAutoCapacity({
          software: true,
          maxBufferSize: 4 * GiB,
          maxStorageBufferBindingSize: 4 * GiB,
        }),
      ).toBe(400_000);

      // Baseline / weaker WebGPU adapters stay at 2M
      expect(
        resolveAutoCapacity({
          software: false,
          maxBufferSize: 256 * MiB,
          maxStorageBufferBindingSize: 128 * MiB,
        }),
      ).toBe(2_000_000);
      expect(
        resolveAutoCapacity({
          software: false,
          maxBufferSize: GiB,
          maxStorageBufferBindingSize: 128 * MiB,
        }),
      ).toBe(2_000_000);
      expect(
        resolveAutoCapacity({
          software: false,
          maxBufferSize: 512 * MiB,
          maxStorageBufferBindingSize: 512 * MiB,
        }),
      ).toBe(2_000_000);

      // Capable discrete / Apple Silicon adapters raise Auto capacity to 4M
      expect(
        resolveAutoCapacity({
          software: false,
          maxBufferSize: GiB,
          maxStorageBufferBindingSize: 256 * MiB,
        }),
      ).toBe(4_000_000);

      // Explicit ?capacity override still wins
      expect(
        resolveAutoCapacity(
          {
            software: false,
            maxBufferSize: 4 * GiB,
            maxStorageBufferBindingSize: 4 * GiB,
          },
          3_000_000,
        ),
      ).toBe(3_000_000);
    });

    it('adapts stride and caps effectiveViewHeight under high cloud occupancy', () => {
      const low = capturePressure(
        { alive: 1_500_000, inView: 700_000, capacity: 4_000_000 },
        2136,
        1440,
      );
      expect(low).toEqual({
        stride: 1,
        effectiveViewHeight: 2136,
        clampPerspectiveFov: false,
      });

      // Zoomed-out orbit view whose inView is inflated by evictable finerThanView surfels stays at full detail
      const zoomedOutWithFine = capturePressure(
        {
          alive: 3_700_000,
          inView: 2_800_000,
          finerThanView: 1_000_000,
          capacity: 4_000_000,
        },
        2136,
        1440,
      );
      expect(zoomedOutWithFine).toEqual({
        stride: 1,
        effectiveViewHeight: 2136,
        clampPerspectiveFov: false,
      });

      // Moderate pressure (protected inView >= 55%): caps 2x DPR viewHeight while keeping stride 1
      const moderate = capturePressure(
        {
          alive: 3_500_000,
          inView: 2_300_000,
          finerThanView: 0,
          capacity: 4_000_000,
        },
        2136,
        1440,
      );
      expect(moderate.stride).toBe(1);
      expect(moderate.effectiveViewHeight).toBeLessThan(2136);
      expect(moderate.effectiveViewHeight).toBeGreaterThanOrEqual(1440);
      expect(moderate.clampPerspectiveFov).toBe(true);

      // Moderate pressure leaves 1x DPR viewHeight (<= captureHeight) untouched
      const moderate1x = capturePressure(
        {
          alive: 3_500_000,
          inView: 2_300_000,
          finerThanView: 0,
          capacity: 4_000_000,
        },
        1068,
        1440,
      );
      expect(moderate1x.stride).toBe(1);
      expect(moderate1x.effectiveViewHeight).toBe(1068);

      // Severe pressure (protected inView >= 70%): switches stride 1 -> 2 and caps viewHeight
      const severe = capturePressure(
        {
          alive: 3_800_000,
          inView: 2_900_000,
          finerThanView: 0,
          capacity: 4_000_000,
        },
        2136,
        1440,
      );
      expect(severe.stride).toBe(2);
      expect(severe.effectiveViewHeight).toBe(1800);
      expect(severe.clampPerspectiveFov).toBe(true);
    });

    it('CapturePlanner emits stride=2 and wider fovHeight when occupancy hits severe pressure', () => {
      const carBounds = {
        min: { x: -2000, y: -1000, z: -200 },
        max: { x: 2000, y: 1000, z: 1000 },
      };
      const w = 16;
      const h = 16;
      const data = new Float32Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = 1;
        data[i * 4 + 1] = 3.0;
        data[i * 4 + 2] = 2500;
        data[i * 4 + 3] = 0;
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      const view = {
        position: { x: 0, y: -3500, z: -2000 },
        lookAt: { x: 0, y: 0, z: 400 },
        up: { x: 0, y: 0, z: 1 },
        fovY: 45,
      };

      const plannerLow = new CapturePlanner();
      const reqLow = plannerLow.next({
        view,
        aspect: 1,
        viewHeight: 2136,
        captureHeight: 1440,
        bounds: carBounds,
        analysis,
        occupancy: { alive: 1_000_000, inView: 600_000, capacity: 4_000_000 },
      });
      expect(reqLow?.stride).toBe(1);

      const plannerHigh = new CapturePlanner();
      const reqHigh = plannerHigh.next({
        view,
        aspect: 1,
        viewHeight: 2136,
        captureHeight: 1440,
        bounds: carBounds,
        analysis,
        occupancy: { alive: 3_700_000, inView: 2_900_000, capacity: 4_000_000 },
      });
      expect(reqHigh?.stride).toBe(2);
      expect(reqHigh!.fovHeight).toBeGreaterThan(reqLow!.fovHeight);
    });
  });

  describe('localized sub-window tilt() pixel floor on dispersed grazing holes', () => {
    function encodeOctScoreNormal(n: Vec3): number {
      const unit = v3.normalize(n);
      const l1 = Math.abs(unit.x) + Math.abs(unit.y) + Math.abs(unit.z);
      let px = unit.x / l1;
      let py = unit.y / l1;
      if (unit.z < 0) {
        const ox = (1 - Math.abs(py)) * (px >= 0 ? 1 : -1);
        const oy = (1 - Math.abs(px)) * (py >= 0 ? 1 : -1);
        px = ox;
        py = oy;
      }
      const qx = Math.round((px * 0.5 + 0.5) * 2047);
      const qy = Math.round((py * 0.5 + 0.5) * 2047);
      return 1 + qx * 2048 + qy;
    }

    it('triggers targeted tilted captures on dispersed 8-px grazing patches after a straight capture and respects stall cap', () => {
      // 32x32 score grid with two separated 4x2 (8 px) opposing grazing patches:
      // total need = 16 px (>= minNeedPixels 12, 1.56% > 1% needThreshold),
      // while each localized sub-window contains only 8 px (< 12, >= 6).
      const w = 32;
      const h = 32;
      const data = new Float32Array(w * h * 4);
      const leftGrazing = encodeOctScoreNormal({ x: -0.92, y: 0, z: 0.39 });
      const rightGrazing = encodeOctScoreNormal({ x: 0.92, y: 0, z: 0.39 });
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          data[i] = 1;
          data[i + 2] = 10;
          if (x >= 2 && x < 6 && y >= 14 && y < 16) {
            data[i + 1] = 3.0;
            data[i + 3] = leftGrazing;
          } else if (x >= 26 && x < 30 && y >= 14 && y < 16) {
            data[i + 1] = 3.0;
            data[i + 3] = rightGrazing;
          } else {
            data[i + 1] = 0.5;
          }
        }
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      expect(analysis.coarse).toBe(16);

      const planner = new CapturePlanner();
      planner.options.minNeedPixels = 12;
      planner.options.stallCaptures = 3;
      const view = {
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      const bounds = {
        min: { x: -1, y: -1, z: -1 },
        max: { x: 1, y: 1, z: 1 },
      };

      const emitted: string[] = [];
      for (let step = 0; step < 12; step++) {
        const req = planner.next({
          view,
          aspect: 1,
          viewHeight: 1000,
          captureHeight: 1440,
          bounds,
          analysis,
        });
        if (req == null) break;
        emitted.push(req.kind);
      }

      // First capture is the full-screen straight focus capture; after that,
      // dispersed 8-px grazing sub-windows emit targeted tilted captures.
      expect(emitted[0]).toBe('focus');
      expect(emitted).toContain('tilted');
      // Must stop within stallCaptures + 2 (plus initial bestNeed capture = 6 max) — no runaway retries.
      expect(emitted.length).toBeLessThanOrEqual(
        planner.options.stallCaptures + 3,
      );
      expect(planner.lastReason).toMatch(/^converged/);
    });
  });
});
