import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { expect, test } from 'vitest';
import IconSprite from '../../src/components/chrome/IconSprite.astro';

test('unit tests can render .astro components: the sprite has every icon once', async () => {
  const container = await AstroContainer.create();
  const html = await container.renderToString(IconSprite);
  const ids = [...html.matchAll(/<symbol id="(i-[a-z-]+)"/g)].map((m) => m[1]);
  expect(ids).toHaveLength(39);
  expect(new Set(ids).size).toBe(39);
  expect(ids).toEqual(expect.arrayContaining(['i-phone', 'i-mail', 'i-camera', 'i-back']));
});
