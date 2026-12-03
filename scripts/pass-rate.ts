/**
 * Runs the five agent flows N times against the live demo and writes docs/pass-rates.json.
 *   npx tsx scripts/pass-rate.ts [N=5]          (AGENT_MODEL=... to compare models)
 * Each repetition is a fresh serial run (new run id), so flows 3–5 build on that run's flow 1–2 data.
 */
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';

const n = Number(process.argv[2] ?? 5);
const cfg = loadConfig();
const out = 'test-results/pass-rate.json';
const res = spawnSync(
  'npx',
  ['playwright', 'test', '--project=e2e', 'tests/e2e/flows.spec.ts', '--grep', 'flow \\d', `--repeat-each=${n}`, '--reporter=json', '--workers=1'],
  { encoding: 'utf8', shell: true, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: out }, stdio: ['ignore', 'ignore', 'inherit'] },
);
if (!existsSync(out)) throw new Error(`playwright produced no report (exit ${res.status})`);

type Spec = { title: string; tests: { results: { status: string; annotations?: { type: string; description?: string }[] }[]; annotations?: { type: string; description?: string }[] }[] };
type Suite = { specs?: Spec[]; suites?: Suite[] };
const report = JSON.parse(readFileSync(out, 'utf8')) as { suites: Suite[] };

const perFlow: Record<string, { pass: number; total: number; seconds: number[]; usd: number[] }> = {};
const walk = (s: Suite) => {
  for (const spec of s.specs ?? []) {
    const name = spec.title.replace(/:.*/, '');
    const f = (perFlow[name] ??= { pass: 0, total: 0, seconds: [], usd: [] });
    for (const t of spec.tests) {
      for (const r of t.results) {
        if (r.status === 'skipped') continue;
        f.total++;
        if (r.status === 'passed') f.pass++;
        const notes = [...(r.annotations ?? []), ...(t.annotations ?? [])];
        // A flow may make several requests: sum them for the flow's time and cost.
        f.seconds.push(notes.filter((a) => a.type === 'seconds').reduce((x, a) => x + Number(a.description), 0));
        f.usd.push(notes.filter((a) => a.type === 'cost').reduce((x, a) => x + Number(a.description), 0));
      }
    }
  }
  s.suites?.forEach(walk);
};
report.suites.forEach(walk);

const median = (xs: number[]) => {
  const v = xs.filter((x) => x > 0).sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)]! : 0;
};
const result = {
  date: new Date().toISOString().slice(0, 10),
  model: cfg.claudeModel,
  effort: cfg.claudeEffort,
  runs: n,
  perFlow: Object.fromEntries(
    Object.entries(perFlow).map(([k, f]) => [k, { pass: f.pass, total: f.total, medianSeconds: Number(median(f.seconds).toFixed(1)), medianCostUsd: Number(median(f.usd).toFixed(4)) }]),
  ),
};

const file = 'docs/pass-rates.json';
const prev = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { results?: unknown[] }) : {};
const results = [...((prev.results as { model: string; effort?: string }[] | undefined) ?? []).filter((r) => r.model !== cfg.claudeModel || r.effort !== cfg.claudeEffort), result];
writeFileSync(file, JSON.stringify({ results }, null, 2) + '\n');
console.table(result.perFlow);
console.log(`wrote ${file}`);
