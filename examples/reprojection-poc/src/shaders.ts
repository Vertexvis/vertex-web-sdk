/**
 * Output alpha encodes what covered each pixel, so one colour target carries
 * both the image and the hole classification:
 *   1.000 latest keyframe          0.750 cached keyframe, geometry
 *   0.625 cached keyframe, empty background
 *   0.500 disocclusion at a silhouette   0.250 disocclusion between surfaces
 *   0.125 outside every keyframe's frame, drawn from the frame's edge
 *   0.000 nothing (outside every keyframe's frame)
 * The two disocclusion classes are what no keyframe saw; they are drawn with
 * the far neighbour's colour when neighbour fill is on, else as background.
 */

const common = /* wgsl */ `
struct Keyframe {
  // Current clip space from keyframe "z space": vec4(ndc.xy * s, z, 1), where
  // z is linear view depth and s is z (perspective) or 1 (orthographic).
  warp: mat4x4f,
  // Keyframe NDC of depth texel (0, 0)'s top-left corner, and NDC size of one
  // depth texel.
  rect: vec4f,
  // xy: keyframe linear depth = x + d * y for normalized depth d.
  // zw: half a colour texel, in colour texture coordinates.
  zmap: vec4f,
  // Current linear depth in [0, 1] = dot(curDepth.xyz, vec3(clip.w, clip.z, 1)).
  curDepth: vec4f,
  // x: world size of one texel per unit depth (perspective) or absolute (ortho)
  // y: discontinuity threshold in texel footprints
  // z: depth bias applied to this keyframe's surfaces; above zero marks a
  //    cached keyframe
  // w: coverage alpha written for this keyframe's surfaces
  misc: vec4f,
  background: vec4f,
  // Keyframe NDC of the colour image's top-left corner, and its NDC size. The
  // colour image can cover a slightly different rectangle than the depth.
  colorRect: vec4f,
  // x: depth width, y: depth height, z: mesh step in texels
  dims: vec4u,
  // x: keyframe is orthographic,
  // y: discontinuity sheets are 0 not drawn, 1 coloured from the far
  //    neighbour, 2 left as background (so holes are still counted),
  // z: index of the first surfel word in the cell list
  // w: bit 0 fill between surfaces varies along the edge and fill at a
  //    silhouette is the background colour, bit 1 skirts are drawn, bit 2
  //    empty background is not drawn
  flags: vec4u,
};

@group(0) @binding(0) var<uniform> kf: Keyframe;
@group(0) @binding(1) var colorTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_2d<u32>;
@group(0) @binding(3) var colorSampler: sampler;
// The mesh, as listed on the CPU (see mesh.ts). Vertices are derived from the
// vertex index, four per quad, so no vertex buffers are needed.
@group(0) @binding(4) var<storage, read> cells: array<u32>;

const NO_GEOMETRY = 65535u;
// Where in a texel the server's sample for that texel was taken. Measured
// against the live stream: depth sample (i, j) lies on the ray through frame
// position (rect.x + i, rect.y + j), the texel's corner, not its centre.
const SAMPLE = vec2f(0.0, 0.0);
const FILL_SKIP = 0u;
const FILL_FROM_NEIGHBOUR = 1u;
const KIND_SURFACE = 0u;
const KIND_FILL_BACKGROUND = 1u;
const KIND_FILL_INTERIOR = 2u;
const KIND_SOLID_BACKGROUND = 3u;
const KIND_BACKGROUND = 4u;
const KIND_SKIRT = 5u;
const STYLE_SMOOTH_FILL = 1u;
const STYLE_SKIRTS = 2u;
const STYLE_NO_EMPTY = 4u;

const LAYER_SURFACE = 0u;
const LAYER_BACKGROUND = 1u;
const LAYER_FILL = 2u;
const LAYER_SKIRT = 3u;

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(linear) fillUv: vec2f,
  @location(2) @interpolate(flat) kind: u32,
};

fn culled() -> VsOut {
  var out: VsOut;
  out.position = vec4f(2.0, 2.0, 2.0, 1.0);
  out.uv = vec2f(0.0);
  out.fillUv = vec2f(0.0);
  out.kind = KIND_SURFACE;
  return out;
}

fn loadDepth(p: vec2u) -> u32 {
  return textureLoad(depthTex, p, 0).r;
}

fn linearDepth(d: u32) -> f32 {
  return kf.zmap.x + (f32(d) / 65535.0) * kf.zmap.y;
}

fn footprint(z: f32) -> f32 {
  let perUnit = kf.misc.x * f32(kf.dims.z);
  return select(z * perUnit, perUnit, kf.flags.x == 1u);
}

// Warps a point given in keyframe texel coordinates and linear depth into the
// current camera's clip space. Depth is rewritten so that what is drawn sorts
// by how much is known about it, then by distance:
//   [0, 0.5)   surfaces a keyframe saw, by linear depth
//   0.5, 0.55  empty background of the latest, then of cached keyframes
//   [0.6, 0.99)  discontinuity sheets, which no keyframe saw
//   [0.99, 1)    skirts, outside the keyframe's frame
fn warp(texel: vec2f, z: f32, layer: u32) -> vec4f {
  let ndc = kf.rect.xy + texel * kf.rect.zw;
  let s = select(z, 1.0, kf.flags.x == 1u);
  let clip = kf.warp * vec4f(ndc * s, z, 1.0);
  let zl = dot(kf.curDepth.xyz, vec3f(clip.w, clip.z, 1.0));
  var encoded = min(zl + kf.misc.z, 0.9999) * 0.5;
  if (layer == LAYER_BACKGROUND) {
    encoded = select(0.5, 0.55, kf.misc.z > 0.0);
  } else if (layer == LAYER_FILL) {
    encoded = 0.6 + clamp(zl, 0.0, 0.9999) * 0.39;
  } else if (layer == LAYER_SKIRT) {
    encoded = 0.99 + clamp(zl, 0.0, 0.9999) * 0.0099;
  }
  return vec4f(clip.xy, encoded * clip.w, clip.w);
}

// Colour texture coordinate of the sample taken at a position given in depth
// texels (the same units as warp()).
fn sampleUv(texel: vec2f) -> vec2f {
  let ndc = kf.rect.xy + (texel - SAMPLE) * kf.rect.zw;
  return (ndc - kf.colorRect.xy) / kf.colorRect.zw + kf.zmap.zw;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  let emptyAlpha = select(0.625, 1.0, kf.misc.w > 0.9);
  if (in.kind == KIND_SOLID_BACKGROUND) {
    return vec4f(kf.background.rgb, emptyAlpha);
  }
  if (in.kind == KIND_SURFACE || in.kind == KIND_BACKGROUND) {
    let alpha = select(emptyAlpha, kf.misc.w, in.kind == KIND_SURFACE);
    return vec4f(textureSampleLevel(colorTex, colorSampler, in.uv, 0.0).rgb, alpha);
  }
  let fromNeighbour = kf.flags.y == FILL_FROM_NEIGHBOUR;
  if (in.kind == KIND_SKIRT) {
    let edge = textureSampleLevel(colorTex, colorSampler, in.uv, 0.0).rgb;
    return vec4f(select(kf.background.rgb, edge, fromNeighbour), 0.125);
  }
  // What lies behind a silhouette against empty background is most likely
  // more background, and the image's own texels there carry the silhouette's
  // compression ringing.
  let silhouette = in.kind == KIND_FILL_BACKGROUND;
  let plainBackground = silhouette && (kf.flags.w & STYLE_SMOOTH_FILL) != 0u;
  let filled = textureSampleLevel(colorTex, colorSampler, in.fillUv, 0.0).rgb;
  let rgb = select(kf.background.rgb, filled, fromNeighbour && !plainBackground);
  return vec4f(rgb, select(0.25, 0.5, silhouette));
}
`;

/**
 * One quad per group of four neighbouring depth samples (or per run of empty
 * groups along a row), classed on the CPU (see mesh.ts). A quad whose corners
 * lie on one surface is drawn as that surface. A quad that spans a depth
 * discontinuity is the "rubber sheet": it is drawn only as neighbour fill, in
 * the colour of its far side, and loses to every real surface.
 */
export const meshShader = /* wgsl */ `
${common}

// A quad past the edge of the frame: the outermost samples carried outwards
// at their own depth and colour.
fn skirt(a: vec2u, b: vec2u, side: u32, corner: u32) -> VsOut {
  var along = vec2f(0.0);
  var across = vec2f(0.0);
  switch side {
    case 0u { across = vec2f(0.0, -1.0); }
    case 1u { across = vec2f(0.0, 1.0); }
    case 2u { across = vec2f(-1.0, 0.0); }
    case 3u { across = vec2f(1.0, 0.0); }
    case 4u { along = vec2f(-1.0, 0.0); across = vec2f(0.0, -1.0); }
    case 5u { along = vec2f(1.0, 0.0); across = vec2f(0.0, -1.0); }
    case 6u { along = vec2f(-1.0, 0.0); across = vec2f(0.0, 1.0); }
    default { along = vec2f(1.0, 0.0); across = vec2f(0.0, 1.0); }
  }
  let second = corner == 1u || corner == 3u;
  let p = select(a, b, second && side < 4u);
  var offset = vec2f(0.0);
  if (second) { offset += along; }
  if (corner >= 2u) { offset += across; }
  let reach = f32(max(kf.dims.x, kf.dims.y));

  var out: VsOut;
  let texel = vec2f(p) + SAMPLE;
  out.position = warp(texel + offset * reach, linearDepth(loadDepth(p)), LAYER_SKIRT);
  out.uv = sampleUv(texel);
  out.fillUv = out.uv;
  out.kind = KIND_SKIRT;
  return out;
}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VsOut {
  let quad = vi / 4u;
  let origin = cells[quad * 2u];
  let word = cells[quad * 2u + 1u];
  let span = word & 0xffffu;
  let kind = (word >> 16u) & 0xfu;
  if (kind == KIND_BACKGROUND && (kf.flags.w & STYLE_NO_EMPTY) != 0u) {
    return culled();
  }
  let step = kf.dims.z;
  let maxTexel = vec2u(kf.dims.x - 1u, kf.dims.y - 1u);

  let p00 = vec2u(origin & 0xffffu, origin >> 16u);
  let p11 = min(p00 + vec2u(step * span, step), maxTexel);
  let p10 = vec2u(p11.x, p00.y);
  let p01 = vec2u(p00.x, p11.y);

  let isFill = kind == KIND_FILL_BACKGROUND || kind == KIND_FILL_INTERIOR;
  if ((isFill || kind == KIND_SKIRT) && kf.flags.y == FILL_SKIP) {
    return culled();
  }
  if (kind == KIND_SKIRT) {
    if ((kf.flags.w & STYLE_SKIRTS) == 0u) {
      return culled();
    }
    let side = (word >> 20u) & 0x7u;
    return skirt(p00, select(p01, p10, side < 2u), side, vi % 4u);
  }

  let d = vec4u(loadDepth(p00), loadDepth(p10), loadDepth(p01), loadDepth(p11));
  let z = vec4f(linearDepth(d.x), linearDepth(d.y), linearDepth(d.z), linearDepth(d.w));
  var corners = array<vec2u, 4>(p00, p10, p01, p11);
  let ci = vi % 4u;
  let p = corners[ci];
  let zc = z[ci];

  var out: VsOut;
  var layer = LAYER_SURFACE;
  if (isFill) {
    layer = LAYER_FILL;
  } else if (kind == KIND_BACKGROUND) {
    layer = LAYER_BACKGROUND;
  }
  out.position = warp(vec2f(p) + SAMPLE, zc, layer);
  out.uv = sampleUv(vec2f(p) + SAMPLE);
  out.kind = kind;
  out.fillUv = out.uv;

  if (isFill) {
    // Take the fill colour from the far side of the discontinuity, one more
    // step away from the edge so an anti-aliased edge texel is not smeared.
    var far = 0u;
    var near = 0u;
    for (var i = 1u; i < 4u; i++) {
      if (d[i] > d[far]) { far = i; }
      if (d[i] < d[near]) { near = i; }
    }
    var pick = far;
    if ((kf.flags.w & STYLE_SMOOTH_FILL) != 0u) {
      // Each corner takes the far-side texel nearest to it, so the colour
      // follows the far surface along the edge instead of being one flat
      // colour per quad, which shows as streaks across the gap.
      let middle = 0.5 * (z[near] + z[far]);
      pick = ci;
      if (zc < middle) {
        let diagonal = ci == 0u || ci == 3u;
        let n1 = select(0u, 1u, diagonal);
        let n2 = select(3u, 2u, diagonal);
        let deeper = select(n2, n1, z[n1] >= z[n2]);
        pick = select(far, deeper, z[deeper] >= middle);
      }
    }
    let src = corners[pick];
    let dSrc = d[pick];
    let zSrc = z[pick];
    let away = vec2i(corners[far]) - vec2i(corners[near]);
    let candidate = clamp(vec2i(src) + away, vec2i(0), vec2i(maxTexel));
    let dCandidate = loadDepth(vec2u(candidate));
    let candidateIsFar =
      (dCandidate == NO_GEOMETRY) == (dSrc == NO_GEOMETRY) &&
      abs(linearDepth(dCandidate) - zSrc) <= kf.misc.y * footprint(zSrc);
    let fillTexel = select(vec2i(src), candidate, candidateIsFar);
    out.fillUv = sampleUv(vec2f(fillTexel) + SAMPLE);
  }
  return out;
}
`;

/**
 * One texel-sized quad per depth sample that sits on a discontinuity. The mesh
 * only spans sample centres, so without these a silhouette loses half a texel
 * and a one-texel-wide feature (a wire, a thin edge) disappears entirely.
 */
export const surfelShader = /* wgsl */ `
${common}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VsOut {
  let cell = cells[kf.flags.z + vi / 4u];
  let p = vec2u(cell & 0xffffu, cell >> 16u);
  let z = linearDepth(loadDepth(p));

  var corner: vec2f;
  switch vi % 4u {
    case 0u { corner = vec2f(-0.5, -0.5); }
    case 1u { corner = vec2f(0.5, -0.5); }
    case 2u { corner = vec2f(-0.5, 0.5); }
    default { corner = vec2f(0.5, 0.5); }
  }
  let centre = vec2f(p) + SAMPLE;

  var out: VsOut;
  out.position = warp(centre + corner * f32(kf.dims.z), z, LAYER_SURFACE);
  // Keep the colour lookup inside this texel so the neighbour across the
  // discontinuity is not blended in.
  out.uv = sampleUv(centre + corner * 0.5);
  out.fillUv = out.uv;
  out.kind = KIND_SURFACE;
  return out;
}
`;

/**
 * The server crops each image to the scene's bounds, so everything between the
 * image rectangle and the frame edge is known background. Draw that ring at
 * the far plane.
 */
export const ringShader = /* wgsl */ `
${common}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VsOut {
  let strip = vi / 6u;
  let cornerIndex = vi % 6u;

  // The rectangle spanned by the outermost depth samples, in keyframe NDC
  // (y decreases with texel row), so the ring meets the mesh without a gap.
  let first = kf.rect.xy + SAMPLE * kf.rect.zw;
  let last = first + vec2f(f32(kf.dims.x - 1u), f32(kf.dims.y - 1u)) * kf.rect.zw;
  let x0 = first.x;
  let y0 = first.y;
  let x1 = last.x;
  let y1 = last.y;

  var lo: vec2f;
  var hi: vec2f;
  switch strip {
    case 0u { lo = vec2f(-1.0, y0); hi = vec2f(1.0, 1.0); }
    case 1u { lo = vec2f(-1.0, -1.0); hi = vec2f(1.0, y1); }
    case 2u { lo = vec2f(-1.0, y1); hi = vec2f(x0, y0); }
    default { lo = vec2f(x1, y1); hi = vec2f(1.0, y0); }
  }

  var ndc: vec2f;
  switch cornerIndex {
    case 0u { ndc = lo; }
    case 1u, 4u { ndc = vec2f(hi.x, lo.y); }
    case 2u, 3u { ndc = vec2f(lo.x, hi.y); }
    default { ndc = hi; }
  }

  let texel = (ndc - kf.rect.xy) / kf.rect.zw;
  var out: VsOut;
  out.position = warp(texel, kf.zmap.x + kf.zmap.y, LAYER_BACKGROUND);
  out.uv = vec2f(0.0);
  out.fillUv = vec2f(0.0);
  out.kind = KIND_SOLID_BACKGROUND;
  return out;
}
`;

/** Draws a keyframe exactly as the server sent it, with no warp. */
export const blitShader = /* wgsl */ `
${common}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VsOut {
  var corner: vec2f;
  switch vi {
    case 0u { corner = vec2f(0.0, 0.0); }
    case 1u, 4u { corner = vec2f(1.0, 0.0); }
    case 2u, 3u { corner = vec2f(0.0, 1.0); }
    default { corner = vec2f(1.0, 1.0); }
  }
  var out: VsOut;
  out.position = vec4f(kf.colorRect.xy + corner * kf.colorRect.zw, 0.0, 1.0);
  out.uv = corner;
  out.fillUv = corner;
  out.kind = KIND_SURFACE;
  return out;
}
`;

export const presentShader = /* wgsl */ `
struct Present {
  background: vec4f,
  // x: 1 tints holes by class, 2 draws nothing but the class of each pixel
  options: vec4f,
};

@group(0) @binding(0) var<uniform> present: Present;
@group(0) @binding(1) var src: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let texel = textureLoad(src, vec2u(pos.xy), 0);
  let cls = u32(round(texel.a * 8.0));
  if (present.options.x > 1.5) {
    // One flat colour per class, for measuring what each class got wrong.
    var palette = array<vec3f, 9>(
      vec3f(1.0, 0.0, 1.0), vec3f(0.5, 0.0, 0.5), vec3f(1.0, 0.0, 0.0),
      vec3f(0.0), vec3f(1.0, 0.5, 0.0), vec3f(0.5, 1.0, 1.0),
      vec3f(0.0, 0.5, 1.0), vec3f(0.0), vec3f(1.0),
    );
    return vec4f(palette[min(cls, 8u)], 1.0);
  }
  let viz = present.options.x > 0.5;
  var rgb = texel.rgb;
  if (cls == 0u) {
    rgb = select(present.background.rgb, vec3f(1.0, 0.0, 1.0), viz);
  } else if (viz && cls == 1u) {
    rgb = mix(rgb, vec3f(1.0, 0.0, 1.0), 0.5);
  } else if (viz && cls == 2u) {
    rgb = mix(rgb, vec3f(1.0, 0.1, 0.1), 0.65);
  } else if (viz && cls == 4u) {
    rgb = mix(rgb, vec3f(1.0, 0.6, 0.0), 0.65);
  } else if (viz && cls == 5u) {
    rgb = mix(rgb, vec3f(0.0, 0.8, 1.0), 0.15);
  } else if (viz && cls == 6u) {
    rgb = mix(rgb, vec3f(0.0, 0.8, 1.0), 0.5);
  }
  return vec4f(rgb, 1.0);
}
`;

/** Counts coverage classes over every second pixel in each direction. */
export const statsShader = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> counts: array<atomic<u32>, 16>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = id.xy * 2u;
  let size = textureDimensions(src);
  if (p.x >= size.x || p.y >= size.y) {
    return;
  }
  let cls = u32(round(textureLoad(src, p, 0).a * 8.0));
  atomicAdd(&counts[cls], 1u);
}
`;
