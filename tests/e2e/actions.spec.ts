import { expect, test } from '@playwright/test';
import { loadConfig } from '../../src/config.js';
import { CrmActions } from '../../src/crm/actions.js';
import { CrmBrowser } from '../../src/crm/browser.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });
// The shared demo resets its data; National Lumber is one of its seed accounts.
const SEED_ACCOUNT = 'National Lumber';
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

/** The ref of the first snapshot line matching `pattern`. */
const refOf = (text: string, pattern: RegExp) => {
  const line = text.split('\n').find((l) => pattern.test(l));
  return /\[ref=(e\d+)\]/.exec(line ?? '')?.[1] ?? '';
};

test('fill takes an ISO date in a date field, writes it in the CRM format and it survives blur', async () => {
  const { page, context } = await crm.newPage();
  const a = new CrmActions(page, cfg.crmBaseUrl);
  const r0 = await a.open('#Task/create');
  const r = await a.fill(refOf(r0.snapshot.text, /textbox "Date Due"/), '2026-12-04');
  expect(r.ok).toBe(true);
  expect(r.message).toContain('04.12.2026');
  await page.locator('input[data-name="name"]').click();
  await expect(page.locator('input[data-name="dateEnd"]')).toHaveValue('04.12.2026');
  await context.close();
});

test('fill in a link field lists the suggestions as options, and clicking one links the record', async () => {
  const { page, context } = await crm.newPage();
  const a = new CrmActions(page, cfg.crmBaseUrl);
  const r0 = await a.open('#Task/create');
  const r = await a.fill(refOf(r0.snapshot.text, /textbox "Parent" /), SEED_ACCOUNT);
  const option = refOf(r.snapshot.text, /option "National Lumber[^"]*" \[ref=/);
  expect(option).not.toBe('');
  const picked = await a.click(option);
  expect(picked.ok).toBe(true);
  await expect(page.locator('input[data-name="parentId"]')).not.toHaveValue('');
  await context.close();
});

test('refilling a link field with the same text after leaving it still lists the suggestions', async () => {
  const { page, context } = await crm.newPage();
  const a = new CrmActions(page, cfg.crmBaseUrl);
  const r0 = await a.open('#Task/create');
  const parent = refOf(r0.snapshot.text, /textbox "Parent" /);
  await a.fill(parent, SEED_ACCOUNT);
  await a.fill(refOf(r0.snapshot.text, /textbox "Name"/), 'probe'); // leave the link field without picking
  const r = await a.fill(parent, SEED_ACCOUNT);
  expect(refOf(r.snapshot.text, /option "National Lumber[^"]*" \[ref=/)).not.toBe('');
  await context.close();
});

test('a navigation settles only after the code it loads: the result is the new page, not the old one', async () => {
  const { page, context } = await crm.newPage();
  const a = new CrmActions(page, cfg.crmBaseUrl);
  const list = await a.open('#Account');
  const [, name, ref] = /row: link "([^"]+)" \[ref=(e\d+)\]/.exec(list.snapshot.text)!;
  // EspoCRM loads view code lazily with <script> tags; slow them down to widen the race.
  await page.route(/\.js(\?|$)/, async (route) => { await new Promise((r) => setTimeout(r, 1200)); await route.continue(); });
  const r = await a.click(ref!);
  const heading = r.snapshot.text.split('\n').find((l) => l.startsWith('Heading:'));
  expect(heading).toContain(name);
  await context.close();
});
