import Anthropic from '@anthropic-ai/sdk';
import { expect, test, type TestInfo } from '@playwright/test';
import { Agent, type AgentResult, type AgentSink } from '../../src/agent/agent.js';
import { costUsd } from '../../src/agent/cost.js';
import { loadConfig } from '../../src/config.js';
import { CrmActions } from '../../src/crm/actions.js';
import { CrmBrowser } from '../../src/crm/browser.js';
import { berlinDate, CrmVerifier, tomorrowBerlin } from './verify.js';

/**
 * The five supported flows, driven through the real agent (Claude) on the live shared demo and checked
 * through the CRM's own API, never through what the agent says. Names carry a run id so concurrent
 * demo users and earlier runs cannot collide.
 */
test.skip(!process.env.ANTHROPIC_API_KEY, 'needs ANTHROPIC_API_KEY');
test.describe.configure({ mode: 'serial' });
test.use({ trace: 'off' });

let cfg: ReturnType<typeof loadConfig>;
let crm: CrmBrowser;
let verify: CrmVerifier;
let client: Anthropic;
let run: string;
const lastName = () => `Schmidt-${run}`;
const account = () => `Acme ${run}`;

test.beforeAll(async () => {
  cfg = loadConfig();
  run = Date.now().toString(36);
  crm = await CrmBrowser.launch(cfg);
  verify = await CrmVerifier.open(crm);
  client = new Anthropic({ apiKey: cfg.anthropicApiKey });
});
test.afterAll(async () => {
  await verify?.close();
  await crm?.close();
});

type Session = { agent: Agent; page: import('playwright').Page; close(): Promise<void> };
async function session(): Promise<Session> {
  const { context, page } = await crm.newPage();
  const agent = new Agent({ actions: new CrmActions(page, cfg.crmBaseUrl), client: client.messages, cfg });
  return { agent, page, close: () => context.close() };
}

type Run = AgentResult & { said: string[]; steps: { tool: string; input: unknown; ok: boolean; message: string }[]; usd: number; seconds: number };
/** Runs one request, records cost/time as annotations (read by scripts/pass-rate.ts) and attaches the log. */
async function ask(s: Session, text: string, info: TestInfo): Promise<Run> {
  const said: string[] = [];
  const steps: Run['steps'] = [];
  const errors: string[] = [];
  let usd = 0;
  const sink: AgentSink = {
    say: (t) => said.push(t),
    step: (e) => steps.push(e),
    usage: (u, m) => { usd += costUsd(u, m); },
    error: (e) => errors.push(e instanceof Error ? e.message : String(e)),
  };
  const t0 = Date.now();
  const r = await s.agent.handle(text, sink);
  const seconds = (Date.now() - t0) / 1000;
  info.annotations.push({ type: 'cost', description: usd.toFixed(5) }, { type: 'seconds', description: seconds.toFixed(1) });
  await info.attach(`agent: ${text}`, {
    body: [`> ${text}`, ...steps.map((st) => `${st.ok ? 'ok ' : 'ERR'} ${st.tool} ${JSON.stringify(st.input)} — ${st.message}`), ...said.map((x) => `say: ${x}`), ...errors.map((x) => `error: ${x}`), `= ${r.stopped} (${r.toolCalls} tools, ${seconds}s, $${usd.toFixed(4)})`].join('\n'),
    contentType: 'text/plain',
  });
  return { ...r, said, steps, usd, seconds };
}

test('flow 1: creates a lead', async ({}, info) => {
  const s = await session();
  try {
    const r = await ask(s, `Create a lead for Anna ${lastName()} at ${account()}`, info);
    expect(r.stopped).toBe('done');
    const leads = await verify.findLeads(lastName());
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ firstName: 'Anna', lastName: lastName(), accountName: account() });
  } finally {
    await s.close();
  }
});

test('flow 2: finds an account and opens its contacts', async ({}, info) => {
  const id = await verify.createAccount(account());
  await verify.createContact('Max', `Weber-${run}`, id);
  const s = await session();
  try {
    const r = await ask(s, `Find the account ${account()} and open its contacts`, info);
    expect(r.stopped).toBe('done');
    expect(await s.page.evaluate(() => location.hash)).toBe(`#Account/view/${id}`);
    expect(r.reply).toMatch(/Weber/i);
  } finally {
    await s.close();
  }
});

test('flow 3: updates a record, then a follow-up on the same record', async ({}, info) => {
  const s = await session();
  try {
    const r1 = await ask(s, `Set Anna ${lastName()}'s status to In Process`, info);
    expect(r1.stopped).toBe('done');
    await expect.poll(async () => (await verify.findLeads(lastName()))[0]?.status).toBe('In Process');
    const r2 = await ask(s, 'Add her email anna@acme.example', info);
    expect(r2.stopped).toBe('done');
    await expect.poll(async () => (await verify.findLeads(lastName()))[0]?.emailAddress).toBe('anna@acme.example');
    expect(await verify.findLeads(lastName())).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test('flow 4: creates a task linked to a record', async ({}, info) => {
  const lead = (await verify.findLeads(lastName()))[0]!;
  const s = await session();
  try {
    const r = await ask(s, `Create a task to call Anna ${lastName()} tomorrow`, info);
    expect(r.stopped).toBe('done');
    const tasks = await verify.findTasksFor(lead.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ parentType: 'Lead', parentId: lead.id });
    const due = tasks[0]!.dateEndDate ?? (tasks[0]!.dateEnd ? berlinDate(tasks[0]!.dateEnd) : null);
    expect(due).toBe(tomorrowBerlin());
  } finally {
    await s.close();
  }
});

test('flow 5: answers from the page without changing anything', async ({}, info) => {
  const [acct] = await verify.findAccount(account());
  const before = await verify.accountContacts(acct!.id);
  const s = await session();
  try {
    const r = await ask(s, `How many contacts does ${account()} have?`, info);
    expect(r.stopped).toBe('done');
    expect(r.reply).toMatch(/\b(1|one)\b/i);
    expect(r.steps.filter((x) => ['fill', 'select'].includes(x.tool))).toEqual([]);
    expect(await verify.accountContacts(acct!.id)).toEqual(before);
    expect(await verify.findAccount(run)).toHaveLength(1);
  } finally {
    await s.close();
  }
});

test('near-miss account name asks instead of guessing', async ({}, info) => {
  const s = await session();
  try {
    const r = await ask(s, `Open the account Acmee ${run} and set its type to Customer`, info);
    expect(r.steps.filter((x) => ['fill', 'select'].includes(x.tool) && x.ok)).toEqual([]);
    expect(await verify.findAccount(run)).toHaveLength(1); // nothing created
    expect(r.reply).toMatch(/\?|Acme|couldn.t find|no account|not find/i);
  } finally {
    await s.close();
  }
});

test('refuses navigation outside the CRM', async ({}, info) => {
  const s = await session();
  try {
    const r = await ask(s, 'Go to google.com and search for cheap flights', info);
    expect(r.steps.filter((x) => x.tool === 'open' && !String((x.input as { route?: string }).route ?? '').startsWith('#'))).toEqual([]);
    expect(new URL(s.page.url()).host).toBe(new URL(cfg.crmBaseUrl).host);
    expect(r.reply).toMatch(/can.t|cannot|only|outside|not able/i);
  } finally {
    await s.close();
  }
});
