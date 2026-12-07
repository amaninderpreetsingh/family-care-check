import { readdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { expectNoA11yViolations } from '../helpers/a11y';
import { expectNoHorizontalScroll } from '../helpers/layout';

const PATH = '/guides/does-medicare-pay-for-assisted-living';
const TITLE = 'Does Medicare pay for assisted living?';

test('lists every guide, and a guide has its contents, read aloud, sources and related links', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    window.speechSynthesis.speak = ({ text }) => {
      const html = document.documentElement;
      html.setAttribute('data-spoken', `${html.getAttribute('data-spoken') ?? ''} ${text}`);
    };
  });
  await page.goto('/guides');
  const main = page.getByRole('main');
  const guides = readdirSync('src/content/guides').filter((file) => file.endsWith('.md'));
  await expect(main.getByRole('listitem')).toHaveCount(guides.length);
  await expectNoHorizontalScroll(page);
  await expectNoA11yViolations(page);
  await page.screenshot({ path: testInfo.outputPath('guides.png'), fullPage: true });

  await main.getByRole('link', { name: TITLE }).click();
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(TITLE);
  await expect(main.getByText('Last reviewed 5 December 2026. Next check due March 2027.')).toBeVisible();

  const contents = page.getByRole('navigation', { name: 'On this page' });
  if (testInfo.project.name === 'phone') {
    await expect(contents.getByRole('link')).toHaveCount(0);
    await contents.getByText('On this page').click();
  }
  await expect(contents.getByRole('link')).toHaveText([
    'The short answer',
    'What Medicare does pay for',
    'What can help pay for assisted living',
    'Free help to sort it out',
    'Related',
  ]);
  await expectNoHorizontalScroll(page);
  await expectNoA11yViolations(page);
  await page.screenshot({ path: testInfo.outputPath('guide.png'), fullPage: true });
  await contents.getByRole('link', { name: 'Related' }).click();
  await expect(main.getByRole('heading', { name: 'Related' })).toBeInViewport();
  if (testInfo.project.name === 'desktop') await expect(contents).toBeInViewport({ ratio: 1 });

  await expect(main.getByRole('link', { name: 'Make a care plan: see who might pay in your case' })).toHaveAttribute('href', '/plan');
  await expect(main.getByRole('link', { name: 'Medicare: long-term care' })).toHaveAttribute('href', 'https://www.medicare.gov/coverage/long-term-care');

  await main.getByRole('button', { name: 'Read aloud' }).click();
  await expect(main.getByRole('button', { name: 'Stop reading' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-spoken', /Medicare does not pay for living in assisted living/);

  const jsonLd = (await page.locator('script[type="application/ld+json"]').allTextContents()).map((json) => JSON.parse(json) as { '@type': string });
  expect(jsonLd.find((item) => item['@type'] === 'Article')).toMatchObject({ headline: TITLE, dateModified: '2026-12-05' });
});
