import type { Locator, Page } from 'playwright';
import { isCrmUrl } from './browser.js';
import { ensureLoggedIn, isLoginScreen } from './login.js';
import { waitForSettle } from './settle.js';
import { takeSnapshot, type PageSnapshot } from './snapshot.js';

export type ActionResult = { ok: boolean; message: string; snapshot: PageSnapshot };

const ACTION_TIMEOUT_MS = 10_000;
const HIGHLIGHT_MS = 600;
const ALLOWED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']);
const ROUTE = /^#(?:[A-Za-z]+(?:\/[A-Za-z0-9_/-]*)?)?$/;
const REF = /^e\d+$/;

/** True only for EspoCRM hash routes such as `#Lead`, `#Lead/create`, `#Account/view/<id>`, or bare `#`. */
export function isAllowedRoute(route: string): boolean {
  return ROUTE.test(route) && !route.includes('..');
}

/** Playwright errors span many lines with call logs; the model needs the first one. */
function oneLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const first = msg.split('\n').find((l) => l.trim()) ?? msg;
  return first.replace(/\s+/g, ' ').trim().slice(0, 200);
}

class ActionError extends Error {}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const DATE_FORMAT = String.raw`(async () => {
  const get = async (p) => {
    try { const r = await fetch('api/v1/' + p, { credentials: 'include' }); return r.ok ? await r.json() : {}; } catch (e) { return {}; }
  };
  const app = await get('App/user');
  const settings = await get('Settings');
  return (app && app.preferences && app.preferences.dateFormat) || settings.dateFormat || 'YYYY-MM-DD';
})()`;

/** Writes an ISO date (YYYY-MM-DD) in the CRM's date format; anything else, or a format with other tokens, is unchanged. */
export function isoToCrmDate(text: string, format: string): string {
  const m = ISO_DATE.exec(text.trim());
  if (!m || !/^(YYYY|MM|DD|[^A-Za-z])+$/.test(format)) return text;
  return format.replace(/YYYY|MM|DD/g, (t) => (t === 'YYYY' ? m[1]! : t === 'MM' ? m[2]! : m[3]!));
}

/**
 * The agent's hands on the CRM page. Every action outlines its target so viewers can follow,
 * waits for the page to settle, logs in again if the demo dropped the session, and returns a fresh
 * snapshot. Failures come back as `ok: false` with a one-line reason; nothing throws.
 */
export class CrmActions {
  constructor(
    private readonly page: Page,
    private readonly baseUrl: string,
  ) {}

  async snapshot(): Promise<ActionResult> {
    return { ok: true, message: 'Current page.', snapshot: await this.read() };
  }

  async screenshot(): Promise<{ jpegBase64: string }> {
    const buf = await this.page.screenshot({ type: 'jpeg', quality: 60 });
    return { jpegBase64: buf.toString('base64') };
  }

  async open(route: string): Promise<ActionResult> {
    if (!isAllowedRoute(route)) return this.fail(`"${route}" is not an EspoCRM route; only routes like #Lead or #Account/view/<id> can be opened.`);
    return this.run(`Opened ${route}.`, async () => {
      await this.page.evaluate((h) => { window.location.hash = h; }, route);
    }, true);
  }

  async click(ref: string): Promise<ActionResult> {
    return this.run(`Clicked ${this.describe(ref)}.`, async () => {
      const loc = await this.target(ref);
      await loc.click({ timeout: ACTION_TIMEOUT_MS });
    });
  }

  /**
   * Fills a text field. A date field takes an ISO date and gets it in the CRM's own format. A key press
   * after the fill commits the value in widgets that only parse on key events (the date picker clears a
   * pasted value on blur otherwise) and opens a link field's suggestions.
   */
  async fill(ref: string, text: string): Promise<ActionResult> {
    const what = this.describe(ref);
    let written = text;
    return this.run(`Filled ${what}.`, async () => {
      const loc = await this.target(ref);
      const kind = await loc
        .evaluate((e) => {
          const group = e.closest('.input-group');
          return group?.querySelector('.date-picker-btn') ? 'date' : group?.querySelector('[data-action="selectLink"]') ? 'link' : 'text';
        })
        .catch(() => 'text');
      if (kind === 'date') written = isoToCrmDate(text, await this.dateFormat());
      await loc.fill(written, { timeout: ACTION_TIMEOUT_MS });
      await loc.press('End', { timeout: ACTION_TIMEOUT_MS });
      if (kind === 'link' && text.trim()) {
        // The autocomplete only queries when the text changed since it last looked; ArrowDown shows it anyway.
        const shown = await this.page.locator('.autocomplete-suggestion').first().waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false);
        if (!shown) await loc.press('ArrowDown', { timeout: ACTION_TIMEOUT_MS });
      }
    }).then((r) => (r.ok && written !== text ? { ...r, message: `Filled ${what} with ${written} (${text}).` } : r));
  }

  async select(ref: string, option: string): Promise<ActionResult> {
    let chosen = option;
    const what = this.describe(ref);
    return this.run(`Selected "${option}" in ${what}.`, async () => {
      const loc = await this.target(ref);
      chosen = await this.chooseOption(loc, option);
    }).then((r) => (r.ok ? { ...r, message: `Selected "${chosen}" in ${what}.` } : r));
  }

  async press(key: string): Promise<ActionResult> {
    if (!ALLOWED_KEYS.has(key)) return this.fail(`Key "${key}" is not allowed; use one of ${[...ALLOWED_KEYS].join(', ')}.`);
    return this.run(`Pressed ${key}.`, async () => {
      await this.page.keyboard.press(key);
    });
  }

  // ---- internals ----

  private lastText = '';
  private format: string | null = null;

  /** The date format the CRM shows: the user's preference, else the system setting. */
  private async dateFormat(): Promise<string> {
    // A script string, not a function: tsx would inject its __name helper, which the page lacks.
    this.format ??= (await this.page.evaluate(DATE_FORMAT)) as string;
    return this.format;
  }

  private async read(): Promise<PageSnapshot> {
    const s = await takeSnapshot(this.page);
    this.lastText = s.text;
    return s;
  }

  /** The element's role and name from the latest snapshot, e.g. 'button "Save"'; the bare ref if unknown. */
  private describe(ref: string): string {
    if (!REF.test(ref)) return ref;
    const m = this.lastText.match(new RegExp(String.raw`([a-z]+(?: "(?:[^"\\]|\\.)*")?)(?: \[(?!ref=)[^\]]*\])* \[ref=${ref}\]`));
    return m?.[1] ?? ref;
  }

  private async fail(message: string): Promise<ActionResult> {
    return { ok: false, message, snapshot: await this.read().catch(() => emptySnapshot()) };
  }

  /** Resolves a snapshot ref and outlines the element; throws ActionError when the ref is unknown. */
  private async target(ref: string): Promise<Locator> {
    if (!REF.test(ref)) throw new ActionError(`"${ref}" is not an element ref; use a ref like e12 from the latest snapshot.`);
    const loc = this.page.locator(`aria-ref=${ref}`);
    const count = await loc.count().catch(() => 0);
    if (count === 0) throw new ActionError(`Element ${ref} is not on the page any more; take a new snapshot.`);
    await this.highlight(loc);
    return loc;
  }

  /** 2 px orange outline for 600 ms, so people watching the live view see what the agent touches. */
  private async highlight(loc: Locator): Promise<void> {
    await loc
      .evaluate((el, ms) => {
        const h = el as HTMLElement;
        const prev = h.style.outline;
        h.style.outline = '2px solid orange';
        h.style.outlineOffset = '1px';
        setTimeout(() => { h.style.outline = prev; }, ms);
      }, HIGHLIGHT_MS)
      .catch(() => {});
    await this.page.waitForTimeout(150);
  }

  /** Native <select>, EspoCRM's selectize dropdowns, or a generic combobox with role=option items. */
  private async chooseOption(loc: Locator, option: string): Promise<string> {
    const kind = await loc.evaluate((el) => {
      if (el instanceof HTMLSelectElement && el.offsetParent !== null) return 'native';
      return el.closest('.selectize-control') ? 'selectize' : 'other';
    });
    if (kind === 'native') {
      const labels = await texts(loc.locator('option'));
      const match = pick(labels, option);
      if (!match) throw new ActionError(`No option "${option}". Options: ${labels.filter(Boolean).join(', ')}`);
      await loc.selectOption({ label: match }, { timeout: ACTION_TIMEOUT_MS });
      return match;
    }
    if (kind === 'selectize') {
      const control = loc.locator('xpath=ancestor-or-self::*[contains(@class,"selectize-control")][1]');
      await control.locator('.selectize-input').click({ timeout: ACTION_TIMEOUT_MS });
      const items = control.locator('.selectize-dropdown .option');
      await items.first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
      // Bulk reads (allInnerTexts/evaluateAll) on this chained locator came back empty in Playwright 1.65,
      // so read the labels from the control element itself and click by index.
      const labels = await control.evaluate((c) =>
        [...c.querySelectorAll('.selectize-dropdown .option')].map((o) => (o.textContent ?? '').trim()),
      );
      const match = pick(labels, option);
      if (!match) {
        await this.page.keyboard.press('Escape');
        throw new ActionError(`No option "${option}". Options: ${labels.filter(Boolean).join(', ')}`);
      }
      await items.nth(labels.indexOf(match)).click({ timeout: ACTION_TIMEOUT_MS });
      return match;
    }
    await loc.click({ timeout: ACTION_TIMEOUT_MS });
    const opts = this.page.getByRole('option').locator('visible=true');
    await opts.first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    const labels = await texts(opts);
    const match = pick(labels, option);
    if (!match) throw new ActionError(`No option "${option}". Options: ${labels.filter(Boolean).join(', ') || 'none visible'}`);
    await opts.filter({ hasText: match }).first().click({ timeout: ACTION_TIMEOUT_MS });
    return match;
  }

  /**
   * Runs an action, settles, and recovers once from a dropped session. After a re-login, element refs
   * are stale, so only `open` repeats itself; other actions report that the agent must look again.
   */
  private async run(okMessage: string, act: () => Promise<void>, repeatable = false): Promise<ActionResult> {
    try {
      if (await isLoginScreen(this.page)) {
        await ensureLoggedIn(this.page, this.baseUrl);
        await waitForSettle(this.page);
        if (!repeatable) return this.fail('The CRM session had expired and was restored; take a new snapshot and try again.');
      }
      const before = this.page.url();
      let popup = false;
      const onPopup = () => { popup = true; };
      this.page.on('popup', onPopup);
      try {
        await act();
        await waitForSettle(this.page);
      } finally {
        this.page.off('popup', onPopup);
      }
      if (popup || !isCrmUrl(this.page.url(), new URL(this.baseUrl).origin)) {
        // The browser context blocks other sites; put the page back where it was.
        if (this.page.url() !== before) {
          await this.page.goto(before, { waitUntil: 'domcontentloaded' });
          await waitForSettle(this.page);
        }
        return this.fail('That link leads outside the CRM, so it was not opened. Only CRM pages can be used.');
      }
      if (await isLoginScreen(this.page)) {
        await ensureLoggedIn(this.page, this.baseUrl);
        await waitForSettle(this.page);
        if (!repeatable) return this.fail('The CRM session had expired and was restored; take a new snapshot and try again.');
        await act();
        await waitForSettle(this.page);
      }
      return { ok: true, message: okMessage, snapshot: await this.read() };
    } catch (err) {
      return this.fail(err instanceof ActionError ? err.message : oneLine(err));
    }
  }
}

/** Trimmed text of each match. (allInnerTexts returned [] for chained selectize locators.) */
async function texts(loc: Locator): Promise<string[]> {
  return loc.evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()));
}

/** Exact match first, then case-insensitive, then a unique prefix/substring match. */
function pick(labels: string[], wanted: string): string | undefined {
  const w = wanted.trim().toLowerCase();
  const clean = labels.map((l) => l.trim()).filter(Boolean);
  return (
    clean.find((l) => l === wanted.trim()) ??
    clean.find((l) => l.toLowerCase() === w) ??
    (() => {
      const partial = clean.filter((l) => l.toLowerCase().includes(w));
      return partial.length === 1 ? partial[0] : undefined;
    })()
  );
}

function emptySnapshot(): PageSnapshot {
  return { route: '', title: '', text: '(page unavailable)', chars: 18 };
}
