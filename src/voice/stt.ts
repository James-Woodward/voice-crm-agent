import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen';
const BYTES_PER_SECOND = 16_000 * 2; // 16 kHz mono PCM16
const FINALIZE_WAIT_MS = 2_000;
const CLOSE_WAIT_MS = 2_000;

export const KEYTERMS = ['Lead', 'Account', 'Contact', 'Opportunity', 'Task', 'EspoCRM', 'In Process'];

/**
 * One push-to-talk utterance streamed to Deepgram (Nova-3) over a raw WebSocket.
 * Emits `interim(text)` while the user speaks; `finish()` flushes and resolves with the final transcript.
 */
export class DeepgramStt extends EventEmitter {
  private ws: WebSocket | null = null;
  private pending: Buffer[] = [];
  private finals: string[] = [];
  private bytes = 0;
  private finalized: (() => void) | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly keyterms: string[] = KEYTERMS,
    private readonly opts: { baseUrl?: string } = {},
  ) {
    super();
  }

  get audioSeconds(): number {
    return this.bytes / BYTES_PER_SECOND;
  }

  start(): Promise<void> {
    const url = new URL(this.opts.baseUrl ?? DEFAULT_URL);
    const params: Record<string, string> = {
      model: 'nova-3', language: 'en', encoding: 'linear16', sample_rate: '16000', channels: '1',
      interim_results: 'true', smart_format: 'true', punctuate: 'true',
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    for (const t of this.keyterms) url.searchParams.append('keyterm', t);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { Authorization: `Token ${this.apiKey}` } });
      this.ws = ws;
      ws.once('unexpected-response', (_req, res) => reject(new Error(`Deepgram STT refused: HTTP ${res.statusCode}`)));
      ws.once('error', (err) => reject(err));
      ws.once('open', () => {
        for (const b of this.pending) ws.send(b);
        this.pending = [];
        resolve();
      });
      ws.on('message', (data) => this.onMessage(String(data)));
      ws.on('close', () => this.finalized?.());
    });
  }

  send(pcm16: Buffer): void {
    this.bytes += pcm16.length;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm16);
    else this.pending.push(pcm16);
  }

  async finish(): Promise<string> {
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      const done = new Promise<void>((r) => {
        this.finalized = r;
        setTimeout(r, FINALIZE_WAIT_MS);
      });
      ws.send(JSON.stringify({ type: 'Finalize' }));
      await done;
      // The transcript is complete after Finalize; close the stream without making the user wait.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
      setTimeout(() => ws.terminate(), CLOSE_WAIT_MS).unref();
    }
    return this.finals.join(' ').replace(/\s+/g, ' ').trim();
  }

  close(): void {
    this.ws?.terminate();
  }

  private onMessage(raw: string): void {
    let m: { type?: string; is_final?: boolean; from_finalize?: boolean; channel?: { alternatives?: { transcript?: string }[] } };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'Results') return;
    const text = m.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    if (m.is_final) {
      if (text) this.finals.push(text);
      this.emit('interim', this.finals.join(' '));
    } else if (text) {
      this.emit('interim', [...this.finals, text].join(' '));
    }
    if (m.from_finalize) this.finalized?.();
  }
}
