/**
 * Does a language server slow down as it works, and does a restart restore its speed?
 *
 * The warm numbers in this repository disagree by an order of magnitude: the reference driver
 * (`kb-exp/lsp/lsp_gold.py`) measured ~20 ms per class with a warm index, while the background pass
 * reported p50 256 ms — because the pass was, at that moment, handing the server new files to parse.
 * This probe answers both questions with one loop: N identical class declarations per round, the
 * server restarted between rounds, latency per round.
 *
 *   node scripts/bench/lsp-restart-probe.mjs --rounds 3 --requests 30 --storage <dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { LspProcess, defaultSettings } from '../../dist/code/lsp/provider.js';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const root = arg('root', '/home/dm/work/ALB');
const storage = arg('storage', '/home/dm/work/kb-bench/data-fly/.code-lsp/alb-php');
const rounds = Number(arg('rounds', '3'));
const count = Number(arg('requests', '30'));
const node = arg('node', '/home/dm/.nvm/versions/node/v20.20.1/bin/node');
const server = arg('server', '/home/dm/.nvm/versions/node/v20.20.1/lib/node_modules/intelephense/lib/intelephense.js');

const db = new Database(path.join(root, '.codegraph/codegraph.db'), { readonly: true, fileMustExist: true });
const classes = db
  .prepare(`SELECT qualified_name AS qn, file_path AS file, start_line AS line, name FROM nodes WHERE kind = 'class' ORDER BY id LIMIT ?`)
  .all(count);
db.close();

/** The name's column in its declaration line: a position on the keyword resolves nothing. */
function positionOf(file, line, name) {
  const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
  for (let index = line - 1; index < Math.min(line + 3, lines.length); index++) {
    const match = new RegExp(`\\bclass\\s+${name}\\b`).exec(lines[index] ?? '');
    if (match) return { line: index + 1, character: match.index + match[0].indexOf(name) };
  }
  return { line, character: 0 };
}

const pct = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]);
};

const rows = [];
for (let round = 1; round <= rounds; round++) {
  const started = Date.now();
  const process_ = await LspProcess.start(
    { command: [node, server, '--stdio'], root, storage, timeoutMs: 20000, memoryMb: 4096 },
    defaultSettings('intelephense', 4096),
  );
  const bootMs = Date.now() - started;
  const untilIndexed = Date.now();
  while (!process_.indexingDone && Date.now() - untilIndexed < 300_000) await new Promise((resolve) => setTimeout(resolve, 200));
  const indexedMs = Date.now() - untilIndexed;
  const timings = [];
  let answered = 0;
  for (const cls of classes) {
    const at = positionOf(cls.file, cls.line, cls.name);
    const at0 = Date.now();
    const answer = await process_.references(cls.file, at.line, at.character);
    timings.push(Date.now() - at0);
    if (answer && answer.length > 0) answered += 1;
  }
  const row = {
    round,
    bootMs,
    indexedMs,
    p50: pct(timings, 0.5),
    p90: pct(timings, 0.9),
    max: Math.max(...timings),
    answered,
    of: timings.length,
    memoryMb: process_.memoryMb(),
  };
  rows.push(row);
  console.log(JSON.stringify(row));
  await process_.stop();
}
const out = arg('json');
if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 2));
