import type { EventEmitter } from 'node:events';
import { sttCostUsd, ttsCostUsd } from '../agent/cost.js';
import type { ServerMsg } from '../server/protocol.js';

export type SttLike = Pick<EventEmitter, 'on'> & {
  start(): Promise<void>;
  send(pcm16: Buffer): void;
  finish(): Promise<string>;
  close(): void;
  readonly audioSeconds: number;
};

export type VoiceDeps = {
  /** null when no Deepgram key is configured: the channel is text-only. */
  makeStt: (() => SttLike) | null;
  synth: ((text: string) => Promise<Buffer>) | null;
  send: (msg: ServerMsg) => void;
  sendAudio: (mp3: Buffer) => void;
  onFinalTranscript: (text: string) => void;
  addCost: (usd: number) => void;
};

export const ACK_AFTER_MS = 1_500;
export const ACK_TEXT = 'Okay, on it.';

/**
 * The voice side of one session: push-to-talk → Deepgram STT → transcript; agent sentences →
 * Deepgram TTS → MP3 frames in order; a short acknowledgement when the agent is silent for 1.5 s;
 * barge-in drops queued speech. Any Deepgram failure switches the session to text mode.
 */
export class VoiceChannel {
  mode: 'deepgram' | 'text';
  private stt: SttLike | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private spokeThisRequest = false;
  private generation = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly d: VoiceDeps) {
    this.mode = d.makeStt && d.synth ? 'deepgram' : 'text';
  }

  announce(): void {
    this.d.send({ t: 'voice-mode', mode: this.mode });
  }

  async pttStart(): Promise<void> {
    this.interrupt();
    if (this.mode !== 'deepgram' || !this.d.makeStt) return this.d.send({ t: 'voice-mode', mode: 'text' });
    this.stt?.close();
    const stt = this.d.makeStt();
    this.stt = stt;
    stt.on('interim', (text: string) => { if (text) this.d.send({ t: 'user', text, final: false }); });
    try {
      await stt.start();
    } catch {
      this.stt = null;
      this.fallBack();
    }
  }

  audio(pcm16: Buffer): void {
    this.stt?.send(pcm16);
  }

  async pttEnd(): Promise<void> {
    const stt = this.stt;
    this.stt = null;
    if (!stt) return;
    let text = '';
    try {
      text = await stt.finish();
    } catch {
      /* treated as nothing heard */
    } finally {
      stt.close();
      this.d.addCost(sttCostUsd(stt.audioSeconds));
    }
    if (!text.trim()) {
      this.d.send({ t: 'error', message: "I didn't catch that — hold the button while you speak, or type your request." });
      return;
    }
    this.d.onFinalTranscript(text.trim());
  }

  /** Call when the agent starts a request: arms the 1.5 s acknowledgement. */
  requestStarted(): void {
    this.spokeThisRequest = false;
    this.clearAck();
    if (this.mode !== 'deepgram') return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (!this.spokeThisRequest) this.speak(ACK_TEXT);
    }, ACK_AFTER_MS);
  }

  requestEnded(): void {
    this.clearAck();
  }

  /** One sentence from the agent. */
  say(text: string): void {
    this.spokeThisRequest = true;
    this.clearAck();
    this.speak(text);
  }

  /** Barge-in: drop speech that has not been sent yet. The page stops what is playing. */
  interrupt(): void {
    this.generation++;
    this.clearAck();
  }

  close(): void {
    this.interrupt();
    this.stt?.close();
    this.stt = null;
  }

  private speak(text: string): void {
    if (this.mode !== 'deepgram' || !this.d.synth) return;
    const gen = this.generation;
    this.d.addCost(ttsCostUsd(text.length));
    const audio = this.d.synth(text); // synthesize in parallel, deliver in order
    audio.catch(() => {}); // handled in the chain below
    this.chain = this.chain.then(async () => {
      try {
        const buf = await audio;
        if (gen === this.generation && this.mode === 'deepgram') this.d.sendAudio(buf);
      } catch {
        this.fallBack();
      }
    });
  }

  private fallBack(): void {
    if (this.mode === 'text') return;
    this.mode = 'text';
    this.d.send({ t: 'voice-mode', mode: 'text' });
  }

  private clearAck(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }
}
