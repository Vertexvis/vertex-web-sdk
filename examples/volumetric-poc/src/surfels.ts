import type { Capture } from './captures';
import {
  type Box3,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  v3,
  type Vec3,
} from './math';
import {
  cloudShader,
  compactShader,
  fusionShader,
  indexMapShader,
  maintenanceShader,
  splatResolveShader,
  viewLevelShader,
} from './shaders';

/** Bytes per surfel across the arrays below. */
export const SURFEL_BYTES = 24;
/** Bytes per slot across all capacity-scaled GPU storage buffers. */
export const TOTAL_SLOT_BYTES = 40;

export interface AdapterCapacityInfo {
  software: boolean;
  maxBufferSize: number;
  maxStorageBufferBindingSize: number;
}

const SOFTWARE_AUTO_CAPACITY = 400_000;
const BASELINE_AUTO_CAPACITY = 2_000_000;
const HIGH_AUTO_CAPACITY = 4_000_000;
/** Minimum adapter limits required to raise Auto capacity above 2M surfels. */
const HIGH_CAPACITY_MIN_BUFFER_BYTES = 1024 * 1024 * 1024;
const HIGH_CAPACITY_MIN_BINDING_BYTES = 256 * 1024 * 1024;

/**
 * Picks the surfel cloud capacity from WebGPU adapter limits and any explicit
 * override. Raises Auto capacity to 4M on capable non-software GPUs while
 * preserving 2M on weaker adapters and 400k on software/fallback renderers.
 */
export function resolveAutoCapacity(
  info: AdapterCapacityInfo,
  requested?: number,
): number {
  if (requested != null && Number.isFinite(requested) && requested > 0) {
    return Math.floor(requested);
  }
  if (info.software) return SOFTWARE_AUTO_CAPACITY;
  if (
    info.maxBufferSize >= HIGH_CAPACITY_MIN_BUFFER_BYTES &&
    info.maxStorageBufferBindingSize >= HIGH_CAPACITY_MIN_BINDING_BYTES
  ) {
    return HIGH_AUTO_CAPACITY;
  }
  return BASELINE_AUTO_CAPACITY;
}

/** 21 bits per axis. */
const QUANT_STEPS = 2097151;

const CTRL_WORDS = 14;
const CTRL = {
  highWater: 0,
  freeCount: 1,
  popCursor: 2,
  dropped: 3,
  inserted: 4,
  confirmed: 5,
  coveredMarked: 6,
  carved: 7,
  alive: 8,
  covered: 9,
  /** Uncovered surfels in the user's frustum and facing the eye. */
  inView: 10,
  /** Of those, the ones under half the size of a display pixel. */
  finerThanView: 11,
  freeAtStart: 12,
  capacity: 13,
} as const;

export type CloudStats = Record<keyof typeof CTRL, number> & {
  /** Surfels in the view level, one per display pixel at most. */
  viewLevel: number;
  /** Surfels finer than the view that the view level draws instead. */
  absorbed: number;
};

export interface EvictOptions {
  /** The user's view, whose visible surfels are kept. */
  view?: View;
  /** The view's size in display pixels. */
  width?: number;
  height?: number;
  /** Keeps the surfels overviews inserted, the coarse layer. */
  keepCoarse?: boolean;
}

/** Eviction ranks in the maintenance shader, `RANKS`. */
const EVICT_RANKS = 66;

/** Words per display pixel in the view level's accumulator, then 1 each. */
const LEVEL_PIXEL_WORDS = 8;

interface ViewLevelTargets {
  width: number;
  height: number;
  acc: GPUBuffer;
  pos: GPUBuffer;
  nrm: GPUBuffer;
  col: GPUBuffer;
  rc: GPUBuffer;
  flags: GPUBuffer;
  /** Never written: no view level surfel is absorbed by another. */
  none: GPUBuffer;
  indirect: GPUBuffer;
  nearest: GPUBindGroup;
  visibility: GPUBindGroup;
  gather: GPUBindGroup;
  emit: GPUBindGroup;
  display: GPUBindGroup;
}

/** Quantisation box: positions are stored as 21-bit steps from `origin`. */
export interface QuantBox {
  origin: Vec3;
  cell: Vec3;
}

export function quantBoxFor(bounds: Box3, margin = 0.1): QuantBox {
  const size = v3.sub(bounds.max, bounds.min);
  const pad = Math.max(size.x, size.y, size.z) * margin;
  const origin = v3.sub(bounds.min, { x: pad, y: pad, z: pad });
  const extent = v3.add(size, { x: 2 * pad, y: 2 * pad, z: 2 * pad });
  const cell = (n: number): number => Math.max(n, 1e-6) / QUANT_STEPS;
  return {
    origin,
    cell: { x: cell(extent.x), y: cell(extent.y), z: cell(extent.z) },
  };
}

export function boxContains(q: QuantBox, bounds: Box3): boolean {
  const max = {
    x: q.origin.x + q.cell.x * QUANT_STEPS,
    y: q.origin.y + q.cell.y * QUANT_STEPS,
    z: q.origin.z + q.cell.z * QUANT_STEPS,
  };
  return (
    bounds.min.x >= q.origin.x &&
    bounds.min.y >= q.origin.y &&
    bounds.min.z >= q.origin.z &&
    bounds.max.x <= max.x &&
    bounds.max.y <= max.y &&
    bounds.max.z <= max.z
  );
}

export enum ViewMode {
  Colour = 0,
  Normals = 1,
  Detail = 2,
  Covered = 3,
}

export interface View {
  position: Vec3;
  lookAt: Vec3;
  up: Vec3;
  fovY: number;
  near: number;
  far: number;
}

export interface Score {
  width: number;
  height: number;
  /**
   * Per pixel: covered (0 or 1), detail deficit, view depth, and the surfel's
   * normal as 0 (none) or 1 + two 11-bit octahedral halves.
   */
  data: Float32Array;
}

export interface FuseOptions {
  /** Whether the capture carries server lighting. */
  lit: boolean;
  /** Pixel position of a sample within its texel: 0 corner, 0.5 centre. */
  texelOffset: number;
  /**
   * The user's view, to keep surfels no finer than it needs: the eye, and the
   * angle one display pixel subtends. Left out, every sample is kept.
   */
  match?: { eye: Vec3; pixelAngle: number };
  /** Marks the surfels it inserts as the coarse layer (overviews). */
  coarse?: boolean;
}

interface CaptureTargets {
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
  depth: GPUTexture;
  colour: GPUTexture;
  index: GPUTexture;
  zbuffer: GPUTexture;
}

/** Display-only knobs for diagnosing coverage; the planner's score ignores them. */
export interface Tuning {
  radiusScale: number;
  billboard: boolean;
  /** Discs facing away from the eye by more than this cosine are culled. */
  cull: number;
  minPixels: number;
}

export const defaultTuning: Tuning = {
  // 0.71 * 1.25 ≈ 0.89 × pitch splat overlap so adjacent discs close micro-gaps.
  radiusScale: 1.25,
  billboard: false,
  cull: -0.35,
  minPixels: 1,
};

export class SurfelCloud {
  public box?: QuantBox;
  public tuning: Tuning = { ...defaultTuning };
  /**
   * Draw surfels finer than the display can show from a level built for the
   * view, as a texture is drawn from the mip level that fits the screen.
   */
  public levelOfDetail = true;
  /** Two-pass Gaussian weighted surface splatting (EWA-style blending) for Colour & Normals modes. */
  public smoothSplats = true;
  public captureId = 0;
  public readonly capacity: number;

  private readonly pos: GPUBuffer;
  private readonly nrm: GPUBuffer;
  private readonly col: GPUBuffer;
  private readonly rc: GPUBuffer;
  private readonly flags: GPUBuffer;
  /** Per slot, the tag of the view level build that drew it instead. */
  private readonly absorbed: GPUBuffer;
  /** Per slot, the tag of the latest visibility pass that found it in view. */
  private readonly visible: GPUBuffer;
  private visibleTag = 0;
  /** Surfels per eviction rank, then the lowest rank an eviction removes. */
  private readonly ranks: GPUBuffer;
  private readonly freeList: GPUBuffer;
  private readonly drawList: GPUBuffer;
  private readonly ctrl: GPUBuffer;
  /** [0..3]: drawIndirect for highWater; [4..6]: dispatchWorkgroupsIndirect source. */
  private readonly indirect: GPUBuffer;
  /** Separate INDIRECT-only buffer so carve never aliases storage(read-write) with INDIRECT. */
  private readonly dispatchIndirect: GPUBuffer;
  private readonly compactIndirect: GPUBuffer;
  private readonly capUniform: GPUBuffer;
  private readonly viewUniform: GPUBuffer;
  private readonly scoreUniform: GPUBuffer;
  private readonly maintUniform: GPUBuffer;
  private readonly levelUniform: GPUBuffer;
  private readonly bgUniform: GPUBuffer;
  private readonly statsReadback: GPUBuffer;
  private statsBusy = false;

  private readonly indexPipeline: GPURenderPipeline;
  private readonly fusionLayout: GPUBindGroupLayout;
  private readonly prepare: GPUComputePipeline;
  private readonly associate: GPUComputePipeline;
  private readonly settle: GPUComputePipeline;
  private readonly carve: GPUComputePipeline;
  private readonly statsPipeline: GPUComputePipeline;
  private readonly rankPipeline: GPUComputePipeline;
  private readonly cutPipeline: GPUComputePipeline;
  private readonly evictPipeline: GPUComputePipeline;
  private readonly maintBindGroup: GPUBindGroup;
  private readonly compactResetPipeline: GPUComputePipeline;
  private readonly compactPipeline: GPUComputePipeline;
  private readonly compactBindGroup: GPUBindGroup;
  private readonly cloudPipeline: GPURenderPipeline;
  private readonly cloudIndexedPipeline: GPURenderPipeline;
  private readonly splatDepthPipeline: GPURenderPipeline;
  private readonly splatDepthIndexedPipeline: GPURenderPipeline;
  private readonly splatAccumPipeline: GPURenderPipeline;
  private readonly splatAccumIndexedPipeline: GPURenderPipeline;
  private readonly splatResolvePipeline: GPURenderPipeline;
  private readonly splatResolveLayout: GPUBindGroupLayout;
  private readonly scorePipeline: GPURenderPipeline;
  private readonly cloudBindGroup: GPUBindGroup;
  private readonly scoreBindGroup: GPUBindGroup;
  private readonly cloudLayout: GPUBindGroupLayout;
  private readonly levelLayouts: {
    nearest: GPUBindGroupLayout;
    visibility: GPUBindGroupLayout;
    gather: GPUBindGroupLayout;
    emit: GPUBindGroupLayout;
  };
  private readonly levelPipelines: {
    nearest: GPUComputePipeline;
    visibility: GPUComputePipeline;
    gather: GPUComputePipeline;
    emit: GPUComputePipeline;
    finish: GPUComputePipeline;
  };
  private levelTargets?: ViewLevelTargets;
  /** The view level build drawn, 1 to 65535; 0 for none. */
  private levelBuild = 0;
  /** Monotonic counter for absorbed tags so resetting levelBuild never collides. */
  private nextLevelBuild = 0;
  private readonly indexBindGroupLayout: GPUBindGroupLayout;
  private indexBindGroup?: GPUBindGroup;
  private targets?: CaptureTargets;
  private fusionBindGroup?: GPUBindGroup;
  private canvasDepth?: GPUTexture;
  private splatTargets?: {
    width: number;
    height: number;
    color: GPUTexture;
    normal: GPUTexture;
    resolveGroup: GPUBindGroup;
  };
  private scoreTargets?: {
    width: number;
    height: number;
    colour: GPUTexture;
    depth: GPUTexture;
    readback: GPUBuffer;
  };

  public constructor(
    private readonly device: GPUDevice,
    private readonly context: GPUCanvasContext,
    private readonly format: GPUTextureFormat,
    capacity: number,
  ) {
    this.capacity = capacity;
    const storage = (bytes: number, extra = 0): GPUBuffer =>
      device.createBuffer({
        size: Math.max(bytes, 16),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | extra,
      });
    this.pos = storage(capacity * 8);
    this.nrm = storage(capacity * 4);
    this.col = storage(capacity * 4);
    this.rc = storage(capacity * 4);
    this.flags = storage(capacity * 4);
    this.absorbed = storage(capacity * 4);
    this.visible = storage(capacity * 4);
    this.ranks = storage(EVICT_RANKS * 4 + 4);
    this.freeList = storage(capacity * 4);
    this.drawList = storage(capacity * 4);
    this.ctrl = storage(CTRL_WORDS * 4, GPUBufferUsage.COPY_SRC);
    this.indirect = storage(
      32,
      GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
    );
    this.dispatchIndirect = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });
    this.compactIndirect = storage(16, GPUBufferUsage.INDIRECT);
    const uniform = (bytes: number): GPUBuffer =>
      device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    this.capUniform = uniform(176);
    this.viewUniform = uniform(192);
    this.scoreUniform = uniform(192);
    this.maintUniform = uniform(144);
    this.levelUniform = uniform(112);
    this.bgUniform = uniform(16);
    this.statsReadback = device.createBuffer({
      size: CTRL_WORDS * 4 + 8,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const C = GPUShaderStage.COMPUTE;
    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;
    const buf = (
      binding: number,
      visibility: number,
      type: GPUBufferBindingType,
    ): GPUBindGroupLayoutEntry => ({ binding, visibility, buffer: { type } });

    this.indexBindGroupLayout = device.createBindGroupLayout({
      entries: [
        buf(0, V | F, 'uniform'),
        buf(1, V, 'read-only-storage'),
        buf(2, V, 'read-only-storage'),
        buf(3, V, 'read-only-storage'),
        buf(4, V | F, 'read-only-storage'),
        { binding: 5, visibility: F, texture: { sampleType: 'uint' } },
      ],
    });
    const indexModule = device.createShaderModule({ code: indexMapShader });
    this.indexPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this.indexBindGroupLayout],
      }),
      vertex: { module: indexModule, entryPoint: 'vs' },
      fragment: {
        module: indexModule,
        entryPoint: 'fs',
        targets: [{ format: 'r32uint' }],
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'less',
      },
    });

    this.fusionLayout = device.createBindGroupLayout({
      entries: [
        buf(0, C, 'uniform'),
        ...[1, 2, 3, 4, 5, 6, 7].map((b) => buf(b, C, 'storage')),
        { binding: 8, visibility: C, texture: { sampleType: 'uint' } },
        { binding: 9, visibility: C, texture: { sampleType: 'float' } },
        { binding: 10, visibility: C, texture: { sampleType: 'uint' } },
        buf(11, C, 'storage'),
      ],
    });
    const fusionModule = device.createShaderModule({ code: fusionShader });
    const fusionPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.fusionLayout],
    });
    const compute = (
      module: GPUShaderModule,
      layout: GPUPipelineLayout | 'auto',
      entryPoint: string,
    ): GPUComputePipeline =>
      device.createComputePipeline({
        layout,
        compute: { module, entryPoint },
      });
    this.prepare = compute(fusionModule, fusionPipelineLayout, 'prepare');
    this.associate = compute(fusionModule, fusionPipelineLayout, 'associate');
    this.settle = compute(fusionModule, fusionPipelineLayout, 'settle');
    this.carve = compute(fusionModule, fusionPipelineLayout, 'carve');

    const maintLayout = device.createBindGroupLayout({
      entries: [
        buf(0, C, 'uniform'),
        buf(1, C, 'storage'),
        buf(2, C, 'storage'),
        buf(3, C, 'storage'),
        buf(4, C, 'read-only-storage'),
        buf(5, C, 'read-only-storage'),
        buf(6, C, 'read-only-storage'),
        buf(7, C, 'read-only-storage'),
        buf(8, C, 'storage'),
      ],
    });
    const maintModule = device.createShaderModule({ code: maintenanceShader });
    const maintPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [maintLayout],
    });
    this.statsPipeline = compute(maintModule, maintPipelineLayout, 'stats');
    this.rankPipeline = compute(
      maintModule,
      maintPipelineLayout,
      'rankEvictable',
    );
    this.cutPipeline = compute(maintModule, maintPipelineLayout, 'chooseCut');
    this.evictPipeline = compute(maintModule, maintPipelineLayout, 'evict');
    this.maintBindGroup = device.createBindGroup({
      layout: maintLayout,
      entries: [
        { binding: 0, resource: { buffer: this.maintUniform } },
        { binding: 1, resource: { buffer: this.flags } },
        { binding: 2, resource: { buffer: this.freeList } },
        { binding: 3, resource: { buffer: this.ctrl } },
        { binding: 4, resource: { buffer: this.pos } },
        { binding: 5, resource: { buffer: this.nrm } },
        { binding: 6, resource: { buffer: this.rc } },
        { binding: 7, resource: { buffer: this.visible } },
        { binding: 8, resource: { buffer: this.ranks } },
      ],
    });

    const compactLayout = device.createBindGroupLayout({
      entries: [
        buf(0, C, 'uniform'),
        ...[1, 2, 3, 4, 5].map((b) => buf(b, C, 'read-only-storage')),
        ...[6, 7, 8].map((b) => buf(b, C, 'storage')),
      ],
    });
    const compactModule = device.createShaderModule({ code: compactShader });
    const compactPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [compactLayout],
    });
    this.compactResetPipeline = compute(
      compactModule,
      compactPipelineLayout,
      'compactReset',
    );
    this.compactPipeline = compute(
      compactModule,
      compactPipelineLayout,
      'compact',
    );
    this.compactBindGroup = device.createBindGroup({
      layout: compactLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewUniform } },
        { binding: 1, resource: { buffer: this.pos } },
        { binding: 2, resource: { buffer: this.nrm } },
        { binding: 3, resource: { buffer: this.rc } },
        { binding: 4, resource: { buffer: this.flags } },
        { binding: 5, resource: { buffer: this.absorbed } },
        { binding: 6, resource: { buffer: this.ctrl } },
        { binding: 7, resource: { buffer: this.drawList } },
        { binding: 8, resource: { buffer: this.compactIndirect } },
      ],
    });

    const cloudLayout = device.createBindGroupLayout({
      entries: [
        buf(0, V | F, 'uniform'),
        ...[1, 2, 3, 4, 5, 6, 7].map((b) => buf(b, V, 'read-only-storage')),
      ],
    });
    this.cloudLayout = cloudLayout;
    const cloudModule = device.createShaderModule({ code: cloudShader });
    const cloudPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [cloudLayout],
    });
    const cloudPipeline = (
      vertexEntry: string,
      fragmentEntry: string,
      targetFormat: GPUTextureFormat,
    ): GPURenderPipeline =>
      device.createRenderPipeline({
        layout: cloudPipelineLayout,
        vertex: { module: cloudModule, entryPoint: vertexEntry },
        fragment: {
          module: cloudModule,
          entryPoint: fragmentEntry,
          targets: [{ format: targetFormat }],
        },
        primitive: { topology: 'triangle-list' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'less',
        },
      });
    this.cloudPipeline = cloudPipeline('vs', 'fs', format);
    this.cloudIndexedPipeline = cloudPipeline('vsIndexed', 'fs', format);
    this.scorePipeline = cloudPipeline('vs', 'fsScore', 'rgba32float');

    const depthOnlyPipeline = (vertexEntry: string): GPURenderPipeline =>
      device.createRenderPipeline({
        layout: cloudPipelineLayout,
        vertex: { module: cloudModule, entryPoint: vertexEntry },
        fragment: { module: cloudModule, entryPoint: 'fsDepth', targets: [] },
        primitive: { topology: 'triangle-list' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'less',
        },
      });
    this.splatDepthPipeline = depthOnlyPipeline('vsDepth');
    this.splatDepthIndexedPipeline = depthOnlyPipeline('vsDepthIndexed');

    const additiveBlend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
    const accumPipeline = (vertexEntry: string): GPURenderPipeline =>
      device.createRenderPipeline({
        layout: cloudPipelineLayout,
        vertex: { module: cloudModule, entryPoint: vertexEntry },
        fragment: {
          module: cloudModule,
          entryPoint: 'fsAccum',
          targets: [
            { format: 'rgba16float', blend: additiveBlend },
            { format: 'rgba16float', blend: additiveBlend },
          ],
        },
        primitive: { topology: 'triangle-list' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'less-equal',
        },
      });
    this.splatAccumPipeline = accumPipeline('vs');
    this.splatAccumIndexedPipeline = accumPipeline('vsIndexed');

    this.splatResolveLayout = device.createBindGroupLayout({
      entries: [
        buf(0, F, 'uniform'),
        buf(1, F, 'uniform'),
        { binding: 2, visibility: F, texture: { sampleType: 'float' } },
        { binding: 3, visibility: F, texture: { sampleType: 'float' } },
      ],
    });
    const resolveModule = device.createShaderModule({
      code: splatResolveShader,
    });
    this.splatResolvePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this.splatResolveLayout],
      }),
      vertex: { module: resolveModule, entryPoint: 'vs' },
      fragment: {
        module: resolveModule,
        entryPoint: 'fs',
        targets: [{ format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const cloudEntries = (uniformBuffer: GPUBuffer): GPUBindGroupEntry[] => [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: this.pos } },
      { binding: 2, resource: { buffer: this.nrm } },
      { binding: 3, resource: { buffer: this.col } },
      { binding: 4, resource: { buffer: this.rc } },
      { binding: 5, resource: { buffer: this.flags } },
      { binding: 6, resource: { buffer: this.absorbed } },
      { binding: 7, resource: { buffer: this.drawList } },
    ];
    this.cloudBindGroup = device.createBindGroup({
      layout: cloudLayout,
      entries: cloudEntries(this.viewUniform),
    });
    this.scoreBindGroup = device.createBindGroup({
      layout: cloudLayout,
      entries: cloudEntries(this.scoreUniform),
    });

    const levelLayout = (storage: number[]): GPUBindGroupLayout =>
      device.createBindGroupLayout({
        entries: [
          buf(0, C, 'uniform'),
          ...storage.map((b) =>
            buf(b, C, b <= 5 ? 'read-only-storage' : 'storage'),
          ),
        ],
      });
    this.levelLayouts = {
      nearest: levelLayout([1, 2, 4, 5, 7]),
      visibility: levelLayout([1, 2, 4, 5, 7, 14]),
      gather: levelLayout([1, 2, 3, 4, 5, 6, 7]),
      emit: levelLayout([7, 8, 9, 10, 11, 12, 13]),
    };
    const levelModule = device.createShaderModule({ code: viewLevelShader });
    const levelPipeline = (
      layout: GPUBindGroupLayout,
      entryPoint: string,
    ): GPUComputePipeline =>
      compute(
        levelModule,
        device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        entryPoint,
      );
    this.levelPipelines = {
      nearest: levelPipeline(this.levelLayouts.nearest, 'nearest'),
      visibility: levelPipeline(this.levelLayouts.visibility, 'visibility'),
      gather: levelPipeline(this.levelLayouts.gather, 'gather'),
      emit: levelPipeline(this.levelLayouts.emit, 'emit'),
      finish: levelPipeline(this.levelLayouts.emit, 'finish'),
    };
    this.reset();
  }

  public static async create(
    canvas: HTMLCanvasElement,
    capacity: (info: AdapterCapacityInfo) => number,
  ): Promise<{ cloud: SurfelCloud; software: boolean; adapter: string }> {
    if (navigator.gpu == null) {
      throw new Error('WebGPU is not available in this browser.');
    }
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: 'high-performance',
    });
    if (adapter == null) throw new Error('No WebGPU adapter was found.');
    const info = adapter.info;
    const description =
      [info?.vendor, info?.architecture, info?.device, info?.description]
        .filter((part) => part != null && part !== '')
        .join(' ') || 'unknown adapter';
    const software =
      /swiftshader|llvmpipe|software/i.test(description) ||
      info?.isFallbackAdapter === true;
    const wanted = capacity({
      software,
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
    });
    const limit = Math.min(
      adapter.limits.maxStorageBufferBindingSize,
      adapter.limits.maxBufferSize,
    );
    // 16.7 M slots is also the most one 1-D dispatch of 256-wide groups covers.
    const bytesForPos = Math.min(wanted * 8, limit, 65535 * 256 * 8);
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
      },
    });
    device.addEventListener('uncapturederror', (event) => {
      console.error('WebGPU error:', event.error.message);
    });
    const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (context == null) throw new Error('No WebGPU canvas context.');
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: 'opaque' });
    return {
      cloud: new SurfelCloud(
        device,
        context,
        format,
        Math.floor(bytesForPos / 8),
      ),
      software,
      adapter: description,
    };
  }

  public get memoryBytes(): number {
    return this.capacity * SURFEL_BYTES;
  }

  /** Total bytes across all capacity-scaled GPU storage buffers. */
  public get totalStorageBytes(): number {
    return this.capacity * TOTAL_SLOT_BYTES;
  }

  public reset(box?: QuantBox): void {
    this.box = box;
    this.captureId = 0;
    this.levelBuild = 0;
    this.nextLevelBuild = 0;
    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(this.flags);
    encoder.clearBuffer(this.absorbed);
    encoder.clearBuffer(this.indirect);
    this.device.queue.submit([encoder.finish()]);
    const ctrl = new Uint32Array(CTRL_WORDS);
    ctrl[CTRL.capacity] = this.capacity;
    this.device.queue.writeBuffer(this.ctrl, 0, ctrl);
    this.device.queue.writeBuffer(
      this.indirect,
      0,
      new Uint32Array([0, 1, 0, 0, 0, 1, 1, 0]),
    );
    this.device.queue.writeBuffer(
      this.dispatchIndirect,
      0,
      new Uint32Array([0, 1, 1, 0]),
    );
    this.device.queue.writeBuffer(
      this.compactIndirect,
      0,
      new Uint32Array([0, 1, 0, 0]),
    );
  }

  /** Drops any active view-level LOD immediately (e.g. while zooming closer). */
  public clearViewLevel(): void {
    this.levelBuild = 0;
  }

  public fuse(capture: Capture, stride: number, options: FuseOptions): void {
    const box = this.box;
    if (box == null) return;
    const { device } = this;
    const targets = this.captureTargets(
      capture.width,
      capture.height,
      capture.image.width,
      capture.image.height,
    );
    this.captureId = (this.captureId % 0xffff) + 1;

    device.queue.writeTexture(
      { texture: targets.depth },
      capture.depth,
      { bytesPerRow: capture.width * 2 },
      [capture.width, capture.height],
    );
    device.queue.copyExternalImageToTexture(
      { source: capture.image },
      { texture: targets.colour },
      [capture.image.width, capture.image.height],
    );

    const footprint = (2 * capture.halfH) / capture.frameHeight;
    const uniform = new ArrayBuffer(176);
    const f = new Float32Array(uniform);
    const u = new Uint32Array(uniform);
    // One row per vec4 of the WGSL Cap struct.
    // prettier-ignore
    f.set([
      capture.origin.x, capture.origin.y, capture.origin.z, footprint,
      capture.right.x, capture.right.y, capture.right.z, capture.halfW,
      capture.up.x, capture.up.y, capture.up.z, capture.halfH,
      capture.dir.x, capture.dir.y, capture.dir.z, capture.range,
      capture.frameWidth, capture.frameHeight, capture.rect.x, capture.rect.y,
      capture.rect.width, capture.rect.height, capture.width, capture.height,
    ]);
    u[24] = Math.max(1, Math.round(stride));
    u[25] = this.captureId;
    u[26] = options.lit ? 1 : 0;
    f[27] = options.texelOffset;
    f.set([box.origin.x, box.origin.y, box.origin.z, 0], 28);
    f.set([box.cell.x, box.cell.y, box.cell.z, 0], 32);
    const { match } = options;
    if (match != null) {
      f.set([match.eye.x, match.eye.y, match.eye.z, match.pixelAngle], 36);
    }
    u[40] = options.coarse === true ? 1 : 0;
    u[41] = capture.projection === 'perspective' ? 1 : 0;
    f[42] = capture.near;
    device.queue.writeBuffer(this.capUniform, 0, uniform);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targets.index.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: targets.zbuffer.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
      },
    });
    pass.setPipeline(this.indexPipeline);
    pass.setBindGroup(0, this.indexBindGroup!);
    pass.drawIndirect(this.indirect, 0);
    pass.end();

    const s = Math.max(1, Math.round(stride));
    const compute = encoder.beginComputePass();
    compute.setBindGroup(0, this.fusionBindGroup!);
    compute.setPipeline(this.prepare);
    compute.dispatchWorkgroups(1);
    compute.setPipeline(this.associate);
    compute.dispatchWorkgroups(
      Math.ceil(capture.width / s / 8),
      Math.ceil(capture.height / s / 8),
    );
    compute.setPipeline(this.settle);
    compute.dispatchWorkgroups(1);
    compute.end();
    encoder.copyBufferToBuffer(this.indirect, 16, this.dispatchIndirect, 0, 12);
    const carvePass = encoder.beginComputePass();
    carvePass.setBindGroup(0, this.fusionBindGroup!);
    carvePass.setPipeline(this.carve);
    this.dispatchPerSlot(carvePass);
    carvePass.end();
    device.queue.submit([encoder.finish()]);
  }

  /**
   * Evicts surfels until `room` slots are free, if the cloud has fewer: stale
   * surfels the user cannot see in `options.view` (off screen, facing away or
   * behind nearer surfaces) least recently confirmed first, then covered
   * backing surfels (retaining on-screen backing longest), and last visible
   * surfels finer than half a display pixel. With `options.keepCoarse` the
   * surfels overviews inserted stay. Runs on the GPU ahead of whatever is
   * submitted next, such as a capture's fusion.
   */
  public evict(room: number, options: EvictOptions = {}): void {
    const { view, width = 1, height = 1, keepCoarse = false } = options;
    const encoder = this.device.createCommandEncoder();
    if (view != null && this.box != null) {
      const level = this.viewLevelTargets(width, height);
      this.visibleTag = (this.visibleTag % 0xffffffff) + 1;
      this.writeLevelUniform(view, width, height);
      encoder.clearBuffer(
        level.acc,
        width * height * LEVEL_PIXEL_WORDS * 4,
        width * height * 4,
      );
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.levelPipelines.nearest);
      pass.setBindGroup(0, level.nearest);
      this.dispatchPerSlot(pass);
      pass.setPipeline(this.levelPipelines.visibility);
      pass.setBindGroup(0, level.visibility);
      this.dispatchPerSlot(pass);
      pass.end();
    }
    this.writeMaintenance(view, width / height, height, room, keepCoarse);
    encoder.clearBuffer(this.ranks);
    const pass = encoder.beginComputePass();
    pass.setBindGroup(0, this.maintBindGroup);
    pass.setPipeline(this.rankPipeline);
    this.dispatchPerSlot(pass);
    pass.setPipeline(this.cutPipeline);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(this.evictPipeline);
    this.dispatchPerSlot(pass);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  /**
   * Rebuilds the view level for `view` drawn at `width` × `height`: the
   * display then draws one averaged surfel per pixel in place of the surfels
   * there finer than half a pixel. Without a view, drops it.
   */
  public buildViewLevel(
    view: View | undefined,
    width: number,
    height: number,
  ): void {
    if (view == null || !this.levelOfDetail || this.box == null) {
      this.levelBuild = 0;
      return;
    }
    const level = this.viewLevelTargets(width, height);
    this.nextLevelBuild = (this.nextLevelBuild % 0xffff) + 1;
    this.levelBuild = this.nextLevelBuild;
    this.writeLevelUniform(view, width, height);

    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(level.acc);
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.levelPipelines.nearest);
    pass.setBindGroup(0, level.nearest);
    this.dispatchPerSlot(pass);
    pass.setPipeline(this.levelPipelines.gather);
    pass.setBindGroup(0, level.gather);
    this.dispatchPerSlot(pass);
    pass.setPipeline(this.levelPipelines.emit);
    pass.setBindGroup(0, level.emit);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.setPipeline(this.levelPipelines.finish);
    pass.dispatchWorkgroups(1);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  private writeLevelUniform(view: View, width: number, height: number): void {
    const fov = (view.fovY * Math.PI) / 180;
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    const right = v3.normalize(v3.cross(dir, view.up));
    const up = v3.cross(right, dir);
    const data = new ArrayBuffer(112);
    const f = new Float32Array(data);
    const u = new Uint32Array(data);
    f.set([view.position.x, view.position.y, view.position.z], 0);
    f[3] = (2 * Math.tan(fov / 2)) / height;
    f.set([right.x, right.y, right.z], 4);
    u[7] = width;
    f.set([up.x, up.y, up.z], 8);
    u[11] = height;
    f.set([dir.x, dir.y, dir.z, this.tuning.cull], 12);
    const { origin, cell } = this.box!;
    f.set([origin.x, origin.y, origin.z, 0, cell.x, cell.y, cell.z, 0], 16);
    u.set(
      [this.levelBuild, this.capacity, width * height, this.visibleTag],
      24,
    );
    this.device.queue.writeBuffer(this.levelUniform, 0, data);
  }

  private viewLevelTargets(width: number, height: number): ViewLevelTargets {
    const old = this.levelTargets;
    if (old != null && old.width === width && old.height === height) {
      return old;
    }
    // Reallocated targets start empty; clear levelBuild so cloud rendering
    // does not skip previously absorbed surfels until the next build completes.
    this.levelBuild = 0;
    if (old != null) {
      for (const b of [old.acc, old.pos, old.nrm, old.col, old.rc]) b.destroy();
      for (const b of [old.flags, old.none, old.indirect]) b.destroy();
    }
    const device = this.device;
    const n = width * height;
    const storage = (bytes: number, extra = 0): GPUBuffer =>
      device.createBuffer({
        size: Math.max(bytes, 16),
        usage:
          GPUBufferUsage.STORAGE |
          GPUBufferUsage.COPY_DST |
          GPUBufferUsage.COPY_SRC |
          extra,
      });
    const acc = storage((n * (LEVEL_PIXEL_WORDS + 1) + 2) * 4);
    const pos = storage(n * 8);
    const nrm = storage(n * 4);
    const col = storage(n * 4);
    const rc = storage(n * 4);
    const flags = storage(n * 4);
    const none = storage(n * 4);
    const indirect = storage(16, GPUBufferUsage.INDIRECT);
    device.queue.writeBuffer(indirect, 0, new Uint32Array([0, 1, 0, 0]));
    const group = (
      layout: GPUBindGroupLayout,
      buffers: Record<number, GPUBuffer>,
    ): GPUBindGroup =>
      device.createBindGroup({
        layout,
        entries: Object.entries(buffers).map(([binding, buffer]) => ({
          binding: Number(binding),
          resource: { buffer },
        })),
      });
    const u = this.levelUniform;
    const drawn = (uniform: GPUBuffer): GPUBindGroup =>
      group(this.cloudLayout, {
        0: uniform,
        1: pos,
        2: nrm,
        3: col,
        4: rc,
        5: flags,
        6: none,
        7: none,
      });
    this.levelTargets = {
      width,
      height,
      acc,
      pos,
      nrm,
      col,
      rc,
      flags,
      none,
      indirect,
      nearest: group(this.levelLayouts.nearest, {
        0: u,
        1: this.pos,
        2: this.nrm,
        4: this.rc,
        5: this.flags,
        7: acc,
      }),
      visibility: group(this.levelLayouts.visibility, {
        0: u,
        1: this.pos,
        2: this.nrm,
        4: this.rc,
        5: this.flags,
        7: acc,
        14: this.visible,
      }),
      gather: group(this.levelLayouts.gather, {
        0: u,
        1: this.pos,
        2: this.nrm,
        3: this.col,
        4: this.rc,
        5: this.flags,
        6: this.absorbed,
        7: acc,
      }),
      emit: group(this.levelLayouts.emit, {
        0: u,
        7: acc,
        8: pos,
        9: nrm,
        10: col,
        11: rc,
        12: flags,
        13: indirect,
      }),
      display: drawn(this.viewUniform),
    };
    return this.levelTargets;
  }

  private writeMaintenance(
    view: View | undefined,
    aspect: number,
    viewHeight: number,
    room = 0,
    keepCoarse = false,
  ): void {
    const data = new ArrayBuffer(144);
    const f = new Float32Array(data);
    new Uint32Array(data, 0, 4).set([
      this.captureId,
      room,
      keepCoarse ? 1 : 0,
      view != null && this.box != null ? 1 : 0,
    ]);
    new Uint32Array(data, 33 * 4, 1)[0] = this.visibleTag;
    if (view != null && this.box != null) {
      const fov = (view.fovY * Math.PI) / 180;
      const viewProj = mat4Multiply(
        mat4Perspective(fov, aspect, view.near, view.far),
        mat4LookAt(view.position, view.lookAt, view.up),
      );
      f.set(viewProj, 4);
      f.set(
        [view.position.x, view.position.y, view.position.z, this.tuning.cull],
        20,
      );
      const { origin, cell } = this.box;
      f.set([origin.x, origin.y, origin.z, 0, cell.x, cell.y, cell.z, 0], 24);
      f[32] = (2 * Math.tan(fov / 2)) / viewHeight;
    }
    this.device.queue.writeBuffer(this.maintUniform, 0, data);
  }

  /**
   * Counts surfels. Given a `view` drawn `viewHeight` pixels high, also those
   * in view and those of them finer than the view can show.
   */
  public async readStats(
    view?: View,
    aspect = 1,
    viewHeight = 1,
  ): Promise<CloudStats | undefined> {
    if (this.statsBusy) return undefined;
    this.statsBusy = true;
    try {
      this.writeMaintenance(view, aspect, viewHeight);
      this.device.queue.writeBuffer(
        this.ctrl,
        CTRL.alive * 4,
        new Uint32Array([0, 0, 0, 0]),
      );
      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setBindGroup(0, this.maintBindGroup);
      pass.setPipeline(this.statsPipeline);
      this.dispatchPerSlot(pass);
      pass.end();
      encoder.copyBufferToBuffer(
        this.ctrl,
        0,
        this.statsReadback,
        0,
        CTRL_WORDS * 4,
      );
      const level = this.levelTargets;
      if (level != null && this.levelBuild !== 0) {
        encoder.copyBufferToBuffer(
          level.acc,
          level.width * level.height * (LEVEL_PIXEL_WORDS + 1) * 4,
          this.statsReadback,
          CTRL_WORDS * 4,
          8,
        );
      } else {
        encoder.clearBuffer(this.statsReadback, CTRL_WORDS * 4, 8);
      }
      this.device.queue.submit([encoder.finish()]);
      await this.statsReadback.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(
        this.statsReadback.getMappedRange().slice(0),
      );
      this.statsReadback.unmap();
      const stats = {} as CloudStats;
      for (const [name, index] of Object.entries(CTRL)) {
        stats[name as keyof typeof CTRL] = words[index];
      }
      stats.viewLevel =
        level != null
          ? Math.min(words[CTRL_WORDS], level.width * level.height)
          : 0;
      stats.absorbed = words[CTRL_WORDS + 1];
      return stats;
    } finally {
      this.statsBusy = false;
    }
  }

  public render(
    view: View,
    width: number,
    height: number,
    mode: ViewMode,
    lit: boolean,
    background: [number, number, number],
  ): void {
    if (this.box == null) {
      this.clearCanvas(background);
      return;
    }
    const canvasTexture = this.context.getCurrentTexture();
    if (
      this.canvasDepth == null ||
      this.canvasDepth.width !== canvasTexture.width ||
      this.canvasDepth.height !== canvasTexture.height
    ) {
      this.canvasDepth?.destroy();
      this.canvasDepth = this.device.createTexture({
        size: [canvasTexture.width, canvasTexture.height],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    this.writeView(this.viewUniform, view, width, height, height, mode, lit);
    const encoder = this.device.createCommandEncoder();
    const cull = encoder.beginComputePass();
    cull.setBindGroup(0, this.compactBindGroup);
    cull.setPipeline(this.compactResetPipeline);
    cull.dispatchWorkgroups(1);
    cull.setPipeline(this.compactPipeline);
    this.dispatchPerSlot(cull);
    cull.end();

    const useSmooth =
      this.smoothSplats &&
      (mode === ViewMode.Colour || mode === ViewMode.Normals);

    if (useSmooth) {
      const splat = this.splatTargetsFor(
        canvasTexture.width,
        canvasTexture.height,
      );
      this.device.queue.writeBuffer(
        this.bgUniform,
        0,
        new Float32Array([background[0], background[1], background[2], 1]),
      );

      // Pass 1: depth prepass with small surface depth offset so overlapping
      // front-surface surfels pass the accumulation depth test together.
      const depthPass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: this.canvasDepth.createView(),
          depthClearValue: 1,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      depthPass.setPipeline(this.splatDepthIndexedPipeline);
      depthPass.setBindGroup(0, this.cloudBindGroup);
      depthPass.drawIndirect(this.compactIndirect, 0);
      if (this.levelBuild !== 0 && this.levelTargets != null) {
        depthPass.setPipeline(this.splatDepthPipeline);
        depthPass.setBindGroup(0, this.levelTargets.display);
        depthPass.drawIndirect(this.levelTargets.indirect, 0);
      }
      depthPass.end();

      // Pass 2: Gaussian-weighted colour and normal accumulation.
      const accumPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: splat.color.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
          {
            view: splat.normal.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
        depthStencilAttachment: {
          view: this.canvasDepth.createView(),
          depthLoadOp: 'load',
          depthStoreOp: 'discard',
        },
      });
      accumPass.setPipeline(this.splatAccumIndexedPipeline);
      accumPass.setBindGroup(0, this.cloudBindGroup);
      accumPass.drawIndirect(this.compactIndirect, 0);
      if (this.levelBuild !== 0 && this.levelTargets != null) {
        accumPass.setPipeline(this.splatAccumPipeline);
        accumPass.setBindGroup(0, this.levelTargets.display);
        accumPass.drawIndirect(this.levelTargets.indirect, 0);
      }
      accumPass.end();

      // Pass 3: full-screen normalize and shade.
      const resolvePass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: canvasTexture.createView(),
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      resolvePass.setPipeline(this.splatResolvePipeline);
      resolvePass.setBindGroup(0, splat.resolveGroup);
      resolvePass.draw(3);
      resolvePass.end();
      this.device.queue.submit([encoder.finish()]);
      return;
    }

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: canvasTexture.createView(),
          clearValue: {
            r: background[0],
            g: background[1],
            b: background[2],
            a: 1,
          },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: this.canvasDepth.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
      },
    });
    pass.setPipeline(this.cloudIndexedPipeline);
    pass.setBindGroup(0, this.cloudBindGroup);
    pass.drawIndirect(this.compactIndirect, 0);
    if (this.levelBuild !== 0 && this.levelTargets != null) {
      pass.setPipeline(this.cloudPipeline);
      pass.setBindGroup(0, this.levelTargets.display);
      pass.drawIndirect(this.levelTargets.indirect, 0);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  /**
   * Draws the cloud from `view` at a small size and reads back coverage,
   * detail deficit against a `targetHeight`-pixel display, and view depth.
   */
  public async score(
    view: View,
    width: number,
    height: number,
    targetHeight: number,
  ): Promise<Score | undefined> {
    if (this.box == null) return undefined;
    const w = Math.ceil(width / 16) * 16;
    const targets = this.scoreTargetsFor(w, height);
    if (targets.readback.mapState !== 'unmapped') return undefined;
    this.writeView(this.scoreUniform, view, w, height, targetHeight, 0, true);
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targets.colour.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: targets.depth.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
      },
    });
    pass.setPipeline(this.scorePipeline);
    pass.setBindGroup(0, this.scoreBindGroup);
    pass.drawIndirect(this.indirect, 0);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: targets.colour },
      { buffer: targets.readback, bytesPerRow: w * 16 },
      [w, height],
    );
    this.device.queue.submit([encoder.finish()]);
    await targets.readback.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(targets.readback.getMappedRange().slice(0));
    targets.readback.unmap();
    return { width: w, height, data };
  }

  public finished(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone();
  }

  private clearCanvas(background: [number, number, number]): void {
    const encoder = this.device.createCommandEncoder();
    encoder
      .beginRenderPass({
        colorAttachments: [
          {
            view: this.context.getCurrentTexture().createView(),
            clearValue: {
              r: background[0],
              g: background[1],
              b: background[2],
              a: 1,
            },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      })
      .end();
    this.device.queue.submit([encoder.finish()]);
  }

  private dispatchPerSlot(pass: GPUComputePassEncoder): void {
    pass.dispatchWorkgroupsIndirect(this.dispatchIndirect, 0);
  }

  private writeView(
    target: GPUBuffer,
    view: View,
    width: number,
    height: number,
    targetHeight: number,
    mode: ViewMode,
    lit: boolean,
  ): void {
    const box = this.box!;
    const fov = (view.fovY * Math.PI) / 180;
    const viewMatrix = mat4LookAt(view.position, view.lookAt, view.up);
    const proj = mat4Perspective(fov, width / height, view.near, view.far);
    const viewProj = mat4Multiply(proj, viewMatrix);
    const dir = v3.normalize(v3.sub(view.lookAt, view.position));
    const right = v3.normalize(v3.cross(dir, view.up));
    const up = v3.cross(right, dir);
    const tanHalf = Math.tan(fov / 2);
    const data = new ArrayBuffer(192);
    const f = new Float32Array(data);
    const u = new Uint32Array(data);
    f.set(viewProj, 0);
    f.set(
      [
        view.position.x,
        view.position.y,
        view.position.z,
        (2 * tanHalf) / height,
      ],
      16,
    );
    f.set([right.x, right.y, right.z, (2 * tanHalf) / targetHeight], 20);
    f.set([up.x, up.y, up.z, 0], 24);
    u[27] = mode;
    f.set([dir.x, dir.y, dir.z, 0], 28);
    u[31] = lit ? 1 : 0;
    f.set([box.origin.x, box.origin.y, box.origin.z, 0], 32);
    f.set([box.cell.x, box.cell.y, box.cell.z, 0], 36);
    // minPixels is expressed in display pixels (targetPixelAngle), so scoring
    // keeps sub-pixel precision without inflating surfels to score-buffer pixels.
    const t =
      target === this.scoreUniform
        ? { ...defaultTuning, minPixels: 0.5 }
        : this.tuning;
    f.set([t.radiusScale, t.billboard ? 1 : 0, t.cull, t.minPixels], 40);
    // Scoring always reads the live cloud rather than the 0.5 s-lagged view level.
    u[44] = target === this.scoreUniform ? 0 : this.levelBuild;
    this.device.queue.writeBuffer(target, 0, data);
  }

  private splatTargetsFor(
    width: number,
    height: number,
  ): NonNullable<SurfelCloud['splatTargets']> {
    if (
      this.splatTargets != null &&
      this.splatTargets.width === width &&
      this.splatTargets.height === height
    ) {
      return this.splatTargets;
    }
    this.splatTargets?.color.destroy();
    this.splatTargets?.normal.destroy();
    const color = this.device.createTexture({
      size: [width, height],
      format: 'rgba16float',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const normal = this.device.createTexture({
      size: [width, height],
      format: 'rgba16float',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const resolveGroup = this.device.createBindGroup({
      layout: this.splatResolveLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewUniform } },
        { binding: 1, resource: { buffer: this.bgUniform } },
        { binding: 2, resource: color.createView() },
        { binding: 3, resource: normal.createView() },
      ],
    });
    this.splatTargets = { width, height, color, normal, resolveGroup };
    return this.splatTargets;
  }

  private captureTargets(
    width: number,
    height: number,
    imageWidth: number,
    imageHeight: number,
  ): CaptureTargets {
    if (
      this.targets != null &&
      this.targets.width === width &&
      this.targets.height === height &&
      this.targets.imageWidth === imageWidth &&
      this.targets.imageHeight === imageHeight
    ) {
      return this.targets;
    }
    if (this.targets != null) {
      for (const t of [
        this.targets.depth,
        this.targets.colour,
        this.targets.index,
        this.targets.zbuffer,
      ]) {
        t.destroy();
      }
    }
    const { device } = this;
    const targets: CaptureTargets = {
      width,
      height,
      imageWidth,
      imageHeight,
      depth: device.createTexture({
        size: [width, height],
        format: 'r16uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      }),
      colour: device.createTexture({
        size: [imageWidth, imageHeight],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      }),
      index: device.createTexture({
        size: [width, height],
        format: 'r32uint',
        usage:
          GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      }),
      zbuffer: device.createTexture({
        size: [width, height],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      }),
    };
    this.targets = targets;
    this.indexBindGroup = device.createBindGroup({
      layout: this.indexBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.capUniform } },
        { binding: 1, resource: { buffer: this.pos } },
        { binding: 2, resource: { buffer: this.nrm } },
        { binding: 3, resource: { buffer: this.rc } },
        { binding: 4, resource: { buffer: this.flags } },
        { binding: 5, resource: targets.depth.createView() },
      ],
    });
    this.fusionBindGroup = device.createBindGroup({
      layout: this.fusionLayout,
      entries: [
        { binding: 0, resource: { buffer: this.capUniform } },
        { binding: 1, resource: { buffer: this.pos } },
        { binding: 2, resource: { buffer: this.nrm } },
        { binding: 3, resource: { buffer: this.col } },
        { binding: 4, resource: { buffer: this.rc } },
        { binding: 5, resource: { buffer: this.flags } },
        { binding: 6, resource: { buffer: this.freeList } },
        { binding: 7, resource: { buffer: this.ctrl } },
        { binding: 8, resource: targets.depth.createView() },
        { binding: 9, resource: targets.colour.createView() },
        { binding: 10, resource: targets.index.createView() },
        { binding: 11, resource: { buffer: this.indirect } },
      ],
    });
    return targets;
  }

  private scoreTargetsFor(
    width: number,
    height: number,
  ): NonNullable<SurfelCloud['scoreTargets']> {
    const existing = this.scoreTargets;
    if (
      existing != null &&
      existing.width === width &&
      existing.height === height
    ) {
      return existing;
    }
    existing?.colour.destroy();
    existing?.depth.destroy();
    existing?.readback.destroy();
    const targets = {
      width,
      height,
      colour: this.device.createTexture({
        size: [width, height],
        format: 'rgba32float' as GPUTextureFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
      depth: this.device.createTexture({
        size: [width, height],
        format: 'depth32float' as GPUTextureFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      }),
      readback: this.device.createBuffer({
        size: width * height * 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      }),
    };
    this.scoreTargets = targets;
    return targets;
  }
}
