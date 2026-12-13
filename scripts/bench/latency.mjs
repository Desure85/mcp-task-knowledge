/**
 * Tool latency, cold and warm: p50 / p90 / max per call shape.
 *
 * The first call of each shape is reported apart — a cold answer is what a person actually waits for
 * after a restart, and averaging it into the warm numbers hides exactly the thing being measured.
 *
 *   node scripts/bench/latency.mjs [--repeat 7] [--json out.json] [--label on-the-fly]
 */
import fs from 'node:fs';
import { BenchClient } from './lib/mcp-client.mjs';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const repeat = Number(arg('repeat', '7'));
const label = arg('label', 'run');
const json = arg('json');
const project = arg('project', 'alb');

const SHAPES = [
  ['usages class', 'code_usages', { query: 'common\\models::Workspace', limit: 5 }],
  ['usages method', 'code_usages', { query: 'Workspace::getOwner', limit: 5 }],
  ['usages member', 'code_usages', { query: 'Workspace.ownerId', limit: 5 }],
  ['usages topic', 'code_usages', { query: 'кто использует вебхуки', limit: 5 }],
  ['hierarchy', 'code_hierarchy', { query: 'common\\models\\wl\\billing\\type\\AbstractType', depth: 2, limit: 5 }],
  ['search', 'code_search', { query: 'где списываются деньги с карты', limit: 5 }],
];

const client = await new BenchClient().open();
const rows = [];
for (const [name, tool, args] of SHAPES) {
  const times = [];
  let live;
  let error;
  for (let i = 0; i < repeat; i++) {
    const started = performance.now();
    try {
      const { data } = await client.call(tool, { project, ...args });
      times.push(Math.round(performance.now() - started));
      if (data.live) live = data.live;
    } catch (e) {
      error = String(e).slice(0, 200);
      break;
    }
  }
  if (times.length === 0) {
    rows.push({ name, error });
    console.log(`${name.padEnd(16)} error ${error}`);
    continue;
  }
  const warm = times.slice(1).sort((a, b) => a - b);
  const at = (q) => (warm.length ? warm[Math.min(warm.length - 1, Math.floor(warm.length * q))] : times[0]);
  const row = {
    name,
    cold: times[0],
    p50: at(0.5),
    p90: at(0.9),
    max: Math.max(...times),
    n: times.length,
    ...(live ? { live } : {}),
  };
  rows.push(row);
  console.log(`${name.padEnd(16)} cold ${String(row.cold).padStart(6)}  p50 ${String(row.p50).padStart(5)}  p90 ${String(row.p90).padStart(5)}  max ${String(row.max).padStart(6)}${live ? `  live ${JSON.stringify(live)}` : ''}`);
}
const status = (await client.call('code_status', { project })).data;
console.log(`lsp: ${JSON.stringify(status.lsp)}`);
if (json) fs.writeFileSync(json, JSON.stringify({ label, rows, lsp: status.lsp }, null, 2));
