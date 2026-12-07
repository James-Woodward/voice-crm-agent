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

// Browser windows on common screens (the visible page area, below the tabs and address bar).
for (const size of [{ width: 1920, height: 960 }, { width: 1536, height: 730 }, { width: 1366, height: 650 }]) {
  test(`the whole app fits a ${size.width}×${size.height} window without scrolling`, async ({ browser }) => {
    const page = await browser.newPage({ viewport: size });
    await page.goto(`${srv.url}/?k=${KEY}`);
    // Lay out the session screen as it is after Start (no session needed to check the layout).
    await page.evaluate(() => {
      document.getElementById('start-screen')!.hidden = true;
      document.getElementById('app')!.hidden = false;
      document.getElementById('controls')!.hidden = false;
    });
    const fits = await page.evaluate(() => {
      const inView = (sel: string) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && r.height > 0;
      };
      return {
        noScroll: document.scrollingElement!.scrollHeight <= innerHeight,
        header: inView('.top'),
        live: inView('.live'),
        transcriptTop: inView('.side h2'),
        talk: inView('#ptt'),
        status: inView('#status'),
      };
    });
    expect(fits).toEqual({ noScroll: true, header: true, live: true, transcriptTop: true, talk: true, status: true });
    await page.close();
  });
}
