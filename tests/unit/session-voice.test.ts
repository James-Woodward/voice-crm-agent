import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ServerMsg } from '../../src/server/protocol.js';
import { ACK_PHRASES, VoiceChannel, type SttLike } from '../../src/voice/channel.js';

class FakeStt extends EventEmitter implements SttLike {
  audioSeconds = 2;
  sent: Buffer[] = [];
  started = false;
  closed = false;
  constructor(private readonly opts: { failStart?: boolean; transcript?: string } = {}) { super(); }
  async start() { this.started = true; if (this.opts.failStart) throw new Error('401 Unauthorized'); }
  send(b: Buffer) { this.sent.push(b); }
  async finish() { return this.opts.transcript ?? 'create a lead for Anna'; }
  close() { this.closed = true; }
}

function setup(over: { stt?: FakeStt | null; synth?: (t: string) => Promise<Buffer>; fresh?: boolean; canSpend?: () => boolean } = {}) {
  const msgs: ServerMsg[] = [];
  const audio: string[] = [];
  const finals: string[] = [];
  const synthCalls: string[] = [];
  let cost = 0;
  const stt = over.stt === undefined ? new FakeStt() : over.stt;
  const made: FakeStt[] = [];
  const ch = new VoiceChannel({
    // fresh: a new connection per call, like the real factory.
    makeStt: stt ? () => { const x = over.fresh ? new FakeStt() : stt; made.push(x); return x; } : null,
    synth: over.synth ?? (async (t) => { synthCalls.push(t); return Buffer.from(`mp3:${t}`); }),
    send: (m) => msgs.push(m),
    sendAudio: (b) => audio.push(b.toString()),
    onFinalTranscript: (t) => finals.push(t),
    addCost: (usd) => { cost += usd; },
    ...(over.canSpend ? { canSpend: over.canSpend } : {}),
  });
  return { ch, msgs, audio, finals, synthCalls, stt, made, cost: () => cost };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('VoiceChannel', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('plays the acknowledgement only when the agent is silent for 1.5 s', async () => {
    const silent = setup();
    silent.ch.requestStarted();
    await vi.advanceTimersByTimeAsync(2000);
    expect(silent.synthCalls).toHaveLength(1);
    expect(ACK_PHRASES).toContain(silent.synthCalls[0]);
    expect(silent.audio).toEqual([`mp3:${silent.synthCalls[0]}`]);

    const quick = setup();
    quick.ch.requestStarted();
    await vi.advanceTimersByTimeAsync(1000);
    quick.ch.say('Opening Leads.');
    await vi.advanceTimersByTimeAsync(2000);
    expect(quick.synthCalls).toEqual(['Opening Leads.']);
  });

  it('varies the acknowledgement and never says the same one twice in a row', async () => {
    const s = setup();
    for (let i = 0; i < 12; i++) {
      s.ch.requestStarted();
      await vi.advanceTimersByTimeAsync(2000);
      s.ch.requestEnded();
    }
    expect(s.synthCalls).toHaveLength(12);
    for (const t of s.synthCalls) expect(ACK_PHRASES).toContain(t);
    for (let i = 1; i < s.synthCalls.length; i++) expect(s.synthCalls[i]).not.toBe(s.synthCalls[i - 1]);
    expect(new Set(s.synthCalls).size).toBeGreaterThan(2);
  });

  it('acknowledges at most once per request', async () => {
    const s = setup();
    s.ch.requestStarted();
    await vi.advanceTimersByTimeAsync(5000);
    s.ch.requestEnded();
    expect(s.synthCalls).toHaveLength(1);
    expect(ACK_PHRASES).toContain(s.synthCalls[0]);
  });

  it('sends spoken sentences in order even when synthesis finishes out of order', async () => {
    const delays: Record<string, number> = { 'First.': 300, 'Second.': 10 };
    const s = setup({ synth: (t) => new Promise((r) => setTimeout(() => r(Buffer.from(t)), delays[t] ?? 0)) });
    s.ch.say('First.');
    s.ch.say('Second.');
    await vi.advanceTimersByTimeAsync(500);
    expect(s.audio).toEqual(['First.', 'Second.']);
  });

  it('interrupt drops queued speech', async () => {
    const s = setup({ synth: (t) => new Promise((r) => setTimeout(() => r(Buffer.from(t)), 100)) });
    s.ch.say('First.');
    s.ch.say('Second.');
    s.ch.interrupt();
    await vi.advanceTimersByTimeAsync(500);
    expect(s.audio).toEqual([]);
  });

  it('push-to-talk streams audio and hands the final transcript on', async () => {
    const s = setup();
    await s.ch.pttStart();
    s.ch.audio(Buffer.alloc(640));
    s.stt!.emit('interim', 'create a lead');
    await s.ch.pttEnd();
    expect(s.stt!.sent).toHaveLength(1);
    expect(s.msgs).toContainEqual({ t: 'user', text: 'create a lead', final: false });
    expect(s.finals).toEqual(['create a lead for Anna']);
    expect(s.cost()).toBeCloseTo((2 / 60) * 0.0077);
  });

  it('an empty transcript asks the user to try again instead of running the agent', async () => {
    const s = setup({ stt: new FakeStt({ transcript: '  ' }) });
    await s.ch.pttStart();
    await s.ch.pttEnd();
    expect(s.finals).toEqual([]);
    expect(s.msgs).toContainEqual(expect.objectContaining({ t: 'error', message: expect.stringMatching(/didn.t catch/i) }));
  });

  it('falls back to text mode when Deepgram rejects the key', async () => {
    const s = setup({ stt: new FakeStt({ failStart: true }) });
    await s.ch.pttStart();
    expect(s.msgs).toContainEqual({ t: 'voice-mode', mode: 'text' });
    expect(s.ch.mode).toBe('text');
    s.ch.say('Hello.');
    await flush();
    expect(s.audio).toEqual([]);
  });

  it('closes the pre-opened connection when voice falls back to text', async () => {
    const s = setup({ fresh: true, synth: async () => { throw new Error('HTTP 402'); } });
    s.ch.announce();
    await flush();
    s.ch.say('Hello.');
    await flush();
    expect(s.ch.mode).toBe('text');
    expect(s.made[0]!.closed).toBe(true);
  });

  it('falls back to text mode when speech synthesis fails', async () => {
    const s = setup({ synth: async () => { throw new Error('HTTP 402'); } });
    s.ch.say('Hello.');
    await flush();
    expect(s.msgs).toContainEqual({ t: 'voice-mode', mode: 'text' });
  });

  it('without a Deepgram key the channel is text-only from the start', () => {
    const s = setup({ stt: null });
    s.ch.announce();
    expect(s.msgs).toEqual([{ t: 'voice-mode', mode: 'text' }]);
  });

  it('opens the next speech connection before a press, so speech streams live from the first word', async () => {
    const s = setup({ fresh: true });
    s.ch.announce();
    await flush();
    expect(s.made).toHaveLength(1);
    expect(s.made[0]!.started).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000); // idle, connection open
    await s.ch.pttStart();
    s.ch.audio(Buffer.alloc(640));
    expect(s.made).toHaveLength(1);
    expect(s.made[0]!.sent).toHaveLength(1);
    await s.ch.pttEnd();
    expect(s.finals).toEqual(['create a lead for Anna']);
    await flush();
    expect(s.made).toHaveLength(2); // the next one is already opening
    expect(s.made[1]!.started).toBe(true);
    // Idle connection time is charged like audio, in case the provider bills it: 10 s idle + 2 s audio.
    expect(s.cost()).toBeCloseTo((12 / 60) * 0.0077);
  });

  it('closes a warm connection nobody used after 60 s, charging its open time', async () => {
    const s = setup({ fresh: true });
    s.ch.announce();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.made[0]!.closed).toBe(true);
    expect(s.cost()).toBeCloseTo((60 / 60) * 0.0077);
    await s.ch.pttStart(); // a cold start still works
    expect(s.made).toHaveLength(2);
  });

  it('a warm connection that failed to open is dropped and the press opens a new one', async () => {
    let n = 0;
    const s = setup({ fresh: true });
    const failing = new FakeStt({ failStart: true });
    (s.ch as unknown as { d: { makeStt: () => FakeStt } }).d.makeStt = () => { const x = n++ === 0 ? failing : new FakeStt(); s.made.push(x); return x; };
    s.ch.announce();
    await flush();
    await s.ch.pttStart();
    expect(s.ch.mode).toBe('deepgram');
    s.ch.audio(Buffer.alloc(640));
    expect(s.made[1]!.sent).toHaveLength(1);
  });

  it('adds speech synthesis cost per character', async () => {
    const s = setup();
    s.ch.say('x'.repeat(500));
    await flush();
    expect(s.cost()).toBeCloseTo(0.015, 8);
  });

  describe('a quick release while the speech connection is still opening', () => {
    /** Opens after 500 ms; closing it first makes start() fail, like a terminated socket. */
    class SlowStt extends FakeStt {
      private fail: ((e: Error) => void) | null = null;
      private opening: Promise<void> | null = null;
      /** waitsForOpen: finish() waits for the opening connection, like DeepgramStt. */
      constructor(private readonly opensOk = true, private readonly waitsForOpen = false) { super(); }
      override start() {
        this.started = true;
        this.opening = new Promise<void>((resolve, reject) => {
          this.fail = reject;
          setTimeout(() => (this.opensOk ? resolve() : reject(new Error('handshake failed'))), 500);
        });
        return this.opening;
      }
      override async finish() {
        if (this.waitsForOpen) await this.opening?.catch(() => {});
        return 'yes';
      }
      override close() { this.closed = true; this.fail?.(new Error('terminated')); }
    }

    function slowChannel(opensOk = true, waitsForOpen = false) {
      const msgs: ServerMsg[] = [];
      const made: SlowStt[] = [];
      const ch = new VoiceChannel({
        makeStt: () => { const x = new SlowStt(opensOk, waitsForOpen); made.push(x); return x; },
        synth: async (t) => Buffer.from(t),
        send: (m) => msgs.push(m),
        sendAudio: () => {},
        onFinalTranscript: () => {},
        addCost: () => {},
      });
      return { ch, msgs, made };
    }

    it('on a cold connection (the warm one was dropped after 60 s) does not switch voice off', async () => {
      const { ch, msgs } = slowChannel();
      ch.announce();
      await vi.advanceTimersByTimeAsync(61_000); // the warm connection is dropped
      const press = ch.pttStart();
      ch.audio(Buffer.alloc(22400));
      await ch.pttEnd();
      await vi.advanceTimersByTimeAsync(1000);
      await press;
      expect(ch.mode).toBe('deepgram');
      expect(msgs.some((m) => m.t === 'voice-mode' && m.mode === 'text')).toBe(false);
    });

    it('when Deepgram itself refuses the connection (a bad key), voice still switches to text', async () => {
      const { ch, msgs } = slowChannel(false, true);
      ch.announce();
      await vi.advanceTimersByTimeAsync(61_000); // the warm connection is dropped
      const press = ch.pttStart();
      const release = ch.pttEnd();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([press, release]);
      expect(ch.mode).toBe('text');
      expect(msgs.some((m) => m.t === 'voice-mode' && m.mode === 'text')).toBe(true);
    });

    it('when the warm connection then fails to open, no new connection is left open after the release', async () => {
      const { ch, made } = slowChannel(false);
      ch.announce(); // made[0]: warm, will fail
      const press = ch.pttStart();
      await ch.pttEnd(); // made[1]: the next warm connection
      await vi.advanceTimersByTimeAsync(1000);
      await press;
      expect(made).toHaveLength(2);
      expect(made[0]!.closed).toBe(true);
    });
  });

  describe('spending inside a session', () => {
    it('a recording dropped by a new press is still charged', async () => {
      const s = setup({ fresh: true });
      await s.ch.pttStart();
      s.ch.audio(Buffer.alloc(640));
      await s.ch.pttStart(); // pressed again without a release: the first recording is dropped
      expect(s.made[0]!.closed).toBe(true);
      expect(s.cost()).toBeCloseTo((2 / 60) * 0.0077, 8); // FakeStt reports 2 s of audio
    });

    it('a recording dropped by the session ending is still charged', async () => {
      const s = setup({ fresh: true });
      await s.ch.pttStart();
      s.ch.audio(Buffer.alloc(640));
      s.ch.close();
      expect(s.cost()).toBeCloseTo((2 / 60) * 0.0077, 8);
    });

    it('one recording is capped at 60 s of audio', async () => {
      const s = setup({ fresh: true });
      await s.ch.pttStart();
      const second = Buffer.alloc(32_000); // 1 s of 16 kHz PCM16
      for (let i = 0; i < 90; i++) s.ch.audio(second);
      expect(s.made[0]!.sent).toHaveLength(60);
    });

    it('speech for one request is capped; the rest stays text only', async () => {
      const s = setup();
      s.ch.requestStarted();
      for (let i = 0; i < 20; i++) s.ch.say(`${'x'.repeat(99)}.`); // 2,000 characters
      await flush();
      const spoken = s.synthCalls.join('').length;
      expect(spoken).toBeLessThanOrEqual(600);
      expect(spoken).toBeGreaterThan(0);
      s.ch.requestStarted(); // the next request may speak again
      s.ch.say('Done.');
      await flush();
      expect(s.synthCalls[s.synthCalls.length - 1]).toBe('Done.');
    });

    it('once the budget is spent, nothing more is synthesized and a press is refused', async () => {
      let spent = false;
      const s = setup({ fresh: true, canSpend: () => !spent });
      spent = true;
      s.ch.say('Hello there.');
      await flush();
      expect(s.synthCalls).toEqual([]);
      await s.ch.pttStart();
      expect(s.made).toHaveLength(0);
      expect(s.msgs.some((m) => m.t === 'error')).toBe(true);
    });
  });
});
