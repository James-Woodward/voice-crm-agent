import { expect, test } from '@playwright/test';
import type { RunningServer } from '../../src/server/index.js';
import { KEY, openWs, startTestServer, waitFor } from '../helpers/server.js';

// The server's own Chromium lives in this worker; Playwright tracing would instrument it and race its cleanup.
test.use({ trace: 'off' });

let srv: RunningServer;
test.beforeAll(async () => { srv = await startTestServer(); });
test.afterAll(async () => { await srv?.close(); });

test('health check answers without a key', async () => {
  expect((await fetch(`${srv.url}/healthz`)).status).toBe(200);
});

test('rejects missing access key', async () => {
  const r = await fetch(`${srv.url}/`);
  expect(r.status).toBe(403);
  expect(await r.text()).toContain('This demo link needs its access key.');
  await expect(openWs(`${srv.wsUrl}/ws`)).rejects.toThrow();
});

test('serves the page and script with the key', async () => {
  const page = await fetch(`${srv.url}/?k=${KEY}`);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-type')).toContain('text/html');
  // Static assets are public code and are fetched by the page without the key.
  const js = await fetch(`${srv.url}/dist/main.js`);
  expect(js.headers.get('content-type')).toContain('javascript');
  expect((await fetch(`${srv.url}/%2e%2e/package.json?k=${KEY}`)).status).toBe(404);
  expect((await fetch(`${srv.url}/..%5cpackage.json?k=${KEY}`)).status).toBe(404);
});

test('closing the socket frees the slot and closes the context', async () => {
  const ws = await openWs(`${srv.wsUrl}/ws?k=${KEY}`);
  ws.send(JSON.stringify({ t: 'start' }));
  await waitFor(ws, (m) => m.t === 'state' && m.state === 'ready');
  expect(srv.hooks.activeSessions()).toBe(1);
  await waitFor(ws, (m) => m.t === 'frame', 3000); // the live view is never blank after ready
  ws.close();
  await expect.poll(() => srv.hooks.openContexts()).toBe(0);
  await expect.poll(() => srv.hooks.activeSessions()).toBe(0);
});

test('a typed request runs the agent and reports steps and the reply', async () => {
  const ws = await openWs(`${srv.wsUrl}/ws?k=${KEY}`);
  ws.send(JSON.stringify({ t: 'start' }));
  await waitFor(ws, (m) => m.t === 'state' && m.state === 'ready');
  ws.send(JSON.stringify({ t: 'text', text: 'open leads' }));
  await waitFor(ws, (m) => m.t === 'agent' && m.text === 'Fake reply.');
  const step = await waitFor(ws, (m) => m.t === 'step');
  expect(step).toMatchObject({ tool: 'open', ok: true });
  expect(ws.msgs.find((m) => m.t === 'user')).toMatchObject({ text: 'open leads', final: true });
  ws.close();
  await expect.poll(() => srv.hooks.openContexts()).toBe(0);
});

test('the 4th concurrent visitor is told the demo is busy', async () => {
  const s = await startTestServer({ MAX_SESSIONS: '1' });
  try {
    const a = await openWs(`${s.wsUrl}/ws?k=${KEY}`);
    a.send(JSON.stringify({ t: 'start' }));
    await waitFor(a, (m) => m.t === 'state' && m.state === 'ready');
    const b = await openWs(`${s.wsUrl}/ws?k=${KEY}`);
    b.send(JSON.stringify({ t: 'start' }));
    const busy = await waitFor(b, (m) => m.t === 'state' && m.state === 'busy');
    expect(busy).toMatchObject({ message: expect.stringMatching(/try again in a minute/i) });
    a.close(); b.close();
  } finally {
    await s.close();
  }
});

test('an idle session ends and frees its slot', async () => {
  const s = await startTestServer({ IDLE_TIMEOUT_MS: '1500' });
  try {
    const ws = await openWs(`${s.wsUrl}/ws?k=${KEY}`);
    ws.send(JSON.stringify({ t: 'start' }));
    await waitFor(ws, (m) => m.t === 'state' && m.state === 'ready');
    await waitFor(ws, (m) => m.t === 'state' && m.state === 'ended', 15_000);
    await expect.poll(() => s.hooks.openContexts()).toBe(0);
    await expect.poll(() => s.hooks.activeSessions()).toBe(0);
  } finally {
    await s.close();
  }
});

test('without a Deepgram key the session announces text mode and push-to-talk is harmless', async () => {
  const ws = await openWs(`${srv.wsUrl}/ws?k=${KEY}`);
  ws.send(JSON.stringify({ t: 'start' }));
  await waitFor(ws, (m) => m.t === 'state' && m.state === 'ready');
  await waitFor(ws, (m) => m.t === 'voice-mode' && m.mode === 'text', 3000);
  ws.send(JSON.stringify({ t: 'ptt-start' }));
  ws.send(Buffer.alloc(640));
  ws.send(JSON.stringify({ t: 'ptt-end' }));
  ws.send(JSON.stringify({ t: 'text', text: 'open leads' }));
  await waitFor(ws, (m) => m.t === 'agent' && m.text === 'Fake reply.');
  ws.close();
  await expect.poll(() => srv.hooks.openContexts()).toBe(0);
});
