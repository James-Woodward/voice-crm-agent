/**
 * Spoken end-to-end check: Deepgram speaks three requests (a different voice from the agent's), each is
 * streamed in real time to a local server running the real agent, exactly as the page streams the mic
 * (push-to-talk, 16 kHz PCM16 in 20 ms chunks). Records what was heard, the timings, whether the CRM
 * changed as asked, and the spend; writes docs/voice-check.json.
 *   npx tsx scripts/voice-check.ts            (needs ANTHROPIC_API_KEY and DEEPGRAM_API_KEY in .env)
 * The browser's own mic capture is covered by tests/e2e/ui-voice.spec.ts.
 */
import 'dotenv/config';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { CrmBrowser } from '../src/crm/browser.js';
import type { ServerMsg } from '../src/server/protocol.js';
import { startServer } from '../src/server/index.js';
import { CrmVerifier } from '../tests/e2e/verify.js';

const RATE = 16_000;
const CHUNK = 640; // 20 ms of 16 kHz mono PCM16
const USER_VOICE = 'aura-2-orion-en';

const base = loadConfig();
if (!base.deepgramApiKey) throw new Error('DEEPGRAM_API_KEY is not set');
const dataDir = mkdtempSync(join(tmpdir(), 'vca-voice-'));
const cfg = loadConfig({ ...process.env, ACCESS_TOKEN: 'voicecheck', PORT: '0', DATA_DIR: dataDir });

const surnames = ['Hartmann', 'Brenner', 'Albrecht', 'Kessler', 'Lorenz', 'Winter', 'Seidel', 'Baumann'];
const surname = surnames[Math.floor(Math.random() * surnames.length)]!;
const company = 'Brightwave';
let askedToConfirm = false;
let corrections = 0;

/** Raw 16 kHz PCM16 of `text`, with a little silence either side like a real press. */
async function speak(text: string): Promise<Buffer> {
  const url = new URL('https://api.deepgram.com/v1/speak');
  url.search = new URLSearchParams({ model: USER_VOICE, encoding: 'linear16', sample_rate: String(RATE), container: 'none' }).toString();
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Token ${base.deepgramApiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`TTS ${res.status}`);
  const pcm = Buffer.from(await res.arrayBuffer());
  return Buffer.concat([Buffer.alloc(RATE * 2 * 0.3), pcm, Buffer.alloc(RATE * 2 * 0.6)]);
}

type Stamped = { at: number; msg: ServerMsg | 'audio' };
const log: Stamped[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(find: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = find();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const after = (t: number, pred: (m: ServerMsg | 'audio') => boolean) => log.find((e) => e.at >= t && pred(e.msg));

const crm = await CrmBrowser.launch(cfg);
const verify = await CrmVerifier.open(crm);
const before = new Set((await verify.findLeads(surname)).map((l) => l.id));
const srv = await startServer(cfg, { log: () => {} });

type Turn = { said: string; heard: string; transcriptMs: number; firstSoundMs: number | null; firstAnswerWordsMs: number | null; doneMs: number; steps: number; reply: string };
const results: Turn[] = [];
try {
  const ws = new WebSocket(`${srv.wsUrl}/ws?k=voicecheck`);
  ws.on('message', (data, isBinary) => log.push({ at: Date.now(), msg: isBinary ? 'audio' : (JSON.parse(String(data)) as ServerMsg) }));
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  ws.send(JSON.stringify({ t: 'start' }));
  await until(() => after(0, (m) => m !== 'audio' && m.t === 'state' && m.state === 'ready'), 60_000, 'ready');
  const mode = await until(() => after(0, (m) => m !== 'audio' && m.t === 'voice-mode'), 10_000, 'voice mode');
  if (mode.msg !== 'audio' && mode.msg.t === 'voice-mode' && mode.msg.mode !== 'deepgram') throw new Error(`voice mode is ${mode.msg.mode}`);
  await sleep(3000); // let the greeting finish

  /** One push-to-talk turn: speak `said` in real time, release, and collect what came back. */
  const turn = async (said: string) => {
    const pcm = await speak(said);
    ws.send(JSON.stringify({ t: 'ptt-start' }));
    const t0 = Date.now();
    for (let o = 0; o < pcm.length; o += CHUNK) {
      ws.send(pcm.subarray(o, o + CHUNK));
      await sleep(Math.max(0, t0 + ((o + CHUNK) / 2 / RATE) * 1000 - Date.now()));
    }
    ws.send(JSON.stringify({ t: 'ptt-end' }));
    const released = Date.now();
    const heard = await until(() => after(released, (m) => m !== 'audio' && m.t === 'user' && m.final), 15_000, 'transcript');
    const started = await until(() => after(released, (m) => m !== 'audio' && m.t === 'thinking' && m.on), 15_000, 'thinking');
    const done = await until(() => after(started.at, (m) => m !== 'audio' && m.t === 'thinking' && !m.on), 120_000, 'done');
    // A short answer can finish before its speech is synthesized: wait for the sound.
    const firstAudio = await until(() => after(released, (m) => m === 'audio'), 10_000, 'speech').catch(() => undefined);
    const firstWords = after(released, (m) => m !== 'audio' && m.t === 'agent');
    const reply = log.filter((e) => e.at >= released && e.msg !== 'audio' && e.msg.t === 'agent').map((e) => (e.msg as { text: string }).text).join(' ');
    const steps = log.filter((e) => e.at >= released && e.at <= done.at && e.msg !== 'audio' && e.msg.t === 'step').length;
    const r = {
      said,
      heard: (heard.msg as { text: string }).text,
      transcriptMs: heard.at - released,
      firstSoundMs: firstAudio ? firstAudio.at - released : null,
      firstAnswerWordsMs: firstWords ? firstWords.at - released : null,
      doneMs: done.at - released,
      steps,
      reply,
    };
    results.push(r);
    console.log(`
> said:  ${said}
  heard: ${r.heard}
  reply: ${reply}
  transcript ${r.transcriptMs} ms · first sound ${r.firstSoundMs} ms · first words ${r.firstAnswerWordsMs} ms · done ${r.doneMs} ms · ${steps} steps`);
    await sleep(2500); // let the reply finish playing, as a listener would
    return r;
  };

  // Create, answering the read-back like a person: yes if the name is right, else correct and spell it.
  let r = await turn(`Create a lead for Anna ${surname} at ${company}.`);
  askedToConfirm = r.reply.includes('?');
  for (let tries = 0; r.reply.includes('?') && tries < 3; tries++) {
    const right = new RegExp(`Anna ${surname}\\b`, 'i').test(r.reply);
    if (!right) corrections++;
    r = await turn(right ? 'Yes.' : `No, it is Anna ${surname}, spelled ${surname.toUpperCase().split('').join(' ')}.`);
  }
  await turn('Set her status to In Process.');
  await turn('What is her status now?');
  ws.close();
} finally {
  await srv.close();
}

const lead = (await verify.findLeads(surname)).find((l) => !before.has(l.id) && l.firstName === 'Anna');
await verify.close();
await crm.close();
const spend = JSON.parse(readFileSync(join(dataDir, 'budget.json'), 'utf8')) as { todayUsd: number };
const checks = {
  leadCreated: !!lead && lead.accountName === company,
  statusUpdated: lead?.status === 'In Process',
  answeredFromPage: /in process/i.test(String(results.at(-1)?.reply ?? '')),
  askedToConfirm,
};
console.log('\nchecks', checks, `\nspend (Claude + Deepgram) $${spend.todayUsd.toFixed(4)}`);
// Every run is kept: one run is an anecdote, and mishearings vary from run to run.
const FILE = 'docs/voice-check.json';
const runs = existsSync(FILE) ? ((JSON.parse(readFileSync(FILE, 'utf8')) as { runs?: unknown[] }).runs ?? []) : [];
runs.push({ at: new Date().toISOString(), model: cfg.claudeModel, effort: cfg.claudeEffort, userVoice: USER_VOICE, agentVoice: cfg.ttsVoice, results, checks, corrections, spendUsd: Number(spend.todayUsd.toFixed(4)) });
writeFileSync(FILE, JSON.stringify({ runs }, null, 2) + '\n');
console.log(`added run ${runs.length} to ${FILE}`);
if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
