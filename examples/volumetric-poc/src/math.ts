export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** A 4x4 matrix as a flat, column-major array (the layout WGSL expects). */
export type Mat4 = ArrayLike<number>;

export const v3 = {
  add: (a: Vec3, b: Vec3): Vec3 => ({
    x: a.x + b.x,
    y: a.y + b.y,
    z: a.z + b.z,
  }),
  sub: (a: Vec3, b: Vec3): Vec3 => ({
    x: a.x - b.x,
    y: a.y - b.y,
    z: a.z - b.z,
  }),
  scale: (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s }),
  dot: (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z,
  cross: (a: Vec3, b: Vec3): Vec3 => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }),
  len: (a: Vec3): number => Math.hypot(a.x, a.y, a.z),
  normalize: (a: Vec3): Vec3 => {
    const l = Math.hypot(a.x, a.y, a.z);
    return l > 0
      ? { x: a.x / l, y: a.y / l, z: a.z / l }
      : { x: 0, y: 0, z: 0 };
  },
  dist: (a: Vec3, b: Vec3): number =>
    Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z),
  /** Rotates `v` around the unit `axis` by `angle` radians (Rodrigues). */
  rotate: (v: Vec3, axis: Vec3, angle: number): Vec3 => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const k = v3.dot(axis, v) * (1 - c);
    const cr = v3.cross(axis, v);
    return {
      x: v.x * c + cr.x * s + axis.x * k,
      y: v.y * c + cr.y * s + axis.y * k,
      z: v.z * c + cr.z * s + axis.z * k,
    };
  },
};

/** `a * b` for column-major matrices: applies `b` first, then `a`. */
export function mat4Multiply(a: Mat4, b: Mat4): number[] {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += a[k * 4 + row] * b[col * 4 + k];
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function mat4Diagonal(
  x: number,
  y: number,
  z: number,
  w: number,
): number[] {
  return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, w];
}

/** Transforms a homogeneous point by a column-major matrix. */
export function mat4TransformPoint(
  m: Mat4,
  x: number,
  y: number,
  z: number,
  w = 1,
): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1),
  );
  return sorted[idx];
}

export interface Box3 {
  min: Vec3;
  max: Vec3;
}

export interface Sphere {
  center: Vec3;
  radius: number;
}

/** The bounding sphere the SDK builds around a bounding box. */
export function sphereOf(box: Box3): Sphere {
  const center = v3.scale(v3.add(box.min, box.max), 0.5);
  return { center, radius: Math.max(v3.dist(box.max, center), 1e-6) };
}

export function boundsKey(box: Box3): string {
  const r = (n: number): number => Math.round(n * 1e4) / 1e4;
  return [box.min, box.max]
    .map((p) => `${r(p.x)},${r(p.y)},${r(p.z)}`)
    .join(';');
}

/** World-to-view matrix looking down -z, column-major. */
export function mat4LookAt(eye: Vec3, target: Vec3, up: Vec3): number[] {
  const z = v3.normalize(v3.sub(eye, target));
  const x = v3.normalize(v3.cross(up, z));
  const y = v3.cross(z, x);
  // prettier-ignore
  return [
    x.x, y.x, z.x, 0,
    x.y, y.y, z.y, 0,
    x.z, y.z, z.z, 0,
    -v3.dot(x, eye), -v3.dot(y, eye), -v3.dot(z, eye), 1,
  ];
}

/** Perspective projection with WebGPU's [0, 1] clip depth, column-major. */
export function mat4Perspective(
  fovYRadians: number,
  aspect: number,
  near: number,
  far: number,
): number[] {
  const f = 1 / Math.tan(fovYRadians / 2);
  const nf = 1 / (near - far);
  // prettier-ignore
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, far * nf, -1,
    0, 0, far * near * nf, 0,
  ];
}

/** Any unit vector perpendicular to `v`. */
export function perpendicular(v: Vec3): Vec3 {
  const a = Math.abs(v.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  return v3.normalize(v3.cross(v3.cross(v, a), v));
}
