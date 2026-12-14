import {
  GetTreeResponse,
  LocateItemResponse,
} from '@vertexvis/scene-tree-protos/scenetree/protos/scene_tree_api_pb';
import { ClientReadableStream, Metadata, RpcError, Status } from 'grpc-web';

export function mockCancellableGrpcUnaryResult(
  result: unknown,
  timeout = 10,
  onCancel?: VoidFunction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => unknown {
  return (_, __, handler): ClientReadableStream<any> => {
    const timer = setTimeout(() => {
      handler(null, result);
    }, timeout);

    return {
      on(
        _: 'status' | 'error' | 'data' | 'metadata' | 'end',
        __:
          | ((status: Status) => void)
          | ((err: RpcError) => void)
          | ((response: any) => void)
          | ((status: Metadata) => void)
          | (() => void),
      ): ClientReadableStream<any> {
        return new ClientReadableStream<any>();
      },
      removeListener(
        _: 'status' | 'error' | 'metadata' | 'data' | 'end',
        __:
          | ((status: Status) => void)
          | ((err: RpcError) => void)
          | ((status: Metadata) => void)
          | ((response: any) => void)
          | (() => void),
      ): void {},
      cancel: () => {
        clearTimeout(timer);
        onCancel?.();
      },
    };
  };
}

export function mockGrpcUnaryResult(
  result: unknown,
  timeout = 10,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (
  request: any,
  metadata: Metadata | undefined,
  callback: (err: RpcError, response: any) => void,
) => ClientReadableStream<any> {
  return mockCancellableGrpcUnaryResult(result, timeout) as unknown as (
    request: any,
    metadata: Metadata | undefined,
    callback: (err: RpcError, response: any) => void,
  ) => ClientReadableStream<any>;
}

export function mockGrpcUnaryError(
  error: unknown,
  timeout = 10,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (
  request: any,
  metadata: Metadata | undefined,
  callback: (err: RpcError, response: any) => void,
) => ClientReadableStream<any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((_: any, __: any, handler: any) => {
    setTimeout(() => {
      handler(error);
    }, timeout);
  }) as unknown as (
    request: any,
    metadata: Metadata | undefined,
    callback: (err: RpcError, response: any) => void,
  ) => ClientReadableStream<any>;
}

export function mockGrpcUnaryResultGetTree(
  result: GetTreeResponse,
  timeout = 10,
  onCancel?: VoidFunction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ClientReadableStream<GetTreeResponse> {
  const timer = setTimeout(() => {
    return result;
  }, timeout);

  return {
    on(
      _: 'status' | 'error' | 'data' | 'metadata' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((response: GetTreeResponse) => void)
        | ((status: Metadata) => void)
        | (() => void),
    ): ClientReadableStream<GetTreeResponse> {
      return new ClientReadableStream<GetTreeResponse>();
    },
    removeListener(
      _: 'status' | 'error' | 'metadata' | 'data' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((status: Metadata) => void)
        | ((response: GetTreeResponse) => void)
        | (() => void),
    ): void {},
    cancel: () => {
      clearTimeout(timer);
      onCancel?.();
    },
  };
}

export function mockGrpcUnaryErrorGetTree(
  error: unknown,
  timeout = 10,
  onCancel?: VoidFunction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ClientReadableStream<GetTreeResponse> {
  const timer = setTimeout(() => {
    return error;
  }, timeout);

  return {
    on(
      _: 'status' | 'error' | 'data' | 'metadata' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((response: GetTreeResponse) => void)
        | ((status: Metadata) => void)
        | (() => void),
    ): ClientReadableStream<GetTreeResponse> {
      return new ClientReadableStream<GetTreeResponse>();
    },
    removeListener(
      _: 'status' | 'error' | 'metadata' | 'data' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((status: Metadata) => void)
        | ((response: GetTreeResponse) => void)
        | (() => void),
    ): void {},
    cancel: () => {
      clearTimeout(timer);
      onCancel?.();
    },
  };
}

export function mockGrpcUnaryResultLocateItem(
  result: LocateItemResponse,
  timeout = 10,
  onCancel?: VoidFunction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ClientReadableStream<LocateItemResponse> {
  const timer = setTimeout(() => {
    return result;
  }, timeout);

  return {
    on(
      _: 'status' | 'error' | 'data' | 'metadata' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((response: LocateItemResponse) => void)
        | ((status: Metadata) => void)
        | (() => void),
    ): ClientReadableStream<LocateItemResponse> {
      return new ClientReadableStream<LocateItemResponse>();
    },
    removeListener(
      _: 'status' | 'error' | 'metadata' | 'data' | 'end',
      __:
        | ((status: Status) => void)
        | ((err: RpcError) => void)
        | ((status: Metadata) => void)
        | ((response: LocateItemResponse) => void)
        | (() => void),
    ): void {},
    cancel: () => {
      clearTimeout(timer);
      onCancel?.();
    },
  };
}
