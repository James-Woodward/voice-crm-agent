/**
 * Takes the two UI screenshots in docs/img/ from a running demo, using typed requests.
 *   DEMO_URL="https://<app>.fly.dev/?k=<key>" npx tsx scripts/doc-screenshots.ts
 * Each request runs the real agent on the shared EspoCRM demo (about a cent in total); the second
 * one creates a lead there.
 */
import { mkdirSync } from 'node:fs';
import { chromium, type Page } from 'playwright';

const url = process.env.DEMO_URL;
if (!url) throw new Error('Set DEMO_URL to the demo link, including its ?k= key.');
mkdirSync('docs/img', { recursive: true });

async function ask(page: Page, text: string): Promise<void> {
  await page.getByPlaceholder('or type a request').fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
  // The page marks a running request with body.thinking; wait for it to start and to end.
  await page.locator('body.thinking').waitFor({ timeout: 30_000 });
  await page.locator('body:not(.thinking)').waitFor({ timeout: 180_000 });
  await page.waitForTimeout(2_500); // let the live view repaint the final page
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 });
await page.goto(url);
await page.getByRole('button', { name: 'Start' }).click();
await page.getByTestId('status').filter({ hasText: /ready/i }).waitFor({ timeout: 90_000 });
await page.locator('details.steps').evaluate((d) => { (d as HTMLDetailsElement).open = true; });

await ask(page, 'How many contacts does National Lumber have?');
await page.screenshot({ path: 'docs/img/ui-answer.png' });

await ask(page, 'Create a lead for Anna Schmidt at Acme');
await page.screenshot({ path: 'docs/img/ui-create.png' });

await browser.close();
console.log('wrote docs/img/ui-answer.png and docs/img/ui-create.png');
