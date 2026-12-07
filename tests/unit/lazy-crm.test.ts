import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import type { CrmBrowser } from '../../src/crm/browser.js';
import { LazyCrm } from '../../src/crm/lazy.js';
import { startServer } from '../../src/server/index.js';

type Fake = CrmBrowser & { closed: number; pages: number; connected: boolean };

function fakeBrowser(): Fake {
  const f = {
    closed: 0,
    pages: 0,
    connected: true,
    isConnected() { return f.connected; },
    openContexts: 2,
    async newPage() { f.pages++; return { context: {}, page: {} }; },
    async close() { f.closed++; },
  };
  return f as unknown as Fake;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('LazyCrm', () => {
  it('starts launching at once, before anyone asks for a page', () => {
    let launches = 0;
    new LazyCrm(() => { launches++; return new Promise<CrmBrowser>(() => {}); });
    expect(launches).toBe(1);
  });

  it('a page asked for during the launch waits for it, then comes from the launched browser', async () => {
    const d = deferred<CrmBrowser>();
    const lazy = new LazyCrm(() => d.promise);
    const browser = fakeBrowser();
    const page = lazy.newPage();
    expect(lazy.openContexts).toBe(0);
    d.resolve(browser);
    await page;
    expect(browser.pages).toBe(1);
    expect(lazy.openContexts).toBe(2);
  });

  it('after a failed launch, reports the error and the next page launches again', async () => {
    const browser = fakeBrowser();
    const errors: unknown[] = [];
    let launches = 0;
    const lazy = new LazyCrm(async () => {
      launches++;
      if (launches === 1) throw new Error('login page did not load');
      return browser;
    }, (e) => errors.push(e));
    await lazy.newPage();
    expect(errors).toHaveLength(1);
    expect(launches).toBe(2);
    expect(browser.pages).toBe(1);
  });

  it('when the relaunch fails too, the page request fails with that error', async () => {
    let launches = 0;
    const lazy = new LazyCrm(async () => { launches++; throw new Error(`no network ${launches}`); }, () => {});
    await expect(lazy.newPage()).rejects.toThrow('no network 2');
    await expect(lazy.newPage()).rejects.toThrow('no network 3');
  });

  it('close waits for a launch in progress and closes that browser', async () => {
    const d = deferred<CrmBrowser>();
    const lazy = new LazyCrm(() => d.promise);
    const browser = fakeBrowser();
    const closing = lazy.close();
    d.resolve(browser);
    await closing;
    expect(browser.closed).toBe(1);
  });

  it('a browser that died (Chromium crashed) is replaced on the next page', async () => {
    const first = fakeBrowser();
    const second = fakeBrowser();
    let launches = 0;
    const lazy = new LazyCrm(async () => (++launches === 1 ? first : second));
    await lazy.newPage();
    first.connected = false;
    await lazy.newPage();
    expect(launches).toBe(2);
    expect(second.pages).toBe(1);
    expect(first.closed).toBe(1);
  });

  it('two pages asked for at once after a crash share one relaunch', async () => {
    const first = fakeBrowser();
    let launches = 0;
    const lazy = new LazyCrm(async () => (++launches === 1 ? first : fakeBrowser()));
    await lazy.newPage();
    first.connected = false;
    await Promise.all([lazy.newPage(), lazy.newPage()]);
    expect(launches).toBe(2);
  });

  it('close after a failed launch resolves without launching again', async () => {
    let launches = 0;
    const lazy = new LazyCrm(async () => { launches++; throw new Error('no network'); }, () => {});
    await lazy.close();
    expect(launches).toBe(1);
  });
});

describe('startServer', () => {
  it('answers /healthz and the page while the CRM browser is still logging in', async () => {
    const cfg = loadConfig({
      ANTHROPIC_API_KEY: 'fake', DEEPGRAM_API_KEY: '', ACCESS_TOKEN: 'k', PORT: '0',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'vca-')),
    });
    const login = deferred<CrmBrowser>();
    const started = startServer(cfg, { fakeAgent: true, launchCrm: () => login.promise, log: () => {} });
    const server = await Promise.race([
      started,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('server waited for the browser')), 2_000)),
    ]);
    try {
      expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
      expect((await fetch(`${server.url}/?k=k`)).status).toBe(200);
    } finally {
      login.resolve(fakeBrowser());
      await server.close();
    }
  });
});
