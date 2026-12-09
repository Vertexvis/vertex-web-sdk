//import { grpc } from '@improbable-eng/grpc-web';
//import {
//  Transport,
//  TransportOptions,
//} from '@improbable-eng/grpc-web/dist/typings/transports/Transport';
// import { SceneTreeAPIClient } from '@vertexvis/scene-tree-protos/scenetree/protos/scene_tree_api_grpc_web_pb';
import { RpcError } from 'grpc-web';

export function isGrpcServiceError(err: any): err is RpcError {
  return typeof err.code === 'number' && err.hasOwnProperty('metadata');
}

/*export function webSocketSubscriptionTransportFactory(
  options: TransportOptions,
): Transport {
  if (
    options.methodDefinition.methodName ===
    SceneTreeAPIClient.Subscribe.methodName
  ) {
    return grpc.WebsocketTransport()(options);
  } else {
    return grpc.CrossBrowserHttpTransport({ withCredentials: false })(options);
  }
}*/
