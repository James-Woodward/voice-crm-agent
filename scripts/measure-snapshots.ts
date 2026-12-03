/** Measures raw vs compact snapshot size on the live demo; writes docs/snapshot-sizes.json for the notes. */
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { CrmBrowser } from '../src/crm/browser.js';
import { waitForSettle } from '../src/crm/settle.js';
import { takeSnapshot } from '../src/crm/snapshot.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });
const crm = await CrmBrowser.launch(cfg);
const { page } = await crm.newPage();
const rows: { route: string; rawChars: number; compactChars: number; ms: number }[] = [];
async function measure(route: string) {
  await page.evaluate((h) => { window.location.hash = h; }, route);
  await waitForSettle(page);
  const raw = await page.ariaSnapshot({ mode: 'ai' });
  const t = Date.now();
  const s = await takeSnapshot(page);
  rows.push({ route: route.replace(/view\/\w+/, 'view/<id>'), rawChars: raw.length, compactChars: s.chars, ms: Date.now() - t });
}
await measure('#Lead/create');
await measure('#Account');
const href = await page.locator('#content a[href^="#Account/view/"]').first().getAttribute('href');
await measure(href!);
await measure('#Lead');
await crm.close();
console.table(rows);
writeFileSync('docs/snapshot-sizes.json', JSON.stringify({ date: new Date().toISOString().slice(0, 10), rows }, null, 2) + '\n');
