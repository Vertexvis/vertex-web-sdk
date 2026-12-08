/**
 * WGSL for the surfel cloud. The cloud is a structure of arrays; slot `s` of
 * every array describes one surfel. See `surfels.ts` for the layout.
 */

const common = /* wgsl */ `
const ALIVE: u32 = 0x10000u;
const COVERED: u32 = 0x20000u;
const NORMAL_OK: u32 = 0x40000u;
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
}

@group(0) @binding(0) var<uniform> cap: Cap;

fn pixelToFrame(p: vec2f) -> vec2f {
  return cap.rectOrigin + (p + cap.texelOffset) * (cap.rectSize / cap.imageSize);
}

fn unproject(p: vec2u, d: u32) -> vec3f {
  let f = pixelToFrame(vec2f(p));
  let ndc = vec2f(2.0 * f.x / cap.frame.x - 1.0, 1.0 - 2.0 * f.y / cap.frame.y);
  return cap.origin + cap.right * (ndc.x * cap.halfW) + cap.up * (ndc.y * cap.halfH)
    + cap.dir * (f32(d) / 65535.0 * cap.range);
}

/** Frame pixel coordinates and depth fraction of a world point. */
fn toFrame(w: vec3f) -> vec3f {
  let rel = w - cap.origin;
  let ndc = vec2f(dot(rel, cap.right) / cap.halfW, dot(rel, cap.up) / cap.halfH);
  return vec3f(
    (ndc.x + 1.0) * 0.5 * cap.frame.x,
    (1.0 - ndc.y) * 0.5 * cap.frame.y,
    dot(rel, cap.dir) / cap.range,
  );
}

/** Image raster coordinates (pixel i spans [i, i + 1)) of frame coordinates. */
fn frameToRaster(f: vec2f) -> vec2f {
  return (f - cap.rectOrigin) * (cap.imageSize / cap.rectSize) - cap.texelOffset + 0.5;
}

/** World size of one image pixel. */
fn pixelWorld() -> f32 {
  return cap.footprint * cap.rectSize.y / cap.imageSize.y;
}

fn depthQuantum() -> f32 {
  return cap.range / 65535.0;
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
 * capture sample can find the surfel it lands on.
 */
export const indexMapShader = /* wgsl */ `
${common}
${captureCommon}
${CORNERS}
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> rc: array<u32>;
@group(0) @binding(4) var<storage, read> mflags: array<u32>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) index: u32,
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
  if ((m & NORMAL_OK) != 0u && dot(decodeNormal(nrm[s]), cap.dir) > 0.2) { return out; }
  let w = decodePos(pos[s], cap.box);
  let radius = unpack2x16float(rc[s]).x;
  let f = toFrame(w);
  var z = f.z;
  if ((m & COVERED) != 0u) { z += radius / cap.range; }
  let rpx = max(radius / pixelWorld(), 0.75);
  let q = frameToRaster(f.xy) + CORNERS[vi] * rpx;
  out.pos = vec4f(q.x / cap.imageSize.x * 2.0 - 1.0, 1.0 - q.y / cap.imageSize.y * 2.0, z, 1.0);
  out.index = s + 1u;
  return out;
}

@fragment
fn fs(in: Out) -> @location(0) u32 {
  return in.index;
}
`;

const fusionBindings = /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> nrm: array<u32>;
@group(0) @binding(3) var<storage, read_write> col: array<u32>;
@group(0) @binding(4) var<storage, read_write> rc: array<u32>;
@group(0) @binding(5) var<storage, read_write> mflags: array<u32>;
@group(0) @binding(6) var<storage, read_write> freeList: array<u32>;
@group(0) @binding(7) var<storage, read_write> ctrl: Ctrl;
@group(0) @binding(8) var depthTex: texture_2d<u32>;
@group(0) @binding(9) var colorTex: texture_2d<f32>;
@group(0) @binding(10) var indexTex: texture_2d<u32>;
@group(0) @binding(11) var<storage, read_write> indirect: array<u32, 4>;

fn imageSizeI() -> vec2i {
  return vec2i(cap.imageSize);
}

fn depthAt(p: vec2i) -> u32 {
  let size = imageSizeI();
  if (p.x < 0 || p.y < 0 || p.x >= size.x || p.y >= size.y) { return NO_DEPTH; }
  return textureLoad(depthTex, p, 0).r;
}

fn kill(s: u32) {
  mflags[s] = 0u;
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
  ok: bool,
  edge: bool,
}

fn neighbour(p: vec2i, P: vec3f, limit: f32) -> Neighbour {
  var n: Neighbour;
  n.ok = false;
  n.edge = false;
  let d = depthAt(p);
  if (d == NO_DEPTH) { return n; }
  let w = unproject(vec2u(p), d);
  if (abs(dot(w - P, cap.dir)) > limit) {
    n.edge = true;
    return n;
  }
  n.w = w;
  n.ok = true;
  return n;
}

fn tangent(a: Neighbour, b: Neighbour, P: vec3f) -> vec4f {
  if (a.ok && b.ok) { return vec4f(b.w - a.w, 1.0); }
  if (b.ok) { return vec4f(b.w - P, 1.0); }
  if (a.ok) { return vec4f(P - a.w, 1.0); }
  return vec4f(0.0);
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

  let f = pixelWorld();
  let stp = i32(max(cap.stride, 1u));
  let limit = 4.0 * f * f32(stp) + 3.0 * depthQuantum();
  let l = neighbour(p + vec2i(-stp, 0), P, limit);
  let r = neighbour(p + vec2i(stp, 0), P, limit);
  let u = neighbour(p + vec2i(0, -stp), P, limit);
  let b = neighbour(p + vec2i(0, stp), P, limit);
  let tx = tangent(l, r, P);
  let ty = tangent(u, b, P);
  var n = -cap.dir;
  var normalOk = false;
  if (tx.w > 0.0 && ty.w > 0.0) {
    let c = cross(tx.xyz, ty.xyz);
    if (dot(c, c) > 0.0) {
      n = normalize(c);
      if (dot(n, cap.dir) > 0.0) { n = -n; }
      normalOk = true;
    }
  }
  let facing = max(-dot(n, cap.dir), 0.0);
  let edge = l.edge || r.edge || u.edge || b.edge;
  let conf = select(1.0, 0.35, edge) * select(0.5, 1.0, normalOk) * clamp(facing * 1.5, 0.2, 1.0);
  let rNew = 0.71 * f * f32(stp) / max(facing, 0.4);

  var best = NONE;
  var bestDz = 1e30;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let q = p + vec2i(dx, dy);
      if (q.x < 0 || q.y < 0 || q.x >= size.x || q.y >= size.y) { continue; }
      let idx = textureLoad(indexTex, q, 0).r;
      if (idx == 0u) { continue; }
      let s = idx - 1u;
      let m = mflags[s];
      if ((m & ALIVE) == 0u) { continue; }
      let ws = decodePos(pos[s], cap.box);
      let rs = unpack2x16float(rc[s]).x;
      let dz = abs(dot(P - ws, cap.dir));
      if (dz > max(2.0 * rs, 3.0 * f) + 4.0 * depthQuantum()) { continue; }
      if (normalOk && (m & NORMAL_OK) != 0u && dot(n, decodeNormal(nrm[s])) < 0.5) { continue; }
      if (dz < bestDz) {
        bestDz = dz;
        best = s;
      }
    }
  }

  let colourPx = vec2i(vec2f(p) * vec2f(textureDimensions(colorTex)) / cap.imageSize);
  let colour = textureLoad(colorTex, colourPx, 0);

  if (best != NONE) {
    let m = mflags[best];
    let old = unpack2x16float(rc[best]);
    if (rNew >= 0.6 * old.x) {
      // Same or coarser sample: the surfel is still there.
      mflags[best] = (m & 0xFFFF0000u) | (cap.captureId & 0xFFFFu);
      rc[best] = pack2x16float(vec2f(old.x, min(old.y + 0.5 * conf, 1.0)));
      if (rNew < 1.6 * old.x && (cap.lit != 0u || old.y < conf)) {
        let blend = select(0.3, 1.0, old.y < conf * 0.5);
        col[best] = pack4x8unorm(mix(unpack4x8unorm(col[best]), colour, blend));
      }
      atomicAdd(&ctrl.confirmed, 1u);
      return;
    }
    // A finer sample: keep the coarse surfel as backing, drawn behind.
    mflags[best] = m | COVERED;
    atomicAdd(&ctrl.coveredMarked, 1u);
  }

  if (facing < 0.15) { return; }
  let slot = allocate();
  if (slot == NONE) { return; }
  pos[slot] = encodePos(P, cap.box);
  nrm[slot] = encodeNormal(n);
  col[slot] = pack4x8unorm(colour);
  rc[slot] = pack2x16float(vec2f(rNew, conf));
  mflags[slot] = ALIVE | select(0u, NORMAL_OK, normalOk) | (cap.captureId & 0xFFFFu);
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
}

/**
 * One thread per surfel: removes surfels that the capture shows as empty
 * space, either background or in front of the observed surface.
 */
@compute @workgroup_size(256)
fn carve(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let w = decodePos(pos[s], cap.box);
  let f = toFrame(w);
  if (f.z < 0.0 || f.z > 1.0) { return; }
  if (f.x < 0.0 || f.y < 0.0 || f.x >= cap.frame.x || f.y >= cap.frame.y) { return; }
  let lo = cap.rectOrigin - 2.0;
  let hi = cap.rectOrigin + cap.rectSize + 2.0;
  if (f.x < lo.x || f.y < lo.y || f.x > hi.x || f.y > hi.y) {
    kill(s);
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
    kill(s);
    return;
  }
  if (valid < 4u) { return; }
  let v = unpack2x16float(rc[s]);
  let tol = max(2.0 * v.x, 3.0 * pixelWorld()) + 4.0 * depthQuantum();
  if (f.z * cap.range < nearest - tol) {
    let c = v.y - 0.4;
    if (c <= 0.0) {
      kill(s);
    } else {
      rc[s] = pack2x16float(vec2f(v.x, c));
    }
  }
}
`;

/** Housekeeping passes over every slot. */
export const maintenanceShader = /* wgsl */ `
${common}

struct Params {
  captureId: u32,
  maxAge: u32,
  evictCovered: u32,
  _p: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> mflags: array<u32>;
@group(0) @binding(2) var<storage, read_write> freeList: array<u32>;
@group(0) @binding(3) var<storage, read_write> ctrl: Ctrl;

@compute @workgroup_size(256)
fn stats(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  atomicAdd(&ctrl.alive, 1u);
  if ((m & COVERED) != 0u) { atomicAdd(&ctrl.covered, 1u); }
}

@compute @workgroup_size(256)
fn evict(@builtin(global_invocation_id) gid: vec3u) {
  let s = gid.x;
  if (s >= min(atomicLoad(&ctrl.highWater), ctrl.capacity)) { return; }
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return; }
  let age = (params.captureId - (m & 0xFFFFu)) & 0xFFFFu;
  let covered = (m & COVERED) != 0u;
  if ((params.evictCovered != 0u && covered) || age > params.maxAge) {
    mflags[s] = 0u;
    let k = atomicAdd(&ctrl.freeCount, 1u);
    if (k < ctrl.capacity) { freeList[k] = s; }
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
}

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> pos: array<vec2u>;
@group(0) @binding(2) var<storage, read> nrm: array<u32>;
@group(0) @binding(3) var<storage, read> col: array<u32>;
@group(0) @binding(4) var<storage, read> rc: array<u32>;
@group(0) @binding(5) var<storage, read> mflags: array<u32>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) colour: vec4f,
  @location(2) normal: vec3f,
  @location(3) deficit: f32,
  @location(4) viewDepth: f32,
  @location(5) @interpolate(flat) flags: u32,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> Out {
  let s = vid / 6u;
  let vi = vid % 6u;
  var out: Out;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  let m = mflags[s];
  if ((m & ALIVE) == 0u) { return out; }
  let w = decodePos(pos[s], view.box);
  let toEye = view.eye - w;
  let dist = length(toEye);
  let v = toEye / max(dist, 1e-6);
  let normalOk = (m & NORMAL_OK) != 0u;
  let n = decodeNormal(nrm[s]);
  // Estimated normals are noisy, so only clearly back-facing discs are culled.
  if (normalOk && dot(n, v) < -0.35) { return out; }
  let rcv = unpack2x16float(rc[s]);
  let radius = max(rcv.x, view.pixelAngle * dist);

  var t1 = view.camRight;
  var t2 = view.camUp;
  if (normalOk) {
    let a = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(n.x) > 0.9);
    t1 = normalize(cross(n, a));
    t2 = cross(n, t1);
  }
  let corner = CORNERS[vi];
  var q = w + (t1 * corner.x + t2 * corner.y) * radius;
  if ((m & COVERED) != 0u) { q -= v * rcv.x; }
  out.pos = view.viewProj * vec4f(q, 1.0);
  out.uv = corner;
  out.colour = unpack4x8unorm(col[s]);
  out.normal = select(v, n, normalOk);
  out.deficit = rcv.x / (0.71 * view.targetPixelAngle * dist);
  out.viewDepth = dot(w - view.eye, view.camDir);
  out.flags = m;
  return out;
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

@fragment
fn fsScore(in: Out) -> @location(0) vec4f {
  if (dot(in.uv, in.uv) > 1.0) { discard; }
  return vec4f(1.0, in.deficit, in.viewDepth, 0.0);
}
`;
