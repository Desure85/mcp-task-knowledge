/**
 * Coverage points of the LSP pass: run the full measurement set whenever the background pass reaches
 * a new threshold (25 %, 50 %, 100 %), without anyone watching.
 *
 * The measurements are the same scripts the report quotes — run as subprocesses, so a point recorded
 * here is reproducible by hand with the command printed in its own file.
 *
 *   node scripts/bench/coverage-points.mjs --out /home/dm/work/kb-bench/points \
 *        --points 25,50,100 --interval 300
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { BenchClient } from './lib/mcp-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const outDir = arg('out', '/home/dm/work/kb-bench/points');
const points = arg('points', '25,50,100').split(',').map(Number).sort((a, b) => a - b);
const interval = Number(arg('interval', '300')) * 1000;
const base = process.env.BENCH_BASE ?? 'http://127.0.0.1:47399';
const project = arg('project', 'alb');
fs.mkdirSync(outDir, { recursive: true });
const log = (line) => {
  const row = { at: new Date().toISOString(), ...line };
  fs.appendFileSync(path.join(outDir, 'heartbeat.jsonl'), JSON.stringify(row) + '\n');
  console.log(JSON.stringify(row));
};

let client = await new BenchClient(base).open();
let next = 0;

function run(script, args) {
  const env = { ...process.env, BENCH_BASE: base };
  return execFileSync(process.execPath, [path.join(here, script), ...args], { encoding: 'utf8', env, maxBuffer: 64 << 20 });
}

async function measureAt(percent, lsp) {
  const at = Number(percent);
  const tag = `p${String(at).padStart(3, '0')}`;
  const record = { percent: at, lsp, startedAt: new Date().toISOString(), runs: {} };
  const start = performance.now();
  const jobs = [
    ['callers-lsp', 'eval-callers.mjs', ['--gold', path.join(here, 'fixtures/gold_users_lsp.json'), '--json', path.join(outDir, `${tag}-callers-lsp.json`)]],
    ['callers-167', 'eval-callers.mjs', ['--gold', path.join(here, 'fixtures/gold_users_167.json'), '--json', path.join(outDir, `${tag}-callers-167.json`)]],
    ['callers-all', 'eval-callers.mjs', ['--gold', path.join(here, 'fixtures/gold_users.json'), '--json', path.join(outDir, `${tag}-callers-all.json`)]],
    ['code', 'eval-code.mjs', ['--json', path.join(outDir, `${tag}-code.json`)]],
    ['usages-grep', 'usages-vs-grep.mjs', ['--json', path.join(outDir, `${tag}-usages-grep.json`)]],
  ];
  for (const [name, script, args] of jobs) {
    try {
      const text = run(script, args);
      record.runs[name] = { ok: true, tail: text.split('\n').filter(Boolean).slice(-3).join('\n') };
      log({ event: 'run', point: at, name, ok: true });
    } catch (error) {
      record.runs[name] = { ok: false, error: String(error).slice(0, 400) };
      log({ event: 'run', point: at, name, ok: false, error: String(error).slice(0, 200) });
    }
  }
  record.ms = Math.round(performance.now() - start);
  fs.writeFileSync(path.join(outDir, `${tag}.json`), JSON.stringify(record, null, 2));
}

for (let cycle = 0; cycle < 2000; cycle++) {
  let status;
  try {
    status = (await client.call('code_status', { project })).data;
  } catch (error) {
    log({ event: 'status-failed', error: String(error).slice(0, 200) });
    // A long run outlives a server restart: open a new session instead of failing every cycle.
    try {
      client = await new BenchClient(base).open();
    } catch {
      /* still down; the next cycle tries again */
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
    continue;
  }
  const lsp = status.lsp ?? {};
  log({ event: 'status', percent: lsp.percent ?? 0, done: lsp.done, total: lsp.total, state: lsp.state, rate: lsp.ratePerMinute });
  while (next < points.length) {
    const wanted = points[next];
    if ((lsp.percent ?? 0) < wanted) break;
    // The last point is taken only once the pass is finished: 100 % while still running means "99.6".
    if (wanted >= 100 && lsp.state !== 'ready') break;
    await measureAt(wanted, lsp);
    next += 1;
  }
  if (next >= points.length) break;
  await new Promise((resolve) => setTimeout(resolve, interval));
}
log({ event: 'done', points });
