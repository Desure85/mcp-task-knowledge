/**
 * Resolver A: ask the language server for the DEFINITION at each name-only call site.
 *
 * The precompute asked `references` for every declaration (69k questions about the whole project);
 * this asks one question per call site that the graph could not type, which is the same information
 * pointing the other way — and an edited file invalidates only its own sites.
 *
 *   node scripts/bench/typed-lsp-definition.mjs --sites <nameonly.json> --limit 4000 --json out.json
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { LspProcess, defaultSettings, fileUri, ignoredSite, uriToPath } from '../../dist/code/lsp/provider.js';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const root = arg('root', '/home/dm/work/ALB');
const sitesFile = arg('sites', '/home/dm/work/kb-bench/typed/nameonly-models.json');
const limit = Number(arg('limit', '4000'));
const storage = arg('storage', '/home/dm/work/kb-bench/data-fly/.code-lsp/alb-php');
const out = arg('json', '/home/dm/work/kb-bench/typed/lsp-definition.json');
const node = arg('node', '/home/dm/.nvm/versions/node/v20.20.1/bin/node');
const server = arg('server', '/home/dm/.nvm/versions/node/v20.20.1/lib/node_modules/intelephense/lib/intelephense.js');

const sites = JSON.parse(fs.readFileSync(sitesFile, 'utf8')).slice(0, limit);
const db = new Database(path.join(root, '.codegraph/codegraph.db'), { readonly: true, fileMustExist: true });
const classesByFile = new Map();
for (const row of db.prepare(`SELECT id, qualified_name, file_path, start_line, end_line FROM nodes WHERE kind IN ('class','interface','trait')`).iterate()) {
  const list = classesByFile.get(row.file_path) ?? [];
  list.push(row);
  classesByFile.set(row.file_path, list);
}
db.close();

const lines = new Map();
function lineOf(file) {
  let text = lines.get(file);
  if (!text) {
    try {
      text = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    } catch {
      text = [];
    }
    lines.set(file, text);
  }
  return text;
}

/**
 * Column of the member: after `->`/`?->`/`::`, the last such occurrence on the line. A call broken over
 * lines puts the arrow on the previous one, so both neighbours are searched — the analyser reports the
 * line the call starts on, which is not always the line the name is on.
 */
function columnOf(lines, index, member) {
  for (const at of [index, index - 1, index + 1]) {
    const text = lines[at] ?? '';
    const pattern = new RegExp(`(?:->|::|\\?->)\\s*(${member})\\b`, 'g');
    let match;
    let last = null;
    while ((match = pattern.exec(text)) !== null) last = match;
    if (last) return { line: at + 1, character: last.index + last[0].lastIndexOf(member) };
  }
  return undefined;
}

const started = Date.now();
const process_ = await LspProcess.start(
  { command: [node, server, '--stdio'], root, storage, timeoutMs: 15000, memoryMb: 4096 },
  defaultSettings('intelephense', 4096),
);
while (!process_.indexingDone && Date.now() - started < 300_000) await new Promise((resolve) => setTimeout(resolve, 200));
const indexedMs = Date.now() - started;

const rows = [];
let resolved = 0;
let noColumn = 0;
const opened = new Set();
const timings = [];
for (const site of sites) {
  const fileLines = lineOf(site.file);
  const at = columnOf(fileLines, site.line - 1, site.member);
  if (!at) {
    noColumn += 1;
    continue;
  }
  const { line: positionLine, character } = at;
  const absolute = path.join(root, site.file);
  if (!opened.has(absolute)) {
    try {
      process_.notify('textDocument/didOpen', {
        textDocument: { uri: fileUri(absolute), languageId: 'php', version: 1, text: fs.readFileSync(absolute, 'utf8') },
      });
      opened.add(absolute);
    } catch {
      continue;
    }
  }
  const requestStart = Date.now();
  const answer = await process_.request('textDocument/definition', {
    textDocument: { uri: fileUri(absolute) },
    position: { line: positionLine - 1, character },
  });
  timings.push(Date.now() - requestStart);
  if (!answer || answer.length === 0) {
    rows.push({ ...site, resolved: false });
    continue;
  }
  const target = uriToPath(answer[0].uri);
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || ignoredSite(relative)) {
    rows.push({ ...site, resolved: false, target: relative, excluded: true });
    continue;
  }
  const targetLine = answer[0].range.start.line + 1;
  const owner = (classesByFile.get(relative) ?? []).find((cls) => cls.start_line <= targetLine && targetLine <= cls.end_line);
  if (!owner) {
    rows.push({ ...site, resolved: false, target: relative });
    continue;
  }
  resolved += 1;
  rows.push({ ...site, resolved: true, target: relative, targetLine, declaringClass: owner.qualified_name });
}
await process_.stop();

const pct = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
};
const summary = {
  resolver: 'A: lsp textDocument/definition',
  sites: sites.length,
  noColumn,
  resolved,
  resolvedShare: sites.length ? Number((resolved / sites.length).toFixed(3)) : 0,
  indexedMs,
  totalMs: Date.now() - started,
  perSiteMs: Number(((Date.now() - started) / Math.max(1, sites.length)).toFixed(1)),
  p50: pct(timings, 0.5),
  p90: pct(timings, 0.9),
  max: Math.max(...timings),
  memoryMb: process_.memoryMb(),
};
fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 1));
console.log(JSON.stringify(summary));
