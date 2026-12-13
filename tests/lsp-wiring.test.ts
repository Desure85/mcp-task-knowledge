import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';
import { LspEdgeStore } from '../src/code/lsp/edge-store.js';
import { runUsages } from '../src/code/tool-actions.js';

/**
 * The wiring, not the driver: edges from OUR store must reach "who uses" next to codegraph's own, and
 * a use only the language server saw must be reported as such. `LSP_DISABLE=1` keeps the pass out of
 * the test — the answer reads what the store already holds, which is also what a restart does.
 */
let root: string;

const FILES: Record<string, string[]> = {
  'src/Timer.php': ['<?php', 'namespace app;', 'class Timer', '{', '}'],
  'src/Scheduler.php': [
    '<?php',
    'namespace app;',
    'class Scheduler',
    '{',
    '    public function run(Timer $timer)',
    '    {',
    '        $timer->start();',
    '    }',
    '}',
  ],
  // No `implements`/`calls` edge into Timer for this one: only the language server sees the use.
  'src/Cron.php': ['<?php', 'namespace app;', 'class Cron', '{', '    public function tick($timer) { $timer->start(); }', '}'],
};

beforeEach(() => {
  process.env.LSP_DISABLE = '1';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-wiring-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  for (const [rel, lines] of Object.entries(FILES)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
  }
  const db = new Database(path.join(root, '.codegraph/codegraph.db'));
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT, is_static INT DEFAULT 0,
             start_column INT, visibility TEXT);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
           CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);
           CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT, modified_at INT);`);
  const add = db.prepare(
    `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, updated_at, start_column, visibility)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  add.run('timer', 'class', 'Timer', 'app::Timer', 'src/Timer.php', 'php', 3, 5, '', 100, 0, null);
  add.run('scheduler', 'class', 'Scheduler', 'app::Scheduler', 'src/Scheduler.php', 'php', 3, 9, '', 100, 0, null);
  add.run('cron', 'class', 'Cron', 'app::Cron', 'src/Cron.php', 'php', 3, 7, '', 100, 0, null);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('scheduler', 'timer', 'imports');
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
});

afterAll(() => {
  delete process.env.LSP_DISABLE;
});

function index(withLsp = true): CodeIndex {
  const store = path.join(root, 'store.sqlite');
  return new CodeIndex(
    { path: path.join(root, '.codegraph/codegraph.db'), ...(withLsp ? { lsp: { command: ['/bin/true'], onDemand: false } } : { lsp: false }) },
    async () => undefined,
    store,
    path.join(root, 'store.edges.sqlite'),
  );
}

describe('lsp source in "who uses"', () => {
  it('reports a use only the language server saw, and names the source', async () => {
    const edges = new LspEdgeStore(path.join(root, 'store.lsp.sqlite'));
    edges.identify('fake@root');
    edges.putOwnedSites('timer', [{ file: 'src/Cron.php', line: 4, owner: 'cron' }], 'php');
    edges.close();

    const code = index();
    await code.sync();
    expect(code.status().lsp?.state).toBe('off');
    const answer = await code.callers('Timer', 10);
    const byName = new Map(answer.callers.map((hit) => [hit.qualifiedName, hit]));
    expect(byName.has('app::Cron')).toBe(true);
    expect(byName.get('app::Cron')!.sources).toEqual(['lsp']);
    expect(byName.get('app::Cron')!.links).toBe(1);
  });

  it('has no lsp source when the project does not configure one', async () => {
    const edges = new LspEdgeStore(path.join(root, 'store.lsp.sqlite'));
    edges.identify('fake@root');
    edges.putOwnedSites('timer', [{ file: 'src/Cron.php', line: 4, owner: 'cron' }], 'php');
    edges.close();

    const code = index(false);
    await code.sync();
    expect(code.status().lsp).toBeUndefined();
    const answer = await code.callers('Timer', 10);
    expect(answer.callers.map((hit) => hit.qualifiedName)).not.toContain('app::Cron');
  });

  it('counts a member question with the language server as working code', async () => {
    const code = index();
    await code.sync();
    const answer = await runUsages(code, { query: 'Timer', limit: 10 });
    expect(answer.mode).toBe('callers');
  });
});
