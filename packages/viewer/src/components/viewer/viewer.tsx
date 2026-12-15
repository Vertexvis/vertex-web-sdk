import {
  Component,
  Element,
  Event,
  EventEmitter,
  h,
  Host,
  Listen,
  Method,
  Prop,
  State,
  Watch,
} from '@stencil/core';
import { Dimensions, Point } from '@vertexvis/geometry';
import { SceneViewAPIClient } from '@vertexvis/scene-view-protos/sceneview/protos/scene_view_api_grpc_web_pb';
import { toProtoDuration, WebSocketClientImpl } from '@vertexvis/stream-api';
import {
  BasicInteractionHandler,
  BasicViewer,
  Color,
  Disposable,
  EventDispatcher,
  UUID,
} from '@vertexvis/utils';
import classnames from 'classnames';

import {
  CrossSectioningOptions,
  FeatureHighlightOptions,
  FeatureLineOptions,
  FrameType,
  PhantomOptions,
  SceneComparisonOptions,
  SelectionHighlightingOptions,
  StreamAttributes,
} from '../../interfaces';
import {
  AnnotationController,
  AnnotationState,
} from '../../lib/annotations/controller';
import { CanvasController } from '../../lib/canvases';
import {
  Config,
  parseAndValidateConfig,
  PartialConfig,
} from '../../lib/config';
import { Cursor, CursorManager } from '../../lib/cursors';
import { cssCursor } from '../../lib/dom';
import { Environment } from '../../lib/environment';
import {
  ComponentInitializationError,
  InteractionHandlerError,
  MissingJWTError,
  ViewerInitializationError,
} from '../../lib/errors';
import {
  InteractionApiOrthographic,
  InteractionApiPerspective,
} from '../../lib/interactions';
import { BaseInteractionHandler } from '../../lib/interactions/baseInteractionHandler';
import { FlyToPartKeyInteraction } from '../../lib/interactions/flyToPartKeyInteraction';
import { FlyToPositionKeyInteraction } from '../../lib/interactions/flyToPositionKeyInteraction';
import { InteractionApi } from '../../lib/interactions/interactionApi';
import { InteractionHandler } from '../../lib/interactions/interactionHandler';
import { KeyInteraction } from '../../lib/interactions/keyInteraction';
import { MouseInteractionHandler } from '../../lib/interactions/mouseInteractionHandler';
import { MultiPointerInteractionHandler } from '../../lib/interactions/multiPointerInteractionHandler';
import { PointerInteractionHandler } from '../../lib/interactions/pointerInteractionHandler';
import { TapEventDetails } from '../../lib/interactions/tapEventDetails';
import { TapInteractionHandler } from '../../lib/interactions/tapInteractionHandler';
import { TouchInteractionHandler } from '../../lib/interactions/touchInteractionHandler';
import { fromPbFrameOrThrow, toPbCameraTypeOrThrow } from '../../lib/mappers';
import { paintTime, Timing } from '../../lib/meters';
import { ModelViewController } from '../../lib/model-views/controller';
import { PmiController } from '../../lib/pmi';
import {
  CanvasRenderer,
  createCanvasRenderer,
  measureCanvasRenderer,
} from '../../lib/rendering';
import { SceneItemController } from '../../lib/scene-items/controller';
import { Scene } from '../../lib/scenes/scene';
import { writeDOM } from '../../lib/stencil';
import {
  getStorageEntry,
  StorageKeys,
  upsertStorageEntry,
} from '../../lib/storage';
import {
  Connected,
  Connecting,
  ConnectionFailed,
  Disconnected,
  ViewerStreamState,
} from '../../lib/stream/state';
import { ViewerStream } from '../../lib/stream/stream';
import {
  FrameCamera,
  Orientation,
  SceneViewSummary,
  StencilBufferManager,
  Viewport,
} from '../../lib/types';
import { Frame } from '../../lib/types/frame';
import { FrameCameraType } from '../../lib/types/frameCamera';
import { VisibilityObserver } from '../../lib/visibilityObserver';
import {
  DEFAULT_VIEWER_SCENE_WAIT_MS,
  getElementBoundingClientRect,
  getElementPropertyValue,
} from './utils';

interface ConnectedStatus {
  jwt: string;
  status: 'connected';
}

interface ConnectingStatus {
  status: 'connecting';
}

interface DisconnectedStatus {
  status: 'disconnected';
}

interface ConnectionFailedStatus {
  status: 'connection-failed';
  errorMessage: string;
}

export interface LoadOptions {
  cameraType?: FrameCameraType;
}

/**
 * Internal state values for the component. Used to preserve values across live
 * reload refreshes.
 */
interface StateMap {
  streamWorldOrientation?: Orientation;
  cursorManager: CursorManager;
  interactionTarget?: HTMLElement;
  streamState: ViewerStreamState;
  streamListeners?: Disposable;
  depthBuffersOverrideForAnnotations?: boolean;
}

/** @internal */
export type ConnectionStatus =
  | ConnectingStatus
  | ConnectedStatus
  | DisconnectedStatus
  | ConnectionFailedStatus;

/**
 * @slot retry - A slot that replaces the default Retry button displayed when
 * the viewer fails to connect. If slotted, the element is expected to handle
 * the logic to reload the viewer.
 *
 * @slot - Children to be rendered as a sibling of the rendered canvas for the viewer.
 */
@Component({
  tag: 'vertex-viewer',
  styleUrl: 'viewer.css',
  shadow: true,
})
export class Viewer implements BasicViewer {
  @Element() private hostElement!: HTMLVertexViewerElement;

  /**
   * A URN of the scene resource to load when the component is mounted in the
   * DOM tree. The specified resource is a URN in the following format:
   *
   *  * `urn:vertex:scene:<sceneid>`
   */
  @Prop() public src?: string;

  /**
   * The Client ID associated with your Vertex Application.
   */
  @Prop() public clientId?: string;

  /**
   * Property used for internals or testing.
   *
   * @internal
   */
  @Prop({ mutable: true }) public deviceId?: string;

  /**
   * An object or JSON encoded string that defines configuration settings for
   * the viewer.
   */
  @Prop() public config?: PartialConfig | string;

  /**
   * Sets the default environment for the viewer. This setting is used for
   * auto-configuring network hosts.
   *
   * Use the `config` property for manually setting hosts.
   *
   * @see Viewer.config
   */
  @Prop() public configEnv: Environment = 'platprod';

  /**
   * @internal
   */
  @Prop({ mutable: true }) public resolvedConfig?: Config;

  /**
   * Enables or disables the default mouse and touch interactions provided by
   * the viewer. Enabled by default.
   */
  @Prop() public cameraControls = true;

  /**
   * The type of camera model to represent the scene with. Can be either
   * `perspective` or `orthographic`, and defaults to `perspective`.
   */
  @Prop({ mutable: true, reflect: true }) public cameraType: FrameCameraType =
    'perspective';

  /**
   * Enables or disables the default keyboard shortcut interactions provided by
   * the viewer. Enabled by default, requires `cameraControls` being enabled.
   *
   */
  @Prop() public keyboardControls = true;

  /**
   * Sets the rotation interaction behavior. True by default.
   *
   * When rotateAroundTapPoint is true and the user clicks on geometry, then the model will rotate
   * around the point that was clicked. When rotateAroundTapPoint is true and the user clicks
   * in empty space (not on geometry), then the model will rotate around the center of the viewport.
   *
   * When rotateAroundTapPoint is false, then the model will always rotate around the center of the viewport.
   */
  @Prop() public rotateAroundTapPoint = true;

  /**
   * A token that can be used to make API calls to other Vertex services.
   *
   * @internal
   */
  @Prop({ mutable: true }) public token?: string;

  /**
   * Specifies when a depth buffer is requested from rendering. Possible values
   * are:
   *
   *  * `undefined`: A depth buffer is never requested.
   *  * `final`: A depth buffer is only requested on the final frame.
   *  * `all`: A depth buffer is requested for every frame.
   *
   * Depth buffers can increase the amount of data that's sent to a client and
   * can impact rendering performance. Values of `undefined` or `final` should
   * be used when needing the highest rendering performance. Some features,
   * like measurement and pins, require that depth buffers are requested and
   * will override an 'undefined' value when the feature is active.
   */
  @Prop() public depthBuffers?: FrameType;

  /**
   * Specifies how phantom parts should appear.
   * The opacity must be between 0 and 1, where 0 is completely hidden and 1 is completely visible.
   */
  @Prop({ attribute: null })
  public phantom?: PhantomOptions = { opacity: 0.1 };

  /**
   * Specifies whether to use the default lights for the scene. When false, default
   * lights are used. When true, no default lights are used, and the lights must
   * be specified separately.
   */
  @Prop() public noDefaultLights = false;

  /**
   * Specifies whether to enable temporal refinement of still images.
   */
  @Prop() public enableTemporalRefinement = true;

  /**
   * Specifies experimental rendering options. For Vertex use only.
   *
   * @internal
   */
  @Prop() public experimentalRenderingOptions = '';

  /**
   * Specifies if and how to render feature lines.
   */
  @Prop({ attribute: null }) public featureLines?: FeatureLineOptions;

  /**
   * Specifies the halo selection properties.
   * Parameter notes:
   *  * lineWidth values supported currently are 0-5. This width is currently the value x2. For example, 1 will have a pixel width of 2.
   *  * color is optional. This will be the color of the selected items in the viewer.
   *  * opacity is also optional. The opacity will be applied to everything selected besides the highlighted outer line.
   */
  @Prop({ attribute: null })
  public selectionHighlighting?: SelectionHighlightingOptions;

  /**
   * Specifies how selected features should be highlighted.
   */
  @Prop({ attribute: null })
  public featureHighlighting?: FeatureHighlightOptions;

  /**
   * Specifies if and how to compare to another scene
   */
  @Prop({ attribute: null })
  public sceneComparison?: SceneComparisonOptions;

  /**
   * Specifies options related to presentation of cross-sections.
   * Defaults to showing the cross-section with an end cap that matches the part color.
   */
  @Prop({ attribute: null })
  public crossSectioning?: CrossSectioningOptions = {
    endCapEnabled: true,
    endCapColor: undefined,
  };

  /**
   * Specifies when a feature map is returned from rendering. Feature maps
   * include information about the surfaces, edges and cross-sections that are
   * in a frame.
   *
   * Possible values are:
   *
   *  * `undefined`: A feature map is never requested.
   *  * `final`: A feature map is only requested on the final frame.
   *  * `all`: A feature map is requested for every frame.
   *
   * Feature maps can increase the amount of data that's sent to a client and
   * can impact rendering performance. Values of `undefined` or `final` should
   * be used when needing the highest rendering performance.
   */
  @Prop() public featureMaps?: FrameType;

  /**
   * An optional value that will debounce frame updates when resizing
   * this viewer element.
   */
  @Prop() public resizeDebounce = 100;

  /**
   * The last frame that was received, which can be used to inspect the scene
   * and camera information.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public frame: Frame | undefined;

  /**
   * @internal
   */
  @Prop({ mutable: true }) public stream?: ViewerStream;

  /**
   * @internal
   */
  @Prop({ mutable: true })
  public stencilBuffer?: StencilBufferManager;

  /**
   * Represents the current viewport of the viewer. The viewport represents the
   * dimensions of the canvas where a frame is rendered. It contains methods for
   * translating between viewport coordinates, frame coordinates and world
   * coordinates.
   */
  @Prop({ mutable: true })
  public viewport: Viewport = Viewport.fromDimensions(Dimensions.create(0, 0));

  /**
   * The annotation controller for accessing annotations associated with the
   * scene view.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public annotations: AnnotationController | undefined;

  /**
   * The controller for accessing model views associated with the scene view.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public modelViews: ModelViewController | undefined;

  /**
   * The controller for accessing and viewing PMI.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public pmi: PmiController | undefined;

  /**
   * The controller for accessing and viewing SceneItems.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public sceneItems: SceneItemController | undefined;

  /**
   * The controller for accessing canvases and their associated markup.
   *
   * @readonly
   */
  @Prop({ mutable: true }) public canvases: CanvasController | undefined;

  /**
   * Experimental flag indicating that connections to Vertex should be established
   * if the viewer is initially hidden through its own style or computed style, or
   * has not been scrolled into view.
   *
   * *Caution:* Setting this flag can result in reduced performance,
   * and should generally not be used in a production setting.
   */
  @Prop()
  public experimentalSkipVisibilityCheck = false;

  /**
   * Emits an event whenever the user taps or clicks a location in the viewer.
   * The event includes the location of the tap or click.
   *
   * This event can be used in combination with the {@link scene} method
   * to query for items at the point of the tap.
   *
   * @see {@link Scene.raycaster Scene.raycaster} for more information.
   */
  @Event() public tap!: EventEmitter<TapEventDetails>;

  /**
   * Emits an event whenever the user double taps or clicks a location in the viewer.
   * The event includes the location of the first tap or click.
   */
  @Event() public doubletap!: EventEmitter<TapEventDetails>;

  /**
   * Emits an event whenever the user taps or clicks a location in the viewer and the
   * configured amount of time passes without receiving a mouseup or touchend.
   * The event includes the location of the tap or click.
   */
  @Event() public longpress!: EventEmitter<TapEventDetails>;

  /**
   * Emits an event when a frame has been received by the viewer. The event
   * will include details about the drawn frame, such as the `Scene` information
   * related to the scene.
   */
  @Event() public frameReceived!: EventEmitter<Frame>;

  /**
   * Emits an event when a frame has been drawn to the viewer's canvas. The event
   * will include details about the drawn frame, such as the `Scene` information
   * related to the scene.
   */
  @Event() public frameDrawn!: EventEmitter<Frame>;

  /**
   * Emits an event when a provided oauth2 token is about to expire, or is about to expire,
   * causing issues with establishing a websocket connection, or performing API calls.
   *
   * @deprecated Token refresh is handled automatically internally; no replacement is needed
   */
  @Event() public tokenExpired!: EventEmitter<void>;

  /**
   * Emits an event when the connection status changes for the viewer
   */
  @Event() public connectionChange!: EventEmitter<ConnectionStatus>;

  /**
   * Emits an event when the scene is ready to be interacted with.
   */
  @Event() public sceneReady!: EventEmitter<void>;

  /**
   * Emits an event when a frame is received with a different scene attribute.
   */
  @Event() public sceneChanged!: EventEmitter<void>;

  /**
   * Emits an event when the user has started an interaction.
   */
  @Event() public interactionStarted!: EventEmitter<void>;

  /**
   * Emits an event when the user has finished an interaction.
   */
  @Event() public interactionFinished!: EventEmitter<void>;

  /**
   * Emits an event when the camera type changes.
   */
  @Event() public cameraTypeChanged!: EventEmitter<FrameCameraType>;

  /**
   * Emits an event when the state for annotation changes.
   */
  @Event() public annotationStateChanged!: EventEmitter<AnnotationState>;

  /**
   * Used for internals or testing.
   *
   * @internal
   */
  @Event() public deviceIdChange!: EventEmitter<string>;

  @Event() public dimensionschange!: EventEmitter<Dimensions.Dimensions>;

  @State() private dimensions?: Dimensions.Dimensions;
  @State() private hostDimensions?: Dimensions.Dimensions;
  @State() private errorMessage?: string;

  @State() private cursor?: Cursor;

  /**
   * This stores internal state that you want to preserve across live-reloads,
   * but shouldn't trigger a refresh if the data changes. Marking this with
   * @State to allow to preserve state across live-reloads.
   */
  @State() private stateMap: StateMap = {
    cursorManager: new CursorManager(),
    streamState: { type: 'disconnected' },
  };

  private viewerContainerElement?: HTMLElement;
  private canvasContainerElement?: HTMLElement;
  private canvasElement?: HTMLCanvasElement;

  private canvasRenderer!: CanvasRenderer;

  private mutationObserver?: MutationObserver;
  private styleObserver?: MutationObserver;
  private resizeObserver?: ResizeObserver;
  private visibilityObserver?: VisibilityObserver;
  private isResizing?: boolean;
  private isResizeUpdate?: boolean;
  private isVisible = false;

  private resizeTimer?: ReturnType<typeof setTimeout>;
  private streamAttributesUpdateTimer?: ReturnType<typeof setTimeout>;
  private frameRenderVersion = 0;
  private loadVersion = 0;

  private interactionHandlers: InteractionHandler[] = [];
  private defaultInteractionHandlerDisposables: Array<Disposable> = [];
  private tapHandlerDisposable?: Disposable;
  private interactionApi!: InteractionApi;
  private tapKeyInteractions: KeyInteraction<TapEventDetails>[] = [];
  private defaultTapKeyInteractions: KeyInteraction<TapEventDetails>[] = [];
  private baseInteractionHandler?: BaseInteractionHandler;

  private internalFrameDrawnDispatcher = new EventDispatcher<Frame>();

  public constructor() {
    this.handleElementResize = this.handleElementResize.bind(this);
    this.handleVisibilityChange = this.handleVisibilityChange.bind(this);
  }

  /**
   * @ignore
   */
  protected connectedCallback(): void {
    this.stencilBuffer ??= new StencilBufferManager(this.hostElement);

    this.visibilityObserver = new VisibilityObserver(
      this.handleVisibilityChange,
    );
    this.isVisible = this.visibilityObserver.isVisible(this.hostElement);

    if (!this.isVisible) {
      this.visibilityObserver?.observe(this.hostElement);
    }

    this.stream?.resume();
  }

  /**
   * @ignore
   */
  protected componentWillLoad(): void {
    this.updateResolvedConfig();
    this.calculateComponentDimensions();

    this.resizeObserver = new ResizeObserver(this.handleElementResize);
    this.registerSlotChangeListeners();

    const config = this.getResolvedConfig();
    const client = new SceneViewAPIClient(config.network.sceneViewHost);

    this.annotations = new AnnotationController(
      client,
      () => this.token,
      () => this.deviceId,
    );
    this.annotations.onStateChange.on((state: AnnotationState) => {
      this.annotationStateChanged.emit(state);

      const numberOfAnnotationSets = Object.keys(state.annotations).length;
      this.handleAnnotationSetsChange(numberOfAnnotationSets);
    });

    this.stream =
      this.stream ??
      new ViewerStream(new WebSocketClientImpl(), {
        loggingEnabled: config.flags.logWsMessages,
        enableTemporalRefinement: this.enableTemporalRefinement,
      });
    this.addStreamListeners();

    this.modelViews = new ModelViewController(
      client,
      this.stream,
      () => this.token,
      () => this.deviceId,
    );

    this.pmi = new PmiController(
      client,
      () => this.token,
      () => this.deviceId,
    );

    this.sceneItems = new SceneItemController(
      client,
      () => this.token,
      () => this.deviceId,
    );

    this.canvases = new CanvasController(
      client,
      () => this.token,
      () => this.deviceId,
    );

    this.updateStreamAttributes();
    this.stateMap.cursorManager.onChanged.on(() => this.handleCursorChanged());
  }

  /**
   * @ignore
   */
  protected async componentDidLoad(): Promise<void> {
    this.interactionApi = this.createInteractionApi();
    this.isVisible =
      this.visibilityObserver?.isVisible(this.hostElement) ?? true;

    if (this.canvasContainerElement != null) {
      this.resizeObserver?.observe(this.canvasContainerElement);
    }

    this.loadOrResumeStream().catch((e) => {
      console.error('Error loading scene', e);
    });

    await this.initializeDefaultInteractionHandlers();
    this.injectViewerApi();
  }

  /**
   * @ignore
   */
  protected disconnectedCallback(): void {
    this.visibilityObserver?.disconnect();
    this.annotations?.disconnect();

    this.stream?.pause();
  }

  /**
   * @ignore
   */
  protected render(): h.JSX.IntrinsicElements {
    return (
      <Host>
        <div
          ref={(ref) => (this.viewerContainerElement = ref)}
          class="viewer-container"
          style={{ cursor: cssCursor(this.cursor ?? '') }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div
            ref={(ref) => (this.canvasContainerElement = ref)}
            class={classnames('canvas-container', {
              'enable-pointer-events ': window.PointerEvent != null,
            })}
          >
            <canvas
              ref={(ref) => {
                this.canvasElement = ref;
                this.stateMap.interactionTarget = ref;
              }}
              class="canvas"
            ></canvas>
            {this.errorMessage != null ? (
              <div class="error-message-wrapper" role="alert">
                <span class="error-message">{this.errorMessage}</span>
                <slot name="retry">
                  <button
                    class="button button-secondary"
                    type="button"
                    onClick={this.handleRetry}
                  >
                    Retry
                  </button>
                </slot>
              </div>
            ) : null}
          </div>
          <slot></slot>
        </div>
      </Host>
    );
  }

  /**
   * @internal
   */
  @Method()
  public async dispatchFrameDrawn(frame: Frame): Promise<void> {
    this.frame = frame;
    this.internalFrameDrawnDispatcher.emit(frame);
    this.frameDrawn.emit(frame);
  }

  /**
   * Registers and initializes an interaction handler with the viewer. Returns a
   * `Disposable` that should be used to deregister the interaction handler.
   *
   * `InteractionHandler`s are used to build custom mouse and touch interactions
   * for the viewer. Use `<vertex-viewer camera-controls="false" />` to disable
   * the default camera controls provided by the viewer.
   *
   * @example
   * ```
   * class CustomInteractionHandler extends InteractionHandler {
   *   private element: HTMLElement;
   *   private api: InteractionApi;
   *
   *   public dispose(): void {
   *     this.element.removeEventListener('click', this.handleElementClick);
   *   }
   *
   *   public initialize(element: HTMLElement, api: InteractionApi): void {
   *     this.api = api;
   *     this.element = element;
   *     this.element.addEventListener('click', this.handleElementClick);
   *   }
   *
   *   private handleElementClick = (event: MouseEvent) => {
   *     api.tap({ x: event.clientX, y: event.clientY });
   *   }
   * }
   *
   * const viewer = document.querySelector("vertex-viewer");
   * viewer.registerInteractionHandler(new CustomInteractionHandler);
   * ```
   *
   * @param interactionHandler The interaction handler to register.
   * @returns {Promise<void>} A promise containing the disposable to use to
   *  deregister the handler.
   */
  @Method()
  public async registerInteractionHandler(
    interactionHandler: InteractionHandler,
  ): Promise<Disposable> {
    this.interactionHandlers.push(interactionHandler);
    this.initializeInteractionHandler(interactionHandler);
    return {
      dispose: () => {
        const index = this.interactionHandlers.indexOf(interactionHandler);
        if (index !== -1) {
          this.interactionHandlers[index].dispose();
          this.interactionHandlers.splice(index, 1);
        }
      },
    };
  }

  /**
   * Registers and initializes an interaction handler with the viewer. Returns a
   * `Disposable` that should be used to deregister the interaction handler.
   *
   * `InteractionHandler`s are used to build custom mouse and touch interactions
   * for the viewer. Use `<vertex-viewer camera-controls="false" />` to disable
   * the default camera controls provided by the viewer.
   *
   * @example
   * ```
   * class CustomInteractionHandler extends InteractionHandler {
   *   private element: HTMLElement;
   *   private api: InteractionApi;
   *
   *   public dispose(): void {
   *     this.element.removeEventListener('click', this.handleElementClick);
   *   }
   *
   *   public initialize(element: HTMLElement, api: InteractionApi): void {
   *     this.api = api;
   *     this.element = element;
   *     this.element.addEventListener('click', this.handleElementClick);
   *   }
   *
   *   private handleElementClick = (event: MouseEvent) => {
   *     api.tap({ x: event.clientX, y: event.clientY });
   *   }
   * }
   *
   * const viewer = document.querySelector("vertex-viewer");
   * viewer.registerInteractionHandler(new CustomInteractionHandler);
   * ```
   *
   * @param interactionHandler The interaction handler to register.
   * @returns {Promise<void>} A promise containing the disposable to use to
   *  deregister the handler.
   */
  @Method()
  public async registerBasicInteractionHandler(
    interactionHandler: BasicInteractionHandler,
  ): Promise<Disposable> {
    this.interactionHandlers.push(interactionHandler);
    this.initializeBasicInteractionHandler(interactionHandler);
    return {
      dispose: () => {
        const index = this.interactionHandlers.indexOf(interactionHandler);
        if (index !== -1) {
          this.interactionHandlers[index].dispose();
          this.interactionHandlers.splice(index, 1);
        }
      },
    };
  }

  /**
   * Registers a key interaction to be invoked when a specific set of
   * keys are pressed during a `tap` event.
   *
   * `KeyInteraction`s are used to build custom keyboard shortcuts for the
   * viewer using the current state of they keyboard to determine whether
   * the `fn` should be invoked. Use `<vertex-viewer keyboard-controls="false" />`
   * to disable the default keyboard shortcuts provided by the viewer.
   *
   * @example
   * ```
   * class CustomKeyboardInteraction extends KeyInteraction<TapEventDetails> {
   *   constructor(private viewer: HTMLVertexViewerElement) {}
   *
   *   public predicate(keyState: KeyState): boolean {
   *     return keyState['Alt'];
   *   }
   *
   *   public async fn(event: TapEventDetails) {
   *     const scene = await this.viewer.scene();
   *     const result = await scene.raycaster().hitItems(event.position);
   *
   *     if (result.hits.length > 0) {
   *       await scene
   *         .camera()
   *         .fitTo(q => q.withItemId(result.hits[0].itemId))
   *         .render();
   *     }
   *   }
   * }
   * ```
   *
   * @param keyInteraction - The `KeyInteraction` to register.
   */
  @Method()
  public async registerTapKeyInteraction(
    keyInteraction: KeyInteraction<TapEventDetails>,
  ): Promise<void> {
    this.tapKeyInteractions = [...this.tapKeyInteractions, keyInteraction];
  }

  /**
   * The HTML element that will handle interaction events from the user. Used by
   * components to listen for interaction events from the same element as the
   * viewer. Note, this property maybe removed in the future when refactoring
   * our interaction handling.
   *
   * @internal
   * @deprecated Use `InteractionHandler`.
   */
  @Method()
  public async getInteractionTarget_DEPRECATED(): Promise<HTMLElement> {
    if (this.stateMap.interactionTarget != null) {
      return this.stateMap.interactionTarget;
    } else throw new Error('Interaction target is undefined.');
  }

  /**
   * Adds a cursor to the viewer, and displays it if the cursor has the highest
   * priority.
   *
   * Cursors are managed as a prioritized list. A cursor is displayed if it has
   * the highest priority or if the cursor is the most recently added cursor in
   * the set of cursors with the same priority.
   *
   * To remove a cursor, call `dispose()` on the returned disposable.
   *
   * @param cursor The cursor to add.
   * @param priority The priority of the cursor.
   * @returns A disposable that can be used to remove the cursor.
   * @see See {@link CursorManager} for constants to pass to `priority`.
   */
  @Method()
  public async addCursor(
    cursor: Cursor,
    priority?: number,
  ): Promise<Disposable> {
    return this.stateMap.cursorManager.add(cursor, priority);
  }

  @Method()
  public async getInteractionHandlers(): Promise<InteractionHandler[]> {
    return this.interactionHandlers;
  }

  /**
   * @internal
   * @ignore
   */
  @Method()
  public async getKeyInteractions(): Promise<
    KeyInteraction<TapEventDetails>[]
  > {
    return this.tapKeyInteractions;
  }

  @Method()
  public async getBaseInteractionHandler(): Promise<
    BaseInteractionHandler | undefined
  > {
    return this.baseInteractionHandler;
  }

  /**
   * @deprecated Use `token`.
   */
  @Method()
  public async getJwt(): Promise<string | undefined> {
    return this.token;
  }

  @Watch('src')
  public handleSrcChanged(src: string | undefined): void {
    if (src != null) {
      this.load(src, { cameraType: this.cameraType });
    } else {
      this.unload();
    }
  }

  /**
   * @ignore
   */
  @Watch('cameraControls')
  protected handleCameraControlsChanged(): void {
    this.initializeDefaultCameraInteractionHandlers();
  }

  /**
   * @ignore
   */
  @Watch('keyboardControls')
  protected handleKeyboardControlsChanged(): void {
    this.initializeDefaultKeyboardInteractionHandlers();
  }

  /**
   * @ignore
   */
  @Watch('rotateAroundTapPoint')
  protected handleRotateAboutTapPointChanged(): void {
    this.updateStreamAttributes();
    if (this.rotateAroundTapPoint) {
      this.baseInteractionHandler?.setPrimaryInteractionType('rotate-point');
    } else {
      this.baseInteractionHandler?.setPrimaryInteractionType('rotate');
    }
  }

  @Watch('cameraType')
  protected handleCameraTypeChanged(
    updatedCameraType: string,
    previousCameraType: string,
  ): void {
    if (updatedCameraType !== previousCameraType) {
      this.updateCameraType();
    }
  }

  /**
   * @ignore
   */
  @Watch('crossSectioning')
  @Watch('depthBuffers')
  @Watch('experimentalRenderingOptions')
  @Watch('featureHighlighting')
  @Watch('featureLines')
  @Watch('featureMaps')
  @Watch('noDefaultLights')
  @Watch('phantom')
  @Watch('sceneComparison')
  @Watch('selectionHighlighting')
  protected handleStreamAttributesChanged(): void {
    this.handleUpdateStreamAttributesWithTimer();
  }

  // Group stream attribute changes happening in quick succession to
  // ensure the correct attributes are applied to the stream
  private handleUpdateStreamAttributesWithTimer = (): void => {
    const streamAttributesUpdateThrottleInMilliseconds = 50;

    if (this.streamAttributesUpdateTimer == null) {
      this.streamAttributesUpdateTimer = setTimeout(() => {
        this.streamAttributesUpdateTimer = undefined;
        this.updateStreamAttributes();
      }, streamAttributesUpdateThrottleInMilliseconds);
    }
  };

  /**
   * @ignore
   */
  @Watch('enableTemporalRefinement')
  protected handleEnableTemporalRefinementChanged(): void {
    this.updateEnableTemporalRefinement();
  }

  /**
   * @ignore
   */
  @Watch('config')
  protected handleConfigChanged(): void {
    this.updateResolvedConfig();
  }

  /**
   * @ignore
   */
  @Watch('configEnv')
  protected handleConfigEnvChanged(): void {
    this.updateResolvedConfig();
  }

  /**
   * Loads the given scene into the viewer and return a `Promise` that
   * resolves when the scene has been loaded. The specified scene is
   * provided as a URN in the following format:
   *
   *  * `urn:vertex:scene:<sceneid>`
   *
   * @param urn The URN of the resource to load.
   * @param options Optional configurations when loading the scene.
   *    cameraType (Optional) The camera type to load. If not included, the default camera type for the resource will be used.
   */
  @Method()
  public async load(urn: string, options?: LoadOptions): Promise<void> {
    const loadVersion = ++this.loadVersion;
    const shouldLoadBasedOnVisibility =
      this.experimentalSkipVisibilityCheck || this.isVisible;

    if (!shouldLoadBasedOnVisibility) {
      console.debug(
        'Detected the viewer is hidden. Delaying load until visible.',
      );

      return;
    }

    if (this.stream != null && this.dimensions != null) {
      const { EXPERIMENTAL_annotationPollingIntervalInMs } =
        this.getResolvedConfig();

      this.calculateComponentDimensions();

      this.stream.update({
        streamAttributes: this.getStreamAttributes(),
        config: parseAndValidateConfig(this.configEnv, this.config),
        dimensions: this.dimensions,
        frameBgColor: this.getBackgroundColor(),
      });
      const state = await this.stream?.load(
        urn,
        this.clientId,
        this.getDeviceId(),
        this.getResolvedConfig(),
        options?.cameraType,
      );

      if (state.type === 'connected' && loadVersion === this.loadVersion) {
        this.sceneReady.emit();

        if (EXPERIMENTAL_annotationPollingIntervalInMs !== undefined) {
          this.annotations?.connect(EXPERIMENTAL_annotationPollingIntervalInMs);
        }
      }
    } else {
      throw new ViewerInitializationError(
        'Cannot load scene. Viewer has not been initialized.',
      );
    }
  }

  /**
   * Disconnects the websocket and removes any internal state associated with
   * the scene.
   */
  @Method()
  public async unload(): Promise<void> {
    this.loadVersion += 1;
    if (this.stream != null) {
      this.frameRenderVersion += 1;
      this.annotations?.disconnect();
      this.stream.disconnect();

      this.frame = undefined;
      this.errorMessage = undefined;
    }

    if (this.canvasElement != null) {
      const context = this.canvasElement.getContext('2d');
      if (context != null) {
        context.clearRect(
          0,
          0,
          this.canvasElement.width,
          this.canvasElement.height,
        );
      }
    }
  }

  /**
   * Disconnects the websocket and clears the internal state associated with
   * the scene before reconnecting to the same scene.
   */
  @Method()
  public async reload(): Promise<void> {
    if (this.src != null) {
      await this.unload();
      await this.load(this.src, { cameraType: this.cameraType });
    }
  }

  /**
   * Returns an object that is used to perform operations on the `Scene` that's
   * currently being viewed. These operations include updating items,
   * positioning the camera and performing hit tests.
   */
  @Method()
  public async scene(): Promise<Scene> {
    return this.createScene();
  }

  /**
   * Returns `true` indicating that the scene is ready to be interacted with.
   */
  @Method()
  public async isSceneReady(): Promise<boolean> {
    return this.stateMap.streamState.type === 'connected';
  }

  @Listen('tap')
  private async handleTapEvent(
    event: CustomEvent<TapEventDetails>,
  ): Promise<void> {
    this.tapKeyInteractions
      .filter((i) => i.predicate(event.detail))
      .forEach((i) => i.fn(event.detail));
  }

  private emitConnectionChange(status: ConnectionStatus): void {
    if (status.status === 'connected') {
      if (status.jwt.length === 0) {
        throw new MissingJWTError('JWT is empty');
      }
    }

    if (!this.hostElement.isConnected) {
      return;
    }

    this.connectionChange.emit(status);
  }

  private handleElementResize(entries: ResizeObserverEntry[]): void {
    const dimensionsHaveChanged =
      entries.length > 0 &&
      this.dimensions != null &&
      !Dimensions.isEqual(entries[0].contentRect, this.viewport);

    if (dimensionsHaveChanged) {
      if (this.resizeTimer != null) {
        clearTimeout(this.resizeTimer);
        this.resizeTimer = undefined;
      }

      if (!this.isResizing) {
        this.resizeTimer = setTimeout(() => {
          this.isResizing = true;
          this.isResizeUpdate = true;
          this.recalculateComponentDimensions();
        }, this.resizeDebounce);
      }
    }
  }

  private handleVisibilityChange(visible: boolean): void {
    this.isVisible = visible;

    if (this.isVisible) {
      this.visibilityObserver?.disconnect();

      this.loadOrResumeStream();
    }
  }

  private async loadOrResumeStream(): Promise<void> {
    const streamPaused = this.stream?.isPaused() ?? false;

    if (this.src != null && !streamPaused) {
      await this.load(this.src, { cameraType: this.cameraType });
    } else if (streamPaused) {
      this.stream?.resume();
    }
  }

  private registerSlotChangeListeners(): void {
    this.mutationObserver = new MutationObserver((_) => this.injectViewerApi());
    this.mutationObserver.observe(this.hostElement, {
      childList: true,
      subtree: true,
    });

    this.styleObserver = new MutationObserver((_) => this.syncViewerStyles());
    this.styleObserver.observe(this.hostElement, {
      attributes: true,
      attributeFilter: ['style'],
    });
  }

  private injectViewerApi(): void {
    function queryChildren(el: Element): HTMLElement[] {
      return Array.from(el.querySelectorAll('*'));
    }

    const children = queryChildren(this.hostElement);

    children
      .filter((node) => node.nodeName.startsWith('VERTEX-'))
      .reduce(
        (elements, element) => [
          ...elements,
          element,
          ...queryChildren(element),
        ],
        [] as Element[],
      )
      .forEach((node) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (node as any).viewer = this.hostElement;
      });
  }

  private syncViewerStyles(): void {
    const backgroundColor = this.getBackgroundColor();

    this.stream?.update({
      frameBgColor: backgroundColor,
      streamAttributes: this.getStreamAttributes(),
    });
  }

  private calculateComponentDimensions(): void {
    const maxPixelCount = 2073600;
    const bounds = this.getBounds();
    if (bounds?.width != null && bounds?.height != null) {
      const measuredViewport = Dimensions.create(bounds.width, bounds.height);
      const trimmedViewport = Dimensions.scaleFit(
        maxPixelCount,
        measuredViewport,
      );

      this.hostDimensions = measuredViewport;
      this.dimensions =
        trimmedViewport != null
          ? Dimensions.create(trimmedViewport.width, trimmedViewport.height)
          : undefined;
      this.viewport = Viewport.fromDimensions(
        this.getCanvasDimensions() ?? Dimensions.create(0, 0),
      );
    }
  }

  private recalculateComponentDimensions(): void {
    if (this.isResizing) {
      this.calculateComponentDimensions();
      this.isResizing = false;

      if (this.stream?.getState().type === 'connected') {
        this.updateDimensions(this.dimensions);
      }
    }
  }

  private reportPerformance(timings: Timing[]): void {
    if (this.stateMap.streamState.type === 'connected') {
      const payload = {
        timings: timings.map((t) => ({
          receiveToPaintDuration: toProtoDuration(t.duration),
        })),
      };
      this.getStream().recordPerformance(payload, false);
    }
  }

  private addStreamListeners(): void {
    this.stateMap.streamListeners = this.getStream().stateChanged.on((s) => {
      this.handleStreamStateChanged(this.stateMap.streamState, s);
    });
  }

  private handleStreamStateChanged(
    previous: ViewerStreamState,
    state: ViewerStreamState,
  ): void {
    this.stateMap.streamState = state;

    if (state.type === 'connecting') {
      this.handleConnecting(previous, state);
    } else if (state.type === 'connected') {
      this.handleConnected(previous, state);
    } else if (state.type === 'connection-failed') {
      this.handleConnectionFailed(previous, state);
    } else if (state.type === 'disconnected') {
      this.handleDisconnected(previous, state);
    }
  }

  private handleConnecting(
    previous: ViewerStreamState,
    state: Connecting,
  ): void {
    if (previous.type !== 'connecting') {
      this.token = undefined;
      this.errorMessage = undefined;
      this.emitConnectionChange({ status: 'connecting' });
    }
  }

  private handleConnected(previous: ViewerStreamState, state: Connected): void {
    this.token = state.token.token;

    if (previous.type !== 'connected') {
      this.errorMessage = undefined;
      this.canvasRenderer = measureCanvasRenderer(
        paintTime,
        createCanvasRenderer(),
        this.getResolvedConfig().flags.logFrameRate,
        (timings) => this.reportPerformance(timings),
      );
      this.emitConnectionChange({
        status: 'connected',
        jwt: state.token.token,
      });
      this.deviceIdChange.emit(state.deviceId);
    }

    if (this.frame?.getId() !== state.frame.getId()) {
      this.updateFrame(state.frame);
    }

    this.updateDimensions(this.dimensions);
  }

  private handleConnectionFailed(
    previous: ViewerStreamState,
    state: ConnectionFailed,
  ): void {
    if (previous.type !== 'connection-failed') {
      this.token = undefined;
      this.errorMessage = state.message;
      this.emitConnectionChange({
        status: 'connection-failed',
        errorMessage: state.message,
      });
    }
  }

  private handleDisconnected(
    previous: ViewerStreamState,
    state: Disconnected,
  ): void {
    if (previous.type !== 'disconnected') {
      this.token = undefined;
      this.errorMessage = undefined;
      this.emitConnectionChange({ status: 'disconnected' });
    }
  }

  private handleRetry = (): void => {
    this.reload().catch((e) => {
      console.error('Error reloading scene', e);
    });
  };

  private updateDimensions(dimensions?: Dimensions.Dimensions): void {
    this.stream?.update({ dimensions });
    this.dimensionschange.emit(dimensions);
  }

  private async updateFrame(frame: Frame): Promise<void> {
    const canvasDimensions = this.getCanvasDimensions();
    const frameRenderVersion = this.frameRenderVersion;

    if (
      this.canvasElement != null &&
      canvasDimensions != null &&
      this.frame?.getId() !== frame.getId()
    ) {
      const canvas = this.canvasElement.getContext('2d');
      if (canvas != null) {
        const previousFrame = this.frame;
        this.frame = SceneViewSummary.copySummaryIfInvalid(
          frame,
          previousFrame,
        );

        this.updateInteractionApi(previousFrame);

        const data = {
          canvas,
          canvasDimensions,
          dimensions: this.dimensions,
          frame: this.frame,
          viewport: this.viewport,
          beforeDraw: () => {
            this.updateCanvasDimensions(canvasDimensions);
            this.isResizeUpdate = false;
          },
          predicate: () => {
            if (this.isResizeUpdate) {
              return (
                this.dimensions == null ||
                Dimensions.isEqual(
                  this.dimensions,
                  data.frame.image.imageAttr.frameDimensions,
                )
              );
            }
            return true;
          },
        };

        this.frameReceived.emit(this.frame);

        if (this.frame.scene.hasChanged) {
          this.sceneChanged.emit();
        }

        const drawnFrame = await this.canvasRenderer(data);

        if (
          drawnFrame != null &&
          frameRenderVersion === this.frameRenderVersion
        ) {
          this.updateViewerBackground();

          this.dispatchFrameDrawn(drawnFrame);
        }
      }
    }
  }

  private updateViewerBackground(): void {
    const backgroundColor = this.getBackgroundColor();

    writeDOM(() => {
      this.viewerContainerElement?.style.setProperty(
        'background',
        backgroundColor != null
          ? Color.toHexString(backgroundColor)
          : '#ffffff',
      );
      this.canvasContainerElement?.style.setProperty(
        'background',
        backgroundColor != null
          ? Color.toHexString(backgroundColor)
          : '#ffffff',
      );
    });
  }

  private async initializeDefaultInteractionHandlers(): Promise<void> {
    await this.initializeDefaultCameraInteractionHandlers();
    await this.initializeDefaultTapInteractionHandler();
    this.initializeDefaultKeyboardInteractionHandlers();

    if (this.rotateAroundTapPoint) {
      this.baseInteractionHandler?.setPrimaryInteractionType('rotate-point');
    }
  }

  private clearDefaultCameraInteractionHandlers(): void {
    this.defaultInteractionHandlerDisposables.forEach((disposable) =>
      disposable.dispose(),
    );
    this.defaultInteractionHandlerDisposables = [];
  }

  private clearDefaultKeyboardInteractions(): void {
    this.defaultTapKeyInteractions.forEach((interaction) => {
      const index = this.tapKeyInteractions.indexOf(interaction);
      if (index !== -1) {
        this.tapKeyInteractions.splice(index, 1);
      }
    });
    this.tapKeyInteractions = [];
  }

  private async initializeDefaultCameraInteractionHandlers(): Promise<void> {
    this.clearDefaultCameraInteractionHandlers();

    if (this.cameraControls) {
      if (window.PointerEvent != null) {
        this.baseInteractionHandler =
          this.baseInteractionHandler ??
          new PointerInteractionHandler(() => this.getResolvedConfig());
        const baseDisposable = await this.registerInteractionHandler(
          this.baseInteractionHandler,
        );
        const multiPointerDisposable = await this.registerInteractionHandler(
          new MultiPointerInteractionHandler(),
        );

        this.defaultInteractionHandlerDisposables = [
          baseDisposable,
          multiPointerDisposable,
        ];
      } else {
        // fallback to touch events and mouse events as a default
        this.baseInteractionHandler =
          this.baseInteractionHandler ??
          new MouseInteractionHandler(() => this.getResolvedConfig());
        const baseDisposable = await this.registerInteractionHandler(
          this.baseInteractionHandler,
        );
        const touchDisposable = await this.registerInteractionHandler(
          new TouchInteractionHandler(),
        );

        this.defaultInteractionHandlerDisposables = [
          baseDisposable,
          touchDisposable,
        ];
      }
    }
  }

  private initializeDefaultKeyboardInteractionHandlers(): void {
    this.clearDefaultKeyboardInteractions();

    if (this.keyboardControls && this.stream != null) {
      this.baseInteractionHandler?.setDefaultKeyboardControls(
        this.keyboardControls,
      );

      const flyToPart = new FlyToPartKeyInteraction(
        this.stream,
        () => this.getResolvedConfig(),
        () => this.getImageScale(),
      );
      const flyToPosition = new FlyToPositionKeyInteraction(
        this.stream,
        () => this.getResolvedConfig(),
        () => this.getImageScale(),
        () => this.createScene(),
      );

      this.registerTapKeyInteraction(flyToPart);
      this.registerTapKeyInteraction(flyToPosition);

      this.defaultTapKeyInteractions = [flyToPart, flyToPosition];
    }
  }

  private async initializeDefaultTapInteractionHandler(): Promise<void> {
    if (this.tapHandlerDisposable == null) {
      if (window.PointerEvent != null) {
        const tapInteractionHandler = new TapInteractionHandler(
          'pointerdown',
          'pointerup',
          'pointermove',
          () => this.getResolvedConfig(),
        );

        this.tapHandlerDisposable = await this.registerInteractionHandler(
          tapInteractionHandler,
        );
      } else {
        const tapInteractionHandler = new TapInteractionHandler(
          'mousedown',
          'mouseup',
          'mousemove',
          () => this.getResolvedConfig(),
        );

        this.tapHandlerDisposable = await this.registerInteractionHandler(
          tapInteractionHandler,
        );
      }
    }
  }

  private initializeInteractionHandler(handler: InteractionHandler): void {
    if (this.stateMap.interactionTarget == null) {
      throw new InteractionHandlerError(
        'Cannot initialize interaction handler. Interaction target is undefined.',
      );
    }
    if (this.interactionApi == null) {
      throw new InteractionHandlerError(
        'Cannot initialize interaction handler. Interaction APi is undefined.',
      );
    }
    handler.initialize(this.stateMap.interactionTarget, this.interactionApi);
  }

  private initializeBasicInteractionHandler(
    handler: BasicInteractionHandler,
  ): void {
    if (this.stateMap.interactionTarget == null) {
      throw new InteractionHandlerError(
        'Cannot initialize interaction handler. Interaction target is undefined.',
      );
    }
    handler.initialize(this.stateMap.interactionTarget);
  }

  private createInteractionApi(): InteractionApi {
    if (this.stream == null) {
      throw new ComponentInitializationError(
        'Cannot create interaction API. Component has not been initialized.',
      );
    }

    return this.frame == null || this.frame.scene.camera.isPerspective()
      ? new InteractionApiPerspective(
          this.stream,
          this.stateMap.cursorManager,
          () => this.getResolvedConfig().interactions,
          () => this.createScene(),
          () => this.frame,
          () => this.viewport,
          this.tap,
          this.doubletap,
          this.longpress,
          this.interactionStarted,
          this.interactionFinished,
        )
      : new InteractionApiOrthographic(
          this.stream,
          this.stateMap.cursorManager,
          () => this.getResolvedConfig().interactions,
          () => this.createScene(),
          () => this.frame,
          () => this.viewport,
          this.tap,
          this.doubletap,
          this.longpress,
          this.interactionStarted,
          this.interactionFinished,
        );
  }

  private handleCursorChanged(): void {
    window.requestAnimationFrame(() => {
      this.cursor = this.stateMap.cursorManager.getActiveCursor();
    });
  }

  private async createScene(): Promise<Scene> {
    const state = await this.waitForConnectedState();

    const cameraTypeMapper = toPbCameraTypeOrThrow();

    const { frame, sceneId, sceneViewId, worldOrientation } = state;

    return new Scene(
      this.getStream(),
      frame,
      fromPbFrameOrThrow(worldOrientation),
      cameraTypeMapper,
      () => this.getImageScale(),
      this.viewport,
      sceneId,
      sceneViewId,
    );
  }

  /**
   * This function is currently not in use, but will be required
   * when we want to automatically configure the background color of
   * JPEG images.
   */
  private getBackgroundColor(): Color.Color | undefined {
    if (this.canvasContainerElement != null) {
      const imageBackground = getElementPropertyValue(
        this.hostElement,
        '--image-background',
      );
      const viewerBackground = getElementPropertyValue(
        this.hostElement,
        '--viewer-background',
      );
      const propertyColor = imageBackground ?? viewerBackground;

      return propertyColor != null
        ? Color.fromCss(propertyColor)
        : Color.create(255, 255, 255);
    }
  }

  private getBounds(): ClientRect | undefined {
    return getElementBoundingClientRect(this.hostElement);
  }

  private getCanvasDimensions(): Dimensions.Dimensions | undefined {
    return this.getResolvedConfig().flags.letterboxFrames
      ? this.dimensions
      : this.hostDimensions;
  }

  private getImageScale(): Point.Point | undefined {
    const canvasDimensions = this.getCanvasDimensions();
    if (this.dimensions != null && canvasDimensions != null) {
      return Point.create(
        this.dimensions.width / canvasDimensions.width,
        this.dimensions.height / canvasDimensions.height,
      );
    }
  }

  private getStreamAttributes(): StreamAttributes {
    return {
      depthBuffers: this.getDepthBufferStreamAttributesValue(),
      experimentalRenderingOptions: this.experimentalRenderingOptions,
      featureHighlighting: this.featureHighlighting,
      featureLines: this.featureLines,
      featureMaps: this.featureMaps,
      frames: {
        frameBackgroundColor: this.getBackgroundColor(),
      },
      noDefaultLights: this.noDefaultLights,
      phantom: this.phantom,
      sceneComparison: this.sceneComparison,
      selectionHighlighting: this.selectionHighlighting,
      crossSectioning: this.crossSectioning,
    };
  }

  private updateCanvasDimensions(dimensions: Dimensions.Dimensions): void {
    if (this.canvasElement != null) {
      this.canvasElement.width = dimensions.width;
      this.canvasElement.height = dimensions.height;
    }
  }

  private updateStreamAttributes(): void {
    this.stream?.update({ streamAttributes: this.getStreamAttributes() });
  }

  private updateEnableTemporalRefinement(): void {
    this.stream?.update({
      enableTemporalRefinement: this.enableTemporalRefinement,
    });
  }

  private updateInteractionApi(previousFrame?: Frame): void {
    if (this.frame != null) {
      const hasChangedFromPerspective =
        (previousFrame == null || previousFrame.scene.camera.isPerspective()) &&
        this.frame.scene.camera.isOrthographic();
      const hasChangedFromOrthographic =
        (previousFrame == null ||
          previousFrame.scene.camera.isOrthographic()) &&
        this.frame.scene.camera.isPerspective();

      if (hasChangedFromPerspective || hasChangedFromOrthographic) {
        this.interactionApi = this.createInteractionApi();
        this.cameraType = this.frame.scene.camera.isPerspective()
          ? 'perspective'
          : 'orthographic';
        this.cameraTypeChanged.emit(this.cameraType);

        this.interactionHandlers.forEach((handler) =>
          this.initializeInteractionHandler(handler),
        );
      }
    }
  }

  private updateCameraType(): void {
    if (this.frame != null) {
      if (
        this.cameraType === 'orthographic' &&
        this.frame.scene.camera.isPerspective()
      ) {
        this.stream?.replaceCamera({
          camera: FrameCamera.toProtobuf(
            FrameCamera.toOrthographic(
              this.frame.scene.camera,
              this.frame.scene.boundingBox,
            ),
          ),
        });
      } else if (
        this.cameraType === 'perspective' &&
        this.frame.scene.camera.isOrthographic()
      ) {
        this.stream?.replaceCamera({
          camera: FrameCamera.toProtobuf(
            FrameCamera.toPerspective(this.frame.scene.camera),
          ),
        });
      }
    }
  }

  private handleAnnotationSetsChange(numberOfAnnotationSets: number): void {
    if (
      numberOfAnnotationSets > 0 &&
      this.getDepthBufferStreamAttributesValue() == null
    ) {
      // Annotation sets are present in the viewer, but depth buffers are not being requested.
      // The annotation sets require the depth buffers to render, so turn on depth buffers.
      this.stateMap.depthBuffersOverrideForAnnotations = true;
      this.updateStreamAttributes();
    } else if (
      numberOfAnnotationSets === 0 &&
      this.stateMap.depthBuffersOverrideForAnnotations
    ) {
      // Depth buffers were turned on because annotation sets were present in the viewer.
      // However, the annotation sets are no longer present, so the depth buffer override is no longer needed.
      this.stateMap.depthBuffersOverrideForAnnotations = false;
      this.updateStreamAttributes();
    }
  }

  private getDepthBufferStreamAttributesValue(): FrameType {
    const depthBuffer =
      this.depthBuffers ??
      (this.rotateAroundTapPoint ||
      this.stateMap.depthBuffersOverrideForAnnotations
        ? 'final'
        : undefined);
    return depthBuffer;
  }

  private updateResolvedConfig(): void {
    this.resolvedConfig = parseAndValidateConfig(this.configEnv, this.config);
  }

  private getResolvedConfig(): Config {
    return getRequiredProp(
      'Resolved config is undefined',
      () => this.resolvedConfig,
    );
  }

  private getStream(): ViewerStream {
    return getRequiredProp('Stream is undefined', () => this.stream);
  }

  private getDeviceId(): string | undefined {
    if (this.deviceId == null) {
      try {
        this.deviceId = getStorageEntry(
          StorageKeys.DEVICE_ID,
          (entry) => entry['device-id'],
        );
      } catch (e) {
        console.warn('Cannot read device ID. Local storage is not supported.');
      }

      if (this.deviceId == null) {
        this.deviceId = UUID.create();

        try {
          upsertStorageEntry(StorageKeys.DEVICE_ID, {
            ['device-id']: this.deviceId,
          });
        } catch (e) {
          console.warn(
            'Cannot write device ID. Local storage is not supported.',
          );
        }
      }
    }
    return this.deviceId;
  }

  private async waitForConnectedState(): Promise<Connected> {
    if (this.stateMap.streamState.type !== 'connected') {
      console.debug(
        'Stream was not in a connected state. Waiting for successful connection.',
      );
      return new Promise<Connected>((resolve, reject) => {
        const disposable = this.getStream().onStateChanged((state) => {
          if (state.type === 'connected') {
            resolve(state);
          }
        });

        setTimeout(() => {
          disposable.dispose();
          reject(new Error('Timed out waiting for connected state.'));
        }, DEFAULT_VIEWER_SCENE_WAIT_MS);
      });
    }

    return this.stateMap.streamState;
  }
}

function getRequiredProp<T>(errorMsg: string, getter: () => T | undefined): T {
  const value = getter();
  if (value != null) {
    return value;
  } else throw new Error(errorMsg);
}
