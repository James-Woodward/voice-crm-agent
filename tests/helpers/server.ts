import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import type { CrmBrowser } from '../../src/crm/browser.js';
import { startServer, type RunningServer } from '../../src/server/index.js';
import type { ServerMsg } from '../../src/server/protocol.js';

export const KEY = 'testkey';

/** Starts the real server on a free port with the fake agent (no Claude, no Deepgram). */
export async function startTestServer(env: Record<string, string> = {}, opts: { spentUsd?: number; launchCrm?: () => Promise<CrmBrowser> } = {}): Promise<RunningServer> {
  const dataDir = mkdtempSync(join(tmpdir(), 'vca-'));
  if (opts.spentUsd !== undefined) {
    mkdirSync(dataDir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    writeFileSync(join(dataDir, 'budget.json'), JSON.stringify({ day, todayUsd: opts.spentUsd, totalUsd: opts.spentUsd }));
  }
  const cfg = loadConfig({ ...process.env, ANTHROPIC_API_KEY: 'fake', DEEPGRAM_API_KEY: '', ACCESS_TOKEN: KEY, PORT: '0', DATA_DIR: dataDir, ...env });
  return startServer(cfg, { fakeAgent: true, launchCrm: opts.launchCrm });
}

export function openWs(url: string): Promise<WebSocket & { msgs: ServerMsg[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url) as WebSocket & { msgs: ServerMsg[] };
    ws.msgs = [];
    ws.on('message', (data, isBinary) => { if (!isBinary) ws.msgs.push(JSON.parse(String(data)) as ServerMsg); });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

export async function waitFor(ws: { msgs: ServerMsg[] }, pred: (m: ServerMsg) => boolean, timeoutMs = 60_000): Promise<ServerMsg> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const m = ws.msgs.find(pred);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out; got ${ws.msgs.map((m) => m.t + ('state' in m ? `:${m.state}` : '')).join(', ')}`);
}

/** A stand-in CRM browser for tests that never open a CRM page, so they do not log in to the shared demo. */
export const noCrm = async (): Promise<CrmBrowser> =>
  ({ openContexts: 0, isConnected: () => true, newPage: () => Promise.reject(new Error('no CRM in this test')), close: async () => {} }) as unknown as CrmBrowser;
