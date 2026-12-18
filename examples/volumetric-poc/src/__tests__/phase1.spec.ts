import type { ReceivedFrame } from '@vertexvis/viewer';
import { describe, expect, it, vi } from 'vitest';

import {
  type Capture,
  CaptureClient,
  type CaptureRequest,
  sceneContentKey,
} from '../captures';
import { type Box3, v3, type Vec3 } from '../math';
import { analyse, CapturePlanner } from '../planner';
import { defaultTuning } from '../surfels';
import { type UserCamera, UserCameraController } from '../userCamera';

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

const unitBounds: Box3 = {
  min: { x: -1, y: -1, z: -1 },
  max: { x: 1, y: 1, z: 1 },
};

describe('volumetric-poc Phase 1 fixes', () => {
  describe('splat overlap default', () => {
    it('defaults radiusScale to 1.25', () => {
      expect(defaultTuning.radiusScale).toBe(1.25);
    });
  });

  describe('planner analyse() hole depth across 8 directions', () => {
    it('picks the minimum depth across cardinal and diagonal neighbours instead of the first (+x) hit', () => {
      const w = 10;
      const h = 10;
      const data = new Float32Array(w * h * 4);
      const setPx = (x: number, y: number, d: number, nCode = 0): void => {
        const i = (y * w + x) * 4;
        data[i] = 1;
        data[i + 1] = 1;
        data[i + 2] = d;
        data[i + 3] = nCode;
      };
      // Fill everything as covered at far depth 20, except a 2x2 hole at (4..5, 4..5)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if ((x === 4 || x === 5) && (y === 4 || y === 5)) continue;
          setPx(x, y, 20);
        }
      }
      // Put a closer foreground surface on the diagonal (-1, -1) from (4, 4)
      const nearNormal = encodeOctScoreNormal({ x: 0, y: 0, z: 1 });
      setPx(3, 3, 2.5, nearNormal);
      // Put a mid-depth surface on the left (-1, 0) of (4, 4)
      setPx(3, 4, 8.0);

      const res = analyse({ width: w, height: h, data }, 1.6);
      const idx = 4 * w + 4;
      expect(res.need[idx]).toBe(1);
      expect(res.depth[idx]).toBe(2.5);
      expect(res.normal[idx]).toBe(nearNormal);
    });
  });

  describe('planner seen resolution guard', () => {
    function makeCapture(
      kind: CaptureRequest['kind'],
      halfH: number,
      frameHeight: number,
    ): Capture {
      const depth = new Uint16Array(frameHeight * frameHeight).fill(0xffff);
      return {
        id: `${kind}-${halfH}`,
        request: {
          kind,
          dir: { x: 0, y: 0, z: -1 },
          up: { x: 0, y: 1, z: 0 },
          target: { x: 0, y: 0, z: 0 },
          fovHeight: halfH * 2,
          stride: 1,
        },
        projection: 'orthographic',
        image: {} as ImageBitmap,
        depth,
        width: frameHeight,
        height: frameHeight,
        frameWidth: frameHeight,
        frameHeight,
        rect: { x: 0, y: 0, width: frameHeight, height: frameHeight },
        origin: { x: 0, y: 0, z: 2 },
        right: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        dir: { x: 0, y: 0, z: -1 },
        halfW: halfH,
        halfH,
        near: 0,
        range: 4,
        bounds: unitBounds,
        contentKey: 'unit',
        sentAt: 0,
        receivedAt: 1,
        colorBytes: 0,
        depthBytes: 0,
        sequence: 1,
        coverage: 0,
      };
    }

    function makeHoleAnalysis(holeDepth: number) {
      const w = 16;
      const h = 16;
      const data = new Float32Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (x >= 6 && x <= 9 && y >= 6 && y <= 9) continue;
          const i = (y * w + x) * 4;
          data[i] = 1;
          data[i + 1] = 1;
          data[i + 2] = holeDepth;
          data[i + 3] = encodeOctScoreNormal({ x: 0, y: 0, z: 1 });
        }
      }
      return analyse({ width: w, height: h, data }, 1.6);
    }

    it('prevents coarse overviews in seen from dismissing fine close-up holes', () => {
      const planner = new CapturePlanner();
      // Coarse overview: pixelWorld = (2 * 2) / 64 = 0.0625
      planner.observe(makeCapture('overview', 2, 64));

      const closeView: UserCamera = {
        position: { x: 0, y: 0, z: 0.3 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      // At depth 0.3 with viewHeight 1000: displayPixel ≈ 0.000248, 2 * displayPixel ≈ 0.0005 << 0.0625
      const analysis = makeHoleAnalysis(0.3);
      expect(analysis.holes).toBe(16);

      const req = planner.next({
        view: closeView,
        aspect: 1,
        viewHeight: 1000,
        captureHeight: 1440,
        bounds: unitBounds,
        analysis,
      });

      expect(analysis.empty).toBe(0);
      expect(analysis.holes).toBe(16);
      expect(req).toBeDefined();
    });

    it('allows fine captures of comparable resolution to dismiss true gaps', () => {
      const planner = new CapturePlanner();
      // Fine capture: pixelWorld = (2 * 0.4) / 2048 ≈ 0.00039 <= 2 * 0.000248,
      // and halfW/halfH = 0.4 covers the hole rays across the bounding sphere.
      planner.observe(makeCapture('focus', 0.4, 2048));

      const closeView: UserCamera = {
        position: { x: 0, y: 0, z: 0.3 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      const analysis = makeHoleAnalysis(0.3);
      const req = planner.next({
        view: closeView,
        aspect: 1,
        viewHeight: 1000,
        captureHeight: 1440,
        bounds: unitBounds,
        analysis,
      });

      expect(analysis.empty).toBe(16);
      expect(analysis.holes).toBe(0);
      expect(req).toBeUndefined();
    });
  });

  describe('planner stallCaptures vs tilt() ordering & p10 view-change normalization', () => {
    function makeGrazingAnalysis(nearDepth = 2.0) {
      const w = 16;
      const h = 16;
      const data = new Float32Array(w * h * 4);
      // Surface normal at ~75° from view dir (0, 0, -1): facing = dot((0,0,-1), -n) ≈ 0.26 < cos(50°)
      const grazingNormal = encodeOctScoreNormal({ x: 0.966, y: 0, z: 0.259 });
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          data[i] = 1;
          // Mark a 5x5 central patch as coarse so it needs captures
          const coarse = x >= 5 && x <= 9 && y >= 5 && y <= 9;
          data[i + 1] = coarse ? 3.0 : 1.0;
          data[i + 2] = nearDepth;
          data[i + 3] = grazingNormal;
        }
      }
      return analyse({ width: w, height: h, data }, 1.6);
    }

    it('emits a tilted capture for a grazing window instead of being starved by stallCaptures', () => {
      const planner = new CapturePlanner();
      planner.options.stallCaptures = 3;
      const view: UserCamera = {
        position: { x: 0, y: 0, z: 2 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      const kinds: string[] = [];
      for (let step = 0; step < 5; step++) {
        const req = planner.next({
          view,
          aspect: 1,
          viewHeight: 1000,
          captureHeight: 1000,
          bounds: unitBounds,
          analysis: makeGrazingAnalysis(2.0),
        });
        if (req == null) break;
        kinds.push(req.kind);
      }
      expect(kinds).toContain('tilted');
      expect(kinds[0]).toBe('focus');
      expect(kinds[1]).toBe('tilted');
    });

    it('resets tried/stalled when camera translates by >3% of near-surface p10 even when lookAt is far', () => {
      const planner = new CapturePlanner();
      const baseView: UserCamera = {
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 }, // dist(pos, lookAt) = 10
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      // Near surface p10 is only 0.5 away from the eye
      for (let step = 0; step < 6; step++) {
        const req = planner.next({
          view: baseView,
          aspect: 1,
          viewHeight: 1000,
          captureHeight: 1000,
          bounds: unitBounds,
          analysis: makeGrazingAnalysis(0.5),
        });
        if (req == null) break;
      }
      expect(planner.lastReason).toMatch(/^converged/);

      // Pan by 0.05 (only 0.5% of lookAt dist 10, but 10% of p10 = 0.5!)
      const pannedView: UserCamera = {
        position: { x: 0.05, y: 0, z: 10 },
        lookAt: { x: 0.05, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      const nextReq = planner.next({
        view: pannedView,
        aspect: 1,
        viewHeight: 1000,
        captureHeight: 1000,
        bounds: unitBounds,
        analysis: makeGrazingAnalysis(0.5),
      });
      expect(nextReq).toBeDefined();
    });

    it('detects wide unfilled holes via scaled holeReach', () => {
      const w = 256;
      const h = 64;
      const data = new Float32Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const inHole = x >= 120 && x < 136 && y >= 24 && y < 40;
          if (!inHole) {
            const i = (y * w + x) * 4;
            data[i] = 1;
            data[i + 1] = 0.5;
            data[i + 2] = 100;
          }
        }
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      expect(analysis.holes).toBe(256);
    });

    it('emits localized tilted captures when captureHeight >= viewHeight and opposing grazing normals cancel globally', () => {
      const w = 64;
      const h = 64;
      const data = new Float32Array(w * h * 4);
      const leftGrazing = encodeOctScoreNormal({ x: -0.92, y: 0, z: 0.39 });
      const rightGrazing = encodeOctScoreNormal({ x: 0.92, y: 0, z: 0.39 });
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          data[i] = 1;
          data[i + 2] = 10;
          if (x >= 4 && x < 16 && y >= 20 && y < 44) {
            data[i + 1] = 3.0;
            data[i + 3] = leftGrazing;
          } else if (x >= 48 && x < 60 && y >= 20 && y < 44) {
            data[i + 1] = 3.0;
            data[i + 3] = rightGrazing;
          } else {
            data[i + 1] = 0.5;
          }
        }
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      const planner = new CapturePlanner();
      const view: UserCamera = {
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      const kinds: string[] = [];
      for (let step = 0; step < 6; step++) {
        const req = planner.next({
          view,
          aspect: 1,
          viewHeight: 1000,
          captureHeight: 1440,
          bounds: unitBounds,
          analysis,
        });
        if (req == null) break;
        kinds.push(req.kind);
      }
      expect(kinds).toContain('tilted');
    });

    it('resets tried/stalled state when viewHeight changes significantly (resize or DPR change)', () => {
      const w = 16;
      const h = 16;
      const data = new Float32Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = 1;
        data[i * 4 + 1] = 3.0;
        data[i * 4 + 2] = 10;
      }
      const analysis = analyse({ width: w, height: h, data }, 1.6);
      const planner = new CapturePlanner();
      const view: UserCamera = {
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      };
      for (let i = 0; i < 6; i++) {
        planner.next({
          view,
          aspect: 1,
          viewHeight: 1000,
          captureHeight: 1440,
          bounds: unitBounds,
          analysis,
        });
      }
      expect(planner.lastReason).toMatch(/^converged/);
      const afterResize = planner.next({
        view,
        aspect: 1,
        viewHeight: 2000,
        captureHeight: 1440,
        bounds: unitBounds,
        analysis,
      });
      expect(afterResize).toBeDefined();
    });
  });

  describe('UserCameraController.predict() clamps', () => {
    function makeController(): UserCameraController {
      const stubEl = {
        addEventListener: vi.fn(),
        clientHeight: 800,
      } as unknown as HTMLElement;
      return new UserCameraController(stubEl);
    }

    it('clamps zoom prediction factor to [0.5, 2.0]', () => {
      const ctrl = makeController();
      ctrl.set({
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      });
      ctrl.tick(100, 16);
      // Aggressive zoom-in burst: distance drops 10 -> 5 in 16 ms
      ctrl.set({
        position: { x: 0, y: 0, z: 5 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      });
      ctrl.tick(116, 16);

      const predictedIn = ctrl.predict(400, 116)!;
      const distIn = v3.dist(predictedIn.position, predictedIn.lookAt);
      expect(distIn).toBeCloseTo(2.5, 5); // 5 * 0.5

      // Aggressive zoom-out burst: distance jumps 5 -> 10 in 16 ms
      ctrl.set({
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      });
      ctrl.tick(132, 16);
      const predictedOut = ctrl.predict(400, 132)!;
      const distOut = v3.dist(predictedOut.position, predictedOut.lookAt);
      expect(distOut).toBeLessThanOrEqual(20 + 1e-5); // <= 10 * 2.0
    });

    it('clamps pan prediction delta to 0.5 * distance', () => {
      const ctrl = makeController();
      ctrl.set({
        position: { x: 0, y: 0, z: 10 },
        lookAt: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      });
      ctrl.tick(100, 16);
      // Fast pan burst: +2 units in 16 ms -> unclamped k=20 would predict +40
      ctrl.set({
        position: { x: 2, y: 0, z: 10 },
        lookAt: { x: 2, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        fovY: 45,
      });
      ctrl.tick(116, 16);

      const predicted = ctrl.predict(400, 116)!;
      const panDelta = v3.dist(predicted.lookAt, { x: 2, y: 0, z: 0 });
      expect(panDelta).toBeCloseTo(5.0, 5); // 0.5 * 10
    });
  });

  describe('CaptureClient ?final=1 depth reuse, sceneChanged, and withResponse=false', () => {
    function mockFrame(opts: {
      correlationIds: string[];
      temporalRefinementCorrelationId?: string;
      partialFrame: boolean;
      depthBufferBytes?: Uint8Array;
      hasChanged?: boolean;
      sequenceNumber?: number;
    }): ReceivedFrame {
      return {
        sequenceNumber: opts.sequenceNumber ?? 1,
        correlationIds: opts.correlationIds,
        temporalRefinementCorrelationId:
          opts.temporalRefinementCorrelationId ?? '',
        partialFrame: opts.partialFrame,
        depthBufferBytes: opts.depthBufferBytes,
        depthBuffer: async () => ({
          pixels: new Uint16Array(4).fill(1000),
          width: 2,
          height: 2,
        }),
        image: {
          imageBytes: new Uint8Array([1, 2, 3]),
          imageAttr: {
            frameDimensions: { width: 2, height: 2 },
            imageRect: { x: 0, y: 0, width: 2, height: 2 },
            imageScale: 1,
          },
        },
        scene: {
          hasChanged: opts.hasChanged ?? false,
          boundingBox: unitBounds,
          sceneViewSummary: {},
          camera: {
            isOrthographic: () => true,
            isPerspective: () => false,
            direction: { x: 0, y: 0, z: -1 },
            up: { x: 0, y: 1, z: 0 },
            lookAt: { x: 0, y: 0, z: 0 },
            near: -1,
            far: 1,
            right: 1,
            top: 1,
          },
        },
      } as unknown as ReceivedFrame;
    }

    it('accepts Frame 3 reused depthBufferBytes reference when Frame 1 owned fresh depth under waitForFinal', async () => {
      const replaceCamera = vi.fn().mockResolvedValue({});
      const viewer = {
        stream: { replaceCamera },
      } as unknown as HTMLVertexViewerElement;

      const origCreateImageBitmap = globalThis.createImageBitmap;
      const origWindow = globalThis.window;
      globalThis.createImageBitmap = vi
        .fn()
        .mockResolvedValue({ width: 2, height: 2 } as ImageBitmap);
      if (globalThis.window == null) {
        (globalThis as unknown as { window: typeof globalThis }).window =
          globalThis;
      }

      try {
        const client = new CaptureClient(viewer);
        client.waitForFinal = true;

        const promise = client.request(
          {
            kind: 'focus',
            dir: { x: 0, y: 0, z: -1 },
            up: { x: 0, y: 1, z: 0 },
            target: { x: 0, y: 0, z: 0 },
            fovHeight: 2,
            stride: 1,
          },
          unitBounds,
        );

        // Verify withResponse = false
        expect(replaceCamera).toHaveBeenCalledTimes(1);
        expect(replaceCamera.mock.calls[0][1]).toBe(false);
        const corrId = replaceCamera.mock.calls[0][0].frameCorrelationId.value;

        const sharedDepth = new Uint8Array([10, 20, 30]);
        // Frame 1: partial, owns fresh depth
        client.ingest(
          mockFrame({
            correlationIds: [corrId],
            temporalRefinementCorrelationId: 'tr-1',
            partialFrame: true,
            depthBufferBytes: sharedDepth,
            sequenceNumber: 1,
          }),
        );
        // Frame 2: partial, ViewerStream reuses Frame 1's depthBufferBytes reference
        client.ingest(
          mockFrame({
            correlationIds: [],
            temporalRefinementCorrelationId: 'tr-1',
            partialFrame: true,
            depthBufferBytes: sharedDepth,
            sequenceNumber: 2,
          }),
        );
        // Frame 3: final (non-partial), ViewerStream still reuses Frame 1's depthBufferBytes reference
        client.ingest(
          mockFrame({
            correlationIds: [],
            temporalRefinementCorrelationId: 'tr-1',
            partialFrame: false,
            depthBufferBytes: sharedDepth,
            hasChanged: true,
            sequenceNumber: 3,
          }),
        );

        const result = await promise;
        expect(typeof result).toBe('object');
        const cap = result as Capture;
        expect(cap.sequence).toBe(3);
        expect(cap.contentKey).toBe(
          sceneContentKey(
            mockFrame({
              correlationIds: [],
              temporalRefinementCorrelationId: 'tr-1',
              partialFrame: false,
              depthBufferBytes: sharedDepth,
              hasChanged: true,
              sequenceNumber: 3,
            }),
          ),
        );

        // Second request with ONLY stale depth from the previous capture still rejects as 'no-depth'
        const promise2 = client.request(
          {
            kind: 'focus',
            dir: { x: 0, y: 0, z: -1 },
            up: { x: 0, y: 1, z: 0 },
            target: { x: 0, y: 0, z: 0 },
            fovHeight: 2,
            stride: 1,
          },
          unitBounds,
        );
        const corrId2 = replaceCamera.mock.calls[1][0].frameCorrelationId.value;
        client.ingest(
          mockFrame({
            correlationIds: [corrId2],
            temporalRefinementCorrelationId: 'tr-2',
            partialFrame: true,
            depthBufferBytes: sharedDepth, // stale reference from previous capture!
            sequenceNumber: 4,
          }),
        );
        client.ingest(
          mockFrame({
            correlationIds: [],
            temporalRefinementCorrelationId: 'tr-2',
            partialFrame: false,
            depthBufferBytes: sharedDepth,
            sequenceNumber: 5,
          }),
        );
        expect(await promise2).toBe('no-depth');
      } finally {
        globalThis.createImageBitmap = origCreateImageBitmap;
        if (origWindow == null) {
          delete (globalThis as unknown as { window?: unknown }).window;
        }
      }
    });

    it('sceneContentKey ignores volatile summary and sub-mm bounds jitter but catches real scene changes', () => {
      const makeBoxFrame = (
        minX: number,
        visibleCount: number,
        sectionPlanes: unknown[] = [],
        modelViewId?: string,
      ) =>
        ({
          scene: {
            boundingBox: {
              min: { x: minX, y: -1000, z: -200 },
              max: { x: 2000, y: 1000, z: 1000 },
            },
            crossSection: { sectionPlanes },
            modelViewId,
            sceneViewSummary: { visibleSummary: { count: visibleCount } },
          },
        }) as unknown as ReceivedFrame;

      const base = sceneContentKey(makeBoxFrame(-2000, 1));
      // Start-up visible count flip (1 -> 2451) + 0.0001 bounds jitter stay identical
      expect(sceneContentKey(makeBoxFrame(-2000.0001, 2451))).toBe(base);
      // Real changes (significant bounds change, section plane, modelViewId) change the key
      expect(sceneContentKey(makeBoxFrame(-1500, 2451))).not.toBe(base);
      expect(
        sceneContentKey(makeBoxFrame(-2000, 2451, [{ normal: [1, 0, 0] }])),
      ).not.toBe(base);
      expect(sceneContentKey(makeBoxFrame(-2000, 2451, [], 'mv-1'))).not.toBe(
        base,
      );
    });
  });
});
