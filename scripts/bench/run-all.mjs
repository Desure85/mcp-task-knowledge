/**
 * One command for the whole measurement table (A–F): starts its own server instances on a COPY of a
 * data directory, runs the gold sets through them, and prints a markdown table.
 *
 * It never touches a running service: every instance gets its own DATA_DIR, its own port and its own
 * log, and is killed at the end of its block. The data directory itself is copied once per block, so
 * a run can be repeated from the same starting state.
 *
 *   node scripts/bench/run-all.mjs --src /home/dm/work/mcp-tk-impl \
 *        --master /home/dm/work/mcp-tk-master \
 *        --data /home/dm/work/kb-bench/data \
 *        --master-data /home/dm/work/kb-bench/data-master \
 *        [--only A,B,C] [--out bench.json]
 *
 * Blocks:
 *   A1 master (c817de0)            A2 branch, no LSP
 *   A3 branch + LSP at whatever coverage the store has (repeated: the curve)
 *   A4 name-only weight 0.25/0.5/1 A5 multi-seed beta 0.5/1/2
 *   B  plain search                C  usages vs grep (script)         E  resources from code_status
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { BenchClient } from './lib/mcp-client.mjs';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const src = arg('src', '/home/dm/work/mcp-tk-impl');
const master = arg('master', '/home/dm/work/mcp-tk-master');
const dataSrc = arg('data', '/home/dm/work/kb-bench/data');
const masterData = arg('master-data', '/home/dm/work/kb-bench/data-master');
const outFile = arg('out', '/home/dm/work/kb-bench/out/bench.json');
const only = arg('only', 'A1,A2,A3,A4,A5,B,C,E').split(',');
const node = process.execPath;
const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');

function parseEnv() {
  const file = path.join(os.homedir(), '.config/mcp-tk-core/env');
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const at = line.indexOf('=');
    out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}
const baseEnv = parseEnv();

let port = 47390;
const results = [];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startServer({ repo, data, extraEnv = {} }) {
  const env = {
    ...process.env,
    MCP_TRANSPORT: 'http',
    MCP_HOST: '127.0.0.1',
    MCP_PORT: String(port),
    DATA_DIR: data,
    LOG_LEVEL: 'warn',
    JWT_SECRET: baseEnv.JWT_SECRET,
    MCP_LOGIN_USER: baseEnv.MCP_LOGIN_USER,
    ...(baseEnv.MCP_LOGIN_PASSWORD ? { MCP_LOGIN_PASSWORD: baseEnv.MCP_LOGIN_PASSWORD } : {}),
    ...(baseEnv.EMBEDDINGS_MODEL_PATH ? { EMBEDDINGS_MODEL_PATH: baseEnv.EMBEDDINGS_MODEL_PATH } : {}),
    ...(baseEnv.EMBEDDINGS_DIM ? { EMBEDDINGS_DIM: baseEnv.EMBEDDINGS_DIM } : {}),
    ...(baseEnv.SEARCH_FUSION ? { SEARCH_FUSION: baseEnv.SEARCH_FUSION } : {}),
    ...(baseEnv.SEARCH_FUSION_ALPHA ? { SEARCH_FUSION_ALPHA: baseEnv.SEARCH_FUSION_ALPHA } : {}),
    ...(baseEnv.EMBEDDINGS_CPU_PERCENT ? { EMBEDDINGS_CPU_PERCENT: baseEnv.EMBEDDINGS_CPU_PERCENT } : {}),
    ...extraEnv,
  };
  const log = fs.openSync(path.join(os.tmpdir(), `bench-${port}.log`), 'w');
  const child = spawn(node, ['dist/index.js'], { cwd: repo, env, stdio: ['ignore', log, log], detached: true });
  const client = new BenchClient(`http://127.0.0.1:${port}`);
  let lastError;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      await client.open();
      if (extraEnv.AUTH_BOOTSTRAP === '1') {
        // A fresh copy carries the original auth database; when it does not, the first user is made here.
        await client.call('admin_user_create', { username: baseEnv.MCP_LOGIN_USER ?? 'agents', password: baseEnv.MCP_LOGIN_PASSWORD ?? 'bench', roles: ['admin'] }).catch(() => undefined);
      }
      await client.call('project_list', {});
      return { child, client };
    } catch (error) {
      lastError = error;
      await wait(1000);
    }
  }
  child.kill('SIGKILL');
  throw new Error(`server on ${port} did not start (${repo}): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function stopServer({ child }) {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
}

let classIds;
function classIdMap() {
  if (!classIds) {
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database('/home/dm/work/ALB/.codegraph/codegraph.db', { readonly: true, fileMustExist: true });
    classIds = new Map();
    for (const row of db.prepare(`SELECT id, qualified_name FROM nodes WHERE kind IN ('class','interface','trait')`).iterate()) classIds.set(row.qualified_name, row.id);
    db.close();
  }
  return classIds;
}

async function runEval(client, tool, gold, { callers }) {
  const rows = [];
  const totals = { 20: [], 50: [], 100: [] };
  for (const entry of gold) {
    const query = callers ? entry.q.replace(/^кто использует\s+/, '') : entry.q;
    const args = callers ? { project: 'alb', query, relation: 'callers', limit: 100 } : { project: 'alb', query, limit: 100 };
    const { data } = await client.call(tool, args);
    const ids = callers ? (data.callers ?? []).map((hit) => hit.id) : null;
    let hits = ids;
    if (!callers) {
      const classNameToId = classIdMap();
      hits = [];
      for (const hit of data.hits ?? []) {
        const raw = String(hit.qualifiedName);
        const qn = ['class', 'interface', 'trait'].includes(hit.kind) ? raw : raw.slice(0, raw.lastIndexOf('::'));
        const id = classNameToId.get(qn);
        if (id && !hits.includes(id)) hits.push(id);
      }
    }
    const expected = new Set(entry.ids);
    const row = { q: query, expected: expected.size };
    for (const n of [20, 50, 100]) {
      const cap = Math.min(n, expected.size);
      const got = Math.min([...expected].filter((id) => hits.slice(0, n).includes(id)).length, cap);
      totals[n].push(cap ? got / cap : 1);
      row[`at${n}`] = `${got}/${cap}`;
    }
    rows.push(row);
  }
  const mean = (n) => totals[n].reduce((a, b) => a + b, 0) / totals[n].length;
  return { at20: Number(mean(20).toFixed(3)), at50: Number(mean(50).toFixed(3)), at100: Number(mean(100).toFixed(3)), rows };
}

function readGold(name) {
  return JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));
}

async function measure(label, { repo, data, extraEnv = {}, callersTool = 'search_code', codeTool = 'search_code' }) {
  port += 1;
  process.stdout.write(`\n▸ ${label} (${path.basename(repo)}, port ${port})\n`);
  const server = await startServer({ repo, data, extraEnv });
  const record = { label, ...extraEnv, results: {} };
  try {
    const status = (await server.client.call('code_status', { project: 'alb' })).data;
    record.status = { symbols: status.symbols, encoded: status.encoded, lsp: status.lsp };
    const started = performance.now();
    record.results.goldUsersLsp = await runEval(server.client, callersTool, readGold('gold_users_lsp.json'), { callers: true });
    record.results.goldUsers167 = await runEval(server.client, callersTool, readGold('gold_users_167.json'), { callers: true });
    record.results.goldCode = await runEval(server.client, codeTool, readGold('gold.json'), { callers: false });
    const latencies = [];
    for (const query of ['кто использует Workspace.ownerId', 'где создаётся workspace', 'оплата картой']) {
      const at = performance.now();
      await server.client.call('code_search', { project: 'alb', query, limit: 20 });
      latencies.push(Math.round(performance.now() - at));
    }
    record.results.warmMs = latencies;
    record.results.totalMs = Math.round(performance.now() - started);
    record.status.after = (await server.client.call('code_status', { project: 'alb' })).data.lsp;
    console.log(
      `  callers(lsp-gold) @20 ${record.results.goldUsersLsp.at20} @50 ${record.results.goldUsersLsp.at50} @100 ${record.results.goldUsersLsp.at100}` +
        ` | 167 @20 ${record.results.goldUsers167.at20} | code @20 ${record.results.goldCode.at20} @50 ${record.results.goldCode.at50} @100 ${record.results.goldCode.at100}` +
        ` | lsp ${record.status.lsp?.state} ${record.status.lsp?.percent ?? 0}%`,
    );
  } finally {
    stopServer(server);
    await wait(1500);
  }
  results.push(record);
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  return record;
}

const blocks = [];
if (only.includes('A1')) blocks.push(() => measure('A1 master c817de0 (no LSP)', { repo: master, data: masterData }));
if (only.includes('A2'))
  blocks.push(() => measure('A2 branch, LSP off', { repo: src, data: dataSrc, extraEnv: { LSP_DISABLE: '1' } }));
if (only.includes('A3')) {
  blocks.push(() => measure('A3 branch + LSP as stored', { repo: src, data: dataSrc }));
}
for (const weight of ['0.25', '0.5', '1']) {
  if (only.includes('A4'))
    blocks.push(() => measure(`A4 name-only weight ${weight}`, { repo: src, data: dataSrc, extraEnv: { LSP_DISABLE: '1', CODE_NAME_ONLY_WEIGHT: weight } }));
}
for (const beta of ['0.5', '1', '2']) {
  if (only.includes('A5'))
    blocks.push(() => measure(`A5 beta ${beta}`, { repo: src, data: dataSrc, extraEnv: { LSP_DISABLE: '1', CODE_CALLERS_MULTI_SEED_BETA: beta } }));
}

for (const block of blocks) await block();

if (only.includes('C')) {
  process.stdout.write('\n▸ C usages vs grep\n');
  for (const [label, extraEnv] of [['C no LSP', { LSP_DISABLE: '1' }], ['C with LSP', {}]]) {
    port += 1;
    const server = await startServer({ repo: src, data: dataSrc, extraEnv });
    try {
      const text = execFileSync(
        node,
        [path.join(path.dirname(new URL(import.meta.url).pathname), 'usages-vs-grep.mjs'), '--json', `/home/dm/work/kb-bench/out/${label.replace(/\s+/g, '-')}.json`],
        { encoding: 'utf8', env: { ...process.env, BENCH_BASE: `http://127.0.0.1:${port}` } },
      );
      results.push({ label, output: text.split('\n').slice(0, 22).join('\n') });
      console.log(text.split('\n').slice(0, 18).join('\n'));
    } finally {
      stopServer(server);
      await wait(1500);
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
}

console.log('\n## Summary\n');
console.log('| config | callers@20 | @50 | @100 | 167@20 | code@20 | @50 | @100 | lsp |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const record of results.filter((row) => row.results)) {
  const r = record.results;
  console.log(
    `| ${record.label} | ${r.goldUsersLsp.at20} | ${r.goldUsersLsp.at50} | ${r.goldUsersLsp.at100} | ${r.goldUsers167.at20} | ${r.goldCode.at20} | ${r.goldCode.at50} | ${r.goldCode.at100} | ${record.status.lsp?.state ?? '—'} ${record.status.lsp?.percent ?? ''} |`,
  );
}
