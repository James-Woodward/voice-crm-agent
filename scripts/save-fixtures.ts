/**
 * Saves live EspoCRM pages as offline fixtures for the snapshot/action tests:
 * scripts removed, stylesheets inlined (so hidden menus stay hidden), base URL kept for images.
 * Usage: npx tsx scripts/save-fixtures.ts
 */
import { writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { loadConfig } from '../src/config.js';
import { CrmBrowser } from '../src/crm/browser.js';
import { waitForSettle } from '../src/crm/settle.js';

const cfg = loadConfig({ ANTHROPIC_API_KEY: 'unused', ...process.env });

async function freeze(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const doc = document.documentElement.cloneNode(true) as HTMLElement;
    doc.querySelectorAll('script, noscript, iframe').forEach((e) => e.remove());
    for (const link of [...doc.querySelectorAll('link[rel="stylesheet"]')] as HTMLLinkElement[]) {
      const href = new URL(link.getAttribute('href') ?? '', location.href).href;
      const css = await fetch(href).then((r) => r.text()).catch(() => '');
      const style = document.createElement('style');
      style.textContent = css.replace(/url\((['"]?)(?!data:)([^'")]+)\1\)/g, (_m, _q, u) => `url("${new URL(u, href).href}")`);
      link.replaceWith(style);
    }
    // Keep form values typed so far.
    doc.querySelectorAll('input').forEach((i) => i.setAttribute('value', (i as HTMLInputElement).value));
    return '<!DOCTYPE html>\n' + doc.outerHTML;
  });
}

const crm = await CrmBrowser.launch(cfg);
const { page } = await crm.newPage();
async function save(hash: string, file: string) {
  await page.evaluate((h) => { window.location.hash = h; }, hash);
  await waitForSettle(page);
  writeFileSync(`tests/fixtures/${file}`, await freeze(page));
  console.log('saved', file, 'from', hash);
}
await save('#Lead/create', 'lead-create.html');
await save('#Account', 'account-list.html');
const href = await page.locator('#content a[href^="#Account/view/"]').first().getAttribute('href');
await save(href!, 'account-view.html');
await crm.close();
