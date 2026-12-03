import type { ClientMsg, ServerMsg } from '../src/server/protocol.js';

const EXAMPLES = [
  'Create a lead for Anna Schmidt at Acme',
  'Find the account Acme and open its contacts',
  "Set Anna Schmidt's status to In Process",
  'Create a task to call Anna Schmidt tomorrow',
  'How many contacts does Acme have?',
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const startScreen = $('start-screen');
const app = $('app');
const controls = $('controls');
const live = $<HTMLImageElement>('live');
const transcript = $<HTMLOListElement>('transcript');
const steps = $<HTMLOListElement>('steps');
const statusLine = $<HTMLParagraphElement>('status');
const ptt = $<HTMLButtonElement>('ptt');
const form = $<HTMLFormElement>('text-form');
const input = $<HTMLInputElement>('text');
const examples = $('examples');

let ws: WebSocket | null = null;
let ready = false;
let agentLine: HTMLLIElement | null = null;

function send(msg: ClientMsg): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function setStatus(text: string, opts: { warn?: boolean; link?: { href: string; label: string } } = {}): void {
  statusLine.textContent = text;
  statusLine.classList.toggle('warn', !!opts.warn);
  if (opts.link) {
    statusLine.append(' ');
    const a = document.createElement('a');
    a.href = opts.link.href;
    a.textContent = opts.link.label;
    a.target = '_blank';
    a.rel = 'noopener';
    statusLine.append(a);
  }
}

function addLine(kind: 'user' | 'agent' | 'error', text: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = kind;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = kind === 'user' ? 'You:' : kind === 'agent' ? 'Agent:' : '';
  const body = document.createElement('span');
  body.className = 'text';
  body.textContent = text;
  li.append(who, body);
  transcript.append(li);
  transcript.scrollTop = transcript.scrollHeight;
  return li;
}

/** Interim speech shows greyed until the final transcript replaces it. */
let interimLine: HTMLLIElement | null = null;
export function showUserText(text: string, final: boolean): void {
  if (!interimLine) interimLine = addLine('user', text);
  interimLine.querySelector('.text')!.textContent = text;
  interimLine.classList.toggle('interim', !final);
  if (final) interimLine = null;
  agentLine = null;
}

function onMessage(msg: ServerMsg): void {
  switch (msg.t) {
    case 'frame':
      live.src = `data:image/jpeg;base64,${msg.jpeg}`;
      break;
    case 'state':
      ready = msg.state === 'ready';
      if (msg.state === 'ready') setStatus(msg.message ?? 'Ready.');
      else if (msg.state === 'starting') setStatus(msg.message ?? 'Starting…');
      else if (msg.state === 'budget')
        setStatus(msg.message ?? 'The demo has reached its spending limit for today.', {
          warn: true,
          ...(msg.recordingUrl ? { link: { href: msg.recordingUrl, label: 'Watch the recording' } } : {}),
        });
      else setStatus(msg.message ?? 'Session ended.', { warn: true });
      break;
    case 'user':
      showUserText(msg.text, msg.final);
      break;
    case 'agent':
      if (!agentLine) agentLine = addLine('agent', msg.text);
      else agentLine.querySelector('.text')!.textContent += ` ${msg.text}`;
      transcript.scrollTop = transcript.scrollHeight;
      break;
    case 'step': {
      const li = document.createElement('li');
      li.textContent = msg.summary;
      if (!msg.ok) li.className = 'fail';
      steps.append(li);
      steps.scrollTop = steps.scrollHeight;
      break;
    }
    case 'thinking':
      document.body.classList.toggle('thinking', msg.on);
      if (!msg.on) agentLine = null;
      break;
    case 'error':
      addLine('error', msg.message);
      break;
    case 'voice-mode':
      voice.onVoiceMode(msg.mode);
      break;
  }
}

function start(): void {
  startScreen.hidden = true;
  app.hidden = false;
  controls.hidden = false;
  setStatus('Connecting…');
  const url = new URL('ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const k = new URLSearchParams(location.search).get('k');
  if (k) url.searchParams.set('k', k);
  ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => send({ t: 'start' });
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') onMessage(JSON.parse(e.data) as ServerMsg);
    else voice.onAudio(e.data as ArrayBuffer);
  };
  ws.onclose = () => {
    ready = false;
    if (!statusLine.classList.contains('warn')) setStatus('Disconnected. Reload the page to start again.', { warn: true });
  };
}

function sendText(text: string): void {
  const t = text.trim();
  if (!t) return;
  if (!ready) {
    setStatus('Not connected yet — one moment.', { warn: true });
    return;
  }
  voice.stopPlayback();
  send({ t: 'text', text: t });
}

/**
 * Voice hooks. The default does push-to-talk permission handling only; web/audio.ts replaces it with
 * microphone streaming and speech playback.
 */
export type Voice = {
  pressTalk(): Promise<void>;
  releaseTalk(): void;
  onAudio(buf: ArrayBuffer): void;
  onVoiceMode(mode: 'deepgram' | 'browser' | 'text'): void;
  stopPlayback(): void;
};

let voice: Voice = {
  async pressTalk() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setStatus('Voice is not available in this build — type your request.', { warn: true });
    } catch {
      setStatus('Microphone not available — type your request instead.', { warn: true });
    }
  },
  releaseTalk() {},
  onAudio() {},
  onVoiceMode() {},
  stopPlayback() {},
};

export function installVoice(v: Voice): void {
  voice = v;
}

export const ui = { send, setStatus, isReady: () => ready };

// ---- wiring ----

for (const ex of EXAMPLES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = ex;
  b.addEventListener('click', () => sendText(ex));
  examples.append(b);
}

$('start').addEventListener('click', start);
form.addEventListener('submit', (e) => {
  e.preventDefault();
  sendText(input.value);
  input.value = '';
});

let talking = false;
function down(): void {
  if (talking) return;
  talking = true;
  ptt.setAttribute('aria-pressed', 'true');
  void voice.pressTalk();
}
function up(): void {
  if (!talking) return;
  talking = false;
  ptt.setAttribute('aria-pressed', 'false');
  voice.releaseTalk();
}
ptt.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  down();
});
ptt.addEventListener('pointerup', up);
ptt.addEventListener('pointerleave', up);
ptt.addEventListener('pointercancel', up);
const typing = () => document.activeElement === input;
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !e.repeat && !typing() && !app.hidden) {
    e.preventDefault();
    down();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && !typing()) up();
});
