import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { Config } from '../config.js';
import { ensureLoggedIn } from './login.js';
import { waitForSettle, watchPage } from './settle.js';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

export const VIEWPORT = { width: 1280, height: 800 } as const;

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

  /** Number of visitor contexts currently open (for tests and leak checks). */
  get openContexts(): number {
    return this.open;
  }

  async newPage(): Promise<{ context: BrowserContext; page: Page }> {
    const context = await this.browser.newContext({ viewport: VIEWPORT, storageState: this.state, locale: 'en-US' });
    this.open++;
    context.once('close', () => { this.open--; });
    try {
      const page = await context.newPage();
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
