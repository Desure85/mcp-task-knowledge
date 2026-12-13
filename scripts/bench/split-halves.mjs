/**
 * Held-out halves: the same gold split into two fixed halves, so a ranking change is chosen on one
 * half and judged on the other. The split is by a hash of the query, not by which half a change
 * happens to like — a split built after seeing the results proves nothing.
 *
 *   node scripts/bench/split-halves.mjs --a out/master-callers.json --b out/branch-callers.json \
 *        [--metric at20] [--label-a master] [--label-b branch]
 *
 * Both inputs are `eval-callers.mjs --json` files (a `summary` and `rows`).
 */
import fs from 'node:fs';
import path from 'node:path';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const a = read(arg('a'));
const b = read(arg('b'));
const metric = arg('metric', 'at20');
const labelA = arg('label-a', path.basename(arg('a')));
const labelB = arg('label-b', path.basename(arg('b')));

/** Fraction of the query's own [a-zа-я0-9] characters summed — stable across runs and machines. */
function half(query) {
  let sum = 0;
  for (const char of query.toLowerCase()) if (/[a-zа-я0-9]/.test(char)) sum += char.codePointAt(0);
  return sum % 2 === 0 ? 'A' : 'B';
}

const rowsA = new Map(a.rows.map((row) => [row.q, row]));
const rowsB = new Map(b.rows.map((row) => [row.q, row]));
const queries = [...rowsA.keys()].filter((query) => rowsB.has(query));
const mean = (list) => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : 0);

const table = { A: { a: [], b: [] }, B: { a: [], b: [] } };
for (const query of queries) {
  const side = half(query);
  const [got, cap] = String(rowsA.get(query)[metric]).split('/').map(Number);
  const [gotB, capB] = String(rowsB.get(query)[metric]).split('/').map(Number);
  table[side].a.push(got / cap);
  table[side].b.push(capB ? gotB / capB : 1);
}

const fmt = (value) => value.toFixed(3);
console.log(`metric ${metric}; queries ${queries.length} (A ${table.A.a.length}, B ${table.B.a.length})`);
console.log(`| half | ${labelA} | ${labelB} | delta |`);
console.log('|---|---|---|---|');
for (const side of ['A', 'B']) {
  const ma = mean(table[side].a);
  const mb = mean(table[side].b);
  console.log(`| ${side} | ${fmt(ma)} | ${fmt(mb)} | ${mb - ma >= 0 ? '+' : ''}${fmt(mb - ma)} |`);
}
console.log(`\nqueries per half:`);
for (const query of queries) console.log(`  ${half(query)}  ${query}`);
console.log('\nRead it as: a change is chosen on one half and is real only if the other half moves the same way.');
