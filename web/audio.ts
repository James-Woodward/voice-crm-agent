import type { ClientMsg } from '../src/server/protocol.js';

export type VoiceMode = 'deepgram' | 'browser' | 'text';

export type Voice = {
  /** Call from a user gesture (the Start click) so audio may play. */
  unlock(): void;
  pressTalk(): Promise<void>;
  releaseTalk(): void;
  onAudio(buf: ArrayBuffer): void;
  onVoiceMode(mode: VoiceMode): void;
  onAgentText(text: string): void;
  stopPlayback(): void;
};

export type VoiceIO = {
  send(msg: ClientMsg): void;
  sendAudio(buf: ArrayBuffer): void;
  setStatus(text: string, opts?: { warn?: boolean }): void;
  isThinking(): boolean;
};

const TAIL_MS = 250; // keep recording briefly after release so the last word is not cut off

/** Plays MP3 sentences one after another; stop() cuts off the current one and drops the rest. */
class Player {
  private queue: ArrayBuffer[] = [];
  private current: AudioBufferSourceNode | null = null;
  private busy = false;
  constructor(private readonly ctx: () => AudioContext) {}

  get playing(): boolean {
    return this.busy;
  }

  enqueue(buf: ArrayBuffer): void {
    this.queue.push(buf);
    if (!this.busy) void this.next();
  }

  stop(): void {
    this.queue = [];
    try { this.current?.stop(); } catch { /* already stopped */ }
    this.current = null;
    this.busy = false;
  }

  private async next(): Promise<void> {
    const buf = this.queue.shift();
    if (!buf) { this.busy = false; return; }
    this.busy = true;
    try {
      const ctx = this.ctx();
      const audio = await ctx.decodeAudioData(buf.slice(0));
      if (!this.busy) return; // stopped while decoding
      const src = ctx.createBufferSource();
      src.buffer = audio;
      src.connect(ctx.destination);
      this.current = src;
      src.onended = () => { if (this.current === src) { this.current = null; void this.next(); } };
      src.start();
    } catch {
      void this.next();
    }
  }
}

/** Push-to-talk over the WebSocket (server-side Deepgram), with speech playback and barge-in. */
export function createVoice(io: VoiceIO): Voice {
  let ctx: AudioContext | null = null;
  let mode: VoiceMode = 'deepgram';
  let micReady: Promise<void> | null = null;
  let recording = false;
  let pressed = false;
  const audioCtx = () => (ctx ??= new AudioContext());
  const player = new Player(audioCtx);

  async function setUpMic(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    const c = audioCtx();
    await c.audioWorklet.addModule('capture-worklet.js');
    const node = new AudioWorkletNode(c, 'capture');
    node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => { if (recording) io.sendAudio(e.data); };
    c.createMediaStreamSource(stream).connect(node);
    node.connect(c.destination); // pulls the graph; the processor writes no output, so this is silent
  }

  return {
    unlock() {
      void audioCtx().resume();
    },
    async pressTalk() {
      pressed = true;
      if (player.playing || io.isThinking()) {
        player.stop();
        io.send({ t: 'interrupt' });
      }
      try {
        await (micReady ??= setUpMic());
      } catch {
        micReady = null;
        io.setStatus('Microphone not available — type your request instead.', { warn: true });
        return;
      }
      if (mode !== 'deepgram') {
        io.setStatus("Voice isn't available right now — type your request instead.", { warn: true });
        return;
      }
      if (!pressed) return; // released while the microphone was starting
      void audioCtx().resume();
      recording = true;
      io.send({ t: 'ptt-start' });
      io.setStatus('Listening… release to send.');
    },
    releaseTalk() {
      pressed = false;
      if (!recording) return;
      setTimeout(() => {
        recording = false;
        io.send({ t: 'ptt-end' });
        io.setStatus('Got it.');
      }, TAIL_MS);
    },
    onAudio(buf) {
      player.enqueue(buf);
    },
    onVoiceMode(m) {
      mode = m;
      if (m === 'text') io.setStatus('Ready — voice is off for this session, so type your requests.');
    },
    onAgentText() {},
    stopPlayback() {
      player.stop();
    },
  };
}
