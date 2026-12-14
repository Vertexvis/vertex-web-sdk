import { RpcError } from 'grpc-web';

export function isGrpcServiceError(err: any): err is RpcError {
  return typeof err.code === 'number' && err.hasOwnProperty('metadata');
}
