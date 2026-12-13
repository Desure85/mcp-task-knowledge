/**
 * C and p.14.2 — `code_usages "Workspace.ownerId"` against grep, line by line.
 *
 * grep knows every `->ownerId` in the tree; the tool knows only the ones it can attribute. The gap is
 * the point, so every grep line is classified, not just the misses:
 *
 *   - `usages-typed` / `usages-name-only` — the tool returned this place;
 *   - `grep-only` — it did not. Each of those is then attributed to the receiver's declared type:
 *     `other-model` (another class that also has `ownerId` — correctly absent),
 *     `type-lost` (the receiver IS the target class, its type just was not inferred — a real loss),
 *     `unknown` (no type in the neighbourhood; honest, not a loss claim).
 *
 *   node scripts/bench/usages-vs-grep.mjs --target Workspace.ownerId --repo /home/dm/work/ALB \
 *        --codegraph /home/dm/work/ALB/.codegraph/codegraph.db [--json out.json] [--samples 5]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { BenchClient } from './lib/mcp-client.mjs';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const target = arg('target', 'Workspace.ownerId');
const repo = arg('repo', '/home/dm/work/ALB');
const codegraphPath = arg('codegraph', path.join(repo, '.codegraph/codegraph.db'));
const project = arg('project', 'alb');
const samples = Number(arg('samples', '5'));
const member = target.split('.').pop();
const className = target.split(/[.\\]/).pop().replace(/::.*$/, '');

const db = new Database(codegraphPath, { readonly: true, fileMustExist: true });
const classes = new Map();
for (const row of db.prepare(`SELECT id, qualified_name, file_path, start_line, end_line FROM nodes WHERE kind IN ('class','interface','trait')`).iterate()) {
  classes.set(row.qualified_name, row);
}
const shortToFull = new Map();
for (const [fqn] of classes) {
  const short = fqn.split('\\').pop().split('::').pop().toLowerCase();
  if (!shortToFull.has(short)) shortToFull.set(short, fqn);
}

/** Every `->member` in the tree, minus vendor/tests/runtime — what grep would call "the truth". */
function grepSites() {
  const out = [];
  // `--` ends the flags: a pattern starting with `-` would otherwise be read as one.
  const files = execFileSync('rg', ['-l', '--glob', '*.php', '--', `->\\s*${member}\\b`, repo], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\n')
    .filter(Boolean)
    .filter((file) => !/(^|\/)(vendor|tests?|runtime)\//.test(file) && !/backend\/web\/phpma/.test(file));
  const hits = execFileSync('rg', ['-n', '--glob', '*.php', '--', `->\\s*${member}\\b`, ...files], { encoding: 'utf8', maxBuffer: 64 << 20 });
  for (const line of hits.split('\n')) {
    if (!line) continue;
    const at = line.indexOf(':');
    const second = line.indexOf(':', at + 1);
    if (at < 0 || second < 0) continue;
    out.push({ file: path.relative(repo, line.slice(0, at)), line: Number(line.slice(at + 1, second)), text: line.slice(second + 1) });
  }
  return out;
}

/**
 * Declared type of the receiver, looked up in the enclosing function — not the whole file: the same
 * variable name in another method would otherwise attribute the site to the wrong class.
 */
function enclosingFunction(lines, line) {
  for (let index = line - 1; index >= 0; index--) {
    if (/function\s+\w+\s*\(/.test(lines[index] ?? '')) return index;
    if (/^\s*(public|private|protected)?\s*(static\s+)?(function|class)\b/.test(lines[index] ?? '') && /class\b/.test(lines[index] ?? '')) return index;
  }
  return Math.max(0, line - 40);
}

function enclosingClass(lines, line) {
  for (let index = line - 1; index >= 0; index--) {
    const match = /^\s*(?:final\s+|abstract\s+)?class\s+([A-Za-z_]\w*)/.exec(lines[index] ?? '');
    if (match) return match[1];
  }
  return undefined;
}

function receiverType(file, line, receiver) {
  const lines = fs.readFileSync(path.join(repo, file), 'utf8').split('\n');
  const start = enclosingFunction(lines, line - 1);
  const window = lines.slice(start, line).join('\n');
  if (receiver === '$this') {
    const cls = enclosingClass(lines, line - 1);
    return cls ? shortToFull.get(cls.toLowerCase()) : undefined;
  }
  const name = receiver.replace(/^\$/, '');
  const patterns = [
    // `function x(Type $var)` — the parameter list of the enclosing (or a nested) closure.
    new RegExp(`function\\s+\\w+\\s*\\([^)]*?(?:\\\\?([A-Z][A-Za-z0-9_\\\\]*))\\s+\\$${name}\\b`, 's'),
    new RegExp(`@var\\s+(?:\\\\?([A-Z][A-Za-z0-9_\\\\]*))\\s+\\$${name}\\b`),
    new RegExp(`\\$${name}\\s*=\\s*new\\s+(\\\\?[A-Z][A-Za-z0-9_\\\\]*)`),
    // `$var = Model::find()` / `Model::findOne()` — a query result is that model.
    new RegExp(`\\$${name}\\s*=\\s*(?:\\\\?([A-Z][A-Za-z0-9_\\\\]*))::(?:find|findOne|findAll)`),
  ];
  for (const pattern of patterns) {
    const found = pattern.exec(window);
    if (!found?.[1]) continue;
    const fqn = shortToFull.get(found[1].split('\\').pop().toLowerCase());
    if (fqn) return fqn;
  }
  return undefined;
}

/** Type a relation returns: `@property Type $x` or `getX(): Type` on the class. */
function propertyReturnType(fqn, property) {
  const row = classes.get(fqn);
  if (!row) return undefined;
  const text = fs.readFileSync(path.join(repo, row.file_path), 'utf8');
  const cap = property.charAt(0).toUpperCase() + property.slice(1);
  const magic = new RegExp(`@property(?:-read|-write)?\\s+([A-Z][A-Za-z0-9_\\\\]*)\\s+\\$${property}\\b`).exec(text);
  const getter = new RegExp(`function\\s+get${cap}\\s*\\([^)]*\\)\\s*:\\s*\\??([A-Z][A-Za-z0-9_\\\\]*)`).exec(text);
  const named = magic?.[1] ?? getter?.[1];
  return named ? shortToFull.get(named.split('\\').pop().toLowerCase()) : undefined;
}

/** Does a class or any ancestor declare the member? That is what makes a site "another model". */
function declaresMember(fqn) {
  const seen = new Set();
  const queue = [fqn];
  while (queue.length) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const row = classes.get(current);
    if (!row) continue;
    const text = fs.readFileSync(path.join(repo, row.file_path), 'utf8');
    if (new RegExp(`@property(?:-read|-write)?\\s+[\\w\\\\|]+\\s+\\$${member}\\b`).test(text)) return true;
    if (new RegExp(`function\\s+get${member.charAt(0).toUpperCase()}${member.slice(1)}\\s*\\(`).test(text)) return true;
    if (new RegExp(`\\$${member}\\s*[;=]`).test(text)) return true;
    for (const parent of db.prepare(`SELECT n.qualified_name q FROM edges e JOIN nodes n ON n.id = e.target WHERE e.source = ? AND e.kind IN ('extends','implements')`).all(row.id)) {
      queue.push(parent.q);
    }
  }
  return false;
}

const client = await new BenchClient().open();
const started = performance.now();
const answer = await client.call('code_usages', { project, query: target, limit: 500 });
const tookMs = Math.round(performance.now() - started);
if (answer.data.mode !== 'members') {
  console.error(`unexpected mode ${answer.data.mode}: ${answer.data.unavailable ?? ''}`);
  process.exit(2);
}
const toolHits = new Map();
for (const group of [...(answer.data.prod?.files ?? []), ...(answer.data.tests?.files ?? [])]) {
  for (const hit of group.hits) toolHits.set(`${group.file}:${hit.line}`, hit.confidence);
}

const sites = grepSites();
const rows = [];
for (const site of sites) {
  const confidence = toolHits.get(`${site.file}:${site.line}`);
  let bucket = confidence === 'typed' ? 'usages-typed' : confidence === 'name-only' ? 'usages-name-only' : 'grep-only';
  let attribution;
  if (bucket === 'grep-only') {
    const chain = /(\$[A-Za-z_]\w*(?:->\s*[A-Za-z_]\w*)*)\s*->\s*\w+/.exec(site.text)?.[1];
    const receiver = chain?.split('->')[0]?.trim() ?? '';
    const memberChain = chain?.split('->').slice(1).map((part) => part.trim()).filter(Boolean) ?? [];
    const type = receiver ? receiverType(site.file, site.line, receiver) : undefined;
    // `$this->workspace->ownerId` — the receiver of `ownerId` is the relation, whose type is what the
    // declaring class says it returns; one hop is enough for the common Yii2 chain.
    const relationType = type && memberChain.length === 1 ? propertyReturnType(type, memberChain[0]) : type;
    const resolved = relationType ?? type;
    if (!resolved) attribution = 'unknown';
    else if (/\bWorkspace$/.test(resolved)) attribution = 'type-lost';
    else if (declaresMember(resolved)) attribution = 'other-model';
    else attribution = 'other-class-without-member';
    bucket = `grep-only:${attribution}`;
  }
  rows.push({ file: site.file, line: site.line, bucket, snippet: site.text.trim().slice(0, 160) });
}

const counts = {};
for (const row of rows) counts[row.bucket] = (counts[row.bucket] ?? 0) + 1;
const summary = {
  target,
  grepSites: rows.length,
  toolSites: toolHits.size,
  toolProd: answer.data.prod?.total ?? 0,
  toolTests: answer.data.tests?.total ?? 0,
  truncated: Boolean(answer.data.truncated),
  scanned: answer.data.scanned,
  aliases: answer.data.aliases,
  mode: answer.data.mode,
  ms: tookMs,
  counts,
  typedShareAmongTool: (() => {
    const typed = [...toolHits.values()].filter((value) => value === 'typed').length;
    return toolHits.size ? Number((typed / toolHits.size).toFixed(3)) : 0;
  })(),
  lsp: answer.data.lsp,
};
const losses = rows.filter((row) => row.bucket === 'grep-only:type-lost');
const others = rows.filter((row) => row.bucket === 'grep-only:other-model');
console.log(JSON.stringify(summary, null, 1));
console.log(`\nlosses (real Workspace, type not inferred): ${losses.length}`);
for (const row of losses.slice(0, samples)) console.log(`  ${row.file}:${row.line}  ${row.snippet}`);
console.log(`other models with the same member: ${others.length}`);
for (const row of others.slice(0, samples)) console.log(`  ${row.file}:${row.line}  ${row.snippet}`);
const out = arg('json');
if (out) fs.writeFileSync(out, JSON.stringify({ summary, rows }, null, 2));
