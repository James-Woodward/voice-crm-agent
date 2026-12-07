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
  /** False once the spending limit is reached: nothing more is recorded or synthesized. */
  canSpend?: () => boolean;
};

export const ACK_AFTER_MS = 1_500;
/** Said when the agent is silent for 1.5 s; picked at random, never the same one twice in a row. */
export const ACK_PHRASES = [
  'Sure, one moment.',
  'On it.',
  'Got it, give me a second.',
  'Alright, working on it.',
  'Okay, let me do that.',
  'Sure thing.',
] as const;
/** A pre-opened speech connection nobody uses is closed after this long. */
export const WARM_IDLE_MS = 60_000;
/** Audio past this length in one recording is not sent (and not billed). */
export const MAX_UTTERANCE_S = 60;
/** Speech per request; sentences past it appear in the transcript only. */
export const MAX_SPOKEN_CHARS_PER_REQUEST = 600;
const PCM_BYTES_PER_S = 16_000 * 2;

type Warm = { stt: SttLike; ready: Promise<boolean>; openedAt: number | null; timer: NodeJS.Timeout };

/**
 * The voice side of one session: push-to-talk → Deepgram STT → transcript; agent sentences →
 * Deepgram TTS → MP3 frames in order; a short acknowledgement when the agent is silent for 1.5 s;
 * barge-in drops queued speech. Any Deepgram failure switches the session to text mode.
 *
 * The next speech connection is opened before the user presses (after the greeting and after each
 * utterance), so speech streams live from the first word: a connection opened at the press takes
 * 0.5–3 s, and audio that queued meanwhile reached Deepgram in a burst and was transcribed worse.
 * Idle connection time is charged to the budget like audio, in case the provider bills it.
 */
export class VoiceChannel {
  mode: 'deepgram' | 'text';
  private stt: SttLike | null = null;
  private warm: Warm | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private spokeThisRequest = false;
  private generation = 0;
  private chain: Promise<void> = Promise.resolve();
  private utteranceBytes = 0;
  /** Connections this channel closed itself: their failure to open is not Deepgram's. */
  private readonly closedHere = new WeakSet<SttLike>();
  private spokenChars = 0;
  private lastAck = '';

  constructor(private readonly d: VoiceDeps) {
    this.mode = d.makeStt && d.synth ? 'deepgram' : 'text';
  }

  announce(): void {
    this.d.send({ t: 'voice-mode', mode: this.mode });
    this.prewarm();
  }

  async pttStart(): Promise<void> {
    this.interrupt();
    if (this.mode !== 'deepgram' || !this.d.makeStt) return this.d.send({ t: 'voice-mode', mode: 'text' });
    if (this.d.canSpend && !this.d.canSpend()) {
      return this.d.send({ t: 'error', message: 'The demo has reached its spending limit, so speech is off.' });
    }
    this.discard(this.stt); // pressed again without a release
    this.stt = null;
    this.utteranceBytes = 0;
    const warm = this.takeWarm();
    if (warm) {
      this.listen(warm.stt);
      if (await warm.ready) return this.chargeIdle(warm);
      warm.stt.close(); // it never opened: start a fresh one below
      if (this.stt !== warm.stt) return; // released (or pressed again) while it was opening: nothing to replace
    }
    const stt = this.d.makeStt();
    this.listen(stt);
    try {
      await stt.start();
    } catch {
      // Closed here while opening (a release or a new press): the failure is ours, not Deepgram's.
      if (this.closedHere.has(stt)) return;
      if (this.stt === stt) this.stt = null;
      this.fallBack();
    }
  }

  private listen(stt: SttLike): void {
    this.stt = stt;
    stt.on('interim', (text: string) => { if (text) this.d.send({ t: 'user', text, final: false }); });
  }

  private prewarm(): void {
    if (this.mode !== 'deepgram' || !this.d.makeStt || this.warm) return;
    const stt = this.d.makeStt();
    const warm: Warm = { stt, ready: Promise.resolve(false), openedAt: null, timer: setTimeout(() => this.dropWarm(), WARM_IDLE_MS) };
    warm.timer.unref?.();
    warm.ready = stt.start().then(
      () => { warm.openedAt = Date.now(); return true; },
      () => false,
    );
    this.warm = warm;
  }

  private takeWarm(): Warm | null {
    const warm = this.warm;
    this.warm = null;
    if (warm) clearTimeout(warm.timer);
    return warm;
  }

  private dropWarm(): void {
    const warm = this.takeWarm();
    if (!warm) return;
    this.chargeIdle(warm);
    warm.stt.close();
  }

  private chargeIdle(warm: Warm): void {
    if (warm.openedAt !== null) this.d.addCost(sttCostUsd((Date.now() - warm.openedAt) / 1000));
  }

  audio(pcm16: Buffer): void {
    if (!this.stt || this.utteranceBytes + pcm16.length > MAX_UTTERANCE_S * PCM_BYTES_PER_S) return;
    this.utteranceBytes += pcm16.length;
    this.stt.send(pcm16);
  }

  /** Closes a recording that will not be transcribed; the audio it sent is still billed. */
  private discard(stt: SttLike | null): void {
    if (!stt) return;
    this.closeHere(stt);
    this.d.addCost(sttCostUsd(stt.audioSeconds));
  }

  private closeHere(stt: SttLike): void {
    this.closedHere.add(stt);
    stt.close();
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
      this.closeHere(stt);
      this.d.addCost(sttCostUsd(stt.audioSeconds));
      this.prewarm();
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
    this.spokenChars = 0;
    this.clearAck();
    if (this.mode !== 'deepgram') return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (!this.spokeThisRequest) this.speak(this.nextAck());
    }, ACK_AFTER_MS);
  }

  private nextAck(): string {
    const choices = ACK_PHRASES.filter((p) => p !== this.lastAck);
    this.lastAck = choices[Math.floor(Math.random() * choices.length)]!;
    return this.lastAck;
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
    this.dropWarm();
    this.discard(this.stt);
    this.stt = null;
  }

  private speak(text: string): void {
    if (this.mode !== 'deepgram' || !this.d.synth) return;
    if (this.d.canSpend && !this.d.canSpend()) return;
    if (this.spokenChars + text.length > MAX_SPOKEN_CHARS_PER_REQUEST) return;
    this.spokenChars += text.length;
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
    this.dropWarm();
    this.d.send({ t: 'voice-mode', mode: 'text' });
  }

  private clearAck(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }
}
