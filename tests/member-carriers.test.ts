import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';

/**
 * A member read through a chain: `$access->workspace->ownerId` in a file that never names `Workspace`.
 * The file reaches the target through a class that carries the relation (`Access::getWorkspace`), and
 * a scan limited to files that name the target misses it — measured on ALB as
 * `AccessController.php:276` (`$access->workspace->ownerId`) disappearing from the answer.
 */
let root: string;

const FILES: Record<string, string[]> = {
  'src/Workspace.php': ['<?php', 'namespace app;', '/**', ' * @property int $ownerId', ' */', 'class Workspace', '{', '}'],
  'src/Access.php': [
    '<?php',
    'namespace app;',
    'class Access',
    '{',
    '    public function getWorkspace(): Workspace',
    '    {',
    '        return $this->hasOne(Workspace::class, [\'id\' => \'workspaceId\']);',
    '    }',
    '}',
  ],
  // Names Access, never Workspace: only the carrier relation links it to the target.
  'src/AccessController.php': [
    '<?php',
    'namespace app;',
    'class AccessController',
    '{',
    '    public function check(Access $access)',
    '    {',
    '        return $access->workspace->ownerId;',
    '    }',
    '}',
  ],
  'src/Unrelated.php': ['<?php', 'namespace app;', 'class Unrelated', '{', '    public function touch($row) { return $row->ownerId; }', '}'],
};

beforeEach(() => {
  process.env.LSP_DISABLE = '1';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-carrier-'));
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
  add.run('ws', 'class', 'Workspace', 'app::Workspace', 'src/Workspace.php', 'php', 6, 8, '', 100, 0, null);
  add.run('access', 'class', 'Access', 'app::Access', 'src/Access.php', 'php', 3, 9, '', 100, 0, null);
  add.run('access_ws', 'method', 'getWorkspace', 'app::Access::getWorkspace', 'src/Access.php', 'php', 5, 8, '', 100, 4, 'public');
  add.run('ctrl', 'class', 'AccessController', 'app::AccessController', 'src/AccessController.php', 'php', 3, 9, '', 100, 0, null);
  add.run('ctrl_check', 'method', 'check', 'app::AccessController::check', 'src/AccessController.php', 'php', 5, 8, '', 100, 4, 'public');
  add.run('other', 'class', 'Unrelated', 'app::Unrelated', 'src/Unrelated.php', 'php', 3, 6, '', 100, 0, null);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('access', 'access_ws', 'contains');
  edge.run('ctrl', 'ctrl_check', 'contains');
  // The relation names the target — this is the carrier edge.
  edge.run('access_ws', 'ws', 'references');
  // The controller names Access only.
  edge.run('ctrl', 'access', 'imports');
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
});

afterAll(() => {
  delete process.env.LSP_DISABLE;
});

describe('member scan through a relation carrier', () => {
  it('finds the chain in a file that never names the target class', async () => {
    const index = new CodeIndex({ path: path.join(root, '.codegraph/codegraph.db'), lsp: false }, async () => undefined);
    await index.sync();
    const answer = await index.members('Workspace.ownerId', { limit: 100 });
    if ('ambiguous' in answer) throw new Error('ambiguous fixture');
    const files = answer.prod.files.map((group) => group.file);
    expect(files).toContain('src/AccessController.php');
    const hit = answer.prod.files.find((group) => group.file === 'src/AccessController.php')!.hits[0]!;
    expect(hit.confidence).toBe('typed');
    expect(hit.line).toBe(7);
  });

  it('does not spend the scan on files that cannot contain the member', async () => {
    const index = new CodeIndex({ path: path.join(root, '.codegraph/codegraph.db'), lsp: false }, async () => undefined);
    await index.sync();
    const answer = await index.members('Workspace.ownerId', { limit: 100 });
    if ('ambiguous' in answer) throw new Error('ambiguous fixture');
    expect(answer.prod.files.some((group) => group.file === 'src/Access.php')).toBe(false);
  });
});
