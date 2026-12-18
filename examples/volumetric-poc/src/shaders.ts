/**
 * WGSL for the surfel cloud. The cloud is a structure of arrays; slot `s` of
 * every array describes one surfel. See `surfels.ts` for the layout.
 */

const common = /* wgsl */ `
const ALIVE: u32 = 0x10000u;
const COVERED: u32 = 0x20000u;
const NORMAL_OK: u32 = 0x40000u;
// Inserted by an overview: part of the coarse layer evicted detail falls back to.
const COARSE: u32 = 0x80000u;
const NONE: u32 = 0xFFFFFFFFu;
const NO_DEPTH: u32 = 0xFFFFu;
const QMAX: f32 = 2097151.0;

struct Ctrl {
  highWater: atomic<u32>,
  freeCount: atomic<u32>,
  popCursor: atomic<u32>,
  dropped: atomic<u32>,
  inserted: atomic<u32>,
  confirmed: atomic<u32>,
  coveredMarked: atomic<u32>,
  carved: atomic<u32>,
  alive: atomic<u32>,
  covered: atomic<u32>,
  inView: atomic<u32>,
  finerThanView: atomic<u32>,
  freeAtStart: u32,
  capacity: u32,
}

struct Box {
  origin: vec3f,
  _p0: f32,
  cell: vec3f,
  _p1: f32,
}

// 3 x 21-bit fixed point in two words: x in lo[0..21), z in hi[0..21),
// y split over lo[21..32) and hi[21..31).
fn decodePos(p: vec2u, box: Box) -> vec3f {
  let x = p.x & 0x1FFFFFu;
  let y = (p.x >> 21u) | ((p.y >> 21u) << 11u);
  let z = p.y & 0x1FFFFFu;
  return box.origin + vec3f(f32(x), f32(y), f32(z)) * box.cell;
}

fn encodePos(w: vec3f, box: Box) -> vec2u {
  let q = vec3u(clamp(round((w - box.origin) / box.cell), vec3f(0.0), vec3f(QMAX)));
  return vec2u(q.x | ((q.y & 0x7FFu) << 21u), q.z | ((q.y >> 11u) << 21u));
}

fn octWrap(v: vec2f) -> vec2f {
  return (1.0 - abs(v.yx)) * select(vec2f(-1.0), vec2f(1.0), v >= vec2f(0.0));
}

fn encodeNormal(n: vec3f) -> u32 {
  var p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) { p = octWrap(p); }
  return pack2x16snorm(p);
}

fn decodeNormal(e: u32) -> vec3f {
  let f = unpack2x16snorm(e);
  var n = vec3f(f, 1.0 - abs(f.x) - abs(f.y));
  let t = clamp(-n.z, 0.0, 1.0);
  n = vec3f(n.xy + select(vec2f(t), vec2f(-t), n.xy >= vec2f(0.0)), n.z);
  return normalize(n);
}

const PI: f32 = 3.14159265;
// Surfels sampled at a grazing angle are ellipses, stretched along the slope.
// Flag bits 20..26 hold the major axis angle in the tangent basis, [0, pi);
// bits 27..31 hold the major / minor radius ratio as 1 + k / 5.
const SHAPE_MASK: u32 = 0xFFF00000u;
const MAX_STRETCH: f32 = 7.2;

struct Basis {
  t1: vec3f,
  t2: vec3f,
}

// Duff et al. 2017 branchless orthonormal basis (avoids the |n.x| > 0.9 jump).
fn tangentBasis(n: vec3f) -> Basis {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  var basis: Basis;
  basis.t1 = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  basis.t2 = vec3f(b, s + n.y * n.y * a, -n.y);
  return basis;
}

fn encodeShape(angle: f32, stretch: f32) -> u32 {
  let a = u32(clamp(round(angle / PI * 128.0), 0.0, 128.0)) & 0x7Fu;
  let k = u32(clamp(ceil((stretch - 1.0) * 5.0 - 0.01), 0.0, 31.0));
  return (a << 20u) | (k << 27u);
}

fn stretchOf(m: u32) -> f32 {
  return 1.0 + f32(m >> 27u) / 5.0;
}

fn angleOf(m: u32) -> f32 {
  return f32((m >> 20u) & 0x7Fu) / 128.0 * PI;
}

// World axes of a surfel's ellipse: t1 along the major radius, t2 the minor.
fn discAxes(n: vec3f, m: u32) -> Basis {
  let basis = tangentBasis(n);
  let angle = angleOf(m);
  let c = cos(angle);
  let s = sin(angle);
  var axes: Basis;
  axes.t1 = basis.t1 * c + basis.t2 * s;
  axes.t2 = basis.t2 * c - basis.t1 * s;
  return axes;
}

// Marks a surfel as drawn by view level \`build\`. The tag includes the capture
// that last confirmed the surfel, so a surfel confirmed since, or a new one in
// a reused slot, is drawn again until the next build.
fn absorbedTag(build: u32, m: u32) -> u32 {
  return (build << 16u) | (m & 0xFFFFu);
}
`;

const captureCommon = /* wgsl */ `
struct Cap {
  origin: vec3f,
  footprint: f32,
  right: vec3f,
  halfW: f32,
  up: vec3f,
  halfH: f32,
  dir: vec3f,
  range: f32,
  frame: vec2f,
  rectOrigin: vec2f,
  rectSize: vec2f,
  imageSize: vec2f,
  stride: u32,
  captureId: u32,
  lit: u32,
  texelOffset: f32,
  box: Box,
  // The user's eye and the angle one display pixel subtends; 0 for no view.
  eye: vec3f,
  viewPixelAngle: f32,
  // Whether the capture is an overview, whose surfels form the coarse layer.
  coarse: u32,
  // 0 = orthographic, 1 = perspective (linear eye-Z in [near, near + range]).
  projection: u32,
  near: f32,
}

@group(0) @binding(0) var<uniform> cap: Cap;

fn pixelToFrame(p: vec2f) -> vec2f {
  return cap.rectOrigin + (p + cap.texelOffset) * (cap.rectSize / cap.imageSize);
}

fn eyeZFromDepth(d: u32) -> f32 {
  let t = f32(d) / 65535.0 * cap.range;
  return select(t, cap.near + t, cap.projection != 0u);
}

fn rayDirAt(w: vec3f) -> vec3f {
  return select(cap.dir, normalize(w - cap.origin), cap.projection != 0u);
}

fn unproject(p: vec2u, d: u32) -> vec3f {
  let f = pixelToFrame(vec2f(p));
  let ndc = vec2f(2.0 * f.x / cap.frame.x - 1.0, 1.0 - 2.0 * f.y / cap.frame.y);
  let z = eyeZFromDepth(d);
  let scale = select(1.0, z, cap.projection != 0u);
  return cap.origin + cap.right * (ndc.x * cap.halfW * scale)
    + cap.up * (ndc.y * cap.halfH * scale) + cap.dir * z;
}

/** Frame pixel coordinates and depth fraction of a world point. */
fn toFrame(w: vec3f) -> vec3f {
  let rel = w - cap.origin;
  let zEye = dot(rel, cap.dir);
  if (cap.projection != 0u) {
    if (zEye <= 1e-6) { return vec3f(-1.0, -1.0, -1.0); }
    let ndc = vec2f(
      dot(rel, cap.right) / (cap.halfW * zEye),
      dot(rel, cap.up) / (cap.halfH * zEye),
    );
    return vec3f(
      (ndc.x + 1.0) * 0.5 * cap.frame.x,
      (1.0 - ndc.y) * 0.5 * cap.frame.y,
      (zEye - cap.near) / cap.range,
    );
  }
  let ndc = vec2f(dot(rel, cap.right) / cap.halfW, dot(rel, cap.up) / cap.halfH);
  return vec3f(
    (ndc.x + 1.0) * 0.5 * cap.frame.x,
    (1.0 - ndc.y) * 0.5 * cap.frame.y,
    zEye / cap.range,
  );
}

/** Image raster coordinates (pixel i spans [i, i + 1)) of frame coordinates. */
fn frameToRaster(f: vec2f) -> vec2f {
  return (f - cap.rectOrigin) * (cap.imageSize / cap.rectSize) - cap.texelOffset + 0.5;
}

/** World size of one image pixel at eye-Z \`eyeZ\`. */
fn pixelWorldAt(eyeZ: f32) -> f32 {
  let scale = select(1.0, max(eyeZ, 1e-6), cap.projection != 0u);
  return cap.footprint * scale * cap.rectSize.y / cap.imageSize.y;
}

fn depthQuantum() -> f32 {
  return cap.range / 65535.0;
}

// Smallest disc radius, so that a surfel much finer than the capture is found.
fn minDiscRadiusAt(eyeZ: f32) -> f32 {
  return 0.5 * pixelWorldAt(eyeZ);
}

// How far from a surfel's plane a sample of the same surface may lie.
fn planeToleranceAt(major: f32, eyeZ: f32) -> f32 {
  return 0.35 * major + pixelWorldAt(eyeZ) + 4.0 * depthQuantum();
}
`;

const CORNERS = /* wgsl */ `
// Six vertices (two triangles) per surfel in one non-instanced draw; software
// rasterisers pay a large fixed cost per instance.
const CORNERS = array<vec2f, 6>(
  vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
  vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
);
`;

/**
 * Draws the cloud from a capture's camera, writing slot + 1 per pixel, so each
 * capture sample can find the surfel it lands on. Surfels are drawn as the
 * display draws them, and only where they lie on the surface the capture saw:
 * a nearer part's surfels overhang its edge and would otherwise hide the
 * surfels of the surface behind, which would then be inserted again.
 */
export const indexMapShader = /* wgsl */ `
${common}
${captureCommon}
${CORNERS}
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> rc: array<u32>;
@group(0) @binding(4) var<storage, read> mflags: array<u32>;
@group(0) @binding(5) var depthTex: texture_2d<u32>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) index: u32,
  @location(1) uv: vec2f,
  // Depth fraction of this point of the disc.
  @location(2) depth: f32,
  @location(3) @interpolate(flat) tolerance: f32,
}

struct Fragment {
  @location(0) index: u32,
  @builtin(frag_depth) order: f32,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> Out {
  let s = vid / 6u;
  let vi = vid % 6u;
  var out: Out;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  out.index = 0u;
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return out; }
  let w = decodePos(pos[s], cap.box);
  let eyeZ = dot(w - cap.origin, cap.dir);
  if (cap.projection != 0u && eyeZ <= cap.near * 0.5) { return out; }
  let viewRay = rayDirAt(w);
  let normalOk = (m & NORMAL_OK) != 0u;
  let n = decodeNormal(nrm[s]);
  if (normalOk && dot(n, viewRay) > 0.2) { return out; }
  let radius = unpack2x16float(rc[s]).x;
  let minR = minDiscRadiusAt(eyeZ);
  var t1 = cap.right;
  var t2 = cap.up;
  var radii = vec2f(max(radius * stretchOf(m), minR));
  var facing = 1.0;
  if (normalOk) {
    let axes = discAxes(n, m);
    t1 = axes.t1;
    t2 = axes.t2;
    radii.y = max(radius, minR);
    facing = max(-dot(n, viewRay), 0.15);
  }
  let corner = CORNERS[vi];
  let qWorld = w + t1 * corner.x * radii.x + t2 * corner.y * radii.y;
  let f = toFrame(qWorld);
  if (cap.projection != 0u && f.z < -0.5) { return out; }
  let q = frameToRaster(f.xy);
  out.pos = vec4f(q.x / cap.imageSize.x * 2.0 - 1.0, 1.0 - q.y / cap.imageSize.y * 2.0, 0.5, 1.0);
  out.index = s + 1u;
  out.uv = corner;
  out.depth = f.z;
  out.tolerance = planeToleranceAt(radii.x, eyeZ) / facing / cap.range;
  return out;
}

@fragment
fn fs(in: Out) -> Fragment {
  let e = dot(in.uv, in.uv);
  if (e > 1.0) { discard; }
  let d = textureLoad(depthTex, vec2i(in.pos.xy), 0).r;
  if (d == NO_DEPTH || abs(in.depth - f32(d) / 65535.0) > in.tolerance) { discard; }
  // Every surfel left lies on the observed surface, so the depth test picks
  // the one whose centre is nearest the pixel, fine surfels before the coarse
  // ones they cover. A surfel inserted at a pixel is then found there again.
  var out: Fragment;
  out.index = in.index;
  out.order = 0.5 * e + select(0.0, 0.5, (mflags[in.index - 1u] & COVERED) != 0u);
  return out;
}
`;

const fusionBindings = /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> nrm: array<u32>;
@group(0) @binding(3) var<storage, read_write> col: array<u32>;
@group(0) @binding(4) var<storage, read_write> rc: array<u32>;
@group(0) @binding(5) var<storage, read_write> mflags: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> freeList: array<u32>;
@group(0) @binding(7) var<storage, read_write> ctrl: Ctrl;
@group(0) @binding(8) var depthTex: texture_2d<u32>;
@group(0) @binding(9) var colorTex: texture_2d<f32>;
@group(0) @binding(10) var indexTex: texture_2d<u32>;
@group(0) @binding(11) var<storage, read_write> indirect: array<u32, 8>;

fn imageSizeI() -> vec2i {
  return vec2i(cap.imageSize);
}

fn depthAt(p: vec2i) -> u32 {
  let size = imageSizeI();
  if (p.x < 0 || p.y < 0 || p.x >= size.x || p.y >= size.y) { return NO_DEPTH; }
  return textureLoad(depthTex, p, 0).r;
}

fn kill(s: u32) {
  atomicStore(&mflags[s], 0u);
  let k = atomicAdd(&ctrl.freeCount, 1u);
  if (k < ctrl.capacity) { freeList[k] = s; }
  atomicAdd(&ctrl.carved, 1u);
}
`;

/**
 * One thread per capture sample (every \`stride\`-th pixel): finds the surfel
 * the sample lands on and confirms it, refines it, or inserts a new one.
 */
export const fusionShader = /* wgsl */ `
${common}
${captureCommon}
${fusionBindings}

fn allocate() -> u32 {
  let j = atomicAdd(&ctrl.popCursor, 1u);
  if (j < ctrl.freeAtStart) { return freeList[ctrl.freeAtStart - 1u - j]; }
  let h = atomicAdd(&ctrl.highWater, 1u);
  if (h < ctrl.capacity) { return h; }
  atomicAdd(&ctrl.dropped, 1u);
  return NONE;
}

struct Neighbour {
  w: vec3f,
  dz: f32,
  ok: bool,
}

fn neighbour(p: vec2i, P: vec3f) -> Neighbour {
  var n: Neighbour;
  n.ok = false;
  let d = depthAt(p);
  if (d == NO_DEPTH) { return n; }
  n.w = unproject(vec2u(p), d);
  n.dz = dot(n.w - P, cap.dir);
  n.ok = true;
  return n;
}

fn smoothAxis(a: Neighbour, b: Neighbour, limit: f32, steep: f32) -> bool {
  if (!a.ok || !b.ok) { return false; }
  if (abs(a.dz) < limit && abs(b.dz) < limit) { return true; }
  return abs(a.dz + b.dz) < limit && max(abs(a.dz), abs(b.dz)) < steep;
}

fn rimAt(p: vec2i, P: vec3f, k: i32, f: f32) -> bool {
  let limit = 4.0 * f * f32(k) + 3.0 * depthQuantum();
  let steep = 12.0 * f * f32(k) + 3.0 * depthQuantum();
  return !smoothAxis(neighbour(p + vec2i(-k, 0), P), neighbour(p + vec2i(k, 0), P), limit, steep) ||
    !smoothAxis(neighbour(p + vec2i(0, -k), P), neighbour(p + vec2i(0, k), P), limit, steep);
}

// How far a pixel's colour can be trusted. 0: next to a depth step or the
// background, where antialiasing blends it with whatever lies beyond; 1: two
// pixels away, within reach of JPEG ringing; 2: clear of both.
fn colourLevel(p: vec2i, P: vec3f, f: f32) -> u32 {
  if (rimAt(p, P, 1, f)) { return 0u; }
  if (rimAt(p, P, 2, f)) { return 1u; }
  return 2u;
}

const RING = array<vec2i, 8>(
  vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1),
  vec2i(1, 1), vec2i(-1, 1), vec2i(1, -1), vec2i(-1, -1),
);

// How many capture pixels fit across one display pixel of the user's view at P.
fn viewPixels(P: vec3f, pitch: f32) -> f32 {
  return cap.viewPixelAngle * distance(cap.eye, P) / pitch;
}

// Depth along the capture direction at pixel q, or -1 with no geometry.
fn worldDepth(q: vec2i) -> f32 {
  let d = depthAt(q);
  if (d == NO_DEPTH) { return -1.0; }
  return f32(d) / 65535.0 * cap.range;
}

struct Tangent {
  t: vec3f,
  ok: bool,
}

// A steep but smooth surface (both neighbours on a line through P) is
// continuous even when its depth step exceeds \`limit\`; otherwise a large depth
// step marks a discontinuity.
fn tangent(a: Neighbour, b: Neighbour, P: vec3f, limit: f32, steep: f32) -> Tangent {
  var out: Tangent;
  out.ok = true;
  if (a.ok && b.ok && abs(a.dz + b.dz) < limit && max(abs(a.dz), abs(b.dz)) < steep) {
    out.t = b.w - a.w;
    return out;
  }
  let aOk = a.ok && abs(a.dz) < limit;
  let bOk = b.ok && abs(b.dz) < limit;
  if (bOk) {
    out.t = b.w - P;
  } else if (aOk) {
    out.t = P - a.w;
  } else {
    out.ok = false;
  }
  return out;
}

// Widen normal finite differences when 16-bit depth quantisation steps become
// large relative to the sample pitch, preventing staircase normal artefacts.
fn normalKernelStep(pitch: f32) -> i32 {
  let dq = depthQuantum();
  if (pitch <= 0.0 || dq <= 0.15 * pitch) { return 1; }
  return clamp(i32(ceil(dq / (0.15 * pitch))), 1, 6);
}

@compute @workgroup_size(1)
fn prepare() {
  ctrl.freeAtStart = min(atomicLoad(&ctrl.freeCount), ctrl.capacity);
  atomicStore(&ctrl.popCursor, 0u);
}

@compute @workgroup_size(8, 8)
fn associate(@builtin(global_invocation_id) gid: vec3u) {
  let p = vec2i(gid.xy * cap.stride);
  let size = imageSizeI();
  if (p.x >= size.x || p.y >= size.y) { return; }
  let d = depthAt(p);
  if (d == NO_DEPTH) { return; }
  let P = unproject(vec2u(p), d);
  let eyeZ = eyeZFromDepth(d);
  let viewRay = rayDirAt(P);

  let f = pixelWorldAt(eyeZ);
  let stp = i32(max(cap.stride, 1u));
  let pitch = f * f32(stp);
  let limit = 4.0 * pitch + 3.0 * depthQuantum();
  let steep = 12.0 * pitch + 3.0 * depthQuantum();
  let l = neighbour(p + vec2i(-stp, 0), P);
  let r = neighbour(p + vec2i(stp, 0), P);
  let u = neighbour(p + vec2i(0, -stp), P);
  let b = neighbour(p + vec2i(0, stp), P);
  var tx = tangent(l, r, P, limit, steep);
  var ty = tangent(u, b, P, limit, steep);
  let nMul = normalKernelStep(pitch);
  let nStp = stp * nMul;
  let nPitch = f * f32(nStp);
  let nLimit = 4.0 * nPitch + 3.0 * depthQuantum();
  let nSteep = 12.0 * nPitch + 3.0 * depthQuantum();
  if (nMul > 1) {
    let txW = tangent(neighbour(p + vec2i(-nStp, 0), P), neighbour(p + vec2i(nStp, 0), P), P, nLimit, nSteep);
    let tyW = tangent(neighbour(p + vec2i(0, -nStp), P), neighbour(p + vec2i(0, nStp), P), P, nLimit, nSteep);
    if (txW.ok) { tx = txW; }
    if (tyW.ok) { ty = tyW; }
  }
  // 3x3 discontinuity-aware normal estimation: combine cardinal and diagonal
  // tangent pairs (filtered by surface continuity) to suppress depth noise and
  // preserve normals along diagonal edges and thin parts.
  let dLimit = 1.4142 * nLimit;
  let dSteep = 1.4142 * nSteep;
  let td1 = tangent(
    neighbour(p + vec2i(-nStp, -nStp), P),
    neighbour(p + vec2i(nStp, nStp), P),
    P,
    dLimit,
    dSteep,
  );
  let td2 = tangent(
    neighbour(p + vec2i(nStp, -nStp), P),
    neighbour(p + vec2i(-nStp, nStp), P),
    P,
    dLimit,
    dSteep,
  );
  var nSum = vec3f(0.0);
  if (tx.ok && ty.ok) {
    let c = cross(tx.t, ty.t);
    if (dot(c, c) > 0.0) {
      var nc = normalize(c);
      if (dot(nc, viewRay) > 0.0) { nc = -nc; }
      nSum += nc;
    }
  }
  if (td1.ok && td2.ok) {
    let cd = cross(td1.t, td2.t);
    if (dot(cd, cd) > 0.0) {
      var nd = normalize(cd);
      if (dot(nd, viewRay) > 0.0) { nd = -nd; }
      nSum += nd * 0.7;
    }
  }
  var n = -viewRay;
  var normalOk = false;
  if (dot(nSum, nSum) > 1e-6) {
    n = normalize(nSum);
    normalOk = true;
  }
  let facing = max(-dot(n, viewRay), 0.0);
  // Antialiasing and JPEG ringing blend the colour of samples within a couple
  // of pixels of the background or a depth step with whatever lies beyond.
  var rim = !smoothAxis(l, r, limit, steep) || !smoothAxis(u, b, limit, steep);
  for (var k = 1; k <= 2 && !rim; k++) {
    if (k == stp) { continue; }
    rim = rimAt(p, P, k, f);
  }
  let conf = select(1.0, 0.3, rim) * select(0.5, 1.0, normalOk) * clamp(facing * 1.5, 0.2, 1.0);
  // The user's view needs one surfel per display pixel and no more. Where the
  // capture is finer than that, the centre sample of a block of \`coarsen\`
  // samples each way stands in for the block, as a surfel that much larger.
  // A block qualifies when its corners and centre lie on one smooth surface
  // that faces the capture, which depends on the block alone, so every sample
  // in it agrees; blocks are powers of two, so they nest. A sample off that
  // surface (a groove, a wire) is kept for itself.
  var coarsen = 1;
  var anchor = p;
  var blockOrigin = p;
  var blockCenter = P;
  var blockNormal = n;
  var blockNormalOk = normalOk;
  if (cap.viewPixelAngle > 0.0) {
    let tol = 0.5 * pitch + 2.0 * depthQuantum();
    let own = dot(P - cap.origin, cap.dir);
    for (var s = 8; s >= 2 && coarsen == 1; s /= 2) {
      let o = vec2i(gid.xy) / s * s * stp;
      let e = (s - 1) * stp;
      let c = o + vec2i(s / 2 * stp);
      let d00u = depthAt(o);
      let d10u = depthAt(o + vec2i(e, 0));
      let d01u = depthAt(o + vec2i(0, e));
      let d11u = depthAt(o + vec2i(e, e));
      let dc = depthAt(c);
      if (
        d00u == NO_DEPTH || d10u == NO_DEPTH || d01u == NO_DEPTH ||
        d11u == NO_DEPTH || dc == NO_DEPTH
      ) { continue; }
      let d00 = eyeZFromDepth(d00u);
      let d10 = eyeZFromDepth(d10u);
      let d01 = eyeZFromDepth(d01u);
      let d11 = eyeZFromDepth(d11u);
      let slope = vec2f(d10 - d00 + d11 - d01, d01 - d00 + d11 - d10) / (2.0 * f32(e) * f);
      if (dot(slope, slope) > 10.0) { continue; }
      let tc = f32(s / 2 * stp) / f32(e);
      let mid = mix(mix(d00, d10, tc), mix(d01, d11, tc), tc);
      if (abs(mid - eyeZFromDepth(dc)) > tol) { continue; }
      let t = vec2f(p - o) / f32(e);
      if (abs(mix(mix(d00, d10, t.x), mix(d01, d11, t.x), t.y) - own) > tol) { continue; }
      if (viewPixels(unproject(vec2u(c), dc), pitch) < f32(s)) { continue; }
      coarsen = s;
      anchor = c;
      blockOrigin = o;
      if (all(c == p)) {
        let P00 = unproject(vec2u(o), d00u);
        let P10 = unproject(vec2u(o + vec2i(e, 0)), d10u);
        let P01 = unproject(vec2u(o + vec2i(0, e)), d01u);
        let P11 = unproject(vec2u(o + vec2i(e, e)), d11u);
        blockCenter = 0.25 * (P00 + P10 + P01 + P11);
        let bx = (P10 - P00) + (P11 - P01);
        let by = (P01 - P00) + (P11 - P10);
        let bc = cross(bx, by);
        if (dot(bc, bc) > 0.0) {
          var bn = normalize(bc);
          if (dot(bn, rayDirAt(blockCenter)) > 0.0) { bn = -bn; }
          blockNormal = bn;
          blockNormalOk = true;
        }
      }
    }
  }
  // Samples are pitch apart across the slope and pitch / facing along it.
  // Rim samples cap stretch at 5.0 (still below MAX_STRETCH = 7.2) so grazing
  // rims close gaps while colour quality stays low (0.2) for replacement.
  let rNew = 0.71 * pitch * f32(coarsen);
  let nEnc = encodeNormal(n);
  var shape = 0u;
  if (normalOk) {
    // Use the stored (quantised) normal so the ONB hemisphere matches rendering.
    let nStored = decodeNormal(nEnc);
    let along = viewRay - nStored * dot(viewRay, nStored);
    if (dot(along, along) > 1e-8) {
      let basis = tangentBasis(nStored);
      var angle = atan2(dot(along, basis.t2), dot(along, basis.t1));
      if (angle < 0.0) { angle += PI; }
      shape = encodeShape(angle, min(1.0 / max(facing, 0.15), select(MAX_STRETCH, 5.0, rim)));
    }
  }

  let minR = minDiscRadiusAt(eyeZ);
  var best = NONE;
  var bestDz = 1e30;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = p + vec2i(dx, dy);
      if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) { continue; }
      let idx = textureLoad(indexTex, q, 0).r;
      if (idx == 0u) { continue; }
      let s = idx - 1u;
      let m = atomicLoad(&mflags[s]);
      if ((m & ALIVE) == 0u) { continue; }
      // The sample belongs to a surfel when it lies inside the surfel's disc.
      let off = P - decodePos(pos[s], cap.box);
      let rs = unpack2x16float(rc[s]).x;
      let major = max(rs * stretchOf(m), minR);
      var inDisc = dot(off, off) / (major * major);
      if ((m & NORMAL_OK) != 0u) {
        let ns = decodeNormal(nrm[s]);
        if (normalOk && dot(n, ns) < 0.5) { continue; }
        if (abs(dot(off, ns)) > planeToleranceAt(major, eyeZ)) { continue; }
        let axes = discAxes(ns, m);
        let a = dot(off, axes.t1) / major;
        let b = dot(off, axes.t2) / max(rs, minR);
        inDisc = a * a + b * b;
      }
      if (inDisc > 1.0) { continue; }
      // Coarse backing shows between fine surfels in the index map; matching
      // it would insert a duplicate of the fine surfel beside it.
      let score = inDisc + select(0.0, 1e20, (m & COVERED) != 0u);
      if (score < bestDz) {
        bestDz = score;
        best = s;
      }
    }
  }

  // A sample at a rim takes its colour from the most trustworthy pixel of the
  // same surface within three pixels, so that the background or the part
  // behind does not bleed into the surfel.
  var colourAt = p;
  var level = 2u;
  if (rim) {
    level = colourLevel(p, P, f);
    for (var ring = 1; ring <= 3 && level < 2u; ring++) {
      for (var i = 0; i < 8; i++) {
        let q = p + RING[i] * ring;
        let dq = depthAt(q);
        if (dq == NO_DEPTH) { continue; }
        let Q = unproject(vec2u(q), dq);
        let reach = f * f32(ring);
        let same = select(
          abs(dot(Q - P, cap.dir)) < 4.0 * reach + 3.0 * depthQuantum(),
          abs(dot(Q - P, n)) < planeToleranceAt(reach, eyeZ),
          normalOk,
        );
        if (!same) { continue; }
        let lq = colourLevel(q, Q, f);
        if (lq > level) {
          level = lq;
          colourAt = q;
        }
      }
    }
  }
  let toColour = vec2f(textureDimensions(colorTex)) / cap.imageSize;
  var colour = textureLoad(colorTex, vec2i(vec2f(colourAt) * toColour), 0).rgb;
  if (coarsen > 1 && all(anchor == p)) {
    // A surfel standing in for a block takes the block's mean colour, centred
    // over the full [blockOrigin, blockOrigin + coarsen * stp) footprint.
    let span = coarsen * stp;
    let tap = max(span / 4, 1);
    var sum = vec3f(0.0);
    var count = 0.0;
    for (var dy = 0; dy < span; dy += tap) {
      for (var dx = 0; dx < span; dx += tap) {
        let q = blockOrigin + vec2i(dx, dy);
        if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) { continue; }
        let dq = depthAt(q);
        if (dq == NO_DEPTH) { continue; }
        if (abs(dot(unproject(vec2u(q), dq) - blockCenter, blockNormal)) > planeToleranceAt(pitch * f32(coarsen), eyeZ)) { continue; }
        sum += textureLoad(colorTex, vec2i(vec2f(q) * toColour), 0).rgb;
        count += 1.0;
      }
    }
    if (count > 0.0) { colour = sum / count; }
  }
  // Kept in the colour's alpha, so a cleaner sample can replace the colour.
  let quality = select(select(0.2, 0.6, level == 1u), 1.0, level == 2u)
    * select(1.0, 0.8, any(colourAt != p));

  if (best != NONE) {
    let m = atomicLoad(&mflags[best]);
    let old = unpack2x16float(rc[best]);
    // Finer by more than the planner's coarse threshold (1.6) must refine, or
    // a capture matched to the view would confirm surfels the planner wants
    // replaced and the planner would never converge.
    let finer = rNew < 0.65 * old.x;
    let finerAlongSlope = rNew * stretchOf(shape) < 0.65 * old.x * stretchOf(m);
    if (!finer && !finerAlongSlope) {
      // Same or coarser sample: claim confirmation atomically via CAS so
      // concurrent confirm and refine threads cannot race or drop COVERED.
      let cid = cap.captureId & 0xFFFFu;
      var cur = m;
      var claimed = false;
      loop {
        if ((cur & ALIVE) == 0u || (cur & 0xFFFFu) == cid) { break; }
        let next = (cur & 0xFFFF0000u) | cid;
        let res = atomicCompareExchangeWeak(&mflags[best], cur, next);
        if (res.exchanged) {
          claimed = true;
          break;
        }
        cur = res.old_value;
      }
      if (!claimed) { return; }
      if (normalOk) {
        // Average normals across views; a single view's estimate is noisy.
        if ((cur & NORMAL_OK) != 0u) {
          let nOld = decodeNormal(nrm[best]);
          let w = 0.5 * conf / (old.y + 0.5 * conf);
          let encNew = encodeNormal(normalize(mix(nOld, n, w)));
          nrm[best] = encNew;
          // Re-encode the ellipse major axis into the updated normal's tangent
          // basis so normal averaging (or crossing the ONB seam) cannot rotate it.
          let oldStretch = stretchOf(cur);
          if (oldStretch > 1.0) {
            let nStored = decodeNormal(encNew);
            let oldMajor = discAxes(nOld, cur).t1;
            let proj = oldMajor - nStored * dot(oldMajor, nStored);
            if (dot(proj, proj) > 1e-8) {
              let newBasis = tangentBasis(nStored);
              var newAngle = atan2(dot(proj, newBasis.t2), dot(proj, newBasis.t1));
              if (newAngle < 0.0) { newAngle += PI; }
              let newShape = encodeShape(newAngle, oldStretch);
              var fCur = atomicLoad(&mflags[best]);
              loop {
                let fNext = (fCur & ~SHAPE_MASK) | newShape;
                let res = atomicCompareExchangeWeak(&mflags[best], fCur, fNext);
                if (res.exchanged) { break; }
                fCur = res.old_value;
              }
            }
          }
        } else {
          nrm[best] = nEnc;
          atomicOr(&mflags[best], NORMAL_OK);
        }
      }
      rc[best] = pack2x16float(vec2f(old.x, min(old.y + 0.5 * conf, 1.0)));
      if (rNew < 1.6 * old.x) {
        let had = unpack4x8unorm(col[best]);
        if (quality > had.a + 0.15) {
          col[best] = pack4x8unorm(vec4f(colour, quality));
        } else if (quality > had.a - 0.15) {
          col[best] = pack4x8unorm(vec4f(mix(had.rgb, colour, 0.3), max(had.a, quality)));
        }
      }
      atomicAdd(&ctrl.confirmed, 1u);
      return;
    }
  }

  if (facing < 0.1) { return; }
  var insertRadius = rNew;
  var insertShape = shape;
  var insertP = P;
  var insertNEnc = nEnc;
  var insertNormalOk = normalOk;
  var insertConf = conf;
  if (coarsen > 1) {
    if (all(anchor == p)) {
      insertP = blockCenter;
      if (blockNormalOk) {
        insertNEnc = encodeNormal(blockNormal);
        insertNormalOk = true;
        let nStored = decodeNormal(insertNEnc);
        let bRay = rayDirAt(blockCenter);
        let bFacing = max(-dot(nStored, bRay), 0.0);
        insertConf = select(1.0, 0.3, rim) * clamp(bFacing * 1.5, 0.2, 1.0);
        let along = bRay - nStored * dot(bRay, nStored);
        if (dot(along, along) > 1e-8) {
          let basis = tangentBasis(nStored);
          var angle = atan2(dot(along, basis.t2), dot(along, basis.t1));
          if (angle < 0.0) { angle += PI; }
          insertShape = encodeShape(angle, min(1.0 / max(bFacing, 0.15), select(MAX_STRETCH, 5.0, rim)));
        }
      }
    } else {
      // Non-anchor sample in a coarsened block: skip when the anchor will
      // insert the block surfel, but allow unmatched samples to insert at
      // single-sample radius when an existing surfel at the anchor will only
      // confirm (preventing holes on fine islands and block seams).
      var anchorConfirmed = false;
      if (best == NONE) {
        for (var dy = -1; dy <= 1 && !anchorConfirmed; dy++) {
          for (var dx = -1; dx <= 1 && !anchorConfirmed; dx++) {
            let q = anchor + vec2i(dx, dy);
            if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) { continue; }
            let idx = textureLoad(indexTex, q, 0).r;
            if (idx == 0u) { continue; }
            let sa = idx - 1u;
            let ma = atomicLoad(&mflags[sa]);
            if ((ma & ALIVE) == 0u) { continue; }
            let ra = unpack2x16float(rc[sa]).x;
            if (!(rNew < 0.65 * ra) && !(rNew * stretchOf(shape) < 0.65 * ra * stretchOf(ma))) {
              anchorConfirmed = true;
            }
          }
        }
      }
      if (!anchorConfirmed) { return; }
      insertRadius = 0.71 * pitch;
    }
  }
  let slot = allocate();
  if (slot == NONE) { return; }
  if (best != NONE) {
    // A finer sample: keep the coarse surfel as backing, drawn behind. Only
    // once the finer one exists, since eviction removes covered surfels first.
    if ((atomicOr(&mflags[best], COVERED) & COVERED) == 0u) {
      atomicAdd(&ctrl.coveredMarked, 1u);
    }
  }
  pos[slot] = encodePos(insertP, cap.box);
  nrm[slot] = insertNEnc;
  col[slot] = pack4x8unorm(vec4f(colour, quality));
  rc[slot] = pack2x16float(vec2f(insertRadius, insertConf));
  atomicStore(
    &mflags[slot],
    ALIVE | select(0u, NORMAL_OK, insertNormalOk) | select(0u, COARSE, cap.coarse != 0u)
      | insertShape | (cap.captureId & 0xFFFFu),
  );
  atomicAdd(&ctrl.inserted, 1u);
}

@compute @workgroup_size(1)
fn settle() {
  let consumed = min(atomicLoad(&ctrl.popCursor), ctrl.freeAtStart);
  atomicStore(&ctrl.freeCount, ctrl.freeAtStart - consumed);
  atomicStore(&ctrl.popCursor, 0u);
  let hw = min(atomicLoad(&ctrl.highWater), ctrl.capacity);
  atomicStore(&ctrl.highWater, hw);
  indirect[0] = hw * 6u;
  indirect[1] = 1u;
  indirect[2] = 0u;
  indirect[3] = 0u;
  indirect[4] = (hw + 255u) / 256u;
  indirect[5] = 1u;
  indirect[6] = 1u;
  indirect[7] = 0u;
}

/**
 * One thread per surfel: removes surfels that the capture shows as empty
 * space, either background or in front of the observed surface.
 */
@compute @workgroup_size(256)
fn carve(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = atomicLoad(&mflags[s]);
  if ((m & ALIVE) == 0u) { return; }
  let w = decodePos(pos[s], cap.box);
  let f = toFrame(w);
  if (f.z < 0.0 || f.z > 1.0) { return; }
  if (f.x < 0.0 || f.y < 0.0 || f.x >= cap.frame.x || f.y >= cap.frame.y) { return; }
  let lo = cap.rectOrigin - 2.0;
  let hi = cap.rectOrigin + cap.rectSize + 2.0;
  let v = unpack2x16float(rc[s]);
  let eyeZ = dot(w - cap.origin, cap.dir);
  let pf = pixelWorldAt(eyeZ);
  // A capture much coarser than a surfel can miss sub-pixel features at
  // silhouettes and smooth over fine geometry normals; skip silhouette and
  // normal-disagreement carving when capture pixel size > 2x surfel radius.
  let coarseCapture = pf > 2.0 * v.x;
  if (f.x < lo.x || f.y < lo.y || f.x > hi.x || f.y > hi.y) {
    if (!coarseCapture) { kill(s); }
    return;
  }
  let base = vec2i(floor(frameToRaster(f.xy) - 0.5));
  var valid = 0u;
  var nearest = 1e30;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let d = depthAt(base + vec2i(dx, dy));
      if (d != NO_DEPTH) {
        valid++;
        nearest = min(nearest, f32(d) / 65535.0 * cap.range);
      }
    }
  }
  if (valid == 0u) {
    if (!coarseCapture) { kill(s); }
    return;
  }
  if (valid < 4u) { return; }
  let tol = max(2.0 * v.x * stretchOf(m), 3.0 * pf) + 4.0 * depthQuantum();
  if (f.z * cap.range < nearest - tol || (!coarseCapture && crossesSurface(s, m, w, f, v.x))) {
    let c = v.y - 0.4;
    if (c <= 0.0) {
      kill(s);
    } else {
      rc[s] = pack2x16float(vec2f(v.x, c));
    }
  }
}

// A surfel whose centre lies on a smooth observed surface but whose normal is
// more than 45 degrees off that surface's sticks out through it. Association
// never matches it (normals disagree) and it hides behind correct surfels in
// the index map, so nothing else would remove it. Surfels facing the other
// way are the far side of a thin part.
fn crossesSurface(s: u32, m: u32, w: vec3f, f: vec3f, radius: f32) -> bool {
  if ((m & NORMAL_OK) == 0u) { return false; }
  let q = vec2i(floor(frameToRaster(f.xy)));
  let d = depthAt(q);
  if (d == NO_DEPTH) { return false; }
  let P = unproject(vec2u(q), d);
  let viewRay = rayDirAt(P);
  let pf = pixelWorldAt(eyeZFromDepth(d));
  let k = normalKernelStep(pf);
  let npf = pf * f32(k);
  let limit = 4.0 * npf + 3.0 * depthQuantum();
  let steep = 12.0 * npf + 3.0 * depthQuantum();
  let l = neighbour(q + vec2i(-k, 0), P);
  let r = neighbour(q + vec2i(k, 0), P);
  let u = neighbour(q + vec2i(0, -k), P);
  let b = neighbour(q + vec2i(0, k), P);
  if (!smoothAxis(l, r, limit, steep) || !smoothAxis(u, b, limit, steep)) { return false; }
  let c = cross(tangent(l, r, P, limit, steep).t, tangent(u, b, P, limit, steep).t);
  if (dot(c, c) <= 0.0) { return false; }
  var observed = normalize(c);
  if (dot(observed, viewRay) > 0.0) { observed = -observed; }
  if (-dot(observed, viewRay) < 0.3) { return false; }
  if (abs(dot(w - P, observed)) > max(radius, 2.0 * pf) + 4.0 * depthQuantum()) { return false; }
  let agree = dot(decodeNormal(nrm[s]), observed);
  return agree < 0.7 && agree > -0.5;
}
`;

/** Housekeeping passes over every slot. */
export const maintenanceShader = /* wgsl */ `
${common}

struct Params {
  captureId: u32,
  // Free slots eviction makes room for, counting those already free.
  room: u32,
  // Whether the overviews' coarse layer is kept.
  keepCoarse: u32,
  protectView: u32,
  viewProj: mat4x4f,
  eye: vec3f,
  cull: f32,
  box: Box,
  // Angle one display pixel subtends in the user's view.
  pixelAngle: f32,
  // Tag the latest visibility pass gave the surfels the user can see.
  visibleTag: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> mflags: array<u32>;
@group(0) @binding(2) var<storage, read_write> freeList: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctrl: Ctrl;
@group(0) @binding(4) var<storage, read> pos: array<vec2u>;
@group(0) @binding(5) var<storage, read> nrm: array<u32>;
@group(0) @binding(6) var<storage, read> rc: array<u32>;
@group(0) @binding(7) var<storage, read> visible: array<u32>;
// Surfels per eviction rank, then the lowest rank this eviction removes.
@group(0) @binding(8) var<storage, read_write> ranks: array<atomic<u32>>;

const RANKS: u32 = 66u;

// Order of eviction, highest first; 0 is kept. The coarse layer stays, so a
// region whose detail goes falls back to it instead of vanishing: an empty
// region does not show as a hole, so the planner would not capture it again.
// What the user sees stays too, as the planner treats regions it has
// captured for this view as done, unless it is finer than the view shows and
// nothing else is left. Stale off-screen/hidden surfels go first by age;
// covered backing surfels rank below old off-screen entries (and on-screen
// covered backing below all off-screen entries) so fine layers keep backing.
fn evictRank(s: u32, m: u32) -> u32 {
  if (params.keepCoarse != 0u && (m & COARSE) != 0u) { return 0u; }
  if (params.protectView != 0u && visible[s] == params.visibleTag) {
    let dist = distance(params.eye, decodePos(pos[s], params.box));
    return select(0u, 1u, unpack2x16float(rc[s]).x * stretchOf(m) < 0.5 * 0.71 * params.pixelAngle * dist);
  }
  let age = (params.captureId - (m & 0xFFFFu)) & 0xFFFFu;
  if ((m & COVERED) != 0u) {
    if (params.protectView != 0u && onScreen(s, m)) { return 2u; }
    return 2u + min(age, 6u);
  }
  return 9u + min(age, RANKS - 10u);
}

// Inside the user's frustum and facing the eye as the display draws it.
// Captures confirm only what they cover, so on-screen surfels age too.
fn onScreen(s: u32, m: u32) -> bool {
  let w = decodePos(pos[s], params.box);
  let c = params.viewProj * vec4f(w, 1.0);
  if (c.w <= 0.0 || any(abs(c.xy) > vec2f(c.w))) { return false; }
  if ((m & NORMAL_OK) == 0u) { return true; }
  return dot(decodeNormal(nrm[s]), normalize(params.eye - w)) >= params.cull;
}

@compute @workgroup_size(256)
fn stats(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  atomicAdd(&ctrl.alive, 1u);
  if ((m & COVERED) != 0u) {
    atomicAdd(&ctrl.covered, 1u);
  } else if (params.protectView != 0u && onScreen(s, m)) {
    atomicAdd(&ctrl.inView, 1u);
    let dist = distance(params.eye, decodePos(pos[s], params.box));
    if (unpack2x16float(rc[s]).x * stretchOf(m) < 0.5 * 0.71 * params.pixelAngle * dist) {
      atomicAdd(&ctrl.finerThanView, 1u);
    }
  }
}

@compute @workgroup_size(256)
fn rankEvictable(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let r = evictRank(s, m);
  if (r != 0u) { atomicAdd(&ranks[r], 1u); }
}

// Picks the highest ranks that together free \`room\` slots, or every rank
// but 0 when they cannot.
@compute @workgroup_size(1)
fn chooseCut() {
  let free = ctrl.capacity - min(atomicLoad(&ctrl.highWater), ctrl.capacity)
    + min(atomicLoad(&ctrl.freeCount), ctrl.capacity);
  var cut = RANKS;
  if (params.room > free) {
    let need = params.room - free;
    var sum = 0u;
    cut = 1u;
    for (var r = RANKS - 1u; r >= 1u; r--) {
      sum += atomicLoad(&ranks[r]);
      if (sum >= need) {
        cut = r;
        break;
      }
    }
  }
  atomicStore(&ranks[RANKS], cut);
}

@compute @workgroup_size(256)
fn evict(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let r = evictRank(s, m);
  if (r != 0u && r >= atomicLoad(&ranks[RANKS])) {
    mflags[s] = 0u;
    let k = atomicAdd(&ctrl.freeCount, 1u);
    if (k < ctrl.capacity) { freeList[k] = s; }
  }
}
`;

/**
 * Frustum, back-face, and absorption culling into a compact surfel draw list
 * so display draws only visible surfels rather than all \`highWater * 6\` verts.
 */
export const compactShader = /* wgsl */ `
${common}

struct View {
  viewProj: mat4x4f,
  eye: vec3f,
  pixelAngle: f32,
  camRight: vec3f,
  targetPixelAngle: f32,
  camUp: vec3f,
  mode: u32,
  camDir: vec3f,
  lit: u32,
  box: Box,
  tune: vec4f,
  level: vec4u,
}

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> rc: array<u32>;
@group(0) @binding(4) var<storage, read> mflags: array<u32>;
@group(0) @binding(5) var<storage, read> absorbed: array<u32>;
@group(0) @binding(6) var<storage, read_write> ctrl: Ctrl;
@group(0) @binding(7) var<storage, read_write> drawList: array<u32>;
@group(0) @binding(8) var<storage, read_write> compactIndirect: array<atomic<u32>, 4>;

@compute @workgroup_size(1)
fn compactReset() {
  atomicStore(&compactIndirect[0], 0u);
  atomicStore(&compactIndirect[1], 1u);
  atomicStore(&compactIndirect[2], 0u);
  atomicStore(&compactIndirect[3], 0u);
}

@compute @workgroup_size(256)
fn compact(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  let hw = min(atomicLoad(&ctrl.highWater), ctrl.capacity);
  if (s >= hw) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  if (view.level.x != 0u && absorbed[s] == absorbedTag(view.level.x, m)) { return; }
  let w = decodePos(pos[s], view.box);
  let toEye = view.eye - w;
  let dist = length(toEye);
  let v = toEye / max(dist, 1e-6);
  let normalOk = (m & NORMAL_OK) != 0u;
  let oriented = normalOk && view.tune.y == 0.0;
  if (oriented && dot(decodeNormal(nrm[s]), v) < view.tune.z) { return; }
  let rcv = unpack2x16float(rc[s]);
  let minRadius = view.tune.w * view.targetPixelAngle * dist;
  let major = max(rcv.x * stretchOf(m) * view.tune.x, minRadius) * 1.42;
  let clip = view.viewProj * vec4f(w, 1.0);
  let vp = view.viewProj;
  let rx = length(vec3f(vp[0].x, vp[1].x, vp[2].x)) * major;
  let ry = length(vec3f(vp[0].y, vp[1].y, vp[2].y)) * major;
  let rz = length(vec3f(vp[0].z, vp[1].z, vp[2].z)) * major;
  let rw = length(vec3f(vp[0].w, vp[1].w, vp[2].w)) * major;
  if (clip.w + rw <= 0.0) { return; }
  if (abs(clip.x) > clip.w + rw + rx) { return; }
  if (abs(clip.y) > clip.w + rw + ry) { return; }
  if (clip.z - rz > clip.w + rw) { return; }
  let outIdx = atomicAdd(&compactIndirect[0], 6u) / 6u;
  if (outIdx < ctrl.capacity) {
    drawList[outIdx] = s;
  }
}
`;

/**
 * Draws the cloud from the user's perspective camera as oriented discs. The
 * \`fsScore\` entry point writes coverage, detail deficit and view depth for
 * the capture planner instead of colour.
 */
export const cloudShader = /* wgsl */ `
${common}
${CORNERS}

struct View {
  viewProj: mat4x4f,
  eye: vec3f,
  pixelAngle: f32,
  camRight: vec3f,
  targetPixelAngle: f32,
  camUp: vec3f,
  mode: u32,
  camDir: vec3f,
  lit: u32,
  box: Box,
  // Diagnostics: disc radius scale, billboard (1) or oriented discs (0),
  // back-face cull threshold, minimum radius in pixels.
  tune: vec4f,
  // x: the view level build whose surfels stand in for the absorbed ones;
  // 0 for none.
  level: vec4u,
}

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> col: array<u32>;
@group(0) @binding(4) var<storage, read> rc: array<u32>;
@group(0) @binding(5) var<storage, read> mflags: array<u32>;
@group(0) @binding(6) var<storage, read> absorbed: array<u32>;
@group(0) @binding(7) var<storage, read> drawList: array<u32>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) colour: vec4f,
  @location(2) normal: vec3f,
  @location(3) deficit: f32,
  @location(4) viewDepth: f32,
  @location(5) @interpolate(flat) flags: u32,
}

fn buildVertex(s: u32, vi: u32, depthOffset: bool) -> Out {
  var out: Out;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return out; }
  if (view.level.x != 0u && absorbed[s] == absorbedTag(view.level.x, m)) { return out; }
  let w = decodePos(pos[s], view.box);
  let toEye = view.eye - w;
  let dist = length(toEye);
  let v = toEye / max(dist, 1e-6);
  let normalOk = (m & NORMAL_OK) != 0u;
  let n = decodeNormal(nrm[s]);
  // Estimated normals are noisy, so only clearly back-facing discs are culled.
  let oriented = normalOk && view.tune.y == 0.0;
  if (oriented && dot(n, v) < view.tune.z) { return out; }
  let rcv = unpack2x16float(rc[s]);
  // Express minimum radius in display pixels (targetPixelAngle) so low-res
  // scoring renders do not bloat surfels and hide near-viewer holes.
  let minRadius = view.tune.w * view.targetPixelAngle * dist;
  let major = max(rcv.x * stretchOf(m) * view.tune.x, minRadius);

  var t1 = view.camRight;
  var t2 = view.camUp;
  var radii = vec2f(major);
  if (oriented) {
    let axes = discAxes(n, m);
    t1 = axes.t1;
    t2 = axes.t2;
    radii.y = max(rcv.x * view.tune.x, minRadius);
  }
  let corner = CORNERS[vi];
  let q = w + t1 * corner.x * radii.x + t2 * corner.y * radii.y;
  var clip = view.viewProj * vec4f(q, 1.0);
  // A covered surfel is backing for the finer ones that replaced it. Its
  // disc is a tangent plane, which on a convex surface seen at a shallow
  // angle lies in front of that surface by a fraction of the disc's length,
  // so it steps back in clip-space depth only (preserving screen-space size)
  // and clamps inside the WebGPU [0, 1) far plane.
  var push = select(0.0, 2.0 * rcv.x * stretchOf(m), (m & COVERED) != 0u);
  if (depthOffset) {
    push += min(1.2 * rcv.x * view.tune.x, 0.004 * max(dist, 1e-3));
  }
  if (push > 0.0 && clip.w > 0.0 && clip.z < clip.w) {
    let clipBack = view.viewProj * vec4f(q - v * push, 1.0);
    let origZ = clip.z / clip.w;
    let backZ = select(0.99999, clipBack.z / clipBack.w, clipBack.w > 0.0);
    clip.z = max(origZ, min(backZ, 0.99999)) * clip.w;
  }
  out.pos = clip;
  out.uv = corner;
  out.colour = unpack4x8unorm(col[s]);
  out.normal = select(v, n, normalOk);
  let rel = w - view.eye;
  let viewDepth = max(dot(rel, view.camDir), 1e-6);
  let rx = dot(rel, view.camRight) / viewDepth;
  let ry = dot(rel, view.camUp) / viewDepth;
  let a1 = t1 * (rcv.x * stretchOf(m));
  let a1z = dot(a1, view.camDir);
  let p1 = vec2f(dot(a1, view.camRight) - a1z * rx, dot(a1, view.camUp) - a1z * ry);
  let a2 = t2 * rcv.x;
  let a2z = dot(a2, view.camDir);
  let p2 = vec2f(dot(a2, view.camRight) - a2z * rx, dot(a2, view.camUp) - a2z * ry);
  out.deficit = max(length(p1), length(p2)) / (0.71 * view.targetPixelAngle * viewDepth);
  out.viewDepth = dot(rel, view.camDir);
  out.flags = m;
  return out;
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> Out {
  return buildVertex(vid / 6u, vid % 6u, false);
}

@vertex
fn vsIndexed(@builtin(vertex_index) vid: u32) -> Out {
  return buildVertex(drawList[vid / 6u], vid % 6u, false);
}

@vertex
fn vsDepth(@builtin(vertex_index) vid: u32) -> Out {
  return buildVertex(vid / 6u, vid % 6u, true);
}

@vertex
fn vsDepthIndexed(@builtin(vertex_index) vid: u32) -> Out {
  return buildVertex(drawList[vid / 6u], vid % 6u, true);
}

fn heat(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0);
  return vec3f(smoothstep(0.25, 0.6, x), 1.0 - smoothstep(0.6, 1.0, x), 0.15);
}

@fragment
fn fs(in: Out) -> @location(0) vec4f {
  if (dot(in.uv, in.uv) > 1.0) { discard; }
  var c = in.colour.rgb;
  if (view.lit == 0u) {
    let light = normalize(-view.camDir + view.camUp * 0.35);
    let diffuse = max(dot(normalize(in.normal), light), 0.0);
    c = c * (0.3 + 0.75 * diffuse);
  }
  switch view.mode {
    case 1u: { c = normalize(in.normal) * 0.5 + 0.5; }
    case 2u: { c = heat(log2(max(in.deficit, 1e-3)) / 3.0); }
    case 3u: {
      if ((in.flags & COVERED) != 0u) { c = mix(c, vec3f(1.0, 0.2, 0.8), 0.7); }
    }
    default: {}
  }
  return vec4f(c, 1.0);
}

// 0 for no reliable normal, else 1 + the octahedral normal as two 11-bit
// halves, which f32 holds exactly.
fn scoreNormal(n: vec3f, flags: u32) -> f32 {
  if ((flags & NORMAL_OK) == 0u) { return 0.0; }
  let q = vec2u(round((unpack2x16snorm(encodeNormal(n)) * 0.5 + 0.5) * 2047.0));
  return f32(1u + q.x * 2048u + q.y);
}

@fragment
fn fsScore(in: Out) -> @location(0) vec4f {
  if (dot(in.uv, in.uv) > 1.0) { discard; }
  return vec4f(1.0, in.deficit, in.viewDepth, scoreNormal(normalize(in.normal), in.flags));
}

@fragment
fn fsDepth(in: Out) {
  if (dot(in.uv, in.uv) > 1.0) { discard; }
}

struct AccumOut {
  @location(0) colour: vec4f,
  @location(1) normal: vec4f,
}

@fragment
fn fsAccum(in: Out) -> AccumOut {
  let r2 = dot(in.uv, in.uv);
  if (r2 > 1.0) { discard; }
  let w = exp(-3.0 * r2);
  var out: AccumOut;
  out.colour = vec4f(in.colour.rgb * w, w);
  out.normal = vec4f(normalize(in.normal) * w, w);
  return out;
}
`;

/**
 * Full-screen resolve pass for weighted surface splatting: normalizes blended
 * colour and normal sums per pixel and applies studio hemisphere + key/fill
 * client shading when server lighting is off.
 */
export const splatResolveShader = /* wgsl */ `
${common}

struct View {
  viewProj: mat4x4f,
  eye: vec3f,
  pixelAngle: f32,
  camRight: vec3f,
  targetPixelAngle: f32,
  camUp: vec3f,
  mode: u32,
  camDir: vec3f,
  lit: u32,
  box: Box,
  tune: vec4f,
  level: vec4u,
}

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> bg: vec4f;
@group(0) @binding(2) var splatColor: texture_2d<f32>;
@group(0) @binding(3) var splatNormal: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let x = f32((vid & 1u) << 2u) - 1.0;
  let y = f32((vid & 2u) << 1u) - 1.0;
  return vec4f(x, y, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(pos.xy);
  let cAcc = textureLoad(splatColor, p, 0);
  if (cAcc.a < 1e-4) {
    return vec4f(bg.rgb, 1.0);
  }
  let base = cAcc.rgb / cAcc.a;
  let nAcc = textureLoad(splatNormal, p, 0).rgb;
  let nLen = length(nAcc);
  let n = select(-view.camDir, nAcc / nLen, nLen > 1e-5);
  if (view.mode == 1u) {
    return vec4f(n * 0.5 + 0.5, 1.0);
  }
  if (view.lit != 0u) {
    return vec4f(base, 1.0);
  }
  let key = normalize(-view.camDir + view.camUp * 0.45 + view.camRight * 0.25);
  let fill = normalize(-view.camDir - view.camRight * 0.5 - view.camUp * 0.2);
  let ambient = mix(0.24, 0.36, 0.5 + 0.5 * dot(n, view.camUp));
  let diffuse = ambient + 0.62 * max(dot(n, key), 0.0) + 0.16 * max(dot(n, fill), 0.0);
  let halfVec = normalize(key - view.camDir);
  let spec = pow(max(dot(n, halfVec), 0.0), 32.0) * 0.08;
  return vec4f(base * diffuse + vec3f(spec), 1.0);
}
`;

/**
 * Builds the level of detail the user's view is drawn from, as a texture is
 * drawn from the mip level that fits the screen: per display pixel, the
 * surfels under half the pixel's size on the nearest surface there are
 * averaged into one surfel the size of the pixel, which the display draws
 * instead of them. Rebuilt as the view and the cloud change.
 *
 * \`acc\` holds, per pixel, the summed weight, colour, normal and depth behind
 * the nearest centre, then per pixel the nearest centre's depth, then the
 * count of surfels made and of surfels absorbed.
 */
export const viewLevelShader = /* wgsl */ `
${common}

// Size, as radius over the radius that fits a display pixel, under which a
// surfel is finer than the view can show.
const LOD_FINE: f32 = 0.5;

struct Level {
  eye: vec3f,
  pixelAngle: f32,
  camRight: vec3f,
  width: u32,
  camUp: vec3f,
  height: u32,
  camDir: vec3f,
  cull: f32,
  box: Box,
  build: u32,
  capacity: u32,
  maxOut: u32,
  visibleTag: u32,
}

@group(0) @binding(0) var<uniform> lv: Level;
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> col: array<u32>;
@group(0) @binding(4) var<storage, read> rc: array<u32>;
@group(0) @binding(5) var<storage, read> mflags: array<u32>;
@group(0) @binding(6) var<storage, read_write> absorbed: array<u32>;
@group(0) @binding(7) var<storage, read_write> acc: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> outPos: array<vec2u>;
@group(0) @binding(9) var<storage, read_write> outNrm: array<u32>;
@group(0) @binding(10) var<storage, read_write> outCol: array<u32>;
@group(0) @binding(11) var<storage, read_write> outRc: array<u32>;
@group(0) @binding(12) var<storage, read_write> outFlags: array<u32>;
@group(0) @binding(13) var<storage, read_write> outIndirect: array<u32, 4>;
@group(0) @binding(14) var<storage, read_write> visible: array<u32>;

fn pixels() -> u32 {
  return lv.width * lv.height;
}

fn nearestWord(i: u32) -> u32 {
  return pixels() * 8u + i;
}

fn countWord() -> u32 {
  return pixels() * 9u;
}

// Pixel x, y and view depth of a world point.
fn project(w: vec3f) -> vec3f {
  let rel = w - lv.eye;
  let d = dot(rel, lv.camDir);
  let k = 1.0 / (max(d, 1e-6) * lv.pixelAngle);
  return vec3f(
    f32(lv.width) * 0.5 + dot(rel, lv.camRight) * k,
    f32(lv.height) * 0.5 - dot(rel, lv.camUp) * k,
    d,
  );
}

fn pixelIndex(q: vec3f) -> u32 {
  if (q.z <= 0.0 || q.x < 0.0 || q.y < 0.0 || q.x >= f32(lv.width) || q.y >= f32(lv.height)) {
    return NONE;
  }
  return u32(q.y) * lv.width + u32(q.x);
}

// Whether the display draws surfel s in front: alive, not backing, and not
// culled as facing away.
fn drawn(s: u32, m: u32, w: vec3f) -> bool {
  if ((m & ALIVE) == 0u || (m & COVERED) != 0u) { return false; }
  if ((m & NORMAL_OK) == 0u) { return true; }
  return dot(decodeNormal(nrm[s]), normalize(lv.eye - w)) >= lv.cull;
}

fn nearestDepth(i: u32) -> f32 {
  return bitcast<f32>(0xFFFFFFFFu - atomicLoad(&acc[nearestWord(i)]));
}

@compute @workgroup_size(256)
fn nearest(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= lv.capacity) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let w = decodePos(pos[s], lv.box);
  if (!drawn(s, m, w)) { return; }
  let q = project(w);
  let i = pixelIndex(q);
  if (i == NONE) { return; }
  // Splat the surfel's screen-space disc footprint (capped to 5 px) so
  // foreground surfaces seal against occluded back-side surfels poking through
  // 1-pixel centre gaps during visibility/eviction and LOD gathering.
  let depthKey = 0xFFFFFFFFu - bitcast<u32>(q.z);
  let rWorld = unpack2x16float(rc[s]).x * stretchOf(m) * 1.25;
  let rPx = i32(clamp(round(rWorld / max(q.z * lv.pixelAngle, 1e-6)), 0.0, 5.0));
  if (rPx == 0) {
    atomicMax(&acc[nearestWord(i)], depthKey);
    return;
  }
  let cx = i32(q.x);
  let cy = i32(q.y);
  let r2 = rPx * rPx + rPx;
  for (var dy = -rPx; dy <= rPx; dy++) {
    let py = cy + dy;
    if (py < 0 || py >= i32(lv.height)) { continue; }
    let row = u32(py) * lv.width;
    for (var dx = -rPx; dx <= rPx; dx++) {
      if (dx * dx + dy * dy > r2) { continue; }
      let px = cx + dx;
      if (px < 0 || px >= i32(lv.width)) { continue; }
      atomicMax(&acc[nearestWord(row + u32(px))], depthKey);
    }
  }
}

// Within this of the nearest centre in its pixel, a surfel lies on the
// surface the user sees there: on a slope the centres across one pixel span
// its width over the slope in depth.
fn surfaceTolerance(near: f32, facing: f32, rcv: vec2f, m: u32) -> f32 {
  let px = lv.pixelAngle * near;
  return px * (1.0 + sqrt(1.0 - facing * facing) / facing) + 2.0 * rcv.x * stretchOf(m);
}

// Tighter depth slab for eviction visibility protection so overlapping layers
// behind grazing surfaces are not double-protected as visible.
fn visibilityTolerance(near: f32, facing: f32, rcv: vec2f, m: u32) -> f32 {
  let px = lv.pixelAngle * near;
  let f = clamp(facing, 0.3, 1.0);
  return px * (1.0 + 0.75 * sqrt(1.0 - f * f) / f) + rcv.x * min(stretchOf(m), 2.5);
}

@compute @workgroup_size(256)
fn visibility(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= lv.capacity) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let w = decodePos(pos[s], lv.box);
  if (!drawn(s, m, w)) { return; }
  let q = project(w);
  let i = pixelIndex(q);
  if (i == NONE) { return; }
  let v = normalize(lv.eye - w);
  let n = select(v, decodeNormal(nrm[s]), (m & NORMAL_OK) != 0u);
  let near = nearestDepth(i);
  if (q.z - near <= visibilityTolerance(near, dot(n, v), unpack2x16float(rc[s]), m)) {
    visible[s] = lv.visibleTag;
  }
}

@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= lv.capacity) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let w = decodePos(pos[s], lv.box);
  if (!drawn(s, m, w)) { return; }
  let rcv = unpack2x16float(rc[s]);
  let dist = distance(lv.eye, w);
  let stretch = stretchOf(m);
  let size = rcv.x * stretch / (0.71 * lv.pixelAngle * dist);
  if (size >= LOD_FINE) { return; }
  let q = project(w);
  let i = pixelIndex(q);
  if (i == NONE) { return; }
  let v = (lv.eye - w) / dist;
  let n = select(v, decodeNormal(nrm[s]), (m & NORMAL_OK) != 0u);
  // Only the surface nearest the eye in this pixel.
  let near = nearestDepth(i);
  if (q.z - near > surfaceTolerance(near, clamp(dot(n, v), 0.15, 1.0), rcv, m)) { return; }
  // Weighted by ellipse area, as a box filter over the pixel.
  let weight = u32(clamp(round(size * size / stretch * 1024.0), 1.0, 256.0));
  let c = vec3u(round(unpack4x8unorm(col[s]).rgb * 255.0)) * weight;
  let ni = vec3i(round(n * 127.0)) * i32(weight);
  let b = i * 8u;
  atomicAdd(&acc[b], weight);
  atomicAdd(&acc[b + 1u], c.r);
  atomicAdd(&acc[b + 2u], c.g);
  atomicAdd(&acc[b + 3u], c.b);
  atomicAdd(&acc[b + 4u], bitcast<u32>(ni.x));
  atomicAdd(&acc[b + 5u], bitcast<u32>(ni.y));
  atomicAdd(&acc[b + 6u], bitcast<u32>(ni.z));
  atomicAdd(&acc[b + 7u], u32(round((q.z - near) / (lv.pixelAngle * near) * 16.0)) * weight);
  absorbed[s] = absorbedTag(lv.build, m);
  atomicAdd(&acc[countWord() + 1u], 1u);
}

@compute @workgroup_size(8, 8)
fn emit(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= lv.width || gid.y >= lv.height) { return; }
  let i = gid.y * lv.width + gid.x;
  let b = i * 8u;
  let total = atomicLoad(&acc[b]);
  if (total == 0u) { return; }
  let fw = f32(total);
  let near = nearestDepth(i);
  let px = lv.pixelAngle * near;
  let d = near + f32(atomicLoad(&acc[b + 7u])) / fw / 16.0 * px;
  let ox = (f32(gid.x) + 0.5 - f32(lv.width) * 0.5) * lv.pixelAngle;
  let oy = (f32(lv.height) * 0.5 - f32(gid.y) - 0.5) * lv.pixelAngle;
  let P = lv.eye + d * (lv.camDir + lv.camRight * ox + lv.camUp * oy);
  let v = normalize(lv.eye - P);
  var n = vec3f(
    f32(bitcast<i32>(atomicLoad(&acc[b + 4u]))),
    f32(bitcast<i32>(atomicLoad(&acc[b + 5u]))),
    f32(bitcast<i32>(atomicLoad(&acc[b + 6u]))),
  );
  n = select(v, normalize(n), dot(n, n) > 1e-6 && dot(n, v) > 0.0);
  // The disc covers the pixel's footprint: half its diagonal across, and
  // stretched along the slope.
  let encN = encodeNormal(n);
  let nStored = decodeNormal(encN);
  let facing = clamp(dot(nStored, v), 1.0 / MAX_STRETCH, 1.0);
  var angle = 0.0;
  let along = v - nStored * dot(nStored, v);
  if (dot(along, along) > 1e-8) {
    let basis = tangentBasis(nStored);
    angle = atan2(dot(along, basis.t2), dot(along, basis.t1));
    if (angle < 0.0) { angle += PI; }
  }
  let colour = vec3f(
    f32(atomicLoad(&acc[b + 1u])),
    f32(atomicLoad(&acc[b + 2u])),
    f32(atomicLoad(&acc[b + 3u])),
  ) / (fw * 255.0);
  let k = atomicAdd(&acc[countWord()], 1u);
  if (k >= lv.maxOut) { return; }
  outPos[k] = encodePos(P, lv.box);
  outNrm[k] = encN;
  outCol[k] = pack4x8unorm(vec4f(colour, 1.0));
  outRc[k] = pack2x16float(vec2f(0.71 * lv.pixelAngle * distance(lv.eye, P), 1.0));
  outFlags[k] = ALIVE | NORMAL_OK | encodeShape(angle, 1.0 / facing);
}

@compute @workgroup_size(1)
fn finish() {
  outIndirect[0] = min(atomicLoad(&acc[countWord()]), lv.maxOut) * 6u;
  outIndirect[1] = 1u;
  outIndirect[2] = 0u;
  outIndirect[3] = 0u;
}
`;
