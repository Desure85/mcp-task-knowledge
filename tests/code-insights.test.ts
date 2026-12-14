import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex, parseEventQuery, behaviorEventMap } from '../src/code/code-index.js';
import { CodegraphSource } from '../src/code/codegraph-source.js';
import { actionId, kebab } from '../src/code/presets.js';
import { dockerCommands, eventPairs, routeRegistrations } from '../src/code/recognizers.js';

let root: string;
let dbPath: string;
let edgesFile: string;

const FILES: Record<string, string[]> = {
  'src/WorkspaceModel.php': [
    '<?php',
    'namespace app;',
    'class WorkspaceModel',
    '{',
    "    public function behaviors()",
    '    {',
    "        return ['copy' => CopyOldBehaviour::class];",
    '    }',
    '}',
  ],
  'src/CopyOldBehaviour.php': [
    '<?php',
    'namespace app;',
    'class CopyOldBehaviour',
    '{',
    '    public function events()',
    '    {',
    "        return [WorkspaceModel::EVENT_AFTER_UPDATE => 'updateUser'];",
    '    }',
    '    public function updateUser()',
    '    {',
    '    }',
    '}',
  ],
  'console/controllers/BillingController.php': [
    '<?php',
    'namespace console\\controllers;',
    'class BillingController',
    '{',
    '    public function actionRun()',
    '    {',
    '        return Service::work();',
    '    }',
    '}',
  ],
  'src/Service.php': ['<?php', 'namespace app;', 'class Service', '{', '    public static function work()', '    {', '        return 1;', '    }', '}'],
  'src/RangeTrait.php': ['<?php', 'namespace app;', 'trait RangeTrait', '{', '}'],
  'src/Ranged.php': ['<?php', 'namespace app;', 'class Ranged', '{', '    use RangeTrait;', '}'],
  'src/IThing.php': ['<?php', 'namespace app;', 'interface IThing', '{', '}'],
  'src/Thing.php': ['<?php', 'namespace app;', 'class Thing implements IThing', '{', '}'],
  'console/controllers/QueueController.php': [
    '<?php',
    'namespace console\\controllers;',
    'class QueueController',
    '{',
    '    public function actionDispatch()',
    '    {',
    '        Queue::push(new WebhookJob());',
    '    }',
    '}',
  ],
  'src/WebhookJob.php': [
    '<?php',
    'namespace app;',
    'class WebhookJob',
    '{',
    '    public function execute()',
    '    {',
    '    }',
    '}',
  ],
  'backend/views/plan/index.php': [
    '<?php',
    '/* @var $model WorkspaceModel */',
    '$("#w-planids").on("change", function () {})',
    '$("#w-planids").trigger("change");',
  ],
  'web/js/plan.js': ["$('#w-planids').trigger('change');", "$('#w-planids').on('click', save);", '// WorkspaceModel'],
  'common/config/main.php': [
    '<?php',
    'use app\\IThing;',
    'use app\\Thing;',
    'return [',
    "    'container' => [",
    "        'definitions' => [",
    '            IThing::class => Thing::class,',
    '        ],',
    '    ],',
    '];',
  ],
};

interface N { id: string; kind: string; name: string; qn: string; file: string; from: number; to: number }

const NODES: N[] = [
  { id: 'ws', kind: 'class', name: 'WorkspaceModel', qn: 'app::WorkspaceModel', file: 'src/WorkspaceModel.php', from: 3, to: 9 },
  { id: 'beh', kind: 'class', name: 'CopyOldBehaviour', qn: 'app::CopyOldBehaviour', file: 'src/CopyOldBehaviour.php', from: 3, to: 13 },
  { id: 'beh_events', kind: 'method', name: 'events', qn: 'app::CopyOldBehaviour::events', file: 'src/CopyOldBehaviour.php', from: 5, to: 8 },
  { id: 'beh_update', kind: 'method', name: 'updateUser', qn: 'app::CopyOldBehaviour::updateUser', file: 'src/CopyOldBehaviour.php', from: 9, to: 12 },
  { id: 'controller', kind: 'class', name: 'BillingController', qn: 'console\\controllers::BillingController', file: 'console/controllers/BillingController.php', from: 3, to: 9 },
  { id: 'action', kind: 'method', name: 'actionRun', qn: 'console\\controllers::BillingController::actionRun', file: 'console/controllers/BillingController.php', from: 5, to: 8 },
  { id: 'service', kind: 'class', name: 'Service', qn: 'app::Service', file: 'src/Service.php', from: 3, to: 9 },
  { id: 'service_work', kind: 'method', name: 'work', qn: 'app::Service::work', file: 'src/Service.php', from: 5, to: 8 },
  { id: 'trait', kind: 'trait', name: 'RangeTrait', qn: 'app::RangeTrait', file: 'src/RangeTrait.php', from: 3, to: 5 },
  { id: 'ranged', kind: 'class', name: 'Ranged', qn: 'app::Ranged', file: 'src/Ranged.php', from: 3, to: 6 },
  { id: 'iface', kind: 'interface', name: 'IThing', qn: 'app::IThing', file: 'src/IThing.php', from: 3, to: 5 },
  { id: 'thing', kind: 'class', name: 'Thing', qn: 'app::Thing', file: 'src/Thing.php', from: 3, to: 5 },
  { id: 'ranged_method', kind: 'method', name: 'rangeValue', qn: 'app::Ranged::rangeValue', file: 'src/Ranged.php', from: 4, to: 5 },
  { id: 'js_plan', kind: 'function', name: 'initPlan', qn: 'web::initPlan', file: 'web/js/plan.js', from: 1, to: 2 },
  { id: 'view_plan', kind: 'function', name: 'renderPlan', qn: 'backend\\views\\plan::renderPlan', file: 'backend/views/plan/index.php', from: 1, to: 4 },
  { id: 'webhook_job', kind: 'class', name: 'WebhookJob', qn: 'app::WebhookJob', file: 'src/WebhookJob.php', from: 3, to: 8 },
  { id: 'webhook_execute', kind: 'method', name: 'execute', qn: 'app::WebhookJob::execute', file: 'src/WebhookJob.php', from: 5, to: 7 },
  { id: 'queue_ctrl', kind: 'class', name: 'QueueController', qn: 'console\\controllers::QueueController', file: 'console/controllers/QueueController.php', from: 3, to: 8 },
  { id: 'queue_dispatch', kind: 'method', name: 'actionDispatch', qn: 'console\\controllers::QueueController::actionDispatch', file: 'console/controllers/QueueController.php', from: 5, to: 8 },
];

function makeRepo(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgins-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  for (const [rel, lines] of Object.entries(FILES)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
  }
  dbPath = path.join(root, '.codegraph/codegraph.db');
  edgesFile = path.join(root, 'rules.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, start_column INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT, is_static INT DEFAULT 0);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
           CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);
           CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT, modified_at INT, content_hash TEXT);`);
  const add = db.prepare(
    'INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, docstring, signature, updated_at, is_static) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const n of NODES) add.run(n.id, n.kind, n.name, n.qn, n.file, n.file.endsWith('.js') ? 'js' : 'php', n.from, n.to, null, '', 100, 0);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?,?,?)');
  edge.run('ws', 'beh', 'imports');
  edge.run('action', 'service_work', 'calls');
  edge.run('ranged', 'trait', 'implements');
  edge.run('thing', 'iface', 'implements');
  // A template that reaches the class: its events belong to another runtime.
  edge.run('js_plan', 'ws', 'references');
  edge.run('view_plan', 'ws', 'references');
  // The enqueuer constructs the job: the walk that starts at the job's execute must pass through it.
  edge.run('queue_dispatch', 'webhook_job', 'instantiates');
  const file = db.prepare('INSERT INTO files (path, language, modified_at, content_hash) VALUES (?,?,?,?)');
  for (const rel of Object.keys(FILES)) file.run(rel, rel.endsWith('.js') ? 'js' : 'php', 1, `hash-${rel}`);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
}

function index(): CodeIndex {
  return new CodeIndex({ path: dbPath, rules: { preset: 'yii2', entrypointDirs: ['hook/'] } }, async () => undefined, undefined, edgesFile);
}

beforeEach(makeRepo);
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('schema drift', () => {
  it('filters methods by visibility when the column exists, and answers when it does not', () => {
    const without = new CodegraphSource({ path: dbPath });
    expect(without.declarations(['php']).map((row) => row.id)).toContain('service_work');

    // A newer codegraph carries `nodes.visibility`; the filter must be real, not decorative.
    const db = new Database(dbPath);
    db.exec('ALTER TABLE nodes ADD COLUMN visibility TEXT');
    db.prepare("UPDATE nodes SET visibility = 'private' WHERE id = 'service_work'").run();
    db.close();
    const withColumn = new CodegraphSource({ path: dbPath });
    const publicOnly = withColumn.declarations(['php']).map((row) => row.id);
    expect(publicOnly).not.toContain('service_work');
    expect(publicOnly).toContain('service');
  });
});

describe('preset helpers', () => {
  it('turns a controller action into a URL segment and a console command', () => {
    expect(kebab('BillingController'.replace(/Controller$/, ''))).toBe('billing');
    expect(kebab('AmoCrm')).toBe('amo-crm');
    expect(actionId('actionExecuteForDebts')).toBe('execute-for-debts');
    expect(actionId('notAnAction')).toBeUndefined();
  });

  it('reads an event out of the query in every accepted spelling', () => {
    expect(parseEventQuery('app\\WorkspaceModel::EVENT_AFTER_UPDATE')).toEqual({ className: 'app\\WorkspaceModel', event: 'EVENT_AFTER_UPDATE' });
    expect(parseEventQuery('WorkspaceModel.EVENT_AFTER_UPDATE')).toEqual({ className: 'WorkspaceModel', event: 'EVENT_AFTER_UPDATE' });
    expect(parseEventQuery('afterSave')).toEqual({ event: 'afterSave' });
    expect(parseEventQuery('WorkspaceModel')).toEqual({ className: 'WorkspaceModel' });
    expect(parseEventQuery('WorkspaceModel', 'EVENT_BEFORE_INSERT')).toEqual({ className: 'WorkspaceModel', event: 'EVENT_BEFORE_INSERT' });
  });

  it('maps `EVENT => handler` lines of an events() body', () => {
    const pairs = behaviorEventMap(FILES['src/CopyOldBehaviour.php']!);
    expect(pairs).toEqual([{ event: 'EVENT_AFTER_UPDATE', handler: 'updateUser', line: 7 }]);
  });

  it('recognizes routes, docker commands and emit/on pairs without a framework', () => {
    expect(routeRegistrations(["app.get('/mcp', handler);", "router.post('/x', h);"])).toEqual([
      expect.objectContaining({ method: 'GET', path: '/mcp', line: 1 }),
      expect.objectContaining({ method: 'POST', path: '/x', line: 2 }),
    ]);
    expect(dockerCommands('FROM node\nCMD ["node", "dist/index.js"]')).toHaveLength(1);
    const pairs = eventPairs(["bus.emit('saved', 1);", "bus.on('saved', h);"]);
    expect(pairs.map((p) => `${p.kind}:${p.event}`)).toEqual(['emit:saved', 'listen:saved']);
  });
});

describe('entrypoints', () => {
  it('walks a model method up to the console action that runs it', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.entrypoints('app\\Service::work', {});
    expect(result.entries?.[0]).toMatchObject({
      kind: 'console',
      label: 'billing/run',
      recognizer: 'preset:yii2',
      file: 'console/controllers/BillingController.php',
    });
    expect(result.entries?.[0]?.path.map((step) => step.qualifiedName)).toEqual([
      'app::Service::work',
      'console\\controllers::BillingController::actionRun',
    ]);
  });

  it('reports the action itself as the entry when the framework calls it', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.entrypoints('console\\controllers::BillingController::actionRun', {});
    expect(result.entries?.[0]).toMatchObject({ kind: 'console', label: 'billing/run' });
  });

  it('continues from a job through the place that enqueued it', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.entrypoints('app\\WebhookJob::execute', {});
    const viaQueue = result.entries?.find((entry) => entry.kind === 'console');
    expect(viaQueue).toBeDefined();
    expect(viaQueue?.path.map((step) => step.qualifiedName)).toEqual([
      'app::WebhookJob::execute',
      'app::WebhookJob',
      'console\\controllers::QueueController::actionDispatch',
    ]);
  });

  it('says no entry was found and returns the last link', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.entrypoints('app\\Ranged::rangeValue', {});
    expect(result.entries).toEqual([]);
    expect(result.unavailable).toMatch(/no entry point found/i);
    expect(result.lastLinks?.[0]?.qualifiedName).toBe('app::Ranged::rangeValue');
  });
});

describe('events', () => {
  it('finds the behaviour handler and the attachment that wires it', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.events('app\\WorkspaceModel::EVENT_AFTER_UPDATE', {});
    expect(result.listeners).toEqual([
      expect.objectContaining({
        handler: 'CopyOldBehaviour::updateUser',
        confidence: 'typed',
        recognizer: 'preset:behaviors',
        file: 'src/CopyOldBehaviour.php',
      }),
    ]);
    expect(result.behaviors?.[0]).toMatchObject({ behavior: 'CopyOldBehaviour', site: expect.stringContaining('WorkspaceModel.php') });
  });

  it('does not read another language wiring as this class events', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.events('app\\WorkspaceModel', {});
    // A template that mentions the class and fires jQuery is counted apart, not mixed in.
    expect(result.listeners.every((hit) => !hit.file.endsWith('.js'))).toBe(true);
    expect(result.emitters.every((hit) => !hit.file.endsWith('.js'))).toBe(true);
    expect(result.otherLanguage?.languages).toEqual(['js']);
    expect(result.otherLanguage?.files).toContain('web/js/plan.js');
    // A PHP view template that carries jQuery is browser wiring too, and it is not a `views/` rule.
    expect(result.otherLanguage?.files).toContain('backend/views/plan/index.php');
    expect(result.otherLanguage?.total).toBeGreaterThanOrEqual(4);
  });
});

describe('hierarchy extras', () => {
  it('adds nothing without a preset, and the graph answer stands alone', async () => {
    const plain = new CodeIndex({ path: dbPath }, async () => undefined);
    await plain.sync();
    expect(await plain.hierarchyExtras('app\\IThing')).toEqual({});
    // The DI section itself is exercised against the ALB index: `IProjectRepository` → YiiARProjectRepository
    // with source:"di" from common/config/main.php:55 (the config binding needs a real `use` header to
    // resolve, which this fixture deliberately does not carry).
  });

  it('lists the classes a trait is mixed into through the graph', async () => {
    const idx = index();
    await idx.sync();
    const result = await idx.descendants('app\\RangeTrait', { depth: 5, limit: 10, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.descendants.map((d) => d.qualifiedName)).toEqual(['app::Ranged']);
  });

  it('lists the behaviours attached to a class, and the classes a behaviour is attached to', async () => {
    const idx = index();
    await idx.sync();
    expect((await idx.hierarchyExtras('app\\WorkspaceModel')).behaviors).toEqual([
      expect.objectContaining({ behavior: 'CopyOldBehaviour' }),
    ]);
    expect((await idx.hierarchyExtras('app\\CopyOldBehaviour')).attachedTo).toEqual([
      expect.objectContaining({ owner: 'app::WorkspaceModel' }),
    ]);
  });
});
