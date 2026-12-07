import type { CrmBrowser } from './browser.js';

/**
 * The shared CRM browser, launched (and logged in) in the background so the server can answer
 * at once. A page asked for during the launch waits for it; a failed launch is reported and
 * retried on the next page, so one bad start never leaves the server unable to serve visitors.
 */
export class LazyCrm {
  private launching: Promise<CrmBrowser>;
  private browser: CrmBrowser | undefined;

  constructor(
    private readonly launch: () => Promise<CrmBrowser>,
    private readonly onError: (err: unknown) => void = () => {},
  ) {
    this.launching = this.start();
    this.launching.catch(() => {}); // reported in start(); a waiting newPage gets the rejection too
  }

  private start(): Promise<CrmBrowser> {
    return this.launch().then(
      (b) => (this.browser = b),
      (err: unknown) => { this.onError(err); throw err; },
    );
  }

  async newPage(): ReturnType<CrmBrowser['newPage']> {
    let browser: CrmBrowser;
    try {
      browser = await this.launching;
    } catch {
      this.launching = this.start();
      browser = await this.launching;
    }
    return browser.newPage();
  }

  /** Visitor contexts open in the launched browser; 0 while it is still starting. */
  get openContexts(): number {
    return this.browser?.openContexts ?? 0;
  }

  async close(): Promise<void> {
    const browser = await this.launching.catch(() => undefined);
    await browser?.close();
  }
}
