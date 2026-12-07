const NO_GEOMETRY = 65535;

/** What a quad is drawn as. The values are shared with the shaders. */
export const QUAD_SURFACE = 0;
export const QUAD_FILL_BACKGROUND = 1;
export const QUAD_FILL_INTERIOR = 2;
export const QUAD_BACKGROUND = 4;
export const QUAD_SKIRT = 5;

/**
 * How much of a steep step must be explained by the surface carrying on in a
 * straight line for the step to count as that surface and not as a jump to
 * another one.
 */
const STRAIGHTNESS = 0.35;

/** Texels of one surface along the frame's edge needed to extend it. */
const SKIRT_MIN_RUN = 8;

/**
 * What to draw for one keyframe's warp mesh, listed once when the keyframe
 * arrives so the GPU only processes what there is to draw.
 */
export interface WarpMesh {
  /** Depth samples between mesh vertices, in texels. */
  readonly step: number;
  /**
   * First, two words per quad: `x | y << 16` of the quad's first texel, then
   * `span | kind << 16 | side << 20`. `span` is the number of grid cells the
   * quad covers along the row: cells that hold geometry are one quad each; a
   * run of empty cells is a single wide quad. `side` says which way a skirt
   * quad extends beyond the image.
   *
   * Then, one word per surfel: `x | y << 16` of a texel that sits on a depth
   * discontinuity.
   */
  readonly cells: Uint32Array;
  readonly quadCount: number;
  readonly surfelCount: number;
  readonly stats: MeshStats;
}

/** Counts of the grid cells that hold geometry, by how they were classed. */
export interface MeshStats {
  /** Cells with geometry at one corner or more. */
  geometry: number;
  /** Drawn as a surface. */
  surface: number;
  /**
   * Of `surface`, cells too steep for the depth-jump limit that were kept
   * because the surface carries on in a straight line through them.
   */
  steepKept: number;
  /** Not drawn as a surface: an edge between geometry and empty background. */
  silhouette: number;
  /** Not drawn as a surface: a depth jump between two surfaces. */
  jump: number;
}

export interface MeshParameters {
  step: number;
  /** Linear view depth is `z0 + d / 65535 * zRange`. */
  z0: number;
  zRange: number;
  /** World size of one texel per unit depth, or absolute when orthographic. */
  texelWorldSize: number;
  ortho: boolean;
  /** Depth jump, in grid-cell footprints, that counts as a discontinuity. */
  discontinuity: number;
  /**
   * Keep steep cells whose depth carries on in a straight line. Without it
   * every cell steeper than `discontinuity` is treated as a jump, which tears
   * surfaces seen at a grazing angle into separate texels.
   */
  keepSteepSurfaces: boolean;
  /** Sides on which the depth image reaches the edge of the frame. */
  frameEdges: { left: boolean; top: boolean; right: boolean; bottom: boolean };
}

/** Smallest step that keeps the mesh within `budget` geometry cells. */
export function chooseStep(depth: Uint16Array, budget: number): number {
  let geometry = 0;
  for (let i = 0; i < depth.length; i++) {
    if (depth[i] !== NO_GEOMETRY) geometry++;
  }
  return Math.max(1, Math.ceil(Math.sqrt(geometry / budget)));
}

export function buildMesh(
  depth: Uint16Array,
  width: number,
  height: number,
  parameters: MeshParameters,
): WarpMesh {
  const { step, z0, zRange, ortho, keepSteepSurfaces, frameEdges } = parameters;
  const cellsX = Math.max(1, Math.ceil((width - 1) / step));
  const cellsY = Math.max(1, Math.ceil((height - 1) / step));
  const gridW = cellsX + 1;
  const gridH = cellsY + 1;
  const footprintPerDepth =
    parameters.discontinuity * parameters.texelWorldSize * step;
  const depthUnit = zRange / 65535;

  const xs = new Int32Array(gridW);
  const ys = new Int32Array(gridH);
  for (let cx = 0; cx < gridW; cx++) xs[cx] = Math.min(cx * step, width - 1);
  for (let cy = 0; cy < gridH; cy++) ys[cy] = Math.min(cy * step, height - 1);

  /**
   * Whether two neighbouring samples lie on one surface: 0 no, 1 yes, 2 yes
   * although the step between them is steep. `before` and `after` are the
   * samples either side of the pair along the same line (or -1), and the
   * spacings are in texels.
   */
  const joined = (
    a: number,
    b: number,
    before: number,
    after: number,
    spacing: number,
    spacingBefore: number,
    spacingAfter: number,
  ): number => {
    const da = depth[a];
    const db = depth[b];
    if (da === NO_GEOMETRY || db === NO_GEOMETRY) return 0;
    const za = z0 + da * depthUnit;
    const zb = z0 + db * depthUnit;
    const nearest = Math.min(za, zb);
    const jump = Math.abs(za - zb);
    if (jump <= (ortho ? footprintPerDepth : footprintPerDepth * nearest)) {
      return 1;
    }
    if (!keepSteepSurfaces) return 0;

    // A flat surface is a straight line in 1/z across the image (in z when
    // orthographic), however steep it is. A jump to another surface is not
    // predicted by the slope on either side of it.
    const wa = ortho ? za : 1 / za;
    const wb = ortho ? zb : 1 / zb;
    const quantum = ortho ? depthUnit : depthUnit / (nearest * nearest);
    const allowed = STRAIGHTNESS * Math.abs(wa - wb) + 2 * quantum;
    if (before >= 0 && depth[before] !== NO_GEOMETRY) {
      const zp = z0 + depth[before] * depthUnit;
      const wp = ortho ? zp : 1 / zp;
      const predicted = wa + ((wa - wp) * spacing) / spacingBefore;
      if (Math.abs(wb - predicted) <= allowed) return 2;
    }
    if (after >= 0 && depth[after] !== NO_GEOMETRY) {
      const zn = z0 + depth[after] * depthUnit;
      const wn = ortho ? zn : 1 / zn;
      const predicted = wb + ((wb - wn) * spacing) / spacingAfter;
      if (Math.abs(wa - predicted) <= allowed) return 2;
    }
    return 0;
  };

  // Each edge of the grid is shared by two cells, so decide it once.
  const right = new Uint8Array(gridW * gridH);
  const down = new Uint8Array(gridW * gridH);
  for (let cy = 0; cy < gridH; cy++) {
    const row = ys[cy] * width;
    for (let cx = 0; cx < gridW; cx++) {
      const a = row + xs[cx];
      if (depth[a] === NO_GEOMETRY) continue;
      const g = cy * gridW + cx;
      if (cx < cellsX) {
        right[g] = joined(
          a,
          row + xs[cx + 1],
          cx > 0 ? row + xs[cx - 1] : -1,
          cx + 2 < gridW ? row + xs[cx + 2] : -1,
          xs[cx + 1] - xs[cx],
          cx > 0 ? xs[cx] - xs[cx - 1] : 1,
          cx + 2 < gridW ? xs[cx + 2] - xs[cx + 1] : 1,
        );
      }
      if (cy < cellsY) {
        down[g] = joined(
          a,
          ys[cy + 1] * width + xs[cx],
          cy > 0 ? ys[cy - 1] * width + xs[cx] : -1,
          cy + 2 < gridH ? ys[cy + 2] * width + xs[cx] : -1,
          ys[cy + 1] - ys[cy],
          cy > 0 ? ys[cy] - ys[cy - 1] : 1,
          cy + 2 < gridH ? ys[cy + 2] - ys[cy + 1] : 1,
        );
      }
    }
  }

  const skirtQuads =
    (frameEdges.top ? cellsX : 0) +
    (frameEdges.bottom ? cellsX : 0) +
    (frameEdges.left ? cellsY : 0) +
    (frameEdges.right ? cellsY : 0) +
    4;
  const quads = new Uint32Array((cellsX * cellsY + skirtQuads) * 2);
  const surfels = new Uint32Array(gridW * gridH);
  const stats: MeshStats = {
    geometry: 0,
    surface: 0,
    steepKept: 0,
    silhouette: 0,
    jump: 0,
  };
  let quadWords = 0;
  let surfelCount = 0;

  for (let cy = 0; cy < gridH; cy++) {
    const y = ys[cy];
    const row = y * width;
    const rowNext = ys[Math.min(cy + 1, cellsY)] * width;
    let runStart = -1;

    for (let cx = 0; cx < gridW; cx++) {
      const x = xs[cx];
      const xNext = xs[Math.min(cx + 1, cellsX)];
      const g = cy * gridW + cx;
      const d = depth[row + x];

      // A sample with a neighbour on another surface (or none) is an edge.
      if (
        d !== NO_GEOMETRY &&
        ((cx < cellsX && right[g] === 0) ||
          (cx > 0 && right[g - 1] === 0) ||
          (cy < cellsY && down[g] === 0) ||
          (cy > 0 && down[g - gridW] === 0))
      ) {
        surfels[surfelCount++] = x | (y << 16);
      }

      if (cy === cellsY) continue;
      const d10 = depth[row + xNext];
      const d01 = depth[rowNext + x];
      const d11 = depth[rowNext + xNext];
      const empty =
        cx < cellsX &&
        d === NO_GEOMETRY &&
        d10 === NO_GEOMETRY &&
        d01 === NO_GEOMETRY &&
        d11 === NO_GEOMETRY;

      if (empty) {
        if (runStart < 0) runStart = cx;
        continue;
      }
      if (runStart >= 0) {
        quads[quadWords++] = xs[runStart] | (y << 16);
        quads[quadWords++] = (cx - runStart) | (QUAD_BACKGROUND << 16);
        runStart = -1;
      }
      if (cx === cellsX) continue;

      let kind = QUAD_SURFACE;
      stats.geometry++;
      if (
        d === NO_GEOMETRY ||
        d10 === NO_GEOMETRY ||
        d01 === NO_GEOMETRY ||
        d11 === NO_GEOMETRY
      ) {
        kind = QUAD_FILL_BACKGROUND;
        stats.silhouette++;
      } else {
        const top = right[g];
        const bottom = right[g + gridW];
        const left = down[g];
        const far = down[g + 1];
        let surface = top !== 0 && bottom !== 0 && left !== 0 && far !== 0;
        const steep = top === 2 || bottom === 2 || left === 2 || far === 2;
        if (surface && !steep && !keepSteepSurfaces) {
          // The rule this replaces looked at the whole cell, not its edges.
          const lo = Math.min(d, d10, d01, d11);
          const hi = Math.max(d, d10, d01, d11);
          const nearest = z0 + lo * depthUnit;
          surface =
            (hi - lo) * depthUnit <=
            (ortho ? footprintPerDepth : footprintPerDepth * nearest);
        }
        if (surface) {
          stats.surface++;
          if (steep) stats.steepKept++;
        } else {
          kind = QUAD_FILL_INTERIOR;
          stats.jump++;
        }
      }
      quads[quadWords++] = x | (y << 16);
      quads[quadWords++] = 1 | (kind << 16);
    }
  }

  // Skirts carry the outermost samples outwards, past the edge of the frame,
  // for the part of the current view the keyframe's frame does not reach.
  // Only a stretch of one surface along the edge is carried: a thin part that
  // happens to cross the edge would be drawn out into a streak.
  const skirt = (cx: number, cy: number, side: number): void => {
    quads[quadWords++] = xs[cx] | (ys[cy] << 16);
    quads[quadWords++] = 1 | (QUAD_SKIRT << 16) | (side << 20);
  };
  const skirts = (side: number, count: number, fixed: number): void => {
    const alongX = side < 2;
    const along = alongX ? xs : ys;
    const stride = alongX ? 1 : gridW;
    const base = alongX ? fixed * gridW : fixed;
    const joins = alongX ? right : down;
    let runStart = -1;
    for (let i = 0; i <= count; i++) {
      const g = base + i * stride;
      if (i < count && joins[g] !== 0) {
        if (runStart < 0) runStart = i;
        continue;
      }
      if (runStart >= 0 && along[i] - along[runStart] >= SKIRT_MIN_RUN) {
        for (let k = runStart; k < i; k++) {
          if (alongX) skirt(k, fixed, side);
          else skirt(fixed, k, side);
        }
      }
      runStart = -1;
    }
  };
  if (frameEdges.top) skirts(0, cellsX, 0);
  if (frameEdges.bottom) skirts(1, cellsX, cellsY);
  if (frameEdges.left) skirts(2, cellsY, 0);
  if (frameEdges.right) skirts(3, cellsY, cellsX);
  const corner = (cx: number, cy: number, side: number): void => {
    if (depth[ys[cy] * width + xs[cx]] !== NO_GEOMETRY) skirt(cx, cy, side);
  };
  if (frameEdges.top && frameEdges.left) corner(0, 0, 4);
  if (frameEdges.top && frameEdges.right) corner(cellsX, 0, 5);
  if (frameEdges.bottom && frameEdges.left) corner(0, cellsY, 6);
  if (frameEdges.bottom && frameEdges.right) corner(cellsX, cellsY, 7);

  const cells = new Uint32Array(Math.max(1, quadWords + surfelCount));
  cells.set(quads.subarray(0, quadWords), 0);
  cells.set(surfels.subarray(0, surfelCount), quadWords);
  return { step, cells, quadCount: quadWords / 2, surfelCount, stats };
}
