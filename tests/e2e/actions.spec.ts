import { expect, test } from '@playwright/test';
import { loadConfig } from '../../src/config.js';
import { CrmActions } from '../../src/crm/actions.js';
import { CrmBrowser } from '../../src/crm/browser.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });
let crm: CrmBrowser;
test.beforeAll(async () => { crm = await CrmBrowser.launch(cfg); });
test.afterAll(async () => { await crm?.close(); });

test('open navigates by hash and reports the route', async () => {
  const { page, context } = await crm.newPage();
  const r = await new CrmActions(page, cfg.crmBaseUrl).open('#Account');
  expect(r.ok).toBe(true);
  expect(r.snapshot.route).toBe('#Account');
  expect(r.snapshot.text).toContain('- columns: Name');
  await context.close();
});

test('re-logs in when the session was dropped', async () => {
  const { page, context } = await crm.newPage();
  await context.clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('select#field-userName')).toBeVisible();
  const r = await new CrmActions(page, cfg.crmBaseUrl).open('#Lead');
  expect(r.ok).toBe(true);
  expect(r.snapshot.route).toBe('#Lead');
  await context.close();
});

test('select picks an option in an EspoCRM enum field', async () => {
  const { page, context } = await crm.newPage();
  const actions = new CrmActions(page, cfg.crmBaseUrl);
  const s = await actions.open('#Lead/create');
  const ref = s.snapshot.text.match(/(?:textbox|combobox) "Status" \[ref=(e\d+)\]/)![1]!;
  const r = await actions.select(ref, 'In Process');
  expect(r.message).toBe(r.ok ? r.message : 'should be ok');
  await expect(page.locator('.cell[data-name="status"]')).toContainText('In Process');
  await context.close();
});
