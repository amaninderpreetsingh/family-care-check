// The pages the ETL itself makes from frozen files, not the seeds in fixtures/pages. Catches the
// builders, the contract and the components drifting apart.
import { type ChildProcess, spawn } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

// Beside the main e2e server, which has built the Worker by now.
const port = Number(process.env.ORCH_PORT || 4321) + 1;
const site = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;
let log = '';

const isUp = () => fetch(`${site}/api/health`).then((response) => response.ok, () => false);

test.beforeAll(async () => {
  // One pipeline run is enough, so the desktop project checks both widths.
  test.skip(test.info().project.name !== 'desktop', 'runs once, in the desktop project');
  test.setTimeout(240_000);
  if (await isUp()) throw new Error(`Port ${port} is taken`);
  // Its own process group, so that stopping it also stops wrangler.
  server = spawn('bash', ['scripts/golden-pipeline.sh', String(port)], { detached: true });
  server.stdout?.on('data', (text) => (log += text));
  server.stderr?.on('data', (text) => (log += text));
  while (!(await isUp())) {
    if (server.exitCode !== null || server.signalCode !== null) throw new Error(`golden-pipeline.sh stopped:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
});

test.afterAll(() => {
  if (server?.pid && server.exitCode === null) process.kill(-server.pid, 'SIGTERM');
});

test('ETL pages: Devonshire shows its 2023 harm finding, and the new Atria license links the old one', async ({ page }, testInfo) => {
  await page.goto(`${site}/facility/devonshire-oaks-nursing-center-redwood-city-ca`);
  // The oldest finding in the archived release.
  await expect(page.locator('#sources')).toContainText('Inspections since 15 October 2021.');
  await page.locator('#questions').getByRole('link', { name: 'See the inspections' }).first().click();
  const inspections = page.getByRole('region', { name: /What inspectors found/ });
  await expect(inspections).toContainText('1 August 2023, complaint federal inspection: 1 finding, highest level G');
  await expect(inspections).toContainText('Level G, a resident was harmed');
  await expect(inspections.getByText('Dropped from Medicare’s current data. We keep the history.').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('devonshire.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalScroll(page);

  await page.goto(`${site}/facility/atria-at-foster-square-foster-city-ca`);
  await expect(page.getByRole('note').getByText('This home’s license changed on 24 July 2026', { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('atria.png'), fullPage: true });
  await page.getByRole('link', { name: 'See the previous license’s record' }).click();
  await expect(page).toHaveURL(/\/facility\/atria-at-foster-square-foster-city-ca-license-415600980$/);
  await expect(page.getByRole('note').getByText('This license closed on 2 September 2026', { exact: true })).toBeVisible();
});
