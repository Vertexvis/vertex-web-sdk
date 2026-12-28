import { Dimensions } from '@vertexvis/geometry';
import {
  ConnectionDescriptor,
  currentDateAsProtoTimestamp,
  Settings,
  StreamApi,
  StreamRequestError,
  WebSocketClient,
} from '@vertexvis/stream-api';
import {
  Async,
  Color,
  Disposable,
  EventDispatcher,
  Listener,
  Mapper,
  Objects,
  Uri,
} from '@vertexvis/utils';
import deepEqual from 'fast-deep-equal';

import { Color3, StreamAttributes } from '../../interfaces';
import { Config, parseAndValidateConfig } from '../config';
import {
  CustomError,
  SceneRenderError,
  WebsocketConnectionError,
} from '../errors';
import {
  fromPbFrameOrThrow,
  fromPbReconnectResponseOrThrow,
  fromPbRefreshTokenResponseOrThrow,
  fromPbStartStreamResponseOrThrow,
  fromPbSyncTimeResponseOrThrow,
  toPbCameraType,
  toPbFloatValue,
  toPbRGBi,
  toPbStreamAttributes,
} from '../mappers';
import { acknowledgeFrameRequests } from '../rendering';
import { Token } from '../token';
import {
  Frame,
  LoadableResource,
  Orientation,
  SynchronizedClock,
} from '../types';
import { FrameCameraType } from '../types/frameCamera';
import { Resource, SuppliedIdQueryValue } from '../types/loadableResource';
import {
  Connected,
  Connecting,
  ConnectionFailed,
  Reconnecting,
  ViewerStreamState,
} from './state';
import { retryIfNotAborted } from './utils';

type StreamResult = Omit<
  Connected,
  'type' | 'frame' | 'connection' | 'clock'
> & {
  frame: Frame | undefined;
};

interface FrameStreamOptions {
  /**
   * The number of seconds before the token expires, when the token will be
   * refreshed. Defaults to 30 seconds.
   */
  tokenRefreshOffsetInSeconds?: number;

  /**
   * Indicates if debug logs will be emitted for websocket messages.
   */
  loggingEnabled?: boolean;

  /**
   * The number of seconds after the host goes offline before a reconnect is
   * attempted.
   */
  offlineThresholdInSeconds?: number;

  /**
   * The number of seconds before we consider loading a scene failed.
   */
  loadTimeoutInSeconds?: number;

  /**
   * Enable temporal refinement of still images.
   */
  enableTemporalRefinement?: boolean;
}

interface UpdateFields {
  dimensions?: ViewerStream['dimensions'];
  streamAttributes?: ViewerStream['streamAttributes'];
  enableTemporalRefinement?: ViewerStream['enableTemporalRefinement'];
  frameBgColor?: ViewerStream['frameBgColor'];
  config?: ViewerStream['config'];
  clientId?: ViewerStream['clientId'];
  deviceId?: ViewerStream['deviceId'];
}

export class ViewerStream extends StreamApi {
  private static WS_RECONNECT_DELAYS = [0, 1000, 1000, 5000];

  private dimensions: Dimensions.Dimensions;
  private streamAttributes: StreamAttributes;
  private enableTemporalRefinement: boolean;
  private frameBgColor: Color3;
  private config: Config;
  private clientId: string | undefined;
  private deviceId: string | undefined;
  private abortController?: AbortController;

  private state: ViewerStreamState = { type: 'disconnected' };
  private pausedState?: Connected;
  public readonly stateChanged = new EventDispatcher<ViewerStreamState>();

  private options: Required<Omit<FrameStreamOptions, 'loggingEnabled'>>;

  public constructor(ws: WebSocketClient, opts: FrameStreamOptions = {}) {
    super(ws, { loggingEnabled: opts.loggingEnabled });

    this.dimensions = Dimensions.create(0, 0);
    this.streamAttributes = {};
    this.enableTemporalRefinement = opts.enableTemporalRefinement ?? true;
    this.frameBgColor = Color.create(255, 255, 255);
    this.config = parseAndValidateConfig('platprod');

    this.options = {
      tokenRefreshOffsetInSeconds: opts.tokenRefreshOffsetInSeconds ?? 30,
      offlineThresholdInSeconds: opts.offlineThresholdInSeconds ?? 30,
      loadTimeoutInSeconds: opts.loadTimeoutInSeconds ?? 15,
      enableTemporalRefinement: opts.enableTemporalRefinement ?? true,
    };
  }

  public isPaused(): boolean {
    return this.pausedState != null;
  }

  public getState(): ViewerStreamState {
    return this.state;
  }

  public disconnect(): void {
    if (
      this.state.type !== 'disconnected' &&
      this.state.type !== 'connection-failed'
    ) {
      console.debug('Disconnecting websocket');
      this.state.connection.dispose();
      this.updateState({ type: 'disconnected' });
    }
  }

  public async load(
    urn: string,
    clientId: string | undefined,
    deviceId: string | undefined,
    config: Config = parseAndValidateConfig('platprod'),
    cameraType?: FrameCameraType,
  ): Promise<ViewerStreamState> {
    this.clientId = clientId;
    this.deviceId = deviceId;
    this.config = config;

    if (this.state.type === 'disconnected') {
      await this.loadIfDisconnected(urn, cameraType);
    } else if (this.state.type === 'connection-failed') {
      await this.loadIfDisconnected(urn, cameraType);
    } else {
      await this.loadIfConnectingOrConnected(urn, this.state, cameraType);
    }
    return this.state;
  }

  public update(fields: UpdateFields): void {
    this.frameBgColor = fields.frameBgColor
      ? fields.frameBgColor
      : this.frameBgColor;

    if (
      fields.dimensions != null &&
      !deepEqual(fields.dimensions, this.dimensions)
    ) {
      this.dimensions = fields.dimensions;
      this.ifState('connected', () =>
        this.updateDimensions({
          dimensions: this.getDimensions(),
          resolution: toPbFloatValueOrThrow(this.getResolution()),
        }),
      );
    }

    const streamAttributesAreDifferent = !deepEqual(
      this.streamAttributes,
      fields.streamAttributes,
    );
    if (fields.streamAttributes != null && streamAttributesAreDifferent) {
      this.streamAttributes = fields.streamAttributes;
      this.ifState('connected', () =>
        this.updateStream({
          streamAttributes: toPbStreamAttributesOrThrow(this.streamAttributes),
        }),
      );
    }

    if (
      fields.enableTemporalRefinement != null &&
      fields.enableTemporalRefinement !== this.enableTemporalRefinement
    ) {
      this.enableTemporalRefinement = fields.enableTemporalRefinement;

      if (this.state.type === 'connected') {
        this.closeAndReconnect(this.state);
      }
    }
  }

  public pause(): void {
    if (this.state.type === 'connected') {
      this.pausedState = this.state;

      console.debug(
        `Stream paused [stream-id=${this.pausedState.streamId}, scene-id=${this.pausedState.sceneId}, scene-view-id=${this.pausedState.sceneViewId}]`,
      );

      this.disconnect();
    }
  }

  public async resume(): Promise<void> {
    if (this.pausedState != null) {
      console.debug(
        `Stream resumed [stream-id=${this.pausedState.streamId}, scene-id=${this.pausedState.sceneId}, scene-view-id=${this.pausedState.sceneViewId}]`,
      );

      await this.connectToExistingStream(this.pausedState);

      this.pausedState = undefined;
    }
  }

  private async loadIfConnectingOrConnected(
    urn: string,
    state: Connected | Connecting | Reconnecting,
    cameraType?: FrameCameraType,
  ): Promise<void> {
    const { resource: pResource, subResource: pSubResource } = state.resource;
    const resource = LoadableResource.fromUrn(urn);

    const hasResourceChanged = !Objects.isEqual(pResource, resource.resource);
    const hasSubResourceChanged = !Objects.isEqual(
      pSubResource,
      resource.subResource,
    );
    const isConnecting =
      state.type === 'connecting' || state.type === 'reconnecting';
    const isConnected = state.type === 'connected';

    if (hasResourceChanged || (isConnecting && hasSubResourceChanged)) {
      this.disconnect();
      return this.loadIfDisconnected(urn);
    } else if (
      isConnected &&
      hasSubResourceChanged &&
      resource.subResource?.type === 'scene-view-state'
    ) {
      const suppliedIdQuery = resource.queries.find(
        (q) => q.type === 'supplied-id',
      ) as SuppliedIdQueryValue | undefined;

      const payload = {
        ...(resource.subResource.id != null
          ? { sceneViewStateId: { hex: resource.subResource.id } }
          : {}),
        ...(suppliedIdQuery != null
          ? { sceneViewStateSuppliedId: { value: suppliedIdQuery.id } }
          : {}),
        ...(cameraType != null
          ? { cameraType: toPbCameraTypeOrThrow(cameraType) }
          : {}),
      };

      await this.loadSceneViewState(payload);
      this.updateState({ ...state, resource });
    }
  }

  private async loadIfDisconnected(
    urn: string,
    cameraType?: FrameCameraType,
  ): Promise<void> {
    try {
      await this.connectWithNewStream(
        LoadableResource.fromUrn(urn),
        cameraType,
      );
    } catch (e) {
      this.updateState(toConnectionFailedState(e));
      throw e;
    }
  }

  private connectWithNewStream(
    resource: Resource,
    cameraType?: FrameCameraType,
  ): Promise<void> {
    return this.openWebsocketStream(resource, 'connecting', () =>
      this.requestNewStream(resource, cameraType),
    );
  }

  private connectToExistingStream(state: Connected): Promise<void> {
    return this.openWebsocketStream(
      state.resource,
      'reconnecting',
      () => this.requestReconnectStream(state),
      { maxRetries: Number.POSITIVE_INFINITY },
    );
  }

  private async openWebsocketStream(
    resource: Resource,
    type: Connecting['type'] | Reconnecting['type'],
    requestStream: () => Promise<StreamResult>,
    { maxRetries = 3 }: { maxRetries?: number } = {},
  ): Promise<void> {
    const descriptor = getWebsocketDescriptor(
      getWebsocketUri(
        this.config,
        resource.resource,
        this.clientId,
        this.deviceId,
      ),
    );
    console.debug(`Initiating WS connection [uri=${descriptor.url}]`);

    // Ensure that any previous attempt to initiate a WebSocket connection has been
    // aborted prior to attempting to create a new connection. This prevents scenarios
    // where a previously initiated connection attempt is still in the `connecting`
    // state and gets closed, and the `Async.retry` utility attempts to connect again.
    this.abortController?.abort();
    const newAbortController = new AbortController();
    this.abortController = newAbortController;

    const settings = getStreamSettings(this.config);
    this.updateState({
      type,
      resource,
      connection: {
        dispose: () => {
          this.dispose();
          newAbortController.abort();
        },
      },
    });

    const connection = await Async.abort(
      newAbortController.signal,
      retryIfNotAborted(
        newAbortController.signal,
        () => this.connect(descriptor, settings),
        {
          dispose: () => {
            // Intentional empty dispose to prevent typing mismatches.
          },
        },
        {
          maxRetries,
          delaysInMs: ViewerStream.WS_RECONNECT_DELAYS,
        },
      ),
    ).catch((e) => {
      throw new WebsocketConnectionError(
        'Websocket connection failed.',
        e instanceof Error ? e : undefined,
      );
    });

    if (!connection.aborted) {
      return this.requestNewOrExistingStream(
        resource,
        connection.result,
        requestStream,
      );
    } else {
      this.updateState({ type: 'disconnected' });
    }
  }

  private async requestNewOrExistingStream(
    resource: Resource,
    connection: Disposable,
    requestStream: () => Promise<StreamResult>,
  ): Promise<void> {
    const pendingClock = this.requestClock();

    const stream = await requestStream();
    console.debug(
      `Stream connected [stream-id=${stream.streamId}, scene-id=${stream.sceneId}, scene-view-id=${stream.sceneViewId}]`,
    );

    const onRequest = this.onRequest((msg) => {
      const req = msg.request.drawFrame;
      if (req != null) {
        const frame = fromPbFrameOrThrow(stream.worldOrientation)(req);

        if (this.state.type === 'connected') {
          if (
            frame.depthBufferBytes != null ||
            this.state.frame.temporalRefinementCorrelationId !==
              frame.temporalRefinementCorrelationId
          ) {
            this.updateState({
              ...this.state,
              frame: frame,
              fallbackDepthBufferBytes: frame.depthBufferBytes,
            });
          } else {
            this.updateState({
              ...this.state,
              frame: frame.copy({
                depthBufferBytes: this.state.fallbackDepthBufferBytes,
              }),
            });
          }
        }
      }
    });

    const reconnect = this.reconnectWhenNeeded();
    const refreshToken = this.refreshTokenWhenExpired(stream.token);
    const acknowledgeFrameRequests = this.acknowledgeFrameRequests();
    const frame =
      stream.frame == null
        ? await this.waitForFrame(
            stream.worldOrientation,
            this.options.loadTimeoutInSeconds,
          )
        : stream.frame;
    const clock = await pendingClock;
    console.debug(
      `Synchronized clocks [local-time=${clock.knownLocalTime.toISOString()}, remote-time=${clock.knownRemoteTime.toISOString()}]`,
    );

    this.updateState({
      type: 'connected',
      connection: {
        dispose: () => {
          reconnect.dispose();
          onRequest.dispose();
          refreshToken.dispose();
          acknowledgeFrameRequests.dispose();
          connection.dispose();
        },
      },
      resource,
      streamId: stream.streamId,
      deviceId: stream.deviceId,
      sceneId: stream.sceneId,
      sceneViewId: stream.sceneViewId,
      worldOrientation: stream.worldOrientation,
      token: stream.token,
      frame,
      clock,
      fallbackDepthBufferBytes: undefined,
    });
  }

  private async requestNewStream(
    resource: Resource,
    cameraType?: FrameCameraType,
  ): Promise<StreamResult> {
    const suppliedIdQuery = resource.queries.find(
      (q) => q.type === 'supplied-id',
    ) as SuppliedIdQueryValue | undefined;

    const res = fromPbStartStreamResponseOrThrow(
      await this.startStream({
        streamKey: { value: resource.resource.id },
        dimensions: this.getDimensions(),
        resolution: toPbFloatValueOrThrow(this.getResolution()),
        frameBackgroundColor: toPbColorOrThrow(this.frameBgColor),
        clientSupportsTemporalRefinement: this.enableTemporalRefinement,
        streamAttributes: toPbStreamAttributesOrThrow(this.streamAttributes),
        sceneViewStateId:
          resource.subResource?.type === 'scene-view-state' &&
          resource.subResource.id != null
            ? { hex: resource.subResource.id }
            : undefined,
        sceneViewStateSuppliedId:
          resource.subResource?.type === 'scene-view-state' &&
          suppliedIdQuery != null
            ? { value: suppliedIdQuery.id }
            : undefined,
        cameraType:
          cameraType != null ? toPbCameraTypeOrThrow(cameraType) : undefined,
      }),
    );

    if (
      this.streamAttributes.sceneComparison?.streamKeyToCompare != null &&
      res.comparisonStreamKey == null
    ) {
      console.warn(
        'The stream key given in the sceneComparison parameter is invalid. The scenes will not be compared.',
      );

      this.streamAttributes = {
        ...this.streamAttributes,
        sceneComparison: undefined,
      };
    }

    return {
      resource: resource,
      streamId: res.streamId,
      sceneId: res.sceneId,
      sceneViewId: res.sceneViewId,
      deviceId: res.sessionId,
      token: res.token,
      worldOrientation: res.worldOrientation,
      frame: undefined,
      fallbackDepthBufferBytes: undefined,
    };
  }

  private async requestReconnectStream(
    state: Connected,
  ): Promise<StreamResult> {
    const res = fromPbReconnectResponseOrThrow(
      await this.reconnect({
        streamId: { hex: state.streamId },
        dimensions: this.getDimensions(),
        frameBackgroundColor: toPbColorOrThrow(this.frameBgColor),
        streamAttributes: toPbStreamAttributesOrThrow(this.streamAttributes),
        clientSupportsTemporalRefinement: this.enableTemporalRefinement,
      }),
    );

    if (
      this.streamAttributes.sceneComparison?.streamKeyToCompare != null &&
      res.comparisonStreamKey == null
    ) {
      console.warn(
        'The stream key given in the sceneComparison parameter is invalid. The scenes will not be compared.',
      );

      this.streamAttributes = {
        ...this.streamAttributes,
        sceneComparison: undefined,
      };
    }

    return { ...state, token: res.token };
  }

  private async requestClock(): Promise<SynchronizedClock> {
    const remoteTime = fromPbSyncTimeResponseOrThrow(
      await this.syncTime({
        requestTime: currentDateAsProtoTimestamp(),
      }),
    );

    return new SynchronizedClock(remoteTime);
  }

  private reconnectWhenNeeded(): Disposable {
    const whenDisconnected = this.onClose(() => {
      if (this.state.type === 'connected') {
        this.closeAndReconnect(this.state);
      }
    });

    const whenRequested = this.onRequest((msg) => {
      const isReconnectMsg = msg.request.gracefulReconnection != null;
      if (isReconnectMsg && this.state.type === 'connected') {
        console.debug(
          'Received request for graceful reconnect. Closing connection and attempting reconnect.',
        );
        this.closeAndReconnect(this.state);
      }
    });

    const whenOffline = this.reconnectWhenOffline();

    return {
      dispose: () => {
        whenDisconnected.dispose();
        whenRequested.dispose();
        whenOffline.dispose();
      },
    };
  }

  private refreshTokenWhenExpired(token: Token): Disposable {
    let timer: number;

    const startTimer = (token: Token): void => {
      const { tokenRefreshOffsetInSeconds } = this.options;
      const ms = token.remainingTimeInMs(tokenRefreshOffsetInSeconds);

      timer = window.setTimeout(async () => {
        const res = await this.refreshToken();
        const newToken = fromPbRefreshTokenResponseOrThrow(res);
        startTimer(newToken);
        if (this.state.type === 'connected') {
          this.updateState({ ...this.state, token: newToken });
        }
      }, ms);
    };

    startTimer(token);

    return { dispose: () => clearTimeout(timer) };
  }

  private reconnectWhenOffline(): Disposable {
    let timer: number;

    const clearTimer = (): void => window.clearTimeout(timer);

    const restartTimer = (): void => {
      clearTimer();

      const delayInSec = this.options.offlineThresholdInSeconds;
      console.debug(
        `Detected that host is offline. Will attempt reconnect in ${delayInSec}s.`,
      );

      timer = window.setTimeout(() => {
        if (this.state.type === 'connected') {
          this.closeAndReconnect(this.state);
        }
      }, delayInSec * 1000);
    };

    const handleOnline = (): void => {
      console.debug('Detected that host is online.');
      clearTimer();
    };

    const handleOffline = (): void => restartTimer();

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return {
      dispose: () => {
        clearTimer();
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleOnline);
      },
    };
  }

  private async closeAndReconnect(state: Connected): Promise<void> {
    state.connection.dispose();

    try {
      await this.connectToExistingStream(state);
    } catch (e) {
      console.error('Failed to reconnect to stream', e);

      // A disconnect or new load during the attempt has already replaced the
      // reconnecting state, and must not be overwritten.
      if (this.state.type === 'reconnecting') {
        this.state.connection.dispose();
        this.updateState(toConnectionFailedState(e));
      }
    }
  }

  private async waitForFrame(
    worldOrientation: Orientation,
    timeoutInSeconds: number,
  ): Promise<Frame> {
    let disposable: Disposable | undefined;

    try {
      return await Async.timeout(
        timeoutInSeconds * 1000,
        new Promise<Frame>((resolve) => {
          disposable = this.onRequest((msg) => {
            try {
              const req = msg.request.drawFrame;
              if (req != null) {
                const frame = fromPbFrameOrThrow(worldOrientation)(req);
                resolve(frame);
              }
            } finally {
              disposable?.dispose();
            }
          });
        }),
      );
    } catch (e) {
      throw new SceneRenderError(
        `Frame timed out after ${timeoutInSeconds}s`,
        e instanceof Error ? e : undefined,
      );
    } finally {
      disposable?.dispose();
    }
  }

  private acknowledgeFrameRequests(): Disposable {
    return this.onRequest(
      acknowledgeFrameRequests(this, () =>
        this.state.type === 'connected' ? this.state.clock : undefined,
      ),
    );
  }

  private updateState(state: ViewerStreamState): void {
    if (this.state !== state) {
      this.state = state;
      this.stateChanged.emit(this.state);
    }
  }

  private getDimensions(): Dimensions.Dimensions {
    if (Dimensions.area(this.dimensions) === 0) {
      // Ensure we always request at least a 1-pixel frame, even if the dimensions
      // haven't been set higher than zero.
      return Dimensions.create(1, 1);
    }
    return this.dimensions;
  }

  // Calculate the resolution of the image on the client in dots per CSS inch (dpi)
  private getResolution(): number {
    if (window.devicePixelRatio != null) {
      // A CSS inch is defined as 96 pixels. Further, window.devicePixelRatio returns a
      // value in dots per pixel. Therefore, the resolution in dots per CSS inch
      // can be calculated by multiplying 96 by the devicePixelRatio.
      return 96 * window.devicePixelRatio;
    } else {
      return 96;
    }
  }

  private ifState<T>(
    state: ViewerStreamState['type'],
    f: () => T,
  ): T | undefined {
    if (this.state.type === state) {
      return f();
    }
  }

  public onStateChanged(listener: Listener<ViewerStreamState>): Disposable {
    return this.stateChanged.on(listener);
  }
}

const toPbStreamAttributesOrThrow = Mapper.ifInvalidThrow(toPbStreamAttributes);
const toPbColorOrThrow = Mapper.ifInvalidThrow(toPbRGBi);
const toPbCameraTypeOrThrow = Mapper.ifInvalidThrow(toPbCameraType);
const toPbFloatValueOrThrow = Mapper.ifInvalidThrow(toPbFloatValue);

function toConnectionFailedState(e: unknown): ConnectionFailed {
  if (e instanceof CustomError) {
    return {
      type: 'connection-failed',
      message: `Cannot load scene. ${e.message}`,
      error: e,
    };
  } else if (e instanceof StreamRequestError) {
    return {
      type: 'connection-failed',
      message: `Cannot load scene. Stream request failed to start stream.`,
      error: e,
    };
  } else {
    return {
      type: 'connection-failed',
      message: `Cannot load scene for unknown reason. See console logs.`,
      error: e,
    };
  }
}

function getStreamSettings(config: Config): Settings {
  return {
    EXPERIMENTAL_frameDelivery: {
      ...config.EXPERIMENTAL_frameDelivery,
      rateLimitingEnabled: config.flags.throttleFrameDelivery,
    },
    EXPERIMENTAL_adaptiveRendering: {
      ...config.EXPERIMENTAL_adaptiveRendering,
      enabled: config.flags.adaptiveRendering,
    },
    EXPERIMENTAL_qualityOfService: {
      ...config.EXPERIMENTAL_qualityOfService,
    },
  };
}

function getWebsocketDescriptor(uri: Uri.Uri): ConnectionDescriptor {
  return {
    url: Uri.toString(uri),
    protocols: ['ws.vertexvis.com'],
  };
}

function getWebsocketUri(
  config: Config,
  resource: LoadableResource.LoadableResource,
  clientId?: string,
  deviceId?: string,
): Uri.Uri {
  if (clientId != null) {
    return Uri.appendPath(
      Uri.toString(
        Uri.parseAndAddParams('/ws', {
          clientId,
          deviceId,
        }),
      ),
      Uri.parse(config.network.renderingHost),
    );
  } else {
    return Uri.appendPath(
      `/stream-keys/${resource.id}/session`,
      Uri.parse(config.network.renderingHost),
    );
  }
}
