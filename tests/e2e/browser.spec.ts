import { expect, test } from '@playwright/test';
import { CrmBrowser } from '../../src/crm/browser.js';
import { loadConfig } from '../../src/config.js';
import { waitForSettle } from '../../src/crm/settle.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });

test('new page is logged in and on the CRM', async () => {
  const crm = await CrmBrowser.launch(cfg);
  const { page, context } = await crm.newPage();
  await expect(page.locator('#header .navbar')).toBeVisible();
  await expect(page.locator('select#field-userName')).toBeHidden();
  expect(crm.openContexts).toBe(1);
  await context.close();
  expect(crm.openContexts).toBe(0);
  await crm.close();
});

test('two pages are isolated contexts', async () => {
  const crm = await CrmBrowser.launch(cfg);
  const a = await crm.newPage();
  const b = await crm.newPage();
  expect(a.context).not.toBe(b.context);
  await a.context.close();
  await b.context.close();
  await crm.close();
});

test('waitForSettle returns once a list view has rendered its rows', async () => {
  const crm = await CrmBrowser.launch(cfg);
  const { page, context } = await crm.newPage();
  await page.evaluate(() => { window.location.hash = '#Lead'; });
  await waitForSettle(page);
  await expect(page.locator('#notification .fa-spinner')).toHaveCount(0);
  expect(await page.locator('#content table tbody tr').count()).toBeGreaterThan(0);
  await context.close();
  await crm.close();
});

test('a launch whose login fails closes the Chromium it started', async () => {
  const { chromium } = await import('playwright');
  const launch = chromium.launch.bind(chromium);
  const started: import('playwright').Browser[] = [];
  chromium.launch = async (o) => { const b = await launch(o); started.push(b); return b; };
  try {
    // Nothing listens on port 9, so the first navigation fails at once.
    await expect(CrmBrowser.launch({ crmBaseUrl: 'http://127.0.0.1:9/' })).rejects.toThrow();
  } finally {
    chromium.launch = launch;
  }
  expect(started).toHaveLength(1);
  expect(started[0]!.isConnected()).toBe(false);
});
