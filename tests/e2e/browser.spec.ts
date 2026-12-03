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
