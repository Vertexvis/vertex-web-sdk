const NO_GEOMETRY = 65535;

/**
 * What to draw for one keyframe's warp mesh, listed once when the keyframe
 * arrives so the GPU only processes what there is to draw.
 */
export interface WarpMesh {
  /** Depth samples between mesh vertices, in texels. */
  readonly step: number;
  /**
   * First, two words per quad: `x | y << 16` of the quad's first texel, then
   * the number of grid cells it spans along the row. Cells that hold geometry
   * are one quad each; a run of empty cells is a single wide quad.
   *
   * Then, one word per surfel: `x | y << 16` of a texel that sits on a depth
   * discontinuity.
   */
  readonly cells: Uint32Array;
  readonly quadCount: number;
  readonly surfelCount: number;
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
  const { step, z0, zRange, ortho } = parameters;
  const cellsX = Math.max(1, Math.ceil((width - 1) / step));
  const cellsY = Math.max(1, Math.ceil((height - 1) / step));
  const footprintPerDepth =
    parameters.discontinuity * parameters.texelWorldSize * step;
  const depthUnit = zRange / 65535;

  const quads = new Uint32Array(cellsX * cellsY * 2);
  const surfels = new Uint32Array((cellsX + 1) * (cellsY + 1));
  let quadWords = 0;
  let surfelCount = 0;

  const differs = (d: number, q: number): boolean => {
    if (q === NO_GEOMETRY) return true;
    const nearest = z0 + Math.min(d, q) * depthUnit;
    const allowed = ortho ? footprintPerDepth : footprintPerDepth * nearest;
    return Math.abs(d - q) * depthUnit > allowed;
  };

  for (let cy = 0; cy <= cellsY; cy++) {
    const y = Math.min(cy * step, height - 1);
    const yNext = Math.min(y + step, height - 1);
    const yPrev = Math.max(y - step, 0);
    const row = y * width;
    const rowNext = yNext * width;
    const rowPrev = yPrev * width;
    let runStart = -1;

    for (let cx = 0; cx <= cellsX; cx++) {
      const x = Math.min(cx * step, width - 1);
      const xNext = Math.min(x + step, width - 1);
      const xPrev = Math.max(x - step, 0);
      const d = depth[row + x];

      if (
        d !== NO_GEOMETRY &&
        (differs(d, depth[row + xNext]) ||
          differs(d, depth[row + xPrev]) ||
          differs(d, depth[rowNext + x]) ||
          differs(d, depth[rowPrev + x]))
      ) {
        surfels[surfelCount++] = x | (y << 16);
      }

      if (cy === cellsY) continue;
      const empty =
        cx < cellsX &&
        d === NO_GEOMETRY &&
        depth[row + xNext] === NO_GEOMETRY &&
        depth[rowNext + x] === NO_GEOMETRY &&
        depth[rowNext + xNext] === NO_GEOMETRY;

      if (empty) {
        if (runStart < 0) runStart = cx;
        continue;
      }
      if (runStart >= 0) {
        quads[quadWords++] = (runStart * step) | (y << 16);
        quads[quadWords++] = cx - runStart;
        runStart = -1;
      }
      if (cx < cellsX) {
        quads[quadWords++] = x | (y << 16);
        quads[quadWords++] = 1;
      }
    }
  }

  const cells = new Uint32Array(Math.max(1, quadWords + surfelCount));
  cells.set(quads.subarray(0, quadWords), 0);
  cells.set(surfels.subarray(0, surfelCount), quadWords);
  return { step, cells, quadCount: quadWords / 2, surfelCount };
}
