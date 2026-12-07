import { expect, test } from '@playwright/test';
import type { RunningServer } from '../../src/server/index.js';
import { KEY, noCrm, startTestServer } from '../helpers/server.js';

// The server's own Chromium lives in this worker; Playwright tracing would instrument it and race its cleanup.
test.use({ trace: 'off' });

let srv: RunningServer;
test.beforeAll(async () => { srv = await startTestServer(); });
test.afterAll(async () => { await srv?.close(); });

test('typed request shows transcript, steps and live frames', async ({ page }) => {
  await page.goto(`${srv.url}/?k=${KEY}`);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('live-view')).toHaveAttribute('src', /^data:image\/jpeg/, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Start' })).toBeHidden();
  await page.getByPlaceholder('or type a request').fill('open leads');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByTestId('transcript')).toContainText('open leads');
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
  await expect(page.getByTestId('step-log')).toContainText('open');
});

test('clicking an example sends it as a request', async ({ page }) => {
  await page.goto(`${srv.url}/?k=${KEY}`);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('status')).toContainText(/ready/i, { timeout: 60_000 });
  await page.getByTestId('examples').getByRole('button').first().click();
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
});

test('works with microphone permission denied', async ({ browser }) => {
  const ctx = await browser.newContext({ permissions: [] });
  const page = await ctx.newPage();
  await page.goto(`${srv.url}/?k=${KEY}`);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('status')).toContainText(/ready/i, { timeout: 60_000 });
  await page.getByRole('button', { name: /hold to talk/i }).dispatchEvent('pointerdown');
  await expect(page.getByTestId('status')).toContainText(/microphone/i);
  await page.getByPlaceholder('or type a request').fill('open leads');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
  await ctx.close();
});

test('shows budget message when the guard is exhausted', async ({ page }) => {
  const s = await startTestServer({ RECORDING_URL: 'https://example.com/recording' }, { spentUsd: 5, launchCrm: noCrm });
  try {
    await page.goto(`${s.url}/?k=${KEY}`);
    await page.getByRole('button', { name: 'Start' }).click();
    await expect(page.getByTestId('status')).toContainText(/spending limit/i);
    await expect(page.getByRole('link', { name: /recording/i })).toHaveAttribute('href', 'https://example.com/recording');
  } finally {
    await s.close();
  }
});
