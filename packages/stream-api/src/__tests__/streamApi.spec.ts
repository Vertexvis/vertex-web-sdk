import { type Mock, vi } from 'vitest';
vi.mock('@vertexvis/utils', async () => {
  const utils =
    await vi.importActual<typeof import('@vertexvis/utils')>(
      '@vertexvis/utils',
    );
  return {
    ...utils,
    UUID: { create: vi.fn() },
  };
});

import { vertexvis } from '@vertexvis/frame-streaming-protos';
import { UUID } from '@vertexvis/utils';

import { decode } from '../encoder';
import { StreamApi } from '../streamApi';
import { WebSocketClientMock } from '../testing';
import { currentDateAsProtoTimestamp, toProtoDuration } from '../time';

describe(StreamApi, () => {
  const ws = new WebSocketClientMock();
  const streamApi = new StreamApi(ws, { loggingEnabled: false });
  const descriptor = { url: 'ws://foo.com' };

  const connect = vi.spyOn(ws, 'connect');
  const close = vi.spyOn(ws, 'close');
  const send = vi.spyOn(ws, 'send');

  beforeEach(() => {
    vi.clearAllMocks();
    ws.reset();
  });

  describe('connect', () => {
    it('opens a ws connection', () => {
      streamApi.connect(descriptor);
      expect(connect).toHaveBeenCalled();
    });

    it('closes ws when returned disposable is called', async () => {
      const disposable = await streamApi.connect(descriptor);
      disposable.dispose();
      expect(close).toHaveBeenCalled();
    });
  });

  describe('send request', () => {
    beforeEach(async () => {
      await streamApi.connect(descriptor);
    });

    it('resolves immediately when no requestId is provided', async () => {
      await streamApi.beginInteraction(undefined, false);
      expect(send).toHaveBeenCalled();
    });

    it('includes sent at time for requests with responses', async () => {
      const requestId = mockRequestId();
      const request = streamApi.endInteraction(undefined, true);
      ws.receiveMessage(
        vertexvis.protobuf.stream.StreamMessage.encode({
          sentAtTime: { seconds: 0, nanos: 0 },
          response: { requestId: { value: requestId }, endInteraction: {} },
        }).finish(),
      );
      await request;
      expect(ws.nextSent((d) => decode(d as Uint8Array))).toMatchObject({
        sentAtTime: expect.anything(),
      });
    });

    it('includes sent at time for requests without responses', () => {
      streamApi.syncTime({ requestTime: currentDateAsProtoTimestamp() }, false);
      expect(ws.nextSent((d) => decode(d as Uint8Array))).toMatchObject({
        sentAtTime: expect.anything(),
      });
    });

    it('resolves when response is received with matching request id', async () => {
      const requestId = mockRequestId();
      const result = streamApi.hitItems({ point: { x: 10, y: 10 } });

      ws.receiveMessage(
        vertexvis.protobuf.stream.StreamMessage.encode({
          sentAtTime: { seconds: 0, nanos: 0 },
          response: { requestId: { value: requestId } },
        }).finish(),
      );

      const resp = await result;

      expect(resp).toBeDefined();
      expect(send).toHaveBeenCalled();
    });

    it('rejects when response is an error', async () => {
      const requestId = mockRequestId();
      const result = streamApi.recordPerformance({ timings: [] }, true);

      ws.receiveMessage(
        vertexvis.protobuf.stream.StreamMessage.encode({
          sentAtTime: { seconds: 0, nanos: 0 },
          response: { requestId: { value: requestId }, error: {} },
        }).finish(),
      );

      await expect(result).rejects.toThrowError();
    });
  });

  describe(StreamApi.prototype.replyResult, () => {
    const start = new Date('2020-08-01T18:00:00.000Z');
    const end = new Date('2020-08-01T18:01:00.100Z');

    const sendToReceiveDuration = toProtoDuration(start, end);

    it('sends result on the websocket', () => {
      streamApi.replyResult('123', { drawFrame: { sendToReceiveDuration } });
      expect(ws.nextSent((d) => decode(d as Uint8Array))).toMatchObject({
        sentAtTime: expect.anything(),
      });
    });
  });

  describe(StreamApi.prototype.replyError, () => {
    it('sends error on the websocket', () => {
      streamApi.replyError('123', {});
      expect(ws.nextSent((d) => decode(d as Uint8Array))).toMatchObject({
        sentAtTime: expect.anything(),
      });
    });
  });

  describe(StreamApi.prototype.onRequest, () => {
    beforeEach(() => streamApi.connect(descriptor));

    it('invokes callback when request is received', () => {
      const handler = vi.fn();
      streamApi.onRequest(handler);
      ws.receiveMessage(
        vertexvis.protobuf.stream.StreamMessage.encode({
          sentAtTime: { seconds: 0, nanos: 0 },
          request: { drawFrame: {} },
        }).finish(),
      );
      expect(handler).toHaveBeenCalled();
    });
  });

  describe('replaceCamera', () => {
    it('sends the request for a valid camera', () => {
      streamApi.replaceCamera(
        {
          camera: {
            perspective: {
              lookAt: {
                x: 1,
                y: 2,
                z: 3,
              },
              position: {
                x: 1,
                y: 2,
                z: 3,
              },
              up: {
                x: 1,
                y: 2,
                z: 3,
              },
            },
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for an invalid camera', () => {
      streamApi.replaceCamera(
        {
          camera: {
            perspective: {
              lookAt: {
                x: Infinity,
                y: 2,
                z: 3,
              },
              position: {
                x: 1,
                y: 2,
                z: 3,
              },
              up: {
                x: 1,
                y: 2,
                z: 3,
              },
            },
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('flyTo', () => {
    it('sends the request for a valid bounding box', () => {
      streamApi.flyTo(
        {
          boundingBox: {
            xmax: 5,
            ymax: 5,
            zmax: 5,
            xmin: 1,
            ymin: 1,
            zmin: 1,
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for an invalid bounding box', () => {
      streamApi.flyTo(
        {
          boundingBox: {
            xmax: Infinity,
            ymax: 5,
            zmax: 5,
            xmin: 1,
            ymin: 1,
            zmin: 1,
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });

    it('sends the request for a valid camera', () => {
      streamApi.flyTo(
        {
          camera: {
            perspective: {
              lookAt: {
                x: 1,
                y: 2,
                z: 3,
              },
              position: {
                x: 1,
                y: 2,
                z: 3,
              },
              up: {
                x: 1,
                y: 2,
                z: 3,
              },
            },
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for an invalid camera', () => {
      streamApi.flyTo(
        {
          camera: {
            perspective: {
              lookAt: {
                x: Infinity,
                y: 2,
                z: 3,
              },
              position: {
                x: 1,
                y: 2,
                z: 3,
              },
              up: {
                x: 1,
                y: 2,
                z: 3,
              },
            },
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });

    it('does not send the request for a camera with a zero-length up vector', () => {
      streamApi.flyTo(
        {
          camera: {
            perspective: {
              lookAt: {
                x: 1,
                y: 2,
                z: 3,
              },
              position: {
                x: 1,
                y: 2,
                z: 3,
              },
              up: {
                x: 0,
                y: 0,
                z: 0,
              },
            },
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });
  });

  it('sends the request for a valid base camera', () => {
    streamApi.flyTo(
      {
        baseCamera: {
          perspective: {
            lookAt: {
              x: 1,
              y: 2,
              z: 3,
            },
            position: {
              x: 1,
              y: 2,
              z: 3,
            },
            up: {
              x: 1,
              y: 2,
              z: 3,
            },
          },
        },
      },
      true,
    );

    expect(send).toHaveBeenCalled();
  });

  it('does not send the request for an invalid base camera', () => {
    streamApi.flyTo(
      {
        baseCamera: {
          perspective: {
            lookAt: {
              x: Infinity,
              y: 2,
              z: 3,
            },
            position: {
              x: 1,
              y: 2,
              z: 3,
            },
            up: {
              x: 1,
              y: 2,
              z: 3,
            },
          },
        },
      },
      true,
    );

    expect(send).not.toHaveBeenCalled();
  });

  it('does not send the request for a base camera with a zero-length up vector', () => {
    streamApi.flyTo(
      {
        baseCamera: {
          perspective: {
            lookAt: {
              x: 1,
              y: 2,
              z: 3,
            },
            position: {
              x: 1,
              y: 2,
              z: 3,
            },
            up: {
              x: 0,
              y: 0,
              z: 0,
            },
          },
        },
      },
      true,
    );

    expect(send).not.toHaveBeenCalled();
  });

  describe('updateDimensions', () => {
    it('sends the request for valid dimensions', () => {
      streamApi.updateDimensions(
        {
          dimensions: {
            height: 5,
            width: 5,
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for invalid dimensions', () => {
      streamApi.updateDimensions(
        {
          dimensions: {
            height: 5,
            width: Number.NaN,
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('hitItems', () => {
    it('sends the request for a valid point', () => {
      streamApi.hitItems(
        {
          point: {
            x: 5,
            y: 5,
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for an invalid point', () => {
      streamApi.hitItems(
        {
          point: {
            x: 5,
            y: Number.NaN,
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('updateCrossSectioning', () => {
    it('sends the request for a valid normal and offset', () => {
      streamApi.updateCrossSectioning(
        {
          crossSectioning: {
            sectionPlanes: [
              {
                normal: {
                  x: 1,
                  y: 2,
                  z: 3,
                },
                offset: 4,
              },
            ],
          },
        },
        true,
      );

      expect(send).toHaveBeenCalled();
    });

    it('does not send the request for an invalid normal', () => {
      streamApi.updateCrossSectioning(
        {
          crossSectioning: {
            sectionPlanes: [
              {
                normal: {
                  x: Infinity,
                  y: 2,
                  z: 3,
                },
                offset: 4,
              },
            ],
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });

    it('does not send the request for an invalid offset', () => {
      streamApi.updateCrossSectioning(
        {
          crossSectioning: {
            sectionPlanes: [
              {
                normal: {
                  x: 1,
                  y: 2,
                  z: 3,
                },
                offset: Number.NaN,
              },
            ],
          },
        },
        true,
      );

      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('updateModelView', () => {
    const itemModelView = {
      sceneItemId: { msb: 1, lsb: 2 },
      modelViewId: { msb: 3, lsb: 4 },
    };

    function nextSentUpdateModelView():
      vertexvis.protobuf.stream.IUpdateModelViewPayload | null | undefined {
      const message = ws.nextSent((d) => decode(d as Uint8Array));
      return message.request?.updateModelView;
    }

    it('can send the model view without an annotationVisibility', () => {
      streamApi.updateModelView({ itemModelView }, false);

      const payload = nextSentUpdateModelView();
      expect(payload).toMatchObject({ itemModelView: expect.anything() });
      // `expect.anything()` does not match `null` or `undefined`, so this
      // asserts the decoded message has no annotation visibility.
      expect(payload).not.toMatchObject({
        annotationVisibility: expect.anything(),
      });
    });

    it('sends list of visibleAnnotationIds', () => {
      streamApi.updateModelView(
        {
          itemModelView,
          annotationVisibility: {
            visibleAnnotationIds: [
              { msb: 5, lsb: 6 },
              { msb: 7, lsb: 8 },
            ],
          },
        },
        false,
      );

      const payload = nextSentUpdateModelView();
      expect(
        payload?.annotationVisibility?.visibleAnnotationIds?.map((id) => [
          id.msb?.toString(),
          id.lsb?.toString(),
        ]),
      ).toEqual([
        ['5', '6'],
        ['7', '8'],
      ]);
    });

    it('can send an annotationVisibility with empty array of visibleAnnotationIds', () => {
      streamApi.updateModelView(
        { itemModelView, annotationVisibility: { visibleAnnotationIds: [] } },
        false,
      );

      const payload = nextSentUpdateModelView();
      expect(payload?.annotationVisibility).toEqual({
        visibleAnnotationIds: [],
      });
    });
  });
});

function mockRequestId(): string {
  const requestId = (Math.random() * 100000).toString();
  (UUID.create as Mock).mockReturnValueOnce(requestId);
  return requestId;
}
