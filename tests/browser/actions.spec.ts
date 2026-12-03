import { expect, test } from '@playwright/test';
import { CrmActions, isAllowedRoute } from '../../src/crm/actions.js';
import { fixture } from '../helpers/fixtures.js';

test.use({ viewport: { width: 1280, height: 800 } });

test('refuses routes outside the CRM', () => {
  expect(isAllowedRoute('#Lead/create')).toBe(true);
  expect(isAllowedRoute('#Account/view/c5b038af98c810504')).toBe(true);
  expect(isAllowedRoute('#')).toBe(true);
  expect(isAllowedRoute('https://evil.example')).toBe(false);
  expect(isAllowedRoute('javascript:alert(1)')).toBe(false);
  expect(isAllowedRoute('#Lead/../../x?y')).toBe(false);
  expect(isAllowedRoute('Lead')).toBe(false);
});

test('open refuses a non-CRM route without navigating', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const r = await new CrmActions(page, 'about:blank').open('https://evil.example');
  expect(r.ok).toBe(false);
  expect(r.message).toMatch(/not an EspoCRM route/i);
  expect(page.url()).toBe('about:blank');
});

test('unknown ref returns ok:false instead of throwing', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const actions = new CrmActions(page, 'about:blank');
  await actions.snapshot();
  const t = Date.now();
  const r = await actions.click('e99999');
  expect(r.ok).toBe(false);
  expect(r.message).toMatch(/e99999/);
  expect(r.message).not.toContain('\n');
  expect(Date.now() - t).toBeLessThan(5000);
});

test('fill types into the referenced field and returns a fresh snapshot', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const actions = new CrmActions(page, 'about:blank');
  const s = await actions.snapshot();
  const ref = s.snapshot.text.match(/textbox "Last Name" \[ref=(e\d+)\]/)![1]!;
  const r = await actions.fill(ref, 'Schmidt');
  expect(r.ok).toBe(true);
  await expect(page.locator(`aria-ref=${ref}`)).toHaveValue('Schmidt');
  expect(r.snapshot.text).toContain('Route:');
});

test('press accepts only navigation keys', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const actions = new CrmActions(page, 'about:blank');
  expect((await actions.press('Enter')).ok).toBe(true);
  const r = await actions.press('Control+A');
  expect(r.ok).toBe(false);
});

test('click outlines the target while acting', async ({ page }) => {
  await page.setContent(fixture('account-view.html'));
  const actions = new CrmActions(page, 'about:blank');
  const s = await actions.snapshot();
  const ref = s.snapshot.text.match(/button "Follow" \[ref=(e\d+)\]/)![1]!;
  const outlined = page.waitForFunction(() => [...document.querySelectorAll('*')].some((e) => (e as HTMLElement).style.outline.includes('orange')));
  await actions.click(ref);
  await outlined;
});

test('action messages name the element acted on', async ({ page }) => {
  await page.setContent(fixture('lead-create.html'));
  const actions = new CrmActions(page, 'about:blank');
  const s = await actions.snapshot();
  const ref = s.snapshot.text.match(/textbox "Last Name" \[ref=(e\d+)\]/)![1]!;
  const r = await actions.fill(ref, 'Schmidt');
  expect(r.message).toBe('Filled textbox "Last Name".');
});
