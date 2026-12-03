import type { Page, Request } from 'playwright';

/** EspoCRM shows a "Loading…" alert with a spinner in #notification while it fetches data. */
export const LOADING_SELECTOR = '#notification .fa-spinner';

const QUIET_MS = 400;
const POLL_MS = 50;

const pending = new WeakMap<Page, Set<Request>>();

/**
 * Counts the page's in-flight XHR/fetch and script requests. Scripts count because EspoCRM loads a view's
 * code lazily before it fetches the view's data: without them a navigation looked quiet while the old page
 * was still on screen. Attached once per page, on first use.
 */
function trackRequests(page: Page): Set<Request> {
  let set = pending.get(page);
  if (set) return set;
  const inflight = new Set<Request>();
  const isApi = (r: Request) => ['xhr', 'fetch', 'script'].includes(r.resourceType());
  page.on('request', (r) => { if (isApi(r)) inflight.add(r); });
  page.on('requestfinished', (r) => inflight.delete(r));
  page.on('requestfailed', (r) => inflight.delete(r));
  pending.set(page, inflight);
  return inflight;
}

/** Call once when a page is created so requests that start before the first settle are counted. */
export function watchPage(page: Page): void {
  trackRequests(page);
}

/**
 * Waits until the page has had no API request in flight and no EspoCRM loading spinner for a continuous
 * quiet window, then returns. EspoCRM starts its data request a little after a route change, so a plain
 * `networkidle` resolves too early. Never throws: a page that keeps polling counts as settled at the timeout.
 */
export async function waitForSettle(page: Page, timeoutMs = 8000): Promise<void> {
  const inflight = trackRequests(page);
  const deadline = Date.now() + timeoutMs;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const spinner = await page.locator(LOADING_SELECTOR).first().isVisible().catch(() => false);
    if (inflight.size > 0 || spinner) quietSince = Date.now();
    else if (Date.now() - quietSince >= QUIET_MS) return;
    await page.waitForTimeout(POLL_MS).catch(() => {});
  }
}
