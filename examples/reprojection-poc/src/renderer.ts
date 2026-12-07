import type { CameraModel } from './camera';
import { mat4Multiply } from './math';
import type { MeshStats, WarpMesh } from './mesh';
import {
  blitShader,
  meshShader,
  presentShader,
  ringShader,
  statsShader,
  surfelShader,
} from './shaders';

export interface ImageGeometry {
  /** Dimensions of the full frame the server rendered, in frame pixels. */
  frameWidth: number;
  frameHeight: number;
  /** Where the (cropped) image sits inside that frame, in frame pixels. */
  rectX: number;
  rectY: number;
  rectWidth: number;
  rectHeight: number;
}

/** Depth for a keyframe, with the mesh built from it. */
export interface KeyframeDepth {
  pixels: Uint16Array;
  width: number;
  height: number;
  mesh: WarpMesh;
}

export interface GpuKeyframe {
  readonly width: number;
  readonly height: number;
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly hasDepth: boolean;
  readonly step: number;
  readonly quadCount: number;
  readonly surfelCount: number;
  readonly meshStats?: MeshStats;
  readonly cells: GPUBuffer;
  readonly color: GPUTexture;
  readonly depth: GPUTexture;
  readonly uniform: GPUBuffer;
  readonly bindGroup: GPUBindGroup;
}

export interface DrawKeyframe {
  gpu: GpuKeyframe;
  camera: CameraModel;
  /** Where the colour image sits in the frame. */
  geometry: ImageGeometry;
  /** Where the depth image sits in the frame it was rendered for. */
  depthGeometry: ImageGeometry;
  background: [number, number, number];
}

export interface RenderOptions {
  holeViz: boolean;
  /** Draw only what covered each pixel, one flat colour per class. */
  classMap?: boolean;
  neighbourFill: boolean;
  /** Depth jump, in mesh-cell footprints, that counts as a discontinuity. */
  discontinuity: number;
  /**
   * Fill a gap between two surfaces with colour that follows the far surface
   * along the gap, and a gap at a silhouette with the background colour.
   * Otherwise each quad of a gap is one flat colour.
   */
  smoothFill: boolean;
  /** Carry the frame's outermost texels outwards where no keyframe reaches. */
  extendEdges: boolean;
  /**
   * Draw the empty background of cached keyframes, at the far plane. That an
   * older view saw nothing in some direction says little about the current
   * view once the eye has moved: the claim is exact only for a camera that
   * turns on the spot.
   */
  cacheEmpty: boolean;
}

/** Fractions of output pixels by what covered them. */
export interface Coverage {
  latest: number;
  /** Geometry that only a cached keyframe saw. */
  cache: number;
  /** Where a cached keyframe saw empty background. */
  cacheBackground: number;
  fillBackground: number;
  fillInterior: number;
  /** In no keyframe's frame, drawn from the edge of the latest. */
  edgeExtended: number;
  /** In no keyframe's frame, drawn as background. */
  uncovered: number;
}

export interface RenderInfo {
  plain: boolean;
  meshStep: number;
  triangles: number;
  keyframesDrawn: number;
}

const UNIFORM_SIZE = 192;
const CACHE_DEPTH_BIAS = 0.003;

export class WarpRenderer {
  public readonly adapterDescription: string;
  /** True when the adapter is a CPU rasterizer rather than a GPU. */
  public readonly software: boolean;

  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;
  private readonly keyframeLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;
  private readonly meshPipeline: GPURenderPipeline;
  private readonly surfelPipeline: GPURenderPipeline;
  private readonly ringPipeline: GPURenderPipeline;
  private readonly blitPipeline: GPURenderPipeline;
  private readonly presentPipeline: GPURenderPipeline;
  private readonly statsPipeline: GPUComputePipeline;
  private readonly presentUniform: GPUBuffer;
  private readonly countsBuffer: GPUBuffer;
  private readonly readbackBuffer: GPUBuffer;
  private readonly emptyDepth: GPUTexture;
  private readonly emptyCells: GPUBuffer;
  private quadIndices?: GPUBuffer;
  private quadIndexCapacity = 0;

  private target?: GPUTexture;
  private targetDepth?: GPUTexture;
  private presentBindGroup?: GPUBindGroup;
  private statsBindGroup?: GPUBindGroup;
  private statsBusy = false;

  private constructor(
    private readonly device: GPUDevice,
    private readonly canvas: HTMLCanvasElement,
    adapterDescription: string,
    software: boolean,
  ) {
    this.adapterDescription = adapterDescription;
    this.software = software;
    this.context = canvas.getContext('webgpu') as GPUCanvasContext;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({
      device,
      format: this.format,
      alphaMode: 'opaque',
    });

    this.keyframeLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX,
          texture: { sampleType: 'uint' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.VERTEX,
          buffer: { type: 'read-only-storage' },
        },
      ],
    });
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this.keyframeLayout],
    });
    const keyframePipeline = (
      code: string,
      depthTest: boolean,
    ): GPURenderPipeline => {
      const module = device.createShaderModule({ code });
      return device.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: 'vs' },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [{ format: 'rgba8unorm' }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: depthTest,
          depthCompare: depthTest ? 'less' : 'always',
        },
      });
    };
    this.meshPipeline = keyframePipeline(meshShader, true);
    this.surfelPipeline = keyframePipeline(surfelShader, true);
    this.ringPipeline = keyframePipeline(ringShader, true);
    this.blitPipeline = keyframePipeline(blitShader, false);

    const presentModule = device.createShaderModule({ code: presentShader });
    this.presentPipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: presentModule, entryPoint: 'vs' },
      fragment: {
        module: presentModule,
        entryPoint: 'fs',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.presentUniform = device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.statsPipeline = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: statsShader }),
        entryPoint: 'main',
      },
    });
    this.countsBuffer = device.createBuffer({
      size: 64,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });
    this.readbackBuffer = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    this.emptyCells = device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.STORAGE,
    });
    this.emptyDepth = device.createTexture({
      size: [1, 1],
      format: 'r16uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
  }

  public static async create(canvas: HTMLCanvasElement): Promise<WarpRenderer> {
    if (navigator.gpu == null) {
      throw new Error('WebGPU is not available in this browser.');
    }
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: 'high-performance',
    });
    if (adapter == null) {
      throw new Error('No WebGPU adapter was found.');
    }
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', (event) => {
      console.error('WebGPU error:', event.error.message);
    });
    const info = adapter.info;
    const description =
      [info?.vendor, info?.architecture, info?.device, info?.description]
        .filter((part) => part != null && part !== '')
        .join(' ') || 'unknown adapter';
    const software =
      /swiftshader|llvmpipe|software/i.test(description) ||
      info?.isFallbackAdapter === true;
    return new WarpRenderer(device, canvas, description, software);
  }

  public createKeyframe(
    image: ImageBitmap,
    depth: KeyframeDepth | undefined,
  ): GpuKeyframe {
    const { device } = this;
    const width = image.width;
    const height = image.height;

    const color = device.createTexture({
      size: [width, height],
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
      { source: image },
      { texture: color },
      [width, height],
    );

    let depthTexture = this.emptyDepth;
    if (depth != null) {
      depthTexture = device.createTexture({
        size: [depth.width, depth.height],
        format: 'r16uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture(
        { texture: depthTexture },
        depth.pixels,
        { bytesPerRow: depth.width * 2, rowsPerImage: depth.height },
        [depth.width, depth.height],
      );
    }

    let cells = this.emptyCells;
    if (depth != null) {
      cells = device.createBuffer({
        size: depth.mesh.cells.byteLength,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true,
      });
      new Uint32Array(cells.getMappedRange()).set(depth.mesh.cells);
      cells.unmap();
      this.ensureQuadIndices(
        Math.max(depth.mesh.quadCount, depth.mesh.surfelCount),
      );
    }

    const uniform = device.createBuffer({
      size: UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      layout: this.keyframeLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: color.createView() },
        { binding: 2, resource: depthTexture.createView() },
        { binding: 3, resource: this.sampler },
        { binding: 4, resource: { buffer: cells } },
      ],
    });

    return {
      width,
      height,
      depthWidth: depth?.width ?? 1,
      depthHeight: depth?.height ?? 1,
      hasDepth: depth != null,
      step: depth?.mesh.step ?? 1,
      quadCount: depth?.mesh.quadCount ?? 0,
      surfelCount: depth?.mesh.surfelCount ?? 0,
      meshStats: depth?.mesh.stats,
      cells,
      color,
      depth: depthTexture,
      uniform,
      bindGroup,
    };
  }

  /** Resolves when everything submitted so far has been executed by the GPU. */
  public finished(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone();
  }

  public destroyKeyframe(keyframe: GpuKeyframe): void {
    keyframe.color.destroy();
    if (keyframe.depth !== this.emptyDepth) {
      keyframe.depth.destroy();
    }
    keyframe.uniform.destroy();
    if (keyframe.cells !== this.emptyCells) {
      keyframe.cells.destroy();
    }
  }

  /** Indices for `quads` quads of four vertices each, shared by every draw. */
  private ensureQuadIndices(quads: number): void {
    if (quads <= this.quadIndexCapacity) return;
    const capacity = Math.max(quads, this.quadIndexCapacity * 2, 65536);
    const buffer = this.device.createBuffer({
      size: capacity * 6 * 4,
      usage: GPUBufferUsage.INDEX,
      mappedAtCreation: true,
    });
    const indices = new Uint32Array(buffer.getMappedRange());
    for (let quad = 0; quad < capacity; quad++) {
      const v = quad * 4;
      const i = quad * 6;
      indices[i] = v;
      indices[i + 1] = v + 1;
      indices[i + 2] = v + 2;
      indices[i + 3] = v + 2;
      indices[i + 4] = v + 1;
      indices[i + 5] = v + 3;
    }
    buffer.unmap();
    // A draw already encoded with the old buffer may not have run yet.
    const old = this.quadIndices;
    if (old != null) {
      void this.device.queue.onSubmittedWorkDone().then(() => old.destroy());
    }
    this.quadIndices = buffer;
    this.quadIndexCapacity = capacity;
  }

  /**
   * Draws one display frame.
   *
   * With `current` undefined the latest keyframe is drawn exactly as received.
   * Otherwise every keyframe is warped from its own camera to `current`:
   * `latest` first in priority, then `cache`, then neighbour fill.
   *
   * `onCoverage` is called later with the coverage of this frame if no earlier
   * readback is still pending.
   */
  public render(
    current: CameraModel | undefined,
    latest: DrawKeyframe,
    cache: DrawKeyframe[],
    options: RenderOptions,
    onCoverage?: (coverage: Coverage) => void,
  ): RenderInfo {
    const { device } = this;
    const { target, targetDepth } = this.ensureTargets();
    const plain = current == null || !latest.gpu.hasDepth;
    const [r, g, b] = latest.background;

    const present = new Float32Array(8);
    present.set([
      r,
      g,
      b,
      1,
      options.classMap ? 2 : options.holeViz ? 1 : 0,
      0,
      0,
      0,
    ]);
    device.queue.writeBuffer(this.presentUniform, 0, present);

    const info: RenderInfo = {
      plain,
      meshStep: 1,
      triangles: 2,
      keyframesDrawn: 1,
    };

    const draws: DrawKeyframe[] = [];
    if (plain) {
      this.writeUniform(latest, latest.camera, 0, 1, options, 0);
    } else {
      draws.push(latest, ...cache.filter((k) => k.gpu.hasDepth));
      draws.forEach((keyframe, index) => {
        const isLatest = index === 0;
        this.writeUniform(
          keyframe,
          current,
          isLatest ? 0 : CACHE_DEPTH_BIAS,
          isLatest ? 1 : 0.75,
          options,
          !isLatest ? 0 : options.neighbourFill ? 1 : 2,
        );
      });
      info.meshStep = latest.gpu.step;
      info.keyframesDrawn = draws.length;
      info.triangles = draws.reduce(
        (sum, d) => sum + (d.gpu.quadCount + d.gpu.surfelCount) * 2 + 8,
        0,
      );
    }

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          // Outside the image rectangle a plain frame is known background.
          clearValue: plain ? [r, g, b, 1] : [0, 0, 0, 0],
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: targetDepth.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    if (plain) {
      pass.setPipeline(this.blitPipeline);
      pass.setBindGroup(0, latest.gpu.bindGroup);
      pass.draw(6);
    } else {
      for (const { gpu } of draws) {
        const cached = gpu !== latest.gpu;
        pass.setBindGroup(0, gpu.bindGroup);
        if (this.quadIndices != null) {
          pass.setIndexBuffer(this.quadIndices, 'uint32');
          if (gpu.quadCount > 0) {
            pass.setPipeline(this.meshPipeline);
            pass.drawIndexed(gpu.quadCount * 6);
          }
          if (gpu.surfelCount > 0) {
            pass.setPipeline(this.surfelPipeline);
            pass.drawIndexed(gpu.surfelCount * 6);
          }
        }
        if (!cached || options.cacheEmpty) {
          pass.setPipeline(this.ringPipeline);
          pass.draw(24);
        }
      }
    }
    pass.end();

    const readCoverage = onCoverage != null && !this.statsBusy;
    if (readCoverage) {
      device.queue.writeBuffer(this.countsBuffer, 0, new Uint32Array(16));
      const compute = encoder.beginComputePass();
      compute.setPipeline(this.statsPipeline);
      compute.setBindGroup(0, this.statsBindGroup as GPUBindGroup);
      compute.dispatchWorkgroups(
        Math.ceil(target.width / 16),
        Math.ceil(target.height / 16),
      );
      compute.end();
      encoder.copyBufferToBuffer(
        this.countsBuffer,
        0,
        this.readbackBuffer,
        0,
        64,
      );
    }

    const presentPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    presentPass.setPipeline(this.presentPipeline);
    presentPass.setBindGroup(0, this.presentBindGroup as GPUBindGroup);
    presentPass.draw(3);
    presentPass.end();

    device.queue.submit([encoder.finish()]);

    if (readCoverage) {
      this.statsBusy = true;
      this.readbackBuffer
        .mapAsync(GPUMapMode.READ)
        .then(() => {
          const counts = new Uint32Array(
            this.readbackBuffer.getMappedRange().slice(0),
          );
          this.readbackBuffer.unmap();
          const total = counts.reduce((sum, count) => sum + count, 0);
          if (total > 0) {
            onCoverage({
              uncovered: counts[0] / total,
              edgeExtended: counts[1] / total,
              fillInterior: counts[2] / total,
              fillBackground: counts[4] / total,
              cacheBackground: counts[5] / total,
              cache: counts[6] / total,
              latest: counts[8] / total,
            });
          }
        })
        .finally(() => {
          this.statsBusy = false;
        });
    }

    return info;
  }

  private writeUniform(
    keyframe: DrawKeyframe,
    current: CameraModel,
    depthBias: number,
    coverageAlpha: number,
    options: RenderOptions,
    fillMode: number,
  ): void {
    const { gpu, camera, geometry, background } = keyframe;
    const depthGeometry = gpu.hasDepth ? keyframe.depthGeometry : geometry;
    const data = new ArrayBuffer(UNIFORM_SIZE);
    const f = new Float32Array(data);
    const u = new Uint32Array(data);

    f.set(mat4Multiply(current.projView, camera.zspaceToWorld), 0);

    const texelX = depthGeometry.rectWidth / gpu.depthWidth;
    const texelY = depthGeometry.rectHeight / gpu.depthHeight;
    f[16] = (depthGeometry.rectX / depthGeometry.frameWidth) * 2 - 1;
    f[17] = 1 - (depthGeometry.rectY / depthGeometry.frameHeight) * 2;
    f[18] = (texelX / depthGeometry.frameWidth) * 2;
    f[19] = -(texelY / depthGeometry.frameHeight) * 2;

    f[20] = camera.z0;
    f[21] = camera.zRange;
    f[22] = 0.5 / gpu.width;
    f[23] = 0.5 / gpu.height;

    f.set(current.linearDepth, 24);

    f[28] = camera.pixelWorldSize(depthGeometry.frameHeight) * texelY;
    f[29] = options.discontinuity;
    f[30] = depthBias;
    f[31] = coverageAlpha;

    f.set([...background, 1], 32);

    f[36] = (geometry.rectX / geometry.frameWidth) * 2 - 1;
    f[37] = 1 - (geometry.rectY / geometry.frameHeight) * 2;
    f[38] = (geometry.rectWidth / geometry.frameWidth) * 2;
    f[39] = -(geometry.rectHeight / geometry.frameHeight) * 2;

    u[40] = gpu.depthWidth;
    u[41] = gpu.depthHeight;
    u[42] = gpu.step;

    u[44] = camera.ortho ? 1 : 0;
    u[45] = fillMode;
    u[46] = gpu.quadCount * 2;
    u[47] =
      (options.smoothFill ? 1 : 0) |
      (options.extendEdges ? 2 : 0) |
      (depthBias > 0 && !options.cacheEmpty ? 4 : 0);

    this.device.queue.writeBuffer(gpu.uniform, 0, data);
  }

  private ensureTargets(): { target: GPUTexture; targetDepth: GPUTexture } {
    const width = Math.max(1, this.canvas.width);
    const height = Math.max(1, this.canvas.height);

    if (
      this.target == null ||
      this.targetDepth == null ||
      this.target.width !== width ||
      this.target.height !== height
    ) {
      this.target?.destroy();
      this.targetDepth?.destroy();
      this.target = this.device.createTexture({
        size: [width, height],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.targetDepth = this.device.createTexture({
        size: [width, height],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const view = this.target.createView();
      this.presentBindGroup = this.device.createBindGroup({
        layout: this.presentPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.presentUniform } },
          { binding: 1, resource: view },
        ],
      });
      this.statsBindGroup = this.device.createBindGroup({
        layout: this.statsPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: { buffer: this.countsBuffer } },
        ],
      });
    }
    return { target: this.target, targetDepth: this.targetDepth };
  }
}
