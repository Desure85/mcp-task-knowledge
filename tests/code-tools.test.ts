import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';
import { demoteUnreached, runHierarchy, runSearch, runUsages } from '../src/code/tool-actions.js';

let root: string;
let dbPath: string;

const FILES: Record<string, string[]> = {
  'src/Workspace.php': [
    '<?php',
    'namespace app;',
    '/**',
    ' * @property int $ownerId',
    ' */',
    'class Workspace',
    '{',
    '    public function getOwner()',
    '    {',
    '        return $this->hasOne(User::class, [\'id\' => \'ownerId\']);',
    '    }',
    '}',
  ],
  'src/Fixed.php': ['<?php', 'namespace app;', 'class Fixed extends Workspace', '{', '}'],
  'src/IRange.php': ['<?php', 'namespace app;', 'interface IRange', '{', '}'],
  'src/Ranged.php': ['<?php', 'namespace app;', 'class Ranged implements IRange', '{', '}'],
  'src/Consumer.php': [
    '<?php',
    'namespace app;',
    'class Consumer',
    '{',
    '    public function run(Workspace $workspace)',
    '    {',
    '        return $workspace->ownerId;',
    '    }',
    '    public function loose($anything)',
    '    {',
    '        return $anything->ownerId;',
    '    }',
    '}',
  ],
  'tests/WorkspaceCest.php': [
    '<?php',
    'namespace tests;',
    'class WorkspaceCest',
    '{',
    '    public function check(\\app\\Workspace $workspace)',
    '    {',
    '        return $workspace->ownerId;',
    '    }',
    '}',
  ],
};

interface N { id: string; kind: string; name: string; qn: string; file: string; from: number; to: number; isStatic?: boolean }

const NODES: N[] = [
  { id: 'ws', kind: 'class', name: 'Workspace', qn: 'app::Workspace', file: 'src/Workspace.php', from: 6, to: 12 },
  { id: 'ws_owner', kind: 'method', name: 'getOwner', qn: 'app::Workspace::getOwner', file: 'src/Workspace.php', from: 8, to: 11 },
  { id: 'fixed', kind: 'class', name: 'Fixed', qn: 'app::Fixed', file: 'src/Fixed.php', from: 3, to: 5 },
  { id: 'iface', kind: 'interface', name: 'IRange', qn: 'app::IRange', file: 'src/IRange.php', from: 3, to: 5 },
  { id: 'ranged', kind: 'class', name: 'Ranged', qn: 'app::Ranged', file: 'src/Ranged.php', from: 3, to: 5 },
  { id: 'consumer', kind: 'class', name: 'Consumer', qn: 'app::Consumer', file: 'src/Consumer.php', from: 3, to: 13 },
  { id: 'consumer_run', kind: 'method', name: 'run', qn: 'app::Consumer::run', file: 'src/Consumer.php', from: 5, to: 8 },
  { id: 'consumer_loose', kind: 'method', name: 'loose', qn: 'app::Consumer::loose', file: 'src/Consumer.php', from: 9, to: 12 },
  { id: 'cest', kind: 'class', name: 'WorkspaceCest', qn: 'tests::WorkspaceCest', file: 'tests/WorkspaceCest.php', from: 3, to: 9 },
  { id: 'cest_check', kind: 'method', name: 'check', qn: 'tests::WorkspaceCest::check', file: 'tests/WorkspaceCest.php', from: 5, to: 8 },
];

function makeRepo(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgtools-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  for (const [rel, lines] of Object.entries(FILES)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
  }
  dbPath = path.join(root, '.codegraph/codegraph.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT, is_static INT DEFAULT 0);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
           CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);
           CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT, modified_at INT);`);
  const add = db.prepare(
    'INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, docstring, signature, updated_at, is_static) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const n of NODES) add.run(n.id, n.kind, n.name, n.qn, n.file, 'php', n.from, n.to, null, '', 100, n.isStatic ? 1 : 0);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('ws', 'ws_owner', 'contains');
  edge.run('consumer', 'consumer_run', 'contains');
  edge.run('consumer', 'consumer_loose', 'contains');
  edge.run('fixed', 'ws', 'extends');
  edge.run('ranged', 'iface', 'implements');
  edge.run('consumer_run', 'ws', 'imports');
  edge.run('consumer_run', 'ws_owner', 'calls');
  edge.run('consumer_loose', 'ws', 'imports');
  edge.run('cest_check', 'ws', 'imports');
  const file = db.prepare('INSERT INTO files (path, language, modified_at) VALUES (?,?,?)');
  for (const rel of Object.keys(FILES)) file.run(rel, 'php', 1);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
}

async function ready(): Promise<CodeIndex> {
  const index = new CodeIndex({ path: dbPath }, async () => undefined);
  await index.sync();
  return index;
}

beforeEach(makeRepo);
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('runSearch', () => {
  it('keeps the places working code reaches above the ones nothing calls', () => {
    const hits: Array<{ name: string; usage?: { noProdUsage?: boolean } }> = [
      { name: 'dead', usage: { noProdUsage: true } },
      { name: 'live', usage: {} },
      { name: 'unknown' },
    ];
    expect(demoteUnreached(hits).map((hit) => hit.name)).toEqual(['live', 'unknown', 'dead']);
  });

  it('says which line made a hit match', async () => {
    const index = await ready();
    const result = await runSearch(index, { query: 'owner', limit: 5, usage: false });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.some((hit) => hit.snippet?.toLowerCase().includes('owner'))).toBe(true);
  });

  it('answers with hits, the body mode and usage', async () => {
    const index = await ready();
    const result = await runSearch(index, { query: 'Workspace', includeBody: 'full' });
    expect(result.bodyMode).toBe('full');
    const hit = result.hits.find((h) => h.qualifiedName === 'app::Workspace')!;
    expect(hit.body?.text).toContain('class Workspace');
    expect(hit.usage).toBeDefined();
  });
});

describe('runUsages', () => {
  it('a class target answers with its callers', async () => {
    const index = await ready();
    // seeds:1 keeps the core to the named class — a default core also pulls in its own users.
    const result = await runUsages(index, { query: 'app\\Workspace', seeds: 1 });
    expect(result.mode).toBe('callers');
    if (result.mode !== 'callers') return;
    expect(result.callers.map((c) => c.qualifiedName)).toContain('app::Consumer');
  });

  it('a member target answers with every place that touches it, prod and tests apart', async () => {
    const index = await ready();
    const result = await runUsages(index, { query: 'app\\Workspace.ownerId' });
    expect(result.mode).toBe('members');
    // `members` covers the map, the group slice and the row list; this call asked for the rows.
    if (!('prod' in result)) throw new Error('row list expected');
    const prod = result.prod.files.flatMap((g) => g.hits);
    expect(prod.map((h) => `${h.file}:${h.line}:${h.confidence}`).sort()).toEqual([
      'src/Consumer.php:11:name-only',
      'src/Consumer.php:7:typed',
      'src/Workspace.php:10:typed',
    ]);
    expect(result.tests.total).toBe(1);
    expect(result.testsIncluded).toBe(true);
  });

  it('tests: false keeps the count and drops the list', async () => {
    const index = await ready();
    const result = await runUsages(index, { query: 'app\\Workspace.ownerId', tests: false });
    if (!('prod' in result)) throw new Error('row list expected');
    expect(result.tests.files).toEqual([]);
    expect(result.tests.total).toBe(1);
    expect(result.testsIncluded).toBe(false);
  });

  it('an unknown target says so instead of guessing', async () => {
    const index = await ready();
    const result = await runUsages(index, { query: 'Nothing.here' });
    expect(result.mode).toBe('none');
  });
});

describe('runHierarchy', () => {
  it('walks extends and implements with depth', async () => {
    const index = await ready();
    const result = await runHierarchy(index, { query: 'app\\Workspace' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.descendants.map((d) => `${d.qualifiedName}@${d.depth}`)).toEqual(['app::Fixed@1']);
    const iface = await runHierarchy(index, { query: 'app\\IRange' });
    if ('ambiguous' in iface) throw new Error('unexpected ambiguity');
    expect(iface.descendants).toEqual([expect.objectContaining({ qualifiedName: 'app::Ranged', relation: 'implements' })]);
  });
});

describe('tool registration', () => {
  it('exposes one tool per question and keeps search_code working with old parameters', async () => {
    const fsPromises = fs.promises;
    const project = 'cgtest';
    const metaDir = path.join((await import('../src/config.js')).DATA_DIR, 'projects');
    await fsPromises.mkdir(metaDir, { recursive: true });
    await fsPromises.writeFile(
      path.join(metaDir, `${project}.json`),
      JSON.stringify({ createdAt: 'x', updatedAt: 'x', codegraph: { path: dbPath } }),
    );
    const { createServerContext } = await import('../src/register/setup.js');
    const { defaultRegistration } = await import('../src/core/app-container.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const ctx = await createServerContext();
    await defaultRegistration(ctx);
    const names = ctx.toolRegistry.list({ limit: 300 }).data.map((tool) => tool.name);
    for (const name of ['code_search', 'code_usages', 'code_hierarchy', 'search_code', 'code_status']) {
      expect(names).toContain(name);
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'code-tools', version: '0.0.1' });
    try {
      await ctx.server.connect(serverTransport);
      await client.connect(clientTransport);
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = (await client.callTool({ name, arguments: args })) as {
          content: Array<{ text: string }>;
          structuredContent?: { ok: boolean; data?: Record<string, unknown> };
          isError?: boolean;
        };
        // Both faces carry the same answer: the model reads `content`, a client parses the object.
        const envelope = response.structuredContent ?? (JSON.parse(response.content[0]!.text) as { ok: boolean; data?: Record<string, unknown> });
        return { ...envelope, text: response.content[0]!.text };
      };
      const search = await call('code_search', { project, query: 'Workspace' });
      expect(search.ok).toBe(true);
      expect(Array.isArray(search.data?.hits)).toBe(true);
      // The default face is text: line-oriented, not an envelope, and not JSON.
      expect(() => JSON.parse(search.text)).toThrow();
      expect(search.text).toContain('Workspace');

      // The status block is one line by default and the cabinet only when asked.
      const brief = search.data?.status as Record<string, unknown>;
      expect(Object.keys(brief)).not.toContain('rules');
      expect(Object.keys(brief)).not.toContain('typed');
      expect(JSON.stringify(brief).length).toBeLessThan(200);
      const verbose = await call('code_usages', { project, query: 'app\\Workspace.ownerId', verbose: true });
      // The cabinet keeps the fields the one-line summary drops.
      expect(verbose.data?.status).toHaveProperty('encoded');
      expect(JSON.stringify(verbose.data?.status).length).toBeGreaterThan(JSON.stringify(brief).length);

      // `json` is the same answer as an object: same groups, same roles, parseable content.
      const asJson = await call('code_usages', { project, query: 'app\\Workspace.ownerId', format: 'json' });
      const parsed = JSON.parse(asJson.text) as { ok: boolean; data: Record<string, unknown> };
      expect(parsed.ok).toBe(true);
      expect((parsed.data.groups as unknown[]).length).toBe((asJson.data?.groups as unknown[]).length);

      const usages = await call('code_usages', { project, query: 'app\\Workspace.ownerId' });
      expect(usages.ok).toBe(true);
      expect(usages.data?.mode).toBe('members');
      // The default answer is the map: a contract, groups with counts, and no file:line rows.
      expect(String(usages.data?.contract)).toMatch(/Полная карта: \d+ групп, \d+ мест/);
      expect(Array.isArray(usages.data?.groups)).toBe(true);
      expect(usages.data?.prod).toBeUndefined();

      const full = await call('code_usages', { project, query: 'app\\Workspace.ownerId', view: 'full' });
      expect(full.ok).toBe(true);
      const rows = (full.data?.prod as { files: Array<{ hits: unknown[] }> }).files.flatMap((file) => file.hits);
      expect(rows.length).toBeGreaterThan(0);

      const group = await call('code_usages', { project, query: 'app\\Workspace.ownerId', group: 'read' });
      expect(group.ok).toBe(true);
      expect((group.data?.group as { lines: string[] }).lines.length).toBeGreaterThan(0);

      const hierarchy = await call('code_hierarchy', { project, query: 'app\\IRange' });
      expect(hierarchy.ok).toBe(true);
      expect(hierarchy.data?.total).toBe(1);

      for (const relation of ['members', 'descendants', 'callers'] as const) {
        const legacy = await call('search_code', { project, query: relation === 'descendants' ? 'app\\IRange' : 'app\\Workspace.ownerId', relation });
        expect(legacy.ok).toBe(true);
        expect(legacy.data?.relation).toBe(relation);
      }
      // The environment picks the default face; the call's own `format` still wins.
      process.env.CODE_FORMAT_DEFAULT = 'json';
      const machine = await call('code_usages', { project, query: 'app\\Workspace.ownerId' });
      expect(() => JSON.parse(machine.text)).not.toThrow();
      expect(machine.data?.groups).toBeDefined();
      const overridden = await call('code_usages', { project, query: 'app\\Workspace.ownerId', format: 'text' });
      expect(() => JSON.parse(overridden.text)).toThrow();
      process.env.CODE_FORMAT_DEFAULT = 'nonsense';
      const fallback = await call('code_usages', { project, query: 'app\\Workspace.ownerId' });
      expect(() => JSON.parse(fallback.text)).toThrow();
      delete process.env.CODE_FORMAT_DEFAULT;

      const status = await call('code_status', { project });
      expect(status.ok).toBe(true);
      expect(status.text).toContain('symbols');
      expect(status.data).toHaveProperty('encoded');

      const plain = await call('search_code', { project, query: 'Workspace', include_body: 'head' });
      expect(plain.ok).toBe(true);
      expect(plain.data?.bodyMode).toBe('head');
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
    }
  });
});
