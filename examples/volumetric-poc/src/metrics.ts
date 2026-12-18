export interface ReferenceMetrics {
  width: number;
  height: number;
  modelPixels: number;
  /** Peak signal-to-noise ratio in dB over model pixels (Infinity if identical). */
  psnr: number;
  /** Mean absolute RGB error in [0, 255] over model pixels. */
  mae: number;
  /** Share of reference model pixels that show background in the cloud render (%). */
  pinholePct: number;
}

/**
 * Compares a rendered cloud RGBA buffer against a matched-framing server
 * reference RGBA buffer over pixels where the reference shows scene geometry.
 */
export function computeReferenceMetrics(
  cloudRgba: Uint8ClampedArray,
  refRgba: Uint8ClampedArray,
  width: number,
  height: number,
  bgRgb: [number, number, number] = [255, 255, 255],
): ReferenceMetrics {
  const n = width * height;
  const bgTol = 8;
  let modelPixels = 0;
  let sqSum = 0;
  let absSum = 0;
  let pinholes = 0;

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const rr = refRgba[o];
    const rg = refRgba[o + 1];
    const rb = refRgba[o + 2];
    const refIsBg =
      Math.abs(rr - bgRgb[0]) <= bgTol &&
      Math.abs(rg - bgRgb[1]) <= bgTol &&
      Math.abs(rb - bgRgb[2]) <= bgTol;
    if (refIsBg) continue;

    modelPixels++;
    const cr = cloudRgba[o];
    const cg = cloudRgba[o + 1];
    const cb = cloudRgba[o + 2];
    const cloudIsBg =
      Math.abs(cr - bgRgb[0]) <= bgTol &&
      Math.abs(cg - bgRgb[1]) <= bgTol &&
      Math.abs(cb - bgRgb[2]) <= bgTol;
    if (cloudIsBg) pinholes++;

    const dr = cr - rr;
    const dg = cg - rg;
    const db = cb - rb;
    sqSum += dr * dr + dg * dg + db * db;
    absSum += Math.abs(dr) + Math.abs(dg) + Math.abs(db);
  }

  const channels = Math.max(modelPixels * 3, 1);
  const mse = sqSum / channels;
  return {
    width,
    height,
    modelPixels,
    psnr: mse > 0 ? 10 * Math.log10((255 * 255) / mse) : Infinity,
    mae: absSum / channels,
    pinholePct: (100 * pinholes) / Math.max(modelPixels, 1),
  };
}
