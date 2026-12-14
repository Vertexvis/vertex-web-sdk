import type { Mock } from '#test/mock-types';
vi.mock('@vertexvis/stream-api');

import { SceneViewAPIClient } from '@vertexvis/scene-view-protos/sceneview/protos/scene_view_api_grpc_web_pb';
import { StreamApi } from '@vertexvis/stream-api';
import { UUID } from '@vertexvis/utils';

import { mockGrpcUnaryResult } from '../../../testing';
import { makeListItemModelViewsResponse } from '../../../testing/modelViews';
import { random } from '../../../testing/random';
import { fromPbJsUuid2l, toPbJsUuid2l } from '../../mappers';
import { ModelViewController } from '../controller';
import {
  mapItemModelViewOrThrow,
  mapListItemModelViewsResponseOrThrow,
} from '../mapper';

describe(ModelViewController, () => {
  const jwt = random.string();
  const deviceId = random.string();

  const sceneItemId = UUID.create();
  const modelViewId = UUID.create();
  const itemModelView = mapItemModelViewOrThrow({ modelViewId, sceneItemId });

  describe(ModelViewController.prototype.listByItem, () => {
    it('fetches page of model views', async () => {
      const { controller, client } = makeModelViewController(jwt, deviceId);
      const expected = makeListItemModelViewsResponse();

      vi.spyOn(client, 'listItemModelViews').mockImplementationOnce(
        mockGrpcUnaryResult(expected),
      );

      const res = await controller.listByItem(sceneItemId);
      expect(res).toEqual(
        mapListItemModelViewsResponseOrThrow(expected.toObject()),
      );
    });
  });

  describe(ModelViewController.prototype.load, () => {
    it('updates the scene view with the provided model view id', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);

      (streamApi.updateModelView as Mock).mockImplementationOnce(() =>
        Promise.resolve({}),
      );

      await controller.load(sceneItemId, modelViewId);

      expect(streamApi.updateModelView).toHaveBeenCalledWith(
        expect.objectContaining({ itemModelView }),
        true,
      );
    });

    it('sends only the model view when no options are provided', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);

      await controller.load(sceneItemId, modelViewId);

      const [payload, withResponse] = lastUpdateModelViewCall(streamApi);
      expect(payload).toStrictEqual({ itemModelView });
      expect(payload).not.toHaveProperty('annotationVisibility');
      expect(withResponse).toBe(true);
    });

    it('sends only the model view when visibleAnnotationIds are undefined', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);

      await controller.load(sceneItemId, modelViewId, {});
      const [emptyOptionsPayload] = lastUpdateModelViewCall(streamApi);
      expect(emptyOptionsPayload).toStrictEqual({ itemModelView });
      expect(emptyOptionsPayload).not.toHaveProperty('annotationVisibility');

      await controller.load(sceneItemId, modelViewId, {
        visibleAnnotationIds: undefined,
      });
      const [undefinedIdsPayload] = lastUpdateModelViewCall(streamApi);
      expect(undefinedIdsPayload).toStrictEqual({ itemModelView });
      expect(undefinedIdsPayload).not.toHaveProperty('annotationVisibility');
    });

    it('sends the visibleAnnotationIds when provided', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);
      const visibleAnnotationIds = [UUID.create(), UUID.create()];

      await controller.load(sceneItemId, modelViewId, { visibleAnnotationIds });

      const [payload, withResponse] = lastUpdateModelViewCall(streamApi);
      expect(payload).toStrictEqual({
        itemModelView,
        annotationVisibility: {
          visibleAnnotationIds: visibleAnnotationIds.map(toPbJsUuid2l),
        },
      });
      expect(
        payload.annotationVisibility?.visibleAnnotationIds?.map(fromPbJsUuid2l),
      ).toEqual(visibleAnnotationIds);
      expect(withResponse).toBe(true);
    });

    it('sends an empty annotationVisibility when the visibleAnnotationIds are empty', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);

      await controller.load(sceneItemId, modelViewId, {
        visibleAnnotationIds: [],
      });

      const [payload] = lastUpdateModelViewCall(streamApi);
      expect(payload).toStrictEqual({
        itemModelView,
        annotationVisibility: { visibleAnnotationIds: [] },
      });
    });

    it('rejects without sending a request when a visibleAnnotationId is invalid', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);
      const callCount = (streamApi.updateModelView as Mock).mock.calls.length;

      await expect(
        controller.load(sceneItemId, modelViewId, {
          visibleAnnotationIds: [UUID.create(), 'not-a-uuid'],
        }),
      ).rejects.toThrow();

      expect(streamApi.updateModelView).toHaveBeenCalledTimes(callCount);
    });
  });

  describe(ModelViewController.prototype.unload, () => {
    it('updates the scene view with an empty model view id and resets the scene', async () => {
      const { controller, streamApi } = makeModelViewController(jwt, deviceId);

      (streamApi.updateModelView as Mock).mockImplementationOnce(() =>
        Promise.resolve({}),
      );

      await controller.unload();

      expect(streamApi.updateModelView).toHaveBeenCalledWith({}, true);
    });
  });

  function makeModelViewController(
    jwt: string,
    deviceId: string,
  ): {
    controller: ModelViewController;
    client: SceneViewAPIClient;
    streamApi: StreamApi;
  } {
    const client = new SceneViewAPIClient('https://example.com');
    const streamApi = new StreamApi();
    return {
      client,
      controller: new ModelViewController(
        client,
        streamApi,
        () => jwt,
        () => deviceId,
      ),
      streamApi,
    };
  }

  function lastUpdateModelViewCall(
    streamApi: StreamApi,
  ): Parameters<StreamApi['updateModelView']> {
    const call = (streamApi.updateModelView as Mock).mock.lastCall;
    if (call == null) {
      throw new Error('Expected updateModelView to have been called.');
    }
    return call as Parameters<StreamApi['updateModelView']>;
  }
});
