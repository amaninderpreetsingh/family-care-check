import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { afterEach, expect, test } from 'vitest';
import BaseLayout from '../../../src/layouts/BaseLayout.astro';
import { env } from '../../../src/lib/env';

afterEach(() => {
  env.PUBLIC_CF_ANALYTICS_TOKEN = '';
});

const render = async (props: Record<string, unknown> = {}) =>
  (await AstroContainer.create()).renderToString(BaseLayout, { props: { title: 'Test', ...props } });

test('the analytics beacon is there only when its token is set', async () => {
  expect(await render()).not.toContain('cloudflareinsights');
  env.PUBLIC_CF_ANALYTICS_TOKEN = 'abc123';
  const html = await render();
  expect(html).toContain('src="https://static.cloudflareinsights.com/beacon.min.js"');
  expect(html).toMatch(/data-cf-beacon="[^"]*abc123/);
});

test('text in structured data cannot close its script tag', async () => {
  const html = await render({ jsonLd: [{ '@type': 'Thing', name: '</script><img src=x>' }] });
  expect(html).not.toContain('</script><img');
  expect(html).toContain('\\u003c/script>\\u003cimg src=x>');
});
