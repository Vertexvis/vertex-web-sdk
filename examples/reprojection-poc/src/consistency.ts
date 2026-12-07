import { type CameraModel, viewAngleBetween } from './camera';
import { mat4TransformPoint, median, percentile } from './math';
import type { ImageGeometry } from './renderer';

const NO_GEOMETRY = 65535;

export interface DepthView {
  seq: number;
  camera: CameraModel;
  geometry: ImageGeometry;
  width: number;
  height: number;
  depth: Uint16Array;
}

export interface ConsistencyResult {
  seqA: number;
  seqB: number;
  /** Angle between the two view directions, in degrees. */
  viewAngle: number;
  /** Surface samples of A that land inside B's image on a smooth surface. */
  samples: number;
  /** Share of those whose depth in B agrees to within 0.5% of the distance. */
  matchedShare: number;
  /**
   * Median disagreement over every sample, matched or not, in world units.
   * Positive means B measured farther than A predicted. Occlusion differences
   * between the views pull this away from zero, so read it with
   * `matchedShare`.
   */
  medianSignedErrorAll: number;
  /** World units; positive means B measured farther than A predicted. */
  medianSignedError: number;
  medianAbsError: number;
  p90AbsError: number;
  /** `medianAbsError` as a fraction of the viewing distance. */
  medianRelativeError: number;
  /** World units of one 16-bit depth step in B. */
  depthQuantum: number;
  /** World units covered by one of B's image texels at the median distance. */
  texelFootprint: number;
  /**
   * Median shift, in B's frame pixels, that the warp would be off by if each
   * depth disagreement were an error in A's depth.
   */
  medianPixelError: number;
  /** Least-squares fit `observed = offset + scale * predicted` over matches. */
  fitScale: number;
  fitOffset: number;
}

/**
 * Tests the SDK's cameras against the server's depth without any reference to
 * geometry: every surface sample of view A is unprojected with A's SDK-derived
 * matrices and near/far, projected into view B, and compared with the depth B
 * actually carries there. A near/far or matrix mismatch shows up as a
 * systematic residual that grows with the angle between the views.
 *
 * @param texelCentre Where in a texel its depth sample lies: 0 is the corner
 *  nearest the image origin, 0.5 the centre. The live stream agrees with 0.
 */
export function checkConsistency(
  a: DepthView,
  b: DepthView,
  maxSamples = 12000,
  texelCentre = 0,
): ConsistencyResult | undefined {
  const stride = Math.max(
    1,
    Math.ceil(Math.sqrt((a.width * a.height) / maxSamples)),
  );
  const texelAX = a.geometry.rectWidth / a.width;
  const texelAY = a.geometry.rectHeight / a.height;
  const texelBX = b.geometry.rectWidth / b.width;
  const texelBY = b.geometry.rectHeight / b.height;
  const footprintA = a.camera.pixelWorldSize(a.geometry.frameHeight) * texelAY;
  const footprintB = b.camera.pixelWorldSize(b.geometry.frameHeight) * texelBY;
  const [la, lb, lc] = b.camera.linearDepth;

  const signed: number[] = [];
  const signedAll: number[] = [];
  const pixelErrors: number[] = [];
  const distances: number[] = [];
  let samples = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  const smoothA = (i: number, j: number, z: number): boolean => {
    const limit = 2 * (a.camera.ortho ? footprintA : footprintA * z);
    for (const [di, dj] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const d = a.depth[(j + dj) * a.width + (i + di)];
      if (d === NO_GEOMETRY) return false;
      const zn = a.camera.z0 + (d / 65535) * a.camera.zRange;
      if (Math.abs(zn - z) > limit) return false;
    }
    return true;
  };

  const project = (
    world: [number, number, number, number],
  ):
    | { tx: number; ty: number; fx: number; fy: number; d: number }
    | undefined => {
    const clip = mat4TransformPoint(
      b.camera.projView,
      world[0],
      world[1],
      world[2],
    );
    if (clip[3] <= 0) return undefined;
    const fx = ((clip[0] / clip[3] + 1) / 2) * b.geometry.frameWidth;
    const fy = ((1 - clip[1] / clip[3]) / 2) * b.geometry.frameHeight;
    return {
      fx,
      fy,
      tx: (fx - b.geometry.rectX) / texelBX - texelCentre,
      ty: (fy - b.geometry.rectY) / texelBY - texelCentre,
      d: la * clip[3] + lb * clip[2] + lc,
    };
  };

  for (let j = 1; j < a.height - 1; j += stride) {
    for (let i = 1; i < a.width - 1; i += stride) {
      const dA = a.depth[j * a.width + i];
      if (dA === NO_GEOMETRY) continue;
      const zA = a.camera.z0 + (dA / 65535) * a.camera.zRange;
      if (!smoothA(i, j, zA)) continue;

      const fx = a.geometry.rectX + (i + texelCentre) * texelAX;
      const fy = a.geometry.rectY + (j + texelCentre) * texelAY;
      const ndcX = (fx / a.geometry.frameWidth) * 2 - 1;
      const ndcY = 1 - (fy / a.geometry.frameHeight) * 2;
      const s = a.camera.ortho ? 1 : zA;
      const world = mat4TransformPoint(
        a.camera.zspaceToWorld,
        ndcX * s,
        ndcY * s,
        zA,
      );

      const p = project(world);
      if (p == null) continue;
      const x0 = Math.floor(p.tx);
      const y0 = Math.floor(p.ty);
      if (x0 < 0 || y0 < 0 || x0 >= b.width - 1 || y0 >= b.height - 1) continue;

      const d00 = b.depth[y0 * b.width + x0];
      const d10 = b.depth[y0 * b.width + x0 + 1];
      const d01 = b.depth[(y0 + 1) * b.width + x0];
      const d11 = b.depth[(y0 + 1) * b.width + x0 + 1];
      if (
        d00 === NO_GEOMETRY ||
        d10 === NO_GEOMETRY ||
        d01 === NO_GEOMETRY ||
        d11 === NO_GEOMETRY
      ) {
        continue;
      }
      const zPredicted = b.camera.z0 + p.d * b.camera.zRange;
      const spread =
        ((Math.max(d00, d10, d01, d11) - Math.min(d00, d10, d01, d11)) /
          65535) *
        b.camera.zRange;
      if (
        spread >
        2 * (b.camera.ortho ? footprintB : footprintB * zPredicted)
      ) {
        continue;
      }

      const u = p.tx - x0;
      const v = p.ty - y0;
      const dObserved =
        (d00 * (1 - u) * (1 - v) +
          d10 * u * (1 - v) +
          d01 * (1 - u) * v +
          d11 * u * v) /
        65535;
      const zObserved = b.camera.z0 + dObserved * b.camera.zRange;
      const error = zObserved - zPredicted;
      samples++;
      signedAll.push(error);

      if (Math.abs(error) > 0.005 * Math.abs(zPredicted)) continue;

      signed.push(error);
      distances.push(zPredicted);
      sumX += zPredicted;
      sumY += zObserved;
      sumXX += zPredicted * zPredicted;
      sumXY += zPredicted * zObserved;

      // Move the sample along A's ray by the disagreement and see how far
      // its projection in B moves.
      const scale = a.camera.ortho ? 1 : (zA + error) / zA;
      const moved = a.camera.ortho
        ? mat4TransformPoint(a.camera.zspaceToWorld, ndcX, ndcY, zA + error)
        : ([
            a.camera.position.x + (world[0] - a.camera.position.x) * scale,
            a.camera.position.y + (world[1] - a.camera.position.y) * scale,
            a.camera.position.z + (world[2] - a.camera.position.z) * scale,
            1,
          ] as [number, number, number, number]);
      const q = project(moved);
      if (q != null) {
        pixelErrors.push(Math.hypot(q.fx - p.fx, q.fy - p.fy));
      }
    }
  }

  const n = signed.length;
  if (n < 50) return undefined;

  const abs = signed.map(Math.abs);
  const medianDistance = median(distances);
  const denominator = n * sumXX - sumX * sumX;
  const fitScale =
    denominator !== 0 ? (n * sumXY - sumX * sumY) / denominator : NaN;
  const fitOffset = (sumY - fitScale * sumX) / n;

  return {
    seqA: a.seq,
    seqB: b.seq,
    viewAngle: viewAngleBetween(a.camera, b.camera),
    samples,
    matchedShare: n / samples,
    medianSignedErrorAll: median(signedAll),
    medianSignedError: median(signed),
    medianAbsError: median(abs),
    p90AbsError: percentile(abs, 0.9),
    medianRelativeError: median(abs) / Math.abs(medianDistance),
    depthQuantum: b.camera.zRange / 65535,
    texelFootprint: b.camera.ortho ? footprintB : footprintB * medianDistance,
    medianPixelError: median(pixelErrors),
    fitScale,
    fitOffset,
  };
}
