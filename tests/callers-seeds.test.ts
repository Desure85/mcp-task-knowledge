import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';

/**
 * Seeds of "who uses" are classes.
 *
 * The index carries constants, fields and properties too — that is what lets `code_search` find a
 * constant by name. Before this was separated, a constant matched by the query took one of the twenty
 * seed slots, contributed no calls (a constant has no callers of its own) and pushed a class out:
 * measured on ALB, "вебхуки" fell from 20 of 20 to 2-4 and "авторизация через oauth" from 13 to 4-9,
 * while `total` callers halved (62 → 31).
 */
let root: string;

const FILES: Record<string, string[]> = {
  'src/Webhook.php': [
    '<?php',
    'namespace app;',
    'class Webhook',
    '{',
    '    public const EVENT_URL = \'url\';',
    '    public const EVENT_RETRY = \'retry\';',
    '    public $endpoint;',
    '    public function deliver() { return true; }',
    '}',
  ],
  // Not named after the class: a controller whose name contains "Webhook" is itself a search hit for
  // the query, and then it is a seed rather than a user — which is a different assertion.
  'src/Sender.php': [
    '<?php',
    'namespace app;',
    'class Sender',
    '{',
    '    public function push(Webhook $hook)',
    '    {',
    '        return $hook->deliver();',
    '    }',
    '}',
  ],
};

beforeEach(() => {
  process.env.LSP_DISABLE = '1';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'callers-seeds-'));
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
  add.run('hook', 'class', 'Webhook', 'app::Webhook', 'src/Webhook.php', 'php', 3, 9, '', 100, 0, null);
  add.run('hook_deliver', 'method', 'deliver', 'app::Webhook::deliver', 'src/Webhook.php', 'php', 8, 8, '', 100, 4, 'public');
  // Constants and a field: in the pool for `code_search`, not seeds of "who uses".
  add.run('hook_event_url', 'constant', 'EVENT_URL', 'app::Webhook::EVENT_URL', 'src/Webhook.php', 'php', 5, 5, '', 100, 4, 'public');
  add.run('hook_retry', 'constant', 'EVENT_RETRY', 'app::Webhook::EVENT_RETRY', 'src/Webhook.php', 'php', 6, 6, '', 100, 4, 'public');
  add.run('hook_endpoint', 'field', 'endpoint', 'app::Webhook::endpoint', 'src/Webhook.php', 'php', 7, 7, '', 100, 4, 'public');
  add.run('sender', 'class', 'Sender', 'app::Sender', 'src/Sender.php', 'php', 3, 9, '', 100, 0, null);
  add.run('sender_push', 'method', 'push', 'app::Sender::push', 'src/Sender.php', 'php', 5, 8, '', 100, 4, 'public');
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('hook', 'hook_deliver', 'contains');
  edge.run('hook', 'hook_event_url', 'contains');
  edge.run('hook', 'hook_retry', 'contains');
  edge.run('hook', 'hook_endpoint', 'contains');
  edge.run('sender', 'sender_push', 'contains');
  edge.run('sender_push', 'hook_deliver', 'calls');
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
});

afterAll(() => {
  delete process.env.LSP_DISABLE;
});

describe('seeds of who-uses', () => {
  it('never returns a constant or a field as a seed, and keeps the class it belongs to', async () => {
    const index = new CodeIndex({ path: path.join(root, '.codegraph/codegraph.db'), lsp: false }, async () => undefined);
    await index.sync();
    const answer = await index.callers('Webhook EVENT_URL endpoint', 20);
    const seedIds = answer.seeds.map((seed) => seed.id);
    expect(seedIds).toContain('hook');
    expect(seedIds).not.toContain('hook_event_url');
    expect(seedIds).not.toContain('hook_endpoint');
    const kinds = new Set(answer.seeds.map((seed) => seed.kind));
    expect([...kinds].every((kind) => ['class', 'interface', 'trait', 'enum', 'struct'].includes(kind))).toBe(true);
  });

  it('still answers who uses the class', async () => {
    const index = new CodeIndex({ path: path.join(root, '.codegraph/codegraph.db'), lsp: false }, async () => undefined);
    await index.sync();
    const answer = await index.callers('Webhook', 20);
    expect(answer.callers.map((hit) => hit.qualifiedName)).toContain('app::Sender');
  });
});
