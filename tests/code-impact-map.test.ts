import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex } from '../src/code/code-index.js';
import { canonicalName, fileFacts, receiverType, scanMembers } from '../src/code/code-members.js';
import type { MemberHit, UsageRole } from '../src/code/code-members.js';
import type { MembersResult } from '../src/code/code-index.js';
import { buildImpactGroup, buildImpactMap, describeHooks, zoneOf } from '../src/code/code-map.js';

const TARGET = 'common.models.workspace';

function scan(lines: string[], extra: { relationToTarget?: (name: string) => boolean } = {}): MemberHit[] {
  return scanMembers(lines, { target: TARGET, aliases: ['ownerId', 'owner'], ...extra });
}

function rolesOf(hits: MemberHit[]): Record<number, string> {
  return Object.fromEntries(hits.map((hit) => [hit.line, `${hit.kind}:${hit.role}:${hit.confidence}`]));
}

describe('scanMembers — homonyms', () => {
  const lines = [
    '<?php',
    'class Mapper',
    '{',
    '    public function run($row)',
    '    {',
    "        switch ($row['type']) {",
    "            case 'owner':",
    '                break;',
    '        }',
    "        $out['owner'] = 1;",
    "        $fields = ['ownerId' => new StringVar()];",
    '        return [$out, $fields];',
    '    }',
    '}',
  ];

  it('keeps an array key, a case label and a string literal out of the main list', () => {
    const hits = scan(lines);
    expect(hits.filter((hit) => hit.kind === 'literal').map((hit) => hit.line)).toEqual([7, 10, 11]);
    expect(hits.filter((hit) => hit.kind !== 'literal')).toEqual([]);
  });

  it('keeps a quoted name inside a query, a relation load and a model declaration', () => {
    const hits = scan([
      '<?php',
      'namespace common\\services;',
      '',
      'use common\\models\\Workspace;',
      '',
      'class Client',
      '{',
      '    public function run()',
      '    {',
      "        $rows = Workspace::find()->where(['ownerId' => 1])->all();",
      "        $with = Workspace::find()->joinWith('owner')->all();",
      '        return [$rows, $with];',
      '    }',
      '    public function getOwner()',
      '    {',
      "        return $this->hasOne(User::class, ['id' => 'ownerId']);",
      '    }',
      '}',
    ]);
    // The `hasOne` at line 14 declares another class's `ownerId`: a real column reference, but the
    // receiver is not proven, so it stays name-only.
    expect(rolesOf(hits)).toEqual({
      10: 'query:db-query:typed',
      11: 'relation:relation:typed',
      16: 'relation:relation:name-only',
    });
  });
});

describe('scanMembers — confidence of a chain', () => {
  const file = [
    '<?php',
    'namespace api\\controllers;',
    '',
    'class DefaultController',
    '{',
    '    public function actionShare($access, $workspace, $anything)',
    '    {',
    '        $identity = $access->workspace->owner;',
    '        $workspace->owner->activate();',
    '        $other = $anything->ownerId;',
    '    }',
    '}',
  ];
  const relations = new Set(['workspace', 'owner']);
  const relationToTarget = (name: string): boolean => relations.has(name);

  it('reports a place that reaches the class through a declared relation as via-relation', () => {
    const hits = scan(file, { relationToTarget });
    expect(rolesOf(hits)).toEqual({
      8: 'arrow:read:via-relation',
      9: 'arrow:relation:via-relation',
      10: 'arrow:read:name-only',
    });
  });

  it('falls back to name-only when no relation is declared to return the class', () => {
    const hits = scan(file);
    expect(hits.map((hit) => hit.confidence)).toEqual(['name-only', 'name-only', 'name-only']);
  });
});

describe('scanMembers — how the place uses the member', () => {
  const hits = scan([
    '<?php',
    'namespace common\\services;',
    '',
    'use common\\models\\Workspace;',
    '',
    'class Uses',
    '{',
    '    public function run(Workspace $workspace, $ids)',
    '    {',
    '        $workspace->ownerId = 5;',
    '        if ($workspace->ownerId == 5) {',
    '            return true;',
    '        }',
    "        $rows = Workspace::find()->where(['ownerId' => 5])->all();",
    '        $next = $workspace->owner->shardId;',
    '        Sharded::setShardIdByUserId($workspace->ownerId);',
    '        $plain = $workspace->ownerId;',
    '        return in_array($workspace->ownerId, $ids);',
    '    }',
    '}',
  ]);
  const role = (line: number): UsageRole | undefined => hits.find((hit) => hit.line === line)?.role;

  it('separates a write, a condition, a query, a chain, an argument and a read', () => {
    expect(role(10)).toBe('write');
    expect(role(11)).toBe('condition');
    expect(role(14)).toBe('db-query');
    expect(role(15)).toBe('relation');
    expect(hits.find((hit) => hit.line === 15)?.confidence).toBe('typed');
    expect(role(16)).toBe('argument');
    expect(hits.find((hit) => hit.line === 16)?.argument).toBe('setShardIdByUserId');
    expect(role(17)).toBe('read');
    expect(role(18)).toBe('condition');
  });
});

describe('receiverType — the type a variable was assigned from', () => {
  it('follows one chain assignment and stops before looping', () => {
    const facts = fileFacts([
      '<?php',
      'namespace common\\models;',
      '',
      'class C',
      '{',
      '    public function run($credential)',
      '    {',
      '        $workspace = $credential->workspace;',
      '        $alias = $workspace;',
      '        return $workspace->ownerId;',
      '    }',
      '}',
    ]);
    const resolve = (className: string, property: string): string | undefined =>
      className === 'common.models.credential' && property === 'workspace' ? 'common\\models\\Workspace' : undefined;
    expect(canonicalName(receiverType('$workspace', { ...facts, vars: new Map([['credential', 'Credential']]) }, resolve)!)).toBe(TARGET);
    expect(receiverType('$alias', facts, resolve)).toBeUndefined();
  });
});

function hit(file: string, line: number, extra: Partial<MemberHit> = {}): MemberHit {
  return { file, line, snippet: 'x', member: 'ownerId', kind: 'arrow', confidence: 'typed', role: 'read', ...extra };
}

function answer(hits: MemberHit[], tests: MemberHit[] = []): MembersResult {
  const group = (list: MemberHit[]) => {
    const byFile = new Map<string, MemberHit[]>();
    for (const item of list) byFile.set(item.file, [...(byFile.get(item.file) ?? []), item]);
    return [...byFile.entries()].map(([file, items]) => ({ file, hits: items }));
  };
  return {
    seeds: [{ id: 'ws', qualifiedName: 'common\\models::Workspace', kind: 'class', file: 'common/models/Workspace.php', line: 1 }],
    member: 'ownerId',
    aliases: [{ name: 'ownerId', role: 'field', declared: true }],
    prod: { files: group(hits), total: hits.length },
    tests: { files: group(tests), total: tests.length },
    other: { total: 12, files: [{ file: 'common/io/Partner/Api/FieldsHelper.php', places: 12 }] },
    truncated: false,
    scanned: { files: 10, capped: false },
  };
}

describe('buildImpactMap', () => {
  const hits = [
    hit('api/modules/credentials/controllers/DefaultController.php', 1524, {
      role: 'argument',
      confidence: 'via-relation',
      method: 'DefaultController::actionOauth',
      methodId: 'api\\modules\\credentials::DefaultController::actionOauth',
    }),
    hit('api/modules/credentials/controllers/WoocommerceController.php', 74, {
      role: 'argument',
      method: 'WoocommerceController::actionOauth',
      methodId: 'api\\modules\\credentials::WoocommerceController::actionOauth',
    }),
    hit('api/modules/workspace/controllers/AccessController.php', 276, {
      role: 'condition',
      method: 'AccessController::actionEdit',
      methodId: 'api\\modules\\workspace::AccessController::actionEdit',
    }),
    hit('common/models/workspace/Workspace.php', 129, { role: 'write', method: 'Workspace::setOwner' }),
  ];

  it('groups by what the place does, then by directory, and states the contract', () => {
    const map = buildImpactMap(answer(hits), { entryOf: () => 'route: /credentials/oauth' });
    expect(map.contract).toMatch(/Полная карта: 3 групп, 4 мест/);
    expect(map.contract).toMatch(/Отметь в ответе каждую группу/);
    expect(map.groups.map((group) => group.id)).toEqual(['write', 'condition', 'argument']);
    const argument = map.groups.find((group) => group.id === 'argument')!;
    expect(argument.places).toBe(2);
    expect(argument.zones.map((zone) => zone.zone)).toEqual(['api/modules/credentials']);
    expect(argument.zones[0]!.samples).toHaveLength(2);
    expect(argument.zones[0]!.samples!.join(' ')).toContain('via-relation');
    expect(argument.zones[0]!.samples!.join(' ')).toContain('[entry: route: /credentials/oauth]');
  });

  it('counts the homonyms apart instead of listing them', () => {
    const map = buildImpactMap(answer(hits), {});
    expect(map.other.total).toBe(12);
    expect(map.other.zones[0]).toEqual({ zone: 'common/io/Partner', places: 12 });
  });

  it('spends the budget on examples and never drops a role or a zone', () => {
    const many: MemberHit[] = [];
    for (let index = 0; index < 40; index += 1) {
      many.push(hit(`common/modules/area${index}/services/Service${index}.php`, 10, { role: index % 2 ? 'read' : 'relation', method: `Service${index}::run` }));
    }
    const map = buildImpactMap(answer(many), { budget: 2500, entryOf: () => undefined });
    expect(map.groups.map((group) => group.id)).toEqual(['relation', 'read']);
    const zones = map.groups.flatMap((group) => group.zones);
    const omitted = map.groups.reduce((sum, group) => sum + (group.omittedZones?.zones ?? 0), 0);
    expect(zones.length + omitted).toBe(40);
    expect(map.groups.every((group) => group.places === 20)).toBe(true);
    expect(JSON.stringify(map).length).toBeLessThanOrEqual(2500);
    // A budget that holds every zone keeps every zone.
    const roomy = buildImpactMap(answer(many), { budget: 6000, entryOf: () => undefined });
    expect(roomy.groups.flatMap((group) => group.zones)).toHaveLength(40);
  });

  it('answers a group with one line per method, paged', () => {
    const detail = buildImpactGroup(answer(hits), 'argument@api/modules/credentials', { entryOf: () => 'route: /x' });
    expect(detail.title).toBe('передача в вызов');
    expect(detail.places).toBe(2);
    expect(detail.methods).toBe(2);
    expect(detail.lines.join(' ')).toContain('DefaultController::actionOauth');
    expect(detail.lines.join(' ')).toContain('1524');
    const page = buildImpactGroup(answer(hits), 'argument', { offset: 1, limit: 1 });
    expect(page.lines).toHaveLength(1);
    expect(page.offset).toBe(1);
  });
});

describe('zoneOf', () => {
  it('takes the first three directories, so a module stays one zone', () => {
    expect(zoneOf('api/modules/credentials/controllers/DefaultController.php')).toBe('api/modules/credentials');
    expect(zoneOf('common/models/workspace/Workspace.php')).toBe('common/models/workspace');
    expect(zoneOf('console/controllers/DbController.php')).toBe('console/controllers');
    expect(zoneOf('index.php')).toBe('.');
  });
});

const REPO_FILES: Record<string, string[]> = {
  'common/models/Workspace.php': [
    '<?php',
    'namespace common\\models;',
    '/**',
    ' * @property int $ownerId',
    ' * @property-read User $owner',
    ' */',
    'class Workspace',
    '{',
    '    public function getOwner()',
    '    {',
    '        return $this->hasOne(User::class, [\'id\' => \'ownerId\']);',
    '    }',
    '}',
  ],
  'common/models/User.php': ['<?php', 'namespace common\\models;', 'class User', '{', '}'],
  'common/models/Access.php': [
    '<?php',
    'namespace common\\models;',
    '/**',
    ' * @property-read Workspace $workspace',
    ' */',
    'class Access',
    '{',
    '    public function getWorkspace()',
    '    {',
    '        return $this->hasOne(Workspace::class, [\'id\' => \'workspaceId\']);',
    '    }',
    '}',
  ],
  'api/modules/access/controllers/DefaultController.php': [
    '<?php',
    'namespace api\\modules\\access\\controllers;',
    'use common\\models\\Access;',
    'class DefaultController',
    '{',
    '    public function actionShare($access)',
    '    {',
    '        switch ($access->type) {',
    "            case 'owner':",
    '                break;',
    '        }',
    '        return Yii::$app->user->setIdentity($access->workspace->owner);',
    '    }',
    '}',
  ],
  'common/io/Partner/Api/FieldsHelper.php': [
    '<?php',
    'namespace common\\io\\Partner\\Api;',
    'class FieldsHelper',
    '{',
    '    public function name($type)',
    '    {',
    '        switch ($type) {',
    "            case 'owner':",
    "                return 'owner';",
    '        }',
    '    }',
    '}',
  ],
};

let repo: string;
let index: CodeIndex;

beforeAll(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cgimpact-'));
  fs.mkdirSync(path.join(repo, '.codegraph'));
  for (const [rel, lines] of Object.entries(REPO_FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), lines.join('\n'));
  }
  const db = new Database(path.join(repo, '.codegraph/codegraph.db'));
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT, is_static INT DEFAULT 0);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
           CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);
           CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT, modified_at INT);`);
  const add = db.prepare(
    'INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, docstring, signature, updated_at, is_static) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const nodes: Array<[string, string, string, string, string, number, number]> = [
    ['ws', 'class', 'Workspace', 'common\\models::Workspace', 'common/models/Workspace.php', 5, 13],
    ['ws_owner', 'method', 'getOwner', 'common\\models::Workspace::getOwner', 'common/models/Workspace.php', 9, 12],
    ['user', 'class', 'User', 'common\\models::User', 'common/models/User.php', 3, 4],
    ['access', 'class', 'Access', 'common\\models::Access', 'common/models/Access.php', 3, 13],
    ['access_ws', 'method', 'getWorkspace', 'common\\models::Access::getWorkspace', 'common/models/Access.php', 8, 11],
    ['ctl', 'class', 'DefaultController', 'api\\modules\\access\\controllers::DefaultController', 'api/modules/access/controllers/DefaultController.php', 4, 14],
    ['ctl_share', 'method', 'actionShare', 'api\\modules\\access\\controllers::DefaultController::actionShare', 'api/modules/access/controllers/DefaultController.php', 6, 13],
    ['fh', 'class', 'FieldsHelper', 'common\\io\\Partner\\Api::FieldsHelper', 'common/io/Partner/Api/FieldsHelper.php', 3, 14],
  ];
  for (const [id, kind, name, qualified, file, from, to] of nodes) add.run(id, kind, name, qualified, file, 'php', from, to, null, '', 100, 0);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('ws', 'ws_owner', 'contains');
  edge.run('access', 'access_ws', 'contains');
  edge.run('ctl', 'ctl_share', 'contains');
  edge.run('ws_owner', 'user', 'references');
  edge.run('access_ws', 'ws', 'references');
  edge.run('ctl_share', 'access', 'imports');
  edge.run('ctl_share', 'ws_owner', 'calls');
  const file = db.prepare('INSERT INTO files (path, language, modified_at) VALUES (?,?,?)');
  for (const rel of Object.keys(REPO_FILES)) file.run(rel, 'php', 1);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
  index = new CodeIndex({ path: path.join(repo, '.codegraph/codegraph.db') }, async () => undefined);
  await index.sync();
});

afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('CodeIndex.members — a chain through a relation and a homonym', () => {
  it('marks the place reached through a declared relation, and keeps the method it sits in', async () => {
    const answer = await index.members('Workspace.ownerId', { limit: 100 });
    if ('ambiguous' in answer) throw new Error('unexpected ambiguity');
    const hits = answer.prod.files.flatMap((file) => file.hits);
    const chained = hits.find((hit) => hit.file.includes('DefaultController.php'))!;
    expect(chained.confidence).toBe('via-relation');
    expect(chained.method).toBe('DefaultController::actionShare');
    expect(chained.role).toBe('argument');
    expect(chained.argument).toBe('setIdentity');
  });

  it('counts a case label as another entity instead of listing it', async () => {
    const answer = await index.members('Workspace.ownerId', { limit: 100 });
    if ('ambiguous' in answer) throw new Error('unexpected ambiguity');
    const controller = answer.prod.files.find((file) => file.file.includes('DefaultController.php'))!;
    expect(controller.hits.map((hit) => hit.line)).toEqual([12]);
    expect(answer.other.files).toEqual([expect.objectContaining({ file: expect.stringContaining('DefaultController.php'), places: 1 })]);
    expect(answer.other.total).toBe(1);
  });

  it('never scans a file that neither names the class nor reaches a carrier', async () => {
    const answer = await index.members('Workspace.ownerId', { limit: 100 });
    if ('ambiguous' in answer) throw new Error('unexpected ambiguity');
    expect(answer.prod.files.some((file) => file.file.includes('FieldsHelper'))).toBe(false);
    expect(answer.other.files.some((file) => file.file.includes('FieldsHelper'))).toBe(false);
  });
});

describe('out of scope block', () => {
  it('names the wiring the preset knows: the attached behaviour and its handlers', () => {
    const line = describeHooks({
      preset: 'yii2',
      hint: 'ищите behaviours( в файле класса',
      attached: [{ name: 'ShardIdBehaviour', site: 'models/Workspace.php:159', handlers: ['setShardId'] }],
    });
    expect(line).toContain('ShardIdBehaviour (models/Workspace.php:159) → setShardId');
    expect(line).toContain('behaviours(');
    expect(line).not.toContain('не учтены картой');
  });

  it('says so plainly when the preset sees no attachment', () => {
    const line = describeHooks({ preset: 'yii2', hint: 'ищите behaviours( в файле класса', attached: [] });
    expect(line).toContain('yii2');
    expect(line).toContain('не видит обработчиков');
  });

  it('a project without a preset gets a generic sentence, no framework vocabulary', () => {
    const line = describeHooks();
    expect(line).toContain('не учтены картой');
    expect(line).not.toContain('behaviours(');
    expect(line).not.toMatch(/yii|behaviou?r/i);
  });
});
