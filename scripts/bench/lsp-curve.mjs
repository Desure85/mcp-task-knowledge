/**
 * The LSP coverage curve: rerun the "who uses" gold set while the background pass fills the store, and
 * record (coverage, recall) points. The question it answers is not "does LSP help at 100%" — the first
 * pass over a large repo takes hours — but how much of the gain arrives at 1%, 5%, 20%.
 *
 *   node scripts/bench/lsp-curve.mjs --interval 300 --samples 40 --out curve.jsonl
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BenchClient } from './lib/mcp-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const interval = Number(arg('interval', '300')) * 1000;
const samples = Number(arg('samples', '40'));
const out = arg('out', '/home/dm/work/kb-bench/out/curve.jsonl');
const project = arg('project', 'alb');
const gold = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/gold_users_lsp.json'), 'utf8'));
const client = await new BenchClient().open();

async function sample() {
  const status = (await client.call('code_status', { project })).data;
  const totals = { 20: [], 50: [], 100: [] };
  for (const entry of gold) {
    const query = entry.q.replace(/^кто использует\s+/, '');
    const { data } = await client.call('search_code', { project, query, relation: 'callers', limit: 100 });
    const ids = (data.callers ?? []).map((hit) => hit.id);
    const expected = new Set(entry.ids);
    for (const n of [20, 50, 100]) {
      const cap = Math.min(n, expected.size);
      const got = Math.min([...expected].filter((id) => ids.slice(0, n).includes(id)).length, cap);
      totals[n].push(cap ? got / cap : 1);
    }
  }
  const mean = (n) => Number((totals[n].reduce((a, b) => a + b, 0) / totals[n].length).toFixed(3));
  const row = {
    at: new Date().toISOString(),
    state: status.lsp?.state,
    done: status.lsp?.done,
    total: status.lsp?.total,
    percent: status.lsp?.percent,
    ratePerMinute: status.lsp?.ratePerMinute,
    at20: mean(20),
    at50: mean(50),
    at100: mean(100),
  };
  fs.appendFileSync(out, JSON.stringify(row) + '\n');
  console.log(JSON.stringify(row));
}

for (let i = 0; i < samples; i++) {
  await sample();
  if (i < samples - 1) await new Promise((resolve) => setTimeout(resolve, interval));
}
