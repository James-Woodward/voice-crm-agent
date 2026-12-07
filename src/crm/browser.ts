import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { Config } from '../config.js';
import { ensureLoggedIn } from './login.js';
import { waitForSettle, watchPage } from './settle.js';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

export const VIEWPORT = { width: 1280, height: 800 } as const;

/** True for URLs on the CRM's own origin, and for data: and blob: URLs the CRM page creates itself. */
export function isCrmUrl(url: string, crmOrigin: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true;
  try {
    return new URL(url).origin === crmOrigin;
  } catch {
    return false;
  }
}

/**
 * Blocks every request that leaves the CRM's origin: the shared demo can hold links to any site, and
 * the server's browser must never load one, as a page or as a resource.
 */
async function guardContext(context: BrowserContext, baseUrl: string): Promise<void> {
  const origin = new URL(baseUrl).origin;
  await context.route(
    (url) => !isCrmUrl(url.href, origin),
    (route) => route.abort('blockedbyclient'),
  );
}

/** One Chromium for the whole server; one isolated, logged-in context per visitor. */
export class CrmBrowser {
  private open = 0;

  private constructor(
    private readonly browser: Browser,
    private readonly baseUrl: string,
    private state: StorageState | undefined,
  ) {}

  static async launch(cfg: Pick<Config, 'crmBaseUrl'>, opts: { headless?: boolean } = {}): Promise<CrmBrowser> {
    const browser = await chromium.launch({ headless: opts.headless ?? true });
    try {
      const crm = new CrmBrowser(browser, cfg.crmBaseUrl, undefined);
      const { context } = await crm.newPage();
      crm.state = await context.storageState();
      await context.close();
      return crm;
    } catch (err) {
      await browser.close().catch(() => {}); // a failed login must not leave a Chromium running
      throw err;
    }
  }

  /** False once Chromium has exited or crashed; the browser cannot open pages any more. */
  isConnected(): boolean {
    return this.browser.isConnected();
  }

  /** Number of visitor contexts currently open (for tests and leak checks). */
  get openContexts(): number {
    return this.open;
  }

  async newPage(): Promise<{ context: BrowserContext; page: Page }> {
    const context = await this.browser.newContext({ viewport: VIEWPORT, storageState: this.state, locale: 'en-US' });
    this.open++;
    context.once('close', () => { this.open--; });
    try {
      await guardContext(context, this.baseUrl);
      const page = await context.newPage();
      // Any other tab (a target=_blank link, window.open) is closed at once; the visitor only sees this page.
      context.on('page', (p) => { if (p !== page) void p.close().catch(() => {}); });
      watchPage(page);
      await page.goto(this.baseUrl, { waitUntil: 'domcontentloaded' });
      await ensureLoggedIn(page, this.baseUrl);
      await waitForSettle(page);
      return { context, page };
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}
