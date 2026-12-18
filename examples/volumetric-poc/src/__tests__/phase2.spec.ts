import type { ReceivedFrame } from '@vertexvis/viewer';
import { describe, expect, it } from 'vitest';

import { isStartupFrameReady } from '../captures';

function startupFrame(
  partialFrame: boolean,
  width: number,
  height: number,
): ReceivedFrame {
  return {
    partialFrame,
    image: {
      imageAttr: {
        imageRect: { x: 0, y: 0, width, height },
      },
    },
  } as unknown as ReceivedFrame;
}

describe('Phase 2 volumetric-poc fixes', () => {
  describe('isStartupFrameReady', () => {
    it('defers 1x1 partial progressive-load frames until non-partial or grace timeout', () => {
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 0)).toBe(false);
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 1500)).toBe(false);
      expect(isStartupFrameReady(startupFrame(true, 1, 1), 3000)).toBe(true);
    });

    it('accepts non-partial frames immediately regardless of rect size', () => {
      expect(isStartupFrameReady(startupFrame(false, 1, 1), 0)).toBe(true);
      expect(isStartupFrameReady(startupFrame(false, 1024, 768), 0)).toBe(true);
    });

    it('accepts geometry-bearing partial frames after the short 500 ms wait', () => {
      expect(isStartupFrameReady(startupFrame(true, 640, 480), 200)).toBe(
        false,
      );
      expect(isStartupFrameReady(startupFrame(true, 640, 480), 500)).toBe(true);
    });
  });
});
