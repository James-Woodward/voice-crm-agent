import { expect, test } from '@playwright/test';
import { loadConfig } from '../../src/config.js';
import { CrmBrowser } from '../../src/crm/browser.js';
import { berlinDate, CrmVerifier, tomorrowBerlin } from './verify.js';

// Checks the test helpers themselves against the live demo (no Claude involved).
test.use({ trace: 'off' });
const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });

test('verifier creates and reads back an account with a contact', async () => {
  const crm = await CrmBrowser.launch(cfg);
  const v = await CrmVerifier.open(crm);
  try {
    const run = Date.now().toString(36);
    const id = await v.createAccount(`Verify ${run}`);
    await v.createContact('Max', `Weber-${run}`, id);
    expect(await v.findAccount(`Verify ${run}`)).toEqual([expect.objectContaining({ id, name: `Verify ${run}` })]);
    expect(await v.accountContacts(id)).toEqual([`Max Weber-${run}`]);
    expect(await v.findLeads(`Nobody-${run}`)).toEqual([]);
  } finally {
    await v.close();
    await crm.close();
  }
});

test('date helpers use the Berlin calendar', () => {
  expect(tomorrowBerlin(new Date('2026-12-05T23:30:00Z'))).toBe('2026-12-07');
  expect(berlinDate('2026-12-06 23:30:00')).toBe('2026-12-07');
});
