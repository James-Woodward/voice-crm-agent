import { expect, test } from '@playwright/test';
import type { RunningServer } from '../../src/server/index.js';
import { KEY, startTestServer } from '../helpers/server.js';

// Chromium's fake microphone (a beep), with permission granted.
test.use({
  trace: 'off',
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

let srv: RunningServer;
test.afterEach(async () => { await srv?.close(); });

test('in text mode, holding talk says voice is unavailable and typing still works', async ({ page }) => {
  srv = await startTestServer();
  await page.goto(`${srv.url}/?k=${KEY}`);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('status')).toContainText(/voice is off/i, { timeout: 60_000 });
  await page.getByRole('button', { name: /hold to talk/i }).dispatchEvent('pointerdown');
  await expect(page.getByTestId('status')).toContainText(/voice isn.t available/i);
  await page.getByRole('button', { name: /hold to talk/i }).dispatchEvent('pointerup');
  await page.getByPlaceholder('or type a request').fill('open leads');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
});

test('falls back to typing when the speech service rejects the key', async ({ page }) => {
  srv = await startTestServer({ DEEPGRAM_API_KEY: 'invalid-key-for-test' });
  await page.goto(`${srv.url}/?k=${KEY}`);
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('status')).toContainText(/ready/i, { timeout: 60_000 });
  const talk = page.getByRole('button', { name: /hold to talk/i });
  await talk.dispatchEvent('pointerdown');
  await expect(page.getByTestId('status')).toContainText(/listening/i);
  await page.waitForTimeout(600);
  await talk.dispatchEvent('pointerup');
  await expect(page.getByTestId('status')).toContainText(/voice is off/i, { timeout: 15_000 });
  await page.getByPlaceholder('or type a request').fill('open leads');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('transcript')).toContainText('Fake reply.');
});
