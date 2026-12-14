import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';
import { aliasFamily, canonicalName, fileFacts, receiverType, scanMembers, shortClassName } from '../src/code/code-members.js';

let root: string;
let dbPath: string;

const FILES: Record<string, string[]> = {
  'common/models/Workspace.php': [
    '<?php',
    '',
    'namespace common\\models;',
    '',
    '/**',
    ' * @property int $ownerId',
    ' */',
    'class Workspace',
    '{',
    '    public function getOwner()',
    '    {',
    '        return $this->hasOne(User::class, [\'id\' => \'ownerId\']);',
    '    }',
    '',
    '    public function touch()',
    '    {',
    '        return $this->ownerId;',
    '    }',
    '}',
  ],
  'common/models/Other/Workspace.php': [
    '<?php',
    '',
    'namespace common\\models\\Other;',
    '',
    'class Workspace',
    '{',
    '    public function touch()',
    '    {',
    '        return $this->ownerId;',
    '    }',
    '}',
  ],
  'common/services/Typed.php': [
    '<?php',
    '',
    'namespace common\\services;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class Typed',
    '{',
    '    public function run(Workspace $workspace)',
    '    {',
    '        $id = $workspace->ownerId;',
    '        $owner = $workspace->owner;',
    '        $call = $workspace->getOwner();',
    '        $rows = Workspace::find()->where([\'ownerId\' => 1])->andWhere([\'w.ownerId\' => 2]);',
    '        $with = Workspace::find()->with(\'owner\')->all();',
    '        return [$id, $owner, $call, $rows, $with];',
    '    }',
    '}',
  ],
  'common/services/Annotated.php': [
    '<?php',
    '',
    'namespace common\\services;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class Annotated',
    '{',
    '    /** @var Workspace */',
    '    public $workspace;',
    '',
    '    public function run()',
    '    {',
    '        return $this->workspace->ownerId;',
    '    }',
    '}',
  ],
  'common/services/Untyped.php': [
    '<?php',
    '',
    'namespace common\\services;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class Untyped',
    '{',
    '    public function run($anything)',
    '    {',
    '        return $anything->ownerId;',
    '    }',
    '}',
  ],
  'common/services/Queries.php': [
    '<?php',
    '',
    'namespace common\\services;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class Queries',
    '{',
    '    public function run()',
    '    {',
    '        return Workspace::find()->joinWith(\'owner\')->orderBy([\'ownerId\' => SORT_ASC])->all();',
    '    }',
    '}',
  ],
  'tests/unit/WorkspaceCest.php': [
    '<?php',
    '',
    'namespace tests\\unit;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class WorkspaceCest',
    '{',
    '    public function check(Workspace $workspace)',
    '    {',
    '        return $workspace->ownerId;',
    '    }',
    '}',
  ],
};

function write(rel: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, FILES[rel]!.join('\n'));
}

interface NodeSpec {
  id: string;
  kind: string;
  name: string;
  qualified: string;
  file: string;
  from: number;
  to: number;
  isStatic?: boolean;
}

const NODES: NodeSpec[] = [
  { id: 'ws', kind: 'class', name: 'Workspace', qualified: 'common\\models::Workspace', file: 'common/models/Workspace.php', from: 8, to: 19 },
  { id: 'ws_owner', kind: 'method', name: 'getOwner', qualified: 'common\\models::Workspace::getOwner', file: 'common/models/Workspace.php', from: 10, to: 13 },
  { id: 'ws_touch', kind: 'method', name: 'touch', qualified: 'common\\models::Workspace::touch', file: 'common/models/Workspace.php', from: 15, to: 18 },
  { id: 'ws_other', kind: 'class', name: 'Workspace', qualified: 'common\\models\\Other::Workspace', file: 'common/models/Other/Workspace.php', from: 5, to: 11 },
  { id: 'typed', kind: 'class', name: 'Typed', qualified: 'common\\services::Typed', file: 'common/services/Typed.php', from: 7, to: 16 },
  { id: 'typed_run', kind: 'method', name: 'run', qualified: 'common\\services::Typed::run', file: 'common/services/Typed.php', from: 9, to: 15 },
  { id: 'annotated', kind: 'class', name: 'Annotated', qualified: 'common\\services::Annotated', file: 'common/services/Annotated.php', from: 7, to: 16 },
  { id: 'annotated_run', kind: 'method', name: 'run', qualified: 'common\\services::Annotated::run', file: 'common/services/Annotated.php', from: 12, to: 15 },
  { id: 'untyped', kind: 'class', name: 'Untyped', qualified: 'common\\services::Untyped', file: 'common/services/Untyped.php', from: 7, to: 13 },
  { id: 'untyped_run', kind: 'method', name: 'run', qualified: 'common\\services::Untyped::run', file: 'common/services/Untyped.php', from: 9, to: 12 },
  { id: 'queries', kind: 'class', name: 'Queries', qualified: 'common\\services::Queries', file: 'common/services/Queries.php', from: 7, to: 13 },
  { id: 'queries_run', kind: 'method', name: 'run', qualified: 'common\\services::Queries::run', file: 'common/services/Queries.php', from: 9, to: 12 },
  { id: 'cest', kind: 'class', name: 'WorkspaceCest', qualified: 'tests\\unit::WorkspaceCest', file: 'tests/unit/WorkspaceCest.php', from: 7, to: 12 },
  { id: 'cest_check', kind: 'method', name: 'check', qualified: 'tests\\unit::WorkspaceCest::check', file: 'tests/unit/WorkspaceCest.php', from: 9, to: 12 },
];

function makeRepo(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgmembers-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  for (const rel of Object.keys(FILES)) write(rel);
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
  for (const n of NODES) add.run(n.id, n.kind, n.name, n.qualified, n.file, 'php', n.from, n.to, null, '', 100, n.isStatic ? 1 : 0);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('ws', 'ws_owner', 'contains');
  edge.run('ws', 'ws_touch', 'contains');
  for (const consumer of ['typed_run', 'annotated_run', 'untyped_run', 'queries_run', 'cest_check']) edge.run(consumer, 'ws', 'imports');
  edge.run('typed_run', 'ws_owner', 'calls');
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

async function members(query: string, limit = 100, namespace?: string) {
  const index = await ready();
  const result = await index.members(query, { limit, namespace });
  if ('ambiguous' in result) return { ambiguous: result } as const;
  return result;
}

beforeEach(makeRepo);
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('members helpers', () => {
  it('compares types by canonical name, so two Workspace classes never merge', () => {
    expect(canonicalName('common\\models::Workspace')).toBe('common.models.workspace');
    expect(canonicalName('\\Common\\Models\\Workspace')).toBe('common.models.workspace');
    expect(shortClassName('common\\models::Workspace')).toBe('Workspace');
    expect(shortClassName('Workspace')).toBe('Workspace');
  });

  it('widens a member to the relation and the key it stands for', () => {
    expect(aliasFamily('ownerId').map((a) => `${a.name}:${a.role}`)).toEqual(['ownerId:field', 'owner:relation']);
    expect(aliasFamily('getOwner').map((a) => `${a.name}:${a.role}`)).toEqual(['getOwner:method', 'owner:relation', 'ownerId:field']);
    expect(aliasFamily('owner').map((a) => `${a.name}:${a.role}`)).toEqual(['owner:field', 'ownerId:field']);
  });

  it('types a receiver from a parameter, an @var and the file class', () => {
    const param = fileFacts(FILES['common/services/Typed.php']!);
    expect(receiverType('$workspace', param, () => undefined)).toBe('common.models.workspace');
    const annotated = fileFacts(FILES['common/services/Annotated.php']!);
    expect(receiverType('$this->workspace', annotated, () => undefined)).toBe('common.models.workspace');
    const own = fileFacts(FILES['common/models/Workspace.php']!);
    expect(receiverType('$this', own, () => undefined)).toBe('common.models.workspace');
  });

  it('finds arrows, accessor calls and query strings in one file, typed where the receiver is known', () => {
    const hits = scanMembers(FILES['common/services/Typed.php']!, {
      target: 'common.models.workspace',
      aliases: ['ownerId', 'owner', 'getOwner'],
      propertyType: () => undefined,
    });
    const byLine = hits.map((h) => `${h.line}:${h.kind}:${h.member}:${h.confidence}`);
    expect(byLine).toEqual([
      '11:arrow:ownerId:typed',
      '12:arrow:owner:typed',
      '13:call:getOwner:typed',
      '14:query:ownerId:typed',
      '15:relation:owner:typed',
    ]);
  });
});

describe('CodeIndex.members', () => {
  it('reports every place that touches the member, prod and tests apart', async () => {
    const result = await members('Workspace.ownerId');
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds.map((s) => s.qualifiedName)).toEqual(['common\\models::Workspace']);
    expect(result.member).toBe('ownerId');
    expect(result.aliases.map((a) => a.name)).toEqual(['ownerId', 'owner']);
    const prod = result.prod.files.flatMap((group) => group.hits);
    expect(result.prod.total).toBeGreaterThanOrEqual(9);
    expect(prod.filter((hit) => hit.confidence === 'typed').map((hit) => `${hit.file}:${hit.line}:${hit.kind}`)).toEqual([
      'common/models/Workspace.php:12:relation',
      'common/models/Workspace.php:17:arrow',
      'common/services/Annotated.php:14:arrow',
      'common/services/Queries.php:11:relation',
      'common/services/Queries.php:11:query',
      'common/services/Typed.php:11:arrow',
      'common/services/Typed.php:12:arrow',
      'common/services/Typed.php:14:query',
      'common/services/Typed.php:15:relation',
    ]);
    expect(prod.filter((hit) => hit.confidence === 'name-only').map((hit) => `${hit.file}:${hit.line}`)).toEqual([
      'common/services/Untyped.php:11',
    ]);
    const tests = result.tests.files.flatMap((group) => group.hits);
    expect(tests.map((hit) => `${hit.file}:${hit.line}:${hit.confidence}`)).toEqual(['tests/unit/WorkspaceCest.php:11:typed']);
  });

  it('finds an accessor by its method name, and the relation it exposes', async () => {
    const result = await members('Workspace::getOwner');
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    const prod = result.prod.files.flatMap((group) => group.hits);
    expect(prod.map((hit) => `${hit.line}:${hit.kind}:${hit.member}`)).toContain('13:call:getOwner');
    expect(prod.map((hit) => `${hit.line}:${hit.kind}:${hit.member}`)).toContain('12:arrow:owner');
    expect(result.aliases.find((a) => a.name === 'getOwner')?.declared).toBe(true);
  });

  it('keeps a place whose receiver type is unknown, marked name-only', async () => {
    const result = await members('Workspace.ownerId');
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    const untyped = result.prod.files.find((group) => group.file === 'common/services/Untyped.php')!;
    expect(untyped.hits).toEqual([expect.objectContaining({ line: 11, confidence: 'name-only', kind: 'arrow' })]);
  });

  it('spends the limit on typed hits first and says it truncated', async () => {
    const result = await members('Workspace.ownerId', 2);
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    const hits = result.prod.files.flatMap((group) => group.hits);
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.confidence === 'typed')).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.prod.total).toBeGreaterThan(2);
  });

  it('picks the class that has the member when a short name is shared', async () => {
    const result = await members('Workspace.ownerId');
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds[0]!.qualifiedName).toBe('common\\models::Workspace');

    const ambiguous = await members('Nothing.missing');
    expect('ambiguous' in ambiguous).toBe(false);
    if ('ambiguous' in ambiguous) return;
    expect(ambiguous.seeds).toEqual([]);
    expect(ambiguous.unavailable).toMatch(/no class and member/);
  });

  it('accepts a fully qualified name with a dot separator', async () => {
    const result = await members('common\\models\\Workspace.ownerId');
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds[0]!.qualifiedName).toBe('common\\models::Workspace');
    expect(result.prod.total).toBeGreaterThan(0);
  });
});
