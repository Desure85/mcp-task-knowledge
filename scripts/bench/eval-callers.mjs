/**
 * "Who uses X" quality: mean recall@20/@50/@100 of `code_usages` against a gold set.
 *
 * The gold file decides what is true. `gold_users_lsp.json` was produced BY an LSP server, so a run
 * with the LSP source on measures agreement with that oracle, not truth; the report says so where the
 * numbers are read. `gold_users_167.json` and `gold_users.json` come from other channels and are the
 * cross-check.
 *
 *   node scripts/bench/eval-callers.mjs [--gold <file>] [--limit 100] [--json out.json]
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
const goldFile = arg('gold', path.join(here, 'fixtures/gold_users_167.json'));
const limit = Number(arg('limit', '100'));
const project = arg('project', 'alb');

const gold = JSON.parse(fs.readFileSync(goldFile, 'utf8'));
const client = await new BenchClient().open();
const totals = { 20: [], 50: [], 100: [] };
const rows = [];
const started = performance.now();
for (const entry of gold) {
  const topic = entry.q.replace(/^кто использует\s+/, '');
  const { data, ms } = await client.call('search_code', { project, query: topic, relation: 'callers', limit });
  const ids = (data.callers ?? []).map((hit) => hit.id);
  const expected = new Set(entry.ids);
  const row = { q: topic, expected: expected.size, ms: Math.round(ms) };
  for (const n of [20, 50, 100]) {
    const cap = Math.min(n, expected.size);
    const got = Math.min([...expected].filter((id) => ids.slice(0, n).includes(id)).length, cap);
    totals[n].push(cap ? got / cap : 1);
    row[`at${n}`] = `${got}/${cap}`;
  }
  row.top = (data.callers ?? []).slice(0, 2).map((hit) => String(hit.qualifiedName).split('\\').pop());
  rows.push(row);
}
const mean = (n) => totals[n].reduce((a, b) => a + b, 0) / totals[n].length;
const summary = {
  gold: path.basename(goldFile),
  queries: gold.length,
  at20: Number(mean(20).toFixed(4)),
  at50: Number(mean(50).toFixed(4)),
  at100: Number(mean(100).toFixed(4)),
  avgMs: Math.round((performance.now() - started) / gold.length),
  lsp: undefined,
};
const first = await client.call('code_status', { project });
summary.lsp = first.data?.lsp;
console.log(`${summary.gold}: @20 ${(summary.at20 * 100).toFixed(0)}%  @50 ${(summary.at50 * 100).toFixed(0)}%  @100 ${(summary.at100 * 100).toFixed(0)}%  avg ${summary.avgMs}ms`);
console.log(`  lsp: ${JSON.stringify(summary.lsp ?? null)}`);
const out = arg('json');
if (out) fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 2));
