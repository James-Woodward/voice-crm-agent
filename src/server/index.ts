import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { WebSocketServer } from 'ws';
import { Agent } from '../agent/agent.js';
import { loadConfig, type Config } from '../config.js';
import { CrmBrowser } from '../crm/browser.js';
import { LazyCrm } from '../crm/lazy.js';
import { BudgetGuard } from './budget.js';
import { FakeAgent } from './fake-agent.js';
import { SessionLimiter } from './limits.js';
import { VisitorSession, type SessionAgent } from './session.js';

const WEB_ROOT = resolve(fileURLToPath(new URL('../../web/', import.meta.url)));
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const NEEDS_KEY_PAGE = '<!doctype html><meta charset="utf-8"><title>Voice CRM Agent</title><p>This demo link needs its access key.</p>';

export type RunningServer = {
  url: string;
  wsUrl: string;
  close(): Promise<void>;
  hooks: { openContexts(): number; activeSessions(): number };
};

/** Fly.io puts the visitor's address in Fly-Client-IP; elsewhere use the socket's. */
function clientIp(req: IncomingMessage): string {
  const fly = req.headers['fly-client-ip'];
  return (Array.isArray(fly) ? fly[0] : fly) ?? req.socket.remoteAddress ?? 'unknown';
}

/**
 * The request's decoded path and query, or null for a target that is not a valid URL path
 * ("//", "/%", a bad escape). Never throws: an exception here would end the whole process.
 */
function parseTarget(req: IncomingMessage): { path: string; query: URLSearchParams } | null {
  const target = req.url ?? '/';
  if (!target.startsWith('/') || target.startsWith('//')) return null;
  try {
    const url = new URL(target, 'http://x');
    return { path: decodeURIComponent(url.pathname), query: url.searchParams };
  } catch {
    return null;
  }
}

function hasKey(query: URLSearchParams, cfg: Config): boolean {
  return !cfg.accessToken || query.get('k') === cfg.accessToken;
}

async function serveStatic(path: string, res: ServerResponse): Promise<void> {
  const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const file = normalize(join(WEB_ROOT, rel));
  if (!file.startsWith(WEB_ROOT + sep) || !MIME[extname(file)]) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)]!, 'cache-control': 'no-cache' }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}

/**
 * Starts the HTTP server (static page, /healthz) and the WebSocket endpoint (/ws), one shared Chromium,
 * and the spending guard and limiter. `fakeAgent` swaps in the no-cost test agent.
 */
export async function startServer(
  cfg: Config,
  opts: { fakeAgent?: boolean; log?: (l: string) => void; launchCrm?: () => Promise<CrmBrowser> } = {},
): Promise<RunningServer> {
  const log = opts.log ?? ((l: string) => console.log(`${new Date().toISOString()} ${l}`));
  // The browser launch and CRM login take ~20 s on a cold machine: run them in the background so
  // the page loads at once; a visitor who presses Start meanwhile waits for them.
  const launchCrm = opts.launchCrm ?? (() => CrmBrowser.launch(cfg));
  const crm = new LazyCrm(
    () => launchCrm().then((b) => { log('crm browser ready'); return b; }),
    (err) => log(`crm browser launch failed: ${err instanceof Error ? err.message : String(err)}`),
  );
  const budget = new BudgetGuard(join(cfg.dataDir, 'budget.json'), cfg.budgetDailyUsd, cfg.budgetTotalUsd);
  const limiter = new SessionLimiter(cfg);
  const anthropic = opts.fakeAgent ? null : new Anthropic({ apiKey: cfg.anthropicApiKey });
  const makeAgent = (actions: ConstructorParameters<typeof FakeAgent>[0]): SessionAgent =>
    anthropic ? new Agent({ actions, client: anthropic.messages, cfg }) : new FakeAgent(actions);
  const sessions = new Set<VisitorSession>();

  const http = createServer((req, res) => {
    const target = parseTarget(req);
    if (!target) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('Bad request');
      return;
    }
    const { path, query } = target;
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    // The key guards the page and the socket; scripts and styles are public code the page loads without it.
    if ((path === '/' || path === '/index.html') && !hasKey(query, cfg)) {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' }).end(NEEDS_KEY_PAGE);
      return;
    }
    serveStatic(path, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  http.on('upgrade', (req, socket, head) => {
    const target = parseTarget(req);
    if (!target || target.path !== '/ws' || !hasKey(target.query, cfg)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const s = new VisitorSession({ ws, ip: clientIp(req), crm, cfg, budget, limiter, makeAgent, log });
      sessions.add(s);
      ws.on('close', () => sessions.delete(s));
    });
  });

  await new Promise<void>((r) => http.listen(cfg.port, r));
  const { port } = http.address() as AddressInfo;
  log(`listening on http://localhost:${port} (model ${cfg.claudeModel}${opts.fakeAgent ? ', FAKE agent' : ''}) spend=${JSON.stringify(budget.snapshot())}`);

  return {
    url: `http://localhost:${port}`,
    wsUrl: `ws://localhost:${port}`,
    hooks: { openContexts: () => crm.openContexts, activeSessions: () => limiter.active },
    async close() {
      await Promise.all([...sessions].map((s) => s.end()));
      wss.close();
      await new Promise<void>((r) => http.close(() => r()));
      await crm.close();
    },
  };
}

// Run directly: `node dist/server/index.js` or `tsx src/server/index.ts`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fake = process.env.AGENT_FAKE === '1';
  const cfg = loadConfig(fake ? { ANTHROPIC_API_KEY: 'fake', ...process.env } : process.env);
  const server = await startServer(cfg, { fakeAgent: fake });
  const shutdown = () => void server.close().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
