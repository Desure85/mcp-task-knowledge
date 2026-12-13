/**
 * Search quality: mean recall@20/@50/@100 of `code_search` against the class-level gold set.
 * Hits are mapped to classes through the codegraph database the server itself reads, so the mapping
 * cannot drift from what the server sees.
 *
 *   node scripts/bench/eval-code.mjs [--gold <file>] [--codegraph <db>] [--related] [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { BenchClient } from './lib/mcp-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const goldFile = arg('gold', path.join(here, 'fixtures/gold.json'));
const codegraphPath = arg('codegraph', '/home/dm/work/ALB/.codegraph/codegraph.db');
const project = arg('project', 'alb');
const tool = arg('tool', 'code_search');
const withRelated = process.argv.includes('--related');

const db = new Database(codegraphPath, { readonly: true, fileMustExist: true });
const classId = new Map();
for (const row of db.prepare(`SELECT id, qualified_name FROM nodes WHERE kind IN ('class','interface','trait')`).iterate()) {
  classId.set(row.qualified_name, row.id);
}

const gold = JSON.parse(fs.readFileSync(goldFile, 'utf8'));
const client = await new BenchClient().open();
const totals = { 20: [], 50: [], 100: [] };
const rows = [];
const started = performance.now();
for (const entry of gold) {
  const { data } = await client.call(tool, { project, query: entry.q, limit: 100 });
  const seen = [];
  for (const hit of data.hits ?? []) {
    const candidates = [hit];
    if (withRelated) for (const rel of hit.related ?? []) candidates.push({ ...rel, kind: String(rel.qualifiedName).includes('::') ? 'method' : 'class' });
    for (const h of candidates) {
      const raw = String(h.qualifiedName);
      // A method's class is the name before its LAST `::`: a nested class already carries one
      // (`common\io\Hubex::Api::getWebhooks` belongs to `common\io\Hubex::Api`).
      const qn = ['class', 'interface', 'trait'].includes(h.kind) ? raw : raw.slice(0, raw.lastIndexOf('::'));
      const id = classId.get(qn);
      if (id && !seen.includes(id)) seen.push(id);
    }
  }
  const expected = new Set(entry.ids);
  const row = { q: entry.q, expected: expected.size };
  for (const n of [20, 50, 100]) {
    const cap = Math.min(n, expected.size);
    const got = Math.min([...expected].filter((id) => seen.slice(0, n).includes(id)).length, cap);
    totals[n].push(cap ? got / cap : 1);
    row[`at${n}`] = `${got}/${cap}`;
  }
  rows.push(row);
}
const mean = (n) => totals[n].reduce((a, b) => a + b, 0) / totals[n].length;
const summary = {
  gold: path.basename(goldFile),
  queries: gold.length,
  related: withRelated,
  at20: Number(mean(20).toFixed(4)),
  at50: Number(mean(50).toFixed(4)),
  at100: Number(mean(100).toFixed(4)),
  avgMs: Math.round((performance.now() - started) / gold.length),
};
console.log(`${summary.gold}${withRelated ? ' +related' : ''}: @20 ${(summary.at20 * 100).toFixed(0)}%  @50 ${(summary.at50 * 100).toFixed(0)}%  @100 ${(summary.at100 * 100).toFixed(0)}%  avg ${summary.avgMs}ms`);
const out = arg('json');
if (out) fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 2));
