import { Metadata, MethodDescriptor, Status, UnaryResponse } from 'grpc-web';

/** Mocks a request proto object. */
class MockRequest {
  // eslint-disable-next-line @typescript-eslint/explicit-member-accessibility
  constructor(public data = '') {}
}

/** Mocks a response proto object. */
//class MockReply {
// eslint-disable-next-line @typescript-eslint/explicit-member-accessibility
//  constructor(public data = '') {}
//}

export function mockCancellableGrpcUnaryResult(
  result: unknown,
): (...args: any[]) => unknown {
  return (_, __, handler): UnaryResponse<any, any> => {
    return {
      getMethodDescriptor(): MethodDescriptor<any, any> {
        return new MethodDescriptor(
          'Test Method Descriptor',
          'Test Method',
          MockRequest as new () => MockRequest,
          handler(result),
          undefined,
          undefined,
        );
      },
      getResponseMessage(): any {},
      getMetadata(): Metadata {
        return {};
      },
      getStatus(): Status {
        return {
          code: 200,
          details: 'Test Status',
          metadata: {},
        };
      },
    };
  };
}

export function mockGrpcUnaryResult(
  result: unknown,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => unknown {
  return mockCancellableGrpcUnaryResult(result);
}

export function mockGrpcUnaryError(
  error: unknown,
  timeout = 10,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => unknown {
  return (_, __, handler) => {
    setTimeout(() => {
      handler(error);
    }, timeout);
  };
}
