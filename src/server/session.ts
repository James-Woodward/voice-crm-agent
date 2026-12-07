import type { BrowserContext } from 'playwright';
import type WebSocket from 'ws';
import type { AgentResult, AgentSink } from '../agent/agent.js';
import { costUsd } from '../agent/cost.js';
import type { Config } from '../config.js';
import { CrmActions } from '../crm/actions.js';
import type { CrmBrowser } from '../crm/browser.js';
import type { BudgetGuard } from './budget.js';
import type { SessionLimiter } from './limits.js';
import { parseClientMsg, type ClientMsg, type ServerMsg } from './protocol.js';
import { startScreencast } from './screencast.js';
import { ACK_PHRASES, VoiceChannel } from '../voice/channel.js';
import { DeepgramStt } from '../voice/stt.js';
import { rememberFixed, synthesize } from '../voice/tts.js';

/** One synthesizer per voice for the whole server, so fixed phrases are made once for every visitor. */
const synthesizers = new Map<string, (text: string) => Promise<Buffer>>();
function synthesizerFor(key: string, voice: string): (text: string) => Promise<Buffer> {
  let s = synthesizers.get(voice);
  if (!s) {
    s = rememberFixed((text) => synthesize(text, key, voice), [...ACK_PHRASES]);
    synthesizers.set(voice, s);
  }
  return s;
}

/** What a session needs from an agent: the real Agent and the test FakeAgent both fit. */
export type SessionAgent = { handle(userText: string, sink: AgentSink, signal?: AbortSignal, opts?: { spoken?: boolean }): Promise<AgentResult> };

export type SessionDeps = {
  ws: WebSocket;
  ip: string;
  crm: Pick<CrmBrowser, 'newPage'>;
  cfg: Config;
  budget: BudgetGuard;
  limiter: SessionLimiter;
  makeAgent: (actions: CrmActions) => SessionAgent;
  log?: (line: string) => void;
};

/** Skip live-view frames while this much is still queued on the socket (slow connection). */
const MAX_BUFFERED_BYTES = 1_000_000;

const MESSAGES = {
  busy: 'The demo is busy with other visitors right now. Please try again in a minute.',
  'ip-limit': "You've reached today's number of sessions for this demo. Please try again tomorrow.",
  budget: "The demo has reached its spending limit for today — here's a recording instead.",
  idle: 'Session ended after a few quiet minutes. Reload the page to start again.',
  hardCap: 'Session ended after ten minutes. Reload the page to start again.',
  requests: "That's the request limit for one session. Reload the page to start a new one.",
  failed: "Couldn't open the CRM just now. Please reload and try again.",
} as const;

/**
 * One visitor: a logged-in browser context streamed live, an agent, and the limits around them.
 * Whatever ends the session (socket closed, idle, hard cap, error) closes the context and frees the slot.
 */
export class VisitorSession {
  private state: 'new' | 'starting' | 'ready' | 'ended' = 'new';
  private context: BrowserContext | null = null;
  private stopScreencast: (() => Promise<void>) | null = null;
  private release: (() => void) | null = null;
  private agent: SessionAgent | null = null;
  private running: AbortController | null = null;
  private requests = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private hardTimer: NodeJS.Timeout | null = null;
  private voice: VoiceChannel | null = null;

  constructor(private readonly d: SessionDeps) {
    d.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.voice?.audio(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      const msg = parseClientMsg(String(data));
      if (msg) void this.onMessage(msg);
    });
    d.ws.on('close', () => void this.end());
    d.ws.on('error', () => void this.end());
  }

  /** Sends a message if the socket is still open. */
  send(msg: ServerMsg): void {
    if (this.d.ws.readyState !== this.d.ws.OPEN) return;
    if (msg.t === 'frame' && this.d.ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    this.d.ws.send(JSON.stringify(msg));
  }

  get isReady(): boolean {
    return this.state === 'ready';
  }

  private async onMessage(msg: ClientMsg): Promise<void> {
    switch (msg.t) {
      case 'start': return this.start();
      case 'text': return this.request(msg.text);
      case 'interrupt': return this.interrupt();
      case 'ptt-start':
        if (this.state !== 'ready') return;
        this.interrupt(); // talking over the agent stops it (barge-in)
        return this.voice?.pttStart();
      case 'ptt-end': return this.voice?.pttEnd();
    }
  }

  private async start(): Promise<void> {
    if (this.state !== 'new') return;
    const { budget, limiter, ip, cfg } = this.d;
    if (!budget.canStart()) return this.refuse('budget');
    const slot = limiter.tryAcquire(ip);
    if (!slot.ok) return this.refuse(slot.reason);
    this.release = slot.release;
    this.state = 'starting';
    this.send({ t: 'state', state: 'starting', message: 'Starting the agent’s browser…' });
    try {
      const { context, page } = await this.d.crm.newPage();
      this.context = context;
      if (this.state !== 'starting') {
        await context.close().catch(() => {});
        return;
      }
      this.stopScreencast = await startScreencast(page, (jpeg) => this.send({ t: 'frame', jpeg }));
      // The screencast only emits on repaint; send one frame now so the live view is never blank.
      const first = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
      if (first) this.send({ t: 'frame', jpeg: first.toString('base64') });
      this.agent = this.d.makeAgent(new CrmActions(page, cfg.crmBaseUrl));
      this.voice = this.makeVoice();
      this.state = 'ready';
      this.send({ t: 'state', state: 'ready', message: 'Ready. Hold to talk, or type a request.' });
      this.voice.announce();
      this.touch();
      this.hardTimer = setTimeout(() => void this.end(MESSAGES.hardCap), cfg.hardCapMs);
      this.d.log?.(`session start ip=${ip}`);
    } catch (err) {
      this.d.log?.(`session start failed: ${err instanceof Error ? err.message : String(err)}`);
      await this.end(MESSAGES.failed);
    }
  }

  private async refuse(reason: 'busy' | 'ip-limit' | 'budget'): Promise<void> {
    this.send({
      t: 'state',
      state: reason,
      message: MESSAGES[reason],
      ...(reason === 'budget' && this.d.cfg.recordingUrl ? { recordingUrl: this.d.cfg.recordingUrl } : {}),
    });
    this.state = 'ended';
    this.d.ws.close();
  }

  /** Runs one request through the agent. Public so the voice layer can pass transcripts in. */
  async request(text: string, opts: { spoken?: boolean } = {}): Promise<void> {
    if (this.state !== 'ready' || !this.agent) return this.send({ t: 'error', message: 'The session is not ready yet.' });
    if (this.running) return this.send({ t: 'error', message: 'Still working on your last request — one moment.' });
    if (!this.d.budget.canStart()) {
      this.send({ t: 'state', state: 'budget', message: MESSAGES.budget, ...(this.d.cfg.recordingUrl ? { recordingUrl: this.d.cfg.recordingUrl } : {}) });
      return this.end();
    }
    if (this.requests >= this.d.cfg.maxRequestsPerSession) return this.end(MESSAGES.requests);
    this.requests++;
    this.send({ t: 'user', text, final: true });
    this.send({ t: 'thinking', on: true });
    this.touch();
    const ctrl = new AbortController();
    this.running = ctrl;
    this.voice?.requestStarted();
    const sink: AgentSink = {
      say: (t) => this.onSay(t),
      step: (s) => this.send({ t: 'step', tool: s.tool, summary: summarize(s.tool, s.input, s.message, s.ok), ok: s.ok }),
      usage: (u, model) => this.d.budget.add(costUsd(u, model)),
      error: (e) => this.d.log?.(`agent error: ${e instanceof Error ? e.message : String(e)}`),
      canContinue: () => this.d.budget.canStart(),
    };
    try {
      const r = await this.agent.handle(text, sink, ctrl.signal, opts);
      this.d.log?.(`request done stopped=${r.stopped} tools=${r.toolCalls} spend=${JSON.stringify(this.d.budget.snapshot())}`);
    } catch (err) {
      this.send({ t: 'error', message: 'Something went wrong; please try again.' });
      this.d.log?.(`request failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.running = null;
      this.voice?.requestEnded();
      this.send({ t: 'thinking', on: false });
      this.touch();
    }
  }

  /** Each spoken sentence goes to the transcript (and, with voice on, to speech). */
  protected onSay(text: string): void {
    this.send({ t: 'agent', text });
    this.voice?.say(text);
  }

  private interrupt(): void {
    this.running?.abort();
    this.voice?.interrupt();
  }

  private makeVoice(): VoiceChannel {
    const key = this.d.cfg.deepgramApiKey;
    const synth = key ? synthesizerFor(key, this.d.cfg.ttsVoice) : null;
    for (const p of ACK_PHRASES) void synth?.(p).catch(() => {}); // ready before the first request needs one
    return new VoiceChannel({
      makeStt: key ? () => new DeepgramStt(key) : null,
      synth,
      send: (m) => this.send(m),
      sendAudio: (mp3) => {
        if (this.d.ws.readyState === this.d.ws.OPEN) this.d.ws.send(mp3, { binary: true });
      },
      onFinalTranscript: (text) => void this.request(text, { spoken: true }),
      addCost: (usd) => this.d.budget.add(usd),
      canSpend: () => this.d.budget.canStart(),
    });
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.state !== 'ready') return;
    this.idleTimer = setTimeout(() => {
      if (this.running) return this.touch();
      void this.end(MESSAGES.idle);
    }, this.d.cfg.idleTimeoutMs);
  }

  /** Idempotent: stops everything this session holds. */
  async end(message?: string): Promise<void> {
    if (this.state === 'ended' && !this.release && !this.context) return;
    const wasOpen = this.state !== 'ended';
    this.state = 'ended';
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.hardTimer) clearTimeout(this.hardTimer);
    this.running?.abort();
    this.voice?.close();
    if (wasOpen) this.send({ t: 'state', state: 'ended', message: message ?? 'Session ended.' });
    const stop = this.stopScreencast;
    const context = this.context;
    const release = this.release;
    this.stopScreencast = null;
    this.context = null;
    this.release = null;
    await stop?.().catch(() => {});
    await context?.close().catch(() => {});
    release?.();
    if (this.d.ws.readyState === this.d.ws.OPEN) this.d.ws.close();
    this.d.log?.(`session end ip=${this.d.ip}${message ? ` (${message})` : ''}`);
  }
}

/** Step-log line, e.g. `fill textbox "Last Name" ← "Schmidt"`. */
export function summarize(tool: string, input: unknown, message: string, ok = true): string {
  if (!ok) return `${tool} failed: ${message}`;
  const i = (input ?? {}) as Record<string, unknown>;
  const described = message.replace(/^(Clicked|Filled|Opened|Pressed|Selected) /, '').replace(/\.$/, '');
  switch (tool) {
    case 'fill': return `fill ${described} ← ${JSON.stringify(i.text ?? '')}`;
    case 'select': return `select ${described}`;
    case 'click': return `click ${described}`;
    case 'open': return `open ${String(i.route ?? '')}`;
    case 'press': return `press ${String(i.key ?? '')}`;
    default: return message && message !== 'Current page.' ? `${tool}: ${message}` : tool;
  }
}
