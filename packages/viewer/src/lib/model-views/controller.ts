import { Pager } from '@vertexvis/scene-view-protos/core/protos/paging_pb';
import { SceneViewAPIClient } from '@vertexvis/scene-view-protos/sceneview/protos/scene_view_api_grpc_web_pb';
import {
  ListItemModelViewsRequest,
  ListItemModelViewsResponse,
} from '@vertexvis/scene-view-protos/sceneview/protos/scene_view_api_pb';
import { StreamApi } from '@vertexvis/stream-api';
import { UUID } from '@vertexvis/utils';
import { BoolValue } from 'google-protobuf/google/protobuf/wrappers_pb';

import { createMetadata, JwtProvider, requestUnary } from '../grpc';
import { toUuid2l } from '../mappers/uuid';
import {
  mapItemModelViewOrThrow,
  mapListItemModelViewsResponseOrThrow,
  mapModelViewAnnotationVisibilityOrThrow,
} from './mapper';
import { ModelViewListResponse } from './types';

export interface ListByItemOptions {
  hasAnnotations?: boolean;
  cursor?: string;
  size?: number;
}

export interface LoadModelViewOptions {
  /**
   * The IDs of the PMI annotations to show when the model view is loaded. All
   * other annotations in the model view are hidden. IDs that do not belong to
   * the model view are ignored.
   *
   * An empty array hides every annotation in the model view. When omitted,
   * every annotation in the model view is shown.
   *
   * This option requires platform support. Platform versions prior to v2027.03
   * ignore the option and show every annotation in the model view.
   */
  visibleAnnotationIds?: UUID.UUID[];
}

/**
 * The controller for managing the model views of a scene view.
 */
export class ModelViewController {
  public constructor(
    private client: SceneViewAPIClient,
    private stream: StreamApi,
    private jwtProvider: JwtProvider,
    private deviceIdProvider: () => string | undefined,
  ) {}

  /**
   * Fetches a page of model views for a given item. The result includes a
   * cursor that can be used to fetch the next page of results.
   *
   * @param itemId The ID of the scene item to retrieve model views for.
   * @param options Options to configure fetching of items.
   * @returns A page of model views.
   */
  public async listByItem(
    itemId: UUID.UUID,
    { hasAnnotations, cursor, size = 50 }: ListByItemOptions = {},
  ): Promise<ModelViewListResponse> {
    const res: ListItemModelViewsResponse = await requestUnary(
      async (handler) => {
        const deviceId = this.deviceIdProvider();
        const meta = await createMetadata(this.jwtProvider, deviceId);
        const req = new ListItemModelViewsRequest();

        const itemId2l = toUuid2l(itemId);
        req.setItemId(itemId2l);

        if (hasAnnotations != null) {
          const hasAnnotationsVal = new BoolValue();
          hasAnnotationsVal.setValue(hasAnnotations);
          req.setHasAnnotations(hasAnnotationsVal);
        }

        const page = new Pager();
        page.setLimit(size);
        if (cursor != null) {
          page.setCursor(cursor);
        }
        req.setPage(page);

        this.client.listItemModelViews(req, meta, handler);
      },
    );

    return mapListItemModelViewsResponseOrThrow(res.toObject());
  }

  /**
   * Loads the provided model view within the current scene view.
   *
   * @param sceneItemId The ID of the scene item this model view is being loaded for.
   * @param modelViewId The ID of the model view to load.
   * @param options Options to configure loading of the model view.
   */
  public async load(
    sceneItemId: UUID.UUID,
    modelViewId: UUID.UUID,
    { visibleAnnotationIds }: LoadModelViewOptions = {},
  ): Promise<void> {
    const itemModelView = mapItemModelViewOrThrow({ modelViewId, sceneItemId });

    // The annotation visibility is only added to the payload when requested.
    // Its presence is meaningful, as an empty list hides every annotation.
    const payload =
      visibleAnnotationIds != null
        ? {
            itemModelView,
            annotationVisibility: mapModelViewAnnotationVisibilityOrThrow({
              visibleAnnotationIds,
            }),
          }
        : { itemModelView };

    this.stream.updateModelView(payload, true);
  }

  /**
   * Unloads any previously loaded model view within the current scene view,
   * then performs a `reset` on the scene to return to the initial state for
   * the scene view.
   */
  public async unload(): Promise<void> {
    await this.stream.updateModelView({}, true);
  }
}
