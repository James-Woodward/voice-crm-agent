import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../src/server/index.js';
import { noCrm, startTestServer } from '../helpers/server.js';

/** Sends one raw request line (fetch would normalise the path) and returns the status code. */
function rawStatus(url: string, target: string, extraHeaders = ''): Promise<number> {
  const { port } = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = connect(Number(port), '127.0.0.1', () => {
      sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${extraHeaders}\r\n`);
    });
    let data = '';
    sock.on('data', (d) => (data += String(d)));
    sock.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0)));
    sock.on('error', reject);
  });
}

describe('malformed request URLs', () => {
  let server: RunningServer;
  beforeAll(async () => { server = await startTestServer({}, { launchCrm: noCrm }); });
  afterAll(async () => { await server.close(); });

  it.each(['/%', '/%E0%A4%A', '//', '///', '//a:99999/'])('GET %s gets 400 and the server keeps running', async (target) => {
    expect(await rawStatus(server.url, target)).toBe(400);
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });

  it('a WebSocket upgrade to // is refused and the server keeps running', async () => {
    const status = await rawStatus(server.url, '//', 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n');
    expect([0, 400, 403]).toContain(status);
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });
});
