import { afterEach, expect, test, vi } from 'vitest';
import { resizePhoto } from '../../../src/lib/discharge/resize';

afterEach(() => vi.unstubAllGlobals());

/** Runs resizePhoto on a photo of this size, with the browser's canvas faked. */
async function resize(width: number, height: number) {
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ fillRect: vi.fn(), drawImage: vi.fn() }),
    toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob(['x'], { type })),
  };
  vi.stubGlobal('createImageBitmap', async () => ({ width, height, close: vi.fn() }));
  vi.stubGlobal('document', { createElement: () => canvas });
  const blob = await resizePhoto(new Blob(['photo'], { type: 'image/png' }));
  return { size: [canvas.width, canvas.height], type: blob.type };
}

test.each([
  ['a landscape phone photo', [4032, 3024], [1600, 1200]],
  ['a portrait phone photo', [3024, 4032], [1200, 1600]],
  ['a small photo, left at its size', [800, 600], [800, 600]],
  ['a very thin photo', [10000, 2], [1600, 1]],
])('makes a JPEG of at most 1600px: %s', async (_, [width, height], size) => {
  expect(await resize(width!, height!)).toEqual({ size, type: 'image/jpeg' });
});

test('fails on a file the browser can’t open as a photo', async () => {
  vi.stubGlobal('createImageBitmap', async () => {
    throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
  });
  await expect(resizePhoto(new Blob(['not a photo']))).rejects.toThrow('could not be decoded');
});
