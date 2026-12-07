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
