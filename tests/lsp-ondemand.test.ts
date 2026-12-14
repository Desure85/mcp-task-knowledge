import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';

/**
 * On-the-fly LSP: a query asks the server itself when the declaration has no stored answer, and what
 * it learns is written back — the second question about the same declaration is a store read.
 *
 * The fake server logs every `textDocument/references` it receives, which is how "the second call
 * asked nothing" becomes an assertion instead of a claim.
 */
const FAKE = `
const fs = require('node:fs');
let buffer = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const head = buffer.indexOf('\\r\\n\\r\\n');
    if (head < 0) return;
    const length = Number(/content-length:\\s*(\\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
    if (buffer.length < head + 4 + length) return;
    const msg = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
    buffer = buffer.subarray(head + 4 + length);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { referencesProvider: true }, serverInfo: { name: 'fake' } } });
    } else if (msg.method === 'initialized') {
      // A server that has nothing to index says so at once; without it the driver would wait for a
      // notification that never comes.
      send({ jsonrpc: '2.0', method: 'indexingEnded', params: {} });
    } else if (msg.method === 'textDocument/didOpen') {
      /* the driver opens before asking; nothing to record */
    } else if (msg.method === 'textDocument/references') {
      fs.appendFileSync(process.env.FAKE_LOG, 'ask\\n');
      send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: 'file://' + process.env.FAKE_ROOT + '/src/Sender.php', range: { start: { line: 5, character: 10 } } }] });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    }
  }
});
`;

let root: string;
let log: string;

const FILES: Record<string, string[]> = {
  'src/Webhook.php': ['<?php', 'namespace app;', 'class Webhook', '{', '    public function deliver() { return true; }', '}'],
  'src/Sender.php': ['<?php', 'namespace app;', 'class Sender', '{', '    public function push(Webhook $hook)', '    {', '        return $hook->deliver();', '    }', '}'],
};

beforeEach(() => {
  process.env.LSP_DISABLE = '';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-fly-'));
  log = path.join(root, 'asks.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(root, 'fake.cjs'), FAKE);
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
  add.run('hook', 'class', 'Webhook', 'app::Webhook', 'src/Webhook.php', 'php', 3, 6, '', 100, 0, null);
  add.run('hook_deliver', 'method', 'deliver', 'app::Webhook::deliver', 'src/Webhook.php', 'php', 5, 5, '', 100, 4, 'public');
  add.run('sender', 'class', 'Sender', 'app::Sender', 'src/Sender.php', 'php', 3, 9, '', 100, 0, null);
  add.run('sender_push', 'method', 'push', 'app::Sender::push', 'src/Sender.php', 'php', 5, 8, '', 100, 4, 'public');
  // A project bigger than one query: 60 declarations nobody asked about, so the union of owners the
  // LSP knows is visibly partial and must not drive rarity.
  for (let i = 0; i < 60; i++) {
    add.run(`filler${i}`, 'class', `Filler${i}`, `app::Filler${i}`, `src/Filler${i}.php`, 'php', 1, 2, '', 100, 0, null);
  }
  // No calls edge into Webhook at all: only the language server can name Sender as a user.
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('hook', 'hook_deliver', 'contains');
  edge.run('sender', 'sender_push', 'contains');
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
  process.env.FAKE_LOG = log;
  process.env.FAKE_ROOT = root;
});

afterAll(() => {
  delete process.env.FAKE_LOG;
  delete process.env.FAKE_ROOT;
});

function index(): CodeIndex {
  return new CodeIndex(
    {
      path: path.join(root, '.codegraph/codegraph.db'),
      lsp: { command: [process.execPath, path.join(root, 'fake.cjs')], onDemand: true, budgetMs: 2000, parallel: 1 },
    },
    async () => undefined,
    path.join(root, 'store.sqlite'),
    path.join(root, 'store.edges.sqlite'),
  );
}

describe('LSP on the fly', () => {
  it('asks the server inside the query and reports the user it found', async () => {
    const code = index();
    await code.sync();
    // The first query starts the server in the background and answers without it; the next one, once
    // it is up, gets the live answer. That is the contract, so the test waits for it instead of
    // pretending the server was already there.
    let answer = await code.callers('Webhook', 10);
    for (let attempt = 0; attempt < 20 && !answer.callers.some((hit) => (hit.sources ?? []).includes('lsp')); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      answer = await code.callers('Webhook', 10);
    }
    expect(answer.callers.map((hit) => hit.qualifiedName)).toContain('app::Sender');
    expect(answer.live?.asked ?? 0).toBeGreaterThan(0);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n').length).toBeGreaterThan(0);
    await (code as unknown as { lsp?: { stop(): Promise<void> } })['lsp']?.stop();
  });

  it('caches the answer: the second question asks the server nothing', async () => {
    const code = index();
    await code.sync();
    await code.callers('Webhook', 10);
    const asks = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length;
    await code.callers('Webhook', 10);
    const after = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(after).toBe(asks);
    await (code as unknown as { lsp?: { stop(): Promise<void> } })['lsp']?.stop();
  });

  it('does not touch rarity until the union is complete enough', async () => {
    const code = index();
    await code.sync();
    await code.callers('Webhook', 10);
    const status = code.status().lsp!;
    expect(status.rarityFromLsp).toBe(false);
    await (code as unknown as { lsp?: { stop(): Promise<void> } })['lsp']?.stop();
  });
});
