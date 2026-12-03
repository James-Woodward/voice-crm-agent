/**
 * Runs typed requests against the live CRM with the real agent (dev tool).
 *   npm run agent -- "create a lead for Anna Schmidt at Acme" ["add her email anna@acme.example" ...]
 * Several arguments run in order on the same agent, so follow-ups work. HEADED=1 shows the browser.
 */
import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';
import { Agent, type AgentSink } from '../src/agent/agent.js';
import { costUsd } from '../src/agent/cost.js';
import { loadConfig } from '../src/config.js';
import { CrmActions } from '../src/crm/actions.js';
import { CrmBrowser } from '../src/crm/browser.js';

const requests = process.argv.slice(2);
if (requests.length === 0) {
  console.error('usage: npm run agent -- "<request>" ["<follow-up>" ...]');
  process.exit(2);
}
const cfg = loadConfig();
const crm = await CrmBrowser.launch(cfg, { headless: process.env.HEADED !== '1' });
const { page } = await crm.newPage();
const agent = new Agent({
  actions: new CrmActions(page, cfg.crmBaseUrl),
  client: new Anthropic({ apiKey: cfg.anthropicApiKey }).messages,
  cfg,
});

let total = 0;
let t0 = Date.now();
const secs = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const sink: AgentSink = {
  say: (t) => console.log(`  [say ${secs()}] ${t}`),
  step: (s) => console.log(`  [${s.ok ? 'ok' : 'FAIL'} ${secs()}] ${s.tool} ${JSON.stringify(s.input)} - ${s.message}`),
  usage: (u, model) => {
    total += costUsd(u, model);
  },
  error: (e) => console.error(`  [error ${secs()}]`, e instanceof Error ? e.message : e),
};
for (const req of requests) {
  console.log(`\n> ${req}`);
  t0 = Date.now();
  const r = await agent.handle(req, sink);
  console.log(`  = ${r.stopped}, ${r.toolCalls} tool calls, ${secs()}, reply: ${r.reply}`);
  console.log(`  route now ${await page.evaluate(() => location.hash)}`);
}
console.log(`\nTotal Claude cost: $${total.toFixed(4)}`);
await crm.close();
