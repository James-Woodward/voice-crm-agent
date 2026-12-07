import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DeepgramStt } from '../../src/voice/stt.js';
import { rememberFixed, synthesize } from '../../src/voice/tts.js';

let server: Server | null = null;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

function listen(s: Server): Promise<string> {
  server = s;
  return new Promise((r) => s.listen(0, () => r(`localhost:${(s.address() as AddressInfo).port}`)));
}

describe('DeepgramStt', () => {
  it('finish() while the connection is still opening waits for it and sends the audio buffered meanwhile', async () => {
    let audioBytes = 0;
    const http = createServer();
    // The handshake takes 300 ms, like a cold connection to the real service.
    const wss = new WebSocketServer({ server: http, verifyClient: (_info, cb) => void setTimeout(() => cb(true), 300) });
    wss.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) { audioBytes += (data as Buffer).length; return; }
        const m = JSON.parse(String(data)) as { type: string };
        if (m.type === 'Finalize') ws.send(JSON.stringify({ type: 'Results', is_final: true, from_finalize: true, channel: { alternatives: [{ transcript: 'Yes.' }] } }));
        if (m.type === 'CloseStream') ws.close();
      });
    });
    const host = await listen(http);
    const stt = new DeepgramStt('secret', [], { baseUrl: `ws://${host}/v1/listen` });
    const opening = stt.start();
    stt.send(Buffer.alloc(22400)); // a 0.7 s "yes", released before the connection is open
    const text = await stt.finish();
    await opening;
    expect(text).toBe('Yes.');
    expect(audioBytes).toBe(22400);
    wss.close();
  });

  it('speaks the Deepgram streaming protocol and joins final results', async () => {
    const seen: { url?: string; auth?: string; audioBytes: number; control: string[] } = { audioBytes: 0, control: [] };
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    wss.on('connection', (ws, req) => {
      seen.url = req.url; seen.auth = req.headers.authorization;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          seen.audioBytes += (data as Buffer).length;
          ws.send(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'create a' }] } }));
          ws.send(JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'Create a lead' }] } }));
          return;
        }
        const m = JSON.parse(String(data)) as { type: string };
        seen.control.push(m.type);
        if (m.type === 'Finalize') ws.send(JSON.stringify({ type: 'Results', is_final: true, from_finalize: true, channel: { alternatives: [{ transcript: 'for Anna Schmidt.' }] } }));
        if (m.type === 'CloseStream') ws.close();
      });
    });
    const host = await listen(http);
    const stt = new DeepgramStt('secret', ['Lead', 'In Process'], { baseUrl: `ws://${host}/v1/listen` });
    const interims: string[] = [];
    stt.on('interim', (t: string) => interims.push(t));
    await stt.start();
    stt.send(Buffer.alloc(32000)); // 1 s of 16 kHz PCM16
    await new Promise((r) => setTimeout(r, 100));
    const text = await stt.finish();
    expect(text).toBe('Create a lead for Anna Schmidt.');
    expect(stt.audioSeconds).toBeCloseTo(1);
    expect(seen.auth).toBe('Token secret');
    expect(seen.url).toContain('model=nova-3');
    expect(seen.url).toContain('encoding=linear16');
    expect(seen.url).toContain('sample_rate=16000');
    expect(seen.url).toContain('keyterm=In+Process');
    await expect.poll(() => seen.control).toEqual(['Finalize', 'CloseStream']);
    expect(interims).toContain('create a');
    wss.close();
  });

  it('keeps the end of a sentence when Deepgram is still behind at release (audio sent in a burst)', async () => {
    const control: string[] = [];
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    const result = (start: number, duration: number, transcript: string, fromFinalize = false) =>
      JSON.stringify({ type: 'Results', is_final: true, from_finalize: fromFinalize, start, duration, channel: { alternatives: [{ transcript }] } });
    wss.on('connection', (ws) => {
      let finalizes = 0;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const m = JSON.parse(String(data)) as { type: string };
        control.push(m.type);
        if (m.type === 'CloseStream') return ws.close();
        if (m.type !== 'Finalize') return;
        // Like the real service: a finalize flushes only what it has processed so far; the rest follows.
        if (++finalizes === 1) {
          ws.send(result(0, 1, 'Create a', true));
          setTimeout(() => ws.send(result(1, 1.2, 'lead for Anna')), 150);
        } else {
          setTimeout(() => ws.send(result(2.2, 0.8, 'Schmidt.', true)), 300); // results arrive in audio order
        }
      });
    });
    const host = await listen(http);
    const stt = new DeepgramStt('secret', [], { baseUrl: `ws://${host}/v1/listen` });
    await stt.start();
    stt.send(Buffer.alloc(96_000)); // 3 s
    expect(await stt.finish()).toBe('Create a lead for Anna Schmidt.');
    expect(control.filter((c) => c === 'Finalize').length).toBeGreaterThanOrEqual(2);
    wss.close();
  });

  it('keeps an idle stream open with KeepAlive until audio flows', async () => {
    const control: string[] = [];
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    wss.on('connection', (ws) => ws.on('message', (data, isBinary) => { if (!isBinary) control.push((JSON.parse(String(data)) as { type: string }).type); }));
    const host = await listen(http);
    const stt = new DeepgramStt('secret', [], { baseUrl: `ws://${host}/v1/listen`, keepAliveMs: 40 });
    await stt.start();
    await new Promise((r) => setTimeout(r, 300));
    expect(control.filter((c) => c === 'KeepAlive').length).toBeGreaterThanOrEqual(2);
    stt.close();
    await new Promise((r) => setTimeout(r, 50)); // one sent just before close may still be in flight
    const after = control.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(control.length).toBe(after); // stops once closed
    wss.close();
  });

  it('rejects start() when the key is refused', async () => {
    const http = createServer((_req, res) => res.writeHead(401).end());
    http.on('upgrade', (_req, socket) => { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); });
    const host = await listen(http);
    await expect(new DeepgramStt('bad', [], { baseUrl: `ws://${host}/v1/listen` }).start()).rejects.toThrow(/401/);
  });
});

describe('synthesize', () => {
  it('posts the text and returns the MP3 bytes', async () => {
    let got: { url?: string; auth?: string; body?: string } = {};
    const host = await listen(createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => { got = { url: req.url, auth: req.headers.authorization, body }; res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.from('ID3fake')); });
    }));
    const buf = await synthesize('Hello there.', 'secret', 'aura-2-thalia-en', { baseUrl: `http://${host}/v1/speak` });
    expect(buf.toString()).toBe('ID3fake');
    expect(got.url).toBe('/v1/speak?model=aura-2-thalia-en&encoding=mp3');
    expect(got.auth).toBe('Token secret');
    expect(JSON.parse(got.body!)).toEqual({ text: 'Hello there.' });
  });

  it('throws with the status on an HTTP error', async () => {
    const host = await listen(createServer((_req, res) => res.writeHead(402).end('payment required')));
    await expect(synthesize('x', 'k', 'v', { baseUrl: `http://${host}/v1/speak` })).rejects.toThrow(/402/);
  });
});

describe('rememberFixed', () => {
  it('synthesizes a fixed phrase once and everything else every time', async () => {
    const calls: string[] = [];
    const synth = rememberFixed(async (t: string) => { calls.push(t); return Buffer.from(t); }, ['Okay, on it.']);
    await synth('Okay, on it.');
    await synth('Okay, on it.');
    await synth('Saved.');
    await synth('Saved.');
    expect(calls).toEqual(['Okay, on it.', 'Saved.', 'Saved.']);
  });

  it('forgets a failed synthesis so the next call tries again', async () => {
    let n = 0;
    const synth = rememberFixed(async (t: string) => { if (n++ === 0) throw new Error('HTTP 503'); return Buffer.from(t); }, ['Okay, on it.']);
    await expect(synth('Okay, on it.')).rejects.toThrow('503');
    expect((await synth('Okay, on it.')).toString()).toBe('Okay, on it.');
  });
});
