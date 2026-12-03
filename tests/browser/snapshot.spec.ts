import { expect, test } from '@playwright/test';
import { takeSnapshot } from '../../src/crm/snapshot.js';
import { fixture } from '../helpers/fixtures.js';

test.use({ viewport: { width: 1280, height: 800 } });

test('account view snapshot is compact and keeps refs', async ({ page }) => {
  await page.setContent(fixture('account-view.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toMatch(/^Nav: .*Invoices #Invoice/m);
  expect(s.text).not.toContain('Tax Codes [ref=');            // banner collapsed
  expect(s.text).toMatch(/button "Edit" \[ref=e\d+\]/);
  expect(s.text).not.toMatch(/[-]/);               // icon-font glyphs removed
  expect(s.text).not.toContain('[cursor=pointer]');
  expect(s.chars).toBe(s.text.length);
  expect(s.chars).toBeLessThan(8000);                          // ~2k tokens
});

test('heading line names the record', async ({ page }) => {
  await page.setContent(fixture('account-view.html'));
  const s = await takeSnapshot(page);
  expect(s.title).toMatch(/^Accounts › \S/);
  expect(s.text).toContain(`Heading: ${s.title}`);
});

test('refs resolve to fillable elements', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const s = await takeSnapshot(page);
  const ref = s.text.match(/textbox "Last Name" \[ref=(e\d+)\]/)![1];
  await page.locator(`aria-ref=${ref}`).fill('Schmidt');
  await expect(page.locator(`aria-ref=${ref}`)).toHaveValue('Schmidt');
});

test('unlabelled form fields get their field label as name', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toMatch(/textbox "Account Name" \[ref=e\d+\]/);
  expect(s.text).toMatch(/textbox "Email" \[ref=e\d+\]/);
});

test('a dropdown field shows as a combobox, not a textbox, so it gets the select tool', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toMatch(/combobox "Status" \[ref=e\d+\]/);
  expect(s.text).not.toMatch(/textbox "Status"/);
});

test('a sub-field of a grouped field is named after itself, not the group', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toMatch(/combobox "Salutation" \[ref=e\d+\]/);
  expect(s.text).not.toMatch(/textbox "Name" \[ref/);
});

test('list view renders one line per row with the record link ref', async ({ page }) => {
  await page.setContent(fixture('account-list.html'));
  const s = await takeSnapshot(page);
  expect(s.text).toMatch(/^\s*- columns: Name \| Industry \| Type \| Country$/m);
  expect(s.text).toMatch(/^\s*- row: link "[^"]+" \[ref=e\d+\] \|.*$/m);
  expect(s.text).not.toContain('columnheader');
  expect(s.chars).toBeLessThan(8000);
});
