import type { Page } from 'playwright';

const USER_SELECT = 'select#field-userName';
const LOGIN_BUTTON = '#btn-login';
/** Present on every logged-in EspoCRM page, whatever the (user-configurable) navigation contains. */
export const LOGGED_IN_SELECTOR = '#header .navbar';

export async function isLoginScreen(page: Page): Promise<boolean> {
  return page.locator(USER_SELECT).isVisible().catch(() => false);
}

/**
 * Logs in to the EspoCRM demo when its login screen is showing. The demo has no password:
 * the only user is "Administrator" (value `admin`). No-op when already logged in.
 */
export async function ensureLoggedIn(page: Page, baseUrl: string, timeoutMs = 30_000): Promise<void> {
  const loggedIn = page.locator(LOGGED_IN_SELECTOR);
  const userSelect = page.locator(USER_SELECT);
  // Wait for whichever screen the app renders first.
  await loggedIn.or(userSelect).first().waitFor({ state: 'visible', timeout: timeoutMs }).catch(async () => {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await loggedIn.or(userSelect).first().waitFor({ state: 'visible', timeout: timeoutMs });
  });
  if (!(await userSelect.isVisible())) return;
  await userSelect.selectOption('admin').catch(() => {});
  const button = page.locator(LOGIN_BUTTON);
  await button.waitFor({ state: 'visible', timeout: timeoutMs });
  await page.waitForFunction((sel) => !(document.querySelector(sel) as HTMLButtonElement | null)?.disabled, LOGIN_BUTTON, { timeout: timeoutMs });
  await button.click();
  await loggedIn.waitFor({ state: 'visible', timeout: timeoutMs });
}
