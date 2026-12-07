import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const DEFAULT_URL = 'wss://api.deepgram.com/v1/listen';
const BYTES_PER_SECOND = 16_000 * 2; // 16 kHz mono PCM16
const FINALIZE_WAIT_MS = 2_000;
const CLOSE_WAIT_MS = 2_000;
/** Trailing audio (silence after the last word) that a final result need not cover. */
const TAIL_S = 0.35;
/** Deepgram closes a stream after ~10 s without audio; a KeepAlive holds a pre-opened one. */
const KEEPALIVE_MS = 5_000;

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
  /** End (in seconds of audio) of the latest final result, when results carry timings. */
  private covered = 0;
  private timed = false;
  private finalizing = false;
  private keepAlive: NodeJS.Timeout | null = null;
  private lastAudioAt = 0;
  private opening: Promise<void> | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly keyterms: string[] = KEYTERMS,
    private readonly opts: { baseUrl?: string; keepAliveMs?: number } = {},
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
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { Authorization: `Token ${this.apiKey}` } });
      this.ws = ws;
      ws.once('unexpected-response', (_req, res) => reject(new Error(`Deepgram STT refused: HTTP ${res.statusCode}`)));
      ws.once('error', (err) => reject(err));
      ws.once('open', () => {
        for (const b of this.pending) ws.send(b);
        this.pending = [];
        const every = this.opts.keepAliveMs ?? KEEPALIVE_MS;
        this.keepAlive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && Date.now() - this.lastAudioAt >= every) ws.send(JSON.stringify({ type: 'KeepAlive' }));
        }, every);
        this.keepAlive.unref();
        resolve();
      });
      ws.on('message', (data) => this.onMessage(String(data)));
      ws.on('close', () => {
        this.stopKeepAlive();
        this.finalized?.();
      });
    });
    return this.opening;
  }

  send(pcm16: Buffer): void {
    this.bytes += pcm16.length;
    this.lastAudioAt = Date.now();
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm16);
    else this.pending.push(pcm16);
  }

  async finish(): Promise<string> {
    // Released before the connection opened (a short "yes" on a cold connection): wait for it, so the
    // audio buffered meanwhile is sent and transcribed instead of thrown away.
    if (this.ws?.readyState === WebSocket.CONNECTING && this.opening) await this.opening.catch(() => {});
    this.stopKeepAlive();
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      // Deepgram answers Finalize with what it has processed so far. When the audio reached it in a burst
      // (the stream opened late) it is still behind: wait for results covering everything sent, asking
      // again after each partial flush. The wait grows with that backlog.
      const backlogS = Math.max(0, this.audioSeconds - this.covered);
      const done = new Promise<void>((r) => {
        this.finalized = r;
        setTimeout(r, FINALIZE_WAIT_MS + backlogS * 1000);
      });
      this.finalizing = true;
      ws.send(JSON.stringify({ type: 'Finalize' }));
      await done;
      this.finalizing = false;
      // The transcript is complete after Finalize; close the stream without making the user wait.
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
      setTimeout(() => ws.terminate(), CLOSE_WAIT_MS).unref();
    }
    return this.finals.join(' ').replace(/\s+/g, ' ').trim();
  }

  close(): void {
    this.stopKeepAlive();
    this.ws?.terminate();
  }

  private stopKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  private onMessage(raw: string): void {
    let m: { type?: string; is_final?: boolean; from_finalize?: boolean; start?: number; duration?: number; channel?: { alternatives?: { transcript?: string }[] } };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'Results') return;
    const text = m.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
    if (m.is_final) {
      if (text) this.finals.push(text);
      this.emit('interim', this.finals.join(' '));
    } else if (text) {
      this.emit('interim', [...this.finals, text].join(' '));
    }
    if (m.is_final && typeof m.start === 'number' && typeof m.duration === 'number') {
      this.timed = true;
      this.covered = Math.max(this.covered, m.start + m.duration);
    }
    if (!this.finalizing) return;
    const complete = !this.timed || this.covered >= this.audioSeconds - TAIL_S;
    if (m.from_finalize && !complete && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'Finalize' }));
    if ((m.from_finalize || this.timed) && complete) this.finalized?.();
  }
}
