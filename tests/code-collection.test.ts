import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodegraphSource, isPureAccessor } from '../src/code/codegraph-source.js';
import { CodeIndex } from '../src/code/code-index.js';
import type { VectorSearchAdapter } from '../src/search/index.js';

let root: string;
let dbPath: string;

function makeRepo(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'src/Payment.php'),
    [
      'class Payment {',
      '  public function getAmount() {',
      '    return $this->amount;',
      '  }',
      '  public function isOverdue() { return $this->due < time(); }',
      '  public function charge($card) {',
      '    $this->gateway->charge($card, $this->amount);',
      '    $this->log("charged");',
      '  }',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(root, 'tests/PaymentTest.php'), 'class PaymentTest {\n}\n');
  dbPath = path.join(root, '.codegraph/codegraph.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE nodes (id TEXT, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');`);
  const add = db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  add.run('c1', 'class', 'Payment', 'app::Payment', 'src/Payment.php', 'php', 1, 10, 'Card payments', '', 100);
  add.run('m1', 'method', 'getAmount', 'app::Payment::getAmount', 'src/Payment.php', 'php', 2, 4, null, '', 100);
  add.run('m2', 'method', 'isOverdue', 'app::Payment::isOverdue', 'src/Payment.php', 'php', 5, 5, null, '', 100);
  add.run('m3', 'method', 'charge', 'app::Payment::charge', 'src/Payment.php', 'php', 6, 9, null, '', 100);
  add.run('t1', 'class', 'PaymentTest', 'tests::PaymentTest', 'tests/PaymentTest.php', 'php', 1, 2, null, '', 100);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.exec(`CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT)`);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)');
  for (const m of ['m1', 'm2', 'm3']) edge.run('c1', m, 'contains');
  edge.run('m3', 'm2', 'calls');
  db.close();
}

function touch(id: string, updatedAt: number): void {
  const db = new Database(dbPath);
  db.prepare('UPDATE nodes SET updated_at = ? WHERE id = ?').run(updatedAt, id);
  db.close();
}

function remove(id: string): void {
  const db = new Database(dbPath);
  db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
}

/** Fake embedder: vector = [has "pay"/"оплат", has "charge"/"списан"], normalised. */
function fakeAdapter(calls: string[][]): VectorSearchAdapter<unknown> {
  const vec = (t: string) => {
    const s = t.toLowerCase();
    const v = new Float32Array([/pay|оплат/.test(s) ? 1 : 0, /charge|списан/.test(s) ? 1 : 0, 0.1]);
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  return {
    search: async () => [],
    embed: async (texts: string[]) => {
      calls.push(texts);
      return texts.map(vec);
    },
  };
}

async function settle(index: CodeIndex): Promise<void> {
  await index.sync();
  for (let i = 0; i < 50 && index.status().encoded < index.status().symbols; i++) await new Promise((r) => setTimeout(r, 5));
}

beforeEach(makeRepo);
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('isPureAccessor', () => {
  it('drops only bodies that read or assign one property', () => {
    expect(isPureAccessor('function getA() {\n  return $this->a;\n}')).toBe(true);
    expect(isPureAccessor('function setA($a) {\n  $this->a = $a;\n  return $this;\n}')).toBe(true);
    expect(isPureAccessor('get total() {\n  return this.total;\n}')).toBe(true);
  });

  it('keeps short methods that carry logic, whatever their name', () => {
    expect(isPureAccessor('function isOverdue() { return $this->due < time(); }')).toBe(false);
    expect(isPureAccessor('function getRate() {\n  return $this->base * 1.2;\n}')).toBe(false);
    expect(isPureAccessor('function getUser() {\n  return User::findOne($this->userId);\n}')).toBe(false);
  });
});

describe('CodegraphSource', () => {
  it('skips accessors and excluded paths, keeps one-line logic, builds text from name, path and body', () => {
    const ids = new CodegraphSource({ path: dbPath }).symbols().map((s) => s.id).sort();
    expect(ids).toEqual(['c1', 'm2', 'm3']);
    const charge = new CodegraphSource({ path: dbPath }).symbols().find((s) => s.id === 'm3')!;
    expect(charge.text).toContain('app::Payment::charge');
    expect(charge.text).toContain('src/Payment.php:6 (method)');
    expect(charge.text).toContain('gateway->charge');
  });

  it('keeps accessors when skipTrivial is off and honours include', () => {
    expect(new CodegraphSource({ path: dbPath, skipTrivial: false }).symbols().map((s) => s.id)).toContain('m1');
    expect(new CodegraphSource({ path: dbPath, include: ['tests/'], exclude: [] }).symbols().map((s) => s.id)).toEqual(['t1']);
  });

  it('reports schema drift instead of failing', () => {
    expect(new CodegraphSource({ path: dbPath }).schemaProblems()).toEqual([]);
    const db = new Database(dbPath);
    db.exec('ALTER TABLE nodes DROP COLUMN updated_at');
    db.close();
    expect(new CodegraphSource({ path: dbPath }).schemaProblems()).toEqual(['nodes.updated_at']);
  });

  it('uses codegraph FTS as the lexical channel, filtered like the symbols', () => {
    const hits = new CodegraphSource({ path: dbPath }).lexical('Payment', 10).map((h) => h.id);
    expect(hits).toContain('c1');
    expect(hits).not.toContain('t1');
  });
});

describe('CodeIndex', () => {
  it('answers lexically before vectors exist and semantically once encoded', async () => {
    const calls: string[][] = [];
    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter(calls) as never);
    await settle(index);
    expect(index.status()).toMatchObject({ symbols: 3, encoded: 3, pending: 0, percent: 100 });
    expect(index.status().etaSeconds).toBeUndefined();
    const hits = await index.search('где списание оплаты', 3);
    // The class body also mentions charge, so both rank; the accessor and the test class never do.
    expect(hits.slice(0, 2).map((h) => h.qualifiedName).sort()).toEqual(['app::Payment', 'app::Payment::charge']);
    expect(hits.every((h) => h.file === 'src/Payment.php')).toBe(true);
  });

  it('re-encodes only changed symbols and drops deleted ones', async () => {
    const calls: string[][] = [];
    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter(calls) as never);
    await settle(index);
    const before = calls.flat().length;
    touch('m3', 200);
    remove('m2');
    await settle(index);
    expect(calls.flat().length - before).toBe(0); // text unchanged → vector reused
    expect(index.status()).toMatchObject({ symbols: 2, encoded: 2 });
  });

  it('keeps vectors on disk: a restart re-encodes nothing, a model change re-encodes all', async () => {
    const file = path.join(root, 'vectors.sqlite');
    const calls: string[][] = [];
    const first = new CodeIndex({ path: dbPath }, async () => fakeAdapter(calls) as never, file);
    await settle(first);
    const encoded = calls.flat().length;
    expect(encoded).toBe(3);

    const restarted = new CodeIndex({ path: dbPath }, async () => fakeAdapter(calls) as never, file);
    await settle(restarted);
    expect(calls.flat().length).toBe(encoded);
    expect(restarted.status()).toMatchObject({ symbols: 3, encoded: 3 });
    expect((await restarted.search('списание оплаты', 3)).length).toBeGreaterThan(0);

    const beforeSwitch = calls.flat().length; // includes the query embedding above
    const otherModel = async () => ({ ...fakeAdapter(calls), fingerprint: () => ({ model: 'other' }) }) as never;
    const switched = new CodeIndex({ path: dbPath }, otherModel, file);
    await settle(switched);
    expect(calls.flat().length).toBe(beforeSwitch + 3);
  });

  it('attaches graph neighbours to top hits and can expand by them', async () => {
    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);
    const prev = process.env.CODE_GRAPH;
    try {
      process.env.CODE_GRAPH = 'off';
      expect((await index.search('списание', 3)).every((h) => !h.related)).toBe(true);

      process.env.CODE_GRAPH = 'related';
      const charge = (await index.search('списание', 3)).find((h) => h.id === 'm3')!;
      expect(charge.related).toEqual([
        { relation: 'member_of', qualifiedName: 'app::Payment', file: 'src/Payment.php', line: 1 },
        { relation: 'calls', qualifiedName: 'app::Payment::isOverdue', file: 'src/Payment.php', line: 5 },
      ]);

      process.env.CODE_GRAPH = 'expand';
      // charge is the semantic hit; its class is a neighbour with its own match, so both stay on top.
      const expanded = await index.search('списание', 3);
      expect(expanded.slice(0, 2).map((h) => h.id).sort()).toEqual(['c1', 'm3']);
    } finally {
      if (prev === undefined) delete process.env.CODE_GRAPH;
      else process.env.CODE_GRAPH = prev;
    }
  });

  it('callers: finds the core by meaning and returns who calls into it, outside the core', async () => {
    fs.writeFileSync(path.join(root, 'src/Checkout.php'), 'class Checkout {\n  public function pay($cart) {\n    $this->payment->charge($cart->card);\n    $this->mailer->send();\n  }\n}\n');
    const db = new Database(dbPath);
    db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('c2', 'class', 'Checkout', 'shop::Checkout', 'src/Checkout.php', 'php', 1, 6, null, '', 300);
    db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('m4', 'method', 'pay', 'shop::Checkout::pay', 'src/Checkout.php', 'php', 2, 5, null, '', 300);
    db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('c2', 'm4', 'contains');
    db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m4', 'm3', 'calls');
    db.close();
    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);
    // One seed: the charge method (lifted to its class Payment); Checkout::pay calls it.
    const { seeds, callers } = await index.callers('списание', 10, 1);
    expect(seeds).toHaveLength(1);
    expect(callers.map((c) => c.qualifiedName)).toEqual(['shop::Checkout']);
    expect(callers[0]).toMatchObject({ links: 1, file: 'src/Checkout.php' });
    expect(callers[0].via[0]).toMatch(/^app::Payment/);
  });

  it('reports calls into each hit so dead-code candidates stand out', async () => {
    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);
    const byId = new Map((await index.search('Payment', 10)).map((h) => [h.id, h.calledBy]));
    expect(byId.get('m2')).toBe(1); // isOverdue is called by charge
    expect(byId.get('m3')).toBe(0); // nothing calls charge
    expect(byId.get('c1')).toBe(1); // a class counts calls into its members
  });
});

// ── callers: what a seed is worth ──────────────────────────────────────────────────────

describe('callers seed weights', () => {
  function write(rel: string, lines: string[]): void {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), lines.join('\n'));
  }

  /** One class with one method, its file written so `symbols()` has a body to read. */
  function addClass(id: string, name: string, doc: string | null): { cls: string; method: string } {
    const file = `src/${name}.php`;
    write(file, [`class ${name} {`, `  public function handle() {`, '    return 1;', '  }', '}']);
    const cls = id;
    const method = `${id}-m`;
    const db = new Database(dbPath);
    const add = db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    add.run(cls, 'class', name, `app::${name}`, file, 'php', 1, 5, doc, '', 500);
    add.run(method, 'method', 'handle', `app::${name}::handle`, file, 'php', 2, 5, null, '', 500);
    db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run(cls, method, 'contains');
    db.close();
    return { cls, method };
  }

  function call(from: string, to: string): void {
    const db = new Database(dbPath);
    db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run(from, to, 'calls');
    db.close();
  }

  function withEnv(name: string, value: string | undefined): () => void {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return () => {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    };
  }

  it('keeps a hub used by everyone from crowding out the topic it is only a seed for', async () => {
    const hub = addClass('hub', 'Hub', 'payment hub');
    const narrow = addClass('narrow', 'Narrow', 'payment narrow');
    for (let i = 0; i < 30; i++) {
      const user = addClass(`u${i}`, `User${i}`, null);
      call(user.method, hub.method);
      call(user.method, hub.method);
    }
    const buyer = addClass('buyer', 'Buyer', null);
    call(buyer.method, narrow.method);
    // A realistic class count: rarity is measured against the whole index, not the fixture.
    const db = new Database(dbPath);
    const filler = db.prepare('INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (let i = 0; i < 200; i++) filler.run(`f${i}`, 'class', `Filler${i}`, `app::Filler${i}`, 'src/Payment.php', 'php', 1, 1, null, '', 500);
    db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.close();

    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);

    const restore = withEnv('CODE_CALLERS_HUB_THRESHOLD', '10');
    try {
      const weighted = await index.callers('payment', 10, 5);
      expect(weighted.callers[0].id).toBe(buyer.cls);
      expect(weighted.total).toBe(31);
      expect(weighted.hubs).toEqual([{ id: hub.cls, qualifiedName: 'app::Hub', users: 30 }]);
      const hubSeed = weighted.seeds.find((s) => s.id === hub.cls)!;
      const narrowSeed = weighted.seeds.find((s) => s.id === narrow.cls)!;
      expect(hubSeed.weight).toBeLessThan(narrowSeed.weight);
      expect(hubSeed.users).toBe(30);

      const off = withEnv('CODE_CALLERS_SEED_WEIGHT', 'off');
      const plain = await index.callers('payment', 10, 5);
      expect(plain.callers[0].id).not.toBe(buyer.cls);
      off();
    } finally {
      restore();
    }
  });

  it('gives a class the query names its full weight, and does not take a substring for the name', async () => {
    const space = addClass('space', 'Space', null);
    const workspace = addClass('workspace', 'Workspace', 'payment workspace');
    const user = addClass('wsuser', 'WorkspaceUser', null);
    call(user.method, workspace.method);
    const db = new Database(dbPath);
    db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.close();

    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);

    const named = await index.callers('Workspace', 5, 5);
    const workspaceSeed = named.seeds.find((s) => s.id === workspace.cls)!;
    expect(workspaceSeed).toMatchObject({ weight: 1, explicit: true });
    // `Space` sits inside the word `Workspace`; only a whole-token match may claim the weight.
    expect(named.seeds.find((s) => s.id === space.cls)?.explicit).toBeUndefined();

    const own = await index.callers('Space', 5, 5);
    expect(own.seeds.find((s) => s.id === space.cls)?.explicit).toBe(true);
  });

  it('multi-seed bonus: touching three seeds outranks repeating one call', async () => {
    const db = new Database(dbPath);
    db.exec(`DELETE FROM nodes; DELETE FROM edges; INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.close();
    const strong = addClass('alpha', 'PaymentAlpha', 'payment');
    const beta = addClass('beta', 'Beta', 'payment');
    const gamma = addClass('gamma', 'Gamma', 'payment');
    const delta = addClass('delta', 'Delta', 'payment');
    const narrow = addClass('narrow', 'Narrow', null);
    const broad = addClass('broad', 'Broad', null);
    for (let i = 0; i < 3; i++) call(narrow.method, strong.method);
    call(broad.method, beta.method);
    call(broad.method, gamma.method);
    call(broad.method, delta.method);

    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);

    const off = withEnv('CODE_CALLERS_MULTI_SEED_BETA', '0');
    try {
      const plain = await index.callers('payment', 10, 5);
      expect(plain.callers[0].id).toBe(narrow.cls);
      const on = withEnv('CODE_CALLERS_MULTI_SEED_BETA', '2');
      try {
        const boosted = await index.callers('payment', 10, 5);
        expect(boosted.callers[0].id).toBe(broad.cls);
      } finally {
        on();
      }
    } finally {
      off();
    }
  });

  it('adds the named class to the core when meaning alone would not find it', async () => {
    const ledger = addClass('ledger', 'Ledger', null);
    const user = addClass('ledgeruser', 'LedgerUser', null);
    call(user.method, ledger.method);
    const db = new Database(dbPath);
    db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.close();

    const index = new CodeIndex({ path: dbPath }, async () => fakeAdapter([]) as never);
    await settle(index);

    const result = await index.callers('оплата Ledger', 5, 1);
    expect(result.seeds.find((s) => s.id === ledger.cls)).toMatchObject({ weight: 1, explicit: true });
    expect(result.callers.map((c) => c.id)).toContain(user.cls);
  });
});

// ── project rules: the overlay edges codegraph cannot see ──────────────────────────────

describe('project rules', () => {
  let rulesRoot: string;
  let rulesDb: string;
  let edgesFile: string;
  let updatedAt = 1000;

  function makeRulesRepo(): void {
    rulesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cgrules-'));
    fs.mkdirSync(path.join(rulesRoot, '.codegraph'));
    fs.mkdirSync(path.join(rulesRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(rulesRoot, 'config'), { recursive: true });
    rulesDb = path.join(rulesRoot, '.codegraph/codegraph.db');
    edgesFile = path.join(rulesRoot, 'edges.sqlite');
    const db = new Database(rulesDb);
    db.exec(`CREATE TABLE nodes (id TEXT, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
               start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT);
             CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
             CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);
             CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, language TEXT NOT NULL);`);
    db.close();
  }

  /** Writes a file, bumps its hash and indexes the classes and methods it declares. */
  function writePhp(rel: string, content: string): void {
    const full = path.join(rulesRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const db = new Database(rulesDb);
    updatedAt += 1;
    const hash = `${rel}:${updatedAt}`;
    db.prepare('INSERT OR REPLACE INTO files (path, content_hash, language) VALUES (?, ?, ?)').run(rel, hash, 'php');
    // codegraph reindexes a file wholesale: its nodes and the edges that pointed at them go first.
    db.prepare('DELETE FROM nodes WHERE file_path = ?').run(rel);
    db.exec('DELETE FROM edges WHERE source NOT IN (SELECT id FROM nodes) OR target NOT IN (SELECT id FROM nodes)');
    const lines = content.split('\n');
    const ns = /namespace\s+([\w\\]+);/.exec(content)?.[1] ?? '';
    const node = db.prepare('INSERT OR REPLACE INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const edge = db.prepare('INSERT OR REPLACE INTO edges (source, target, kind) VALUES (?, ?, ?)');
    const classRe = /^(?:final\s+|abstract\s+)?(class|interface|trait)\s+(\w+)/;
    const fnRe = /^\s*(?:public\s+|protected\s+|private\s+)?(?:static\s+)?function\s+(\w+)/;
    let owner: { id: string; qn: string } | undefined;
    for (let i = 0; i < lines.length; i++) {
      const cls = classRe.exec(lines[i]);
      if (cls) {
        const qn = ns ? `${ns}::${cls[2]}` : cls[2];
        const id = `class:${rel}:${cls[2]}`;
        node.run(id, cls[1], cls[2], qn, rel, 'php', i + 1, lines.length, null, '', updatedAt);
        owner = { id, qn };
        continue;
      }
      const fn = fnRe.exec(lines[i]);
      if (!fn || !owner) continue;
      let end = i;
      while (end + 1 < lines.length && !(lines[end].trim() === '}' && end > i)) end++;
      const id = `method:${rel}:${owner.qn}:${fn[1]}`;
      node.run(id, 'method', fn[1], `${owner.qn}::${fn[1]}`, rel, 'php', i + 1, end + 1, null, '', updatedAt);
      edge.run(owner.id, id, 'contains');
    }
    db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
    db.close();
  }

  function call(from: string, to: string): void {
    const db = new Database(rulesDb);
    db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run(from, to, 'calls');
    db.close();
  }

  function buildYiiFixtures(): void {
    writePhp(
      'src/IQueue.php',
      ['<?php', 'namespace app;', '', 'interface IQueue', '{', '    public function push($job);', '}'].join('\n'),
    );
    writePhp(
      'src/YiiQueue.php',
      ['<?php', 'namespace app;', '', 'class YiiQueue implements IQueue', '{', '    public function push($job)', '    {', '        return $job;', '    }', '}'].join('\n'),
    );
    writePhp(
      'src/Facade.php',
      ['<?php', 'namespace app;', '', 'class Facade', '{', '    public function run($job)', '    {', '        $this->queue->push($job);', '    }', '}'].join('\n'),
    );
    writePhp(
      'src/DiModule.php',
      ['<?php', 'namespace app;', '', 'use app\\YiiQueue as Queue;', '', 'class DiModule', '{', '    public function bootstrap($app)', '    {', '        \\Yii::$container->set(IQueue::class, Queue::class);', '    }', '}'].join('\n'),
    );
    writePhp(
      'src/ICache.php',
      ['<?php', 'namespace app;', '', 'interface ICache', '{', '    public function get($key);', '}'].join('\n'),
    );
    writePhp(
      'src/ArrayCache.php',
      ['<?php', 'namespace app;', '', 'class ArrayCache implements ICache', '{', '    public function get($key)', '    {', '        return $key;', '    }', '}'].join('\n'),
    );
    writePhp(
      'src/CacheUser.php',
      ['<?php', 'namespace app;', '', 'class CacheUser', '{', '    public function read($key)', '    {', '        return $this->cache->get($key);', '    }', '}'].join('\n'),
    );
    writePhp('src/Store.php', ['<?php', 'namespace app;', '', 'class Store', '{', '    public function put($value)', '    {', '        return $value;', '    }', '}'].join('\n'));
    writePhp('src/OwnLog.php', ['<?php', 'namespace app;', '', 'class OwnLog', '{', '    public function write($value)', '    {', '        return $value;', '    }', '}'].join('\n'));
    writePhp(
      'src/Consumer.php',
      ['<?php', 'namespace app;', '', 'class Consumer', '{', '    public function save($value)', '    {', '        \\Yii::$app->store->put($value);', '        \\Yii::$app->log->write($value);', '    }', '}'].join('\n'),
    );
    writePhp(
      'config/main.php',
      [
        '<?php',
        '',
        'return [',
        "    'components' => [",
        "        'store' => ['class' => app\\Store::class],",
        "        'log' => ['class' => app\\OwnLog::class],",
        '    ],',
        '    // A factory map: class names on both sides, but not a container binding.',
        "    'routes' => [",
        '        app\\ICache::class => app\\ArrayCache::class,',
        '    ],',
        "    'container' => [",
        "        'definitions' => [",
        '            app\\ICache::class => app\\ArrayCache::class,',
        '        ],',
        '    ],',
        '];',
      ].join('\n'),
    );
    writePhp(
      'src/TouchBehavior.php',
      [
        '<?php',
        'namespace app;',
        '',
        'class TouchBehavior',
        '{',
        '    public function events()',
        '    {',
        "        return ['beforeInsert' => 'beforeInsert'];",
        '    }',
        '',
        '    public function beforeInsert()',
        '    {',
        '        return true;',
        '    }',
        '',
        '    public function touch()',
        '    {',
        '        return true;',
        '    }',
        '}',
      ].join('\n'),
    );
    writePhp(
      'src/Owner.php',
      [
        '<?php',
        'namespace app;',
        '',
        'class Owner',
        '{',
        '    public function behaviors(): array',
        '    {',
        '        return [',
        "            ['class' => TouchBehavior::class],",
        '        ];',
        '    }',
        '',
        '    public function run()',
        '    {',
        '        $this->touch();',
        '    }',
        '}',
      ].join('\n'),
    );
    writePhp('src/Handler.php', ['<?php', 'namespace app;', '', 'class Handler', '{', '    public function handle()', '    {', '        return true;', '    }', '}'].join('\n'));
    writePhp(
      'src/Registry.php',
      ['<?php', 'namespace app;', '', 'class Registry', '{', '    public function map()', '    {', "        return [Handler::class => 'handler'];", '    }', '}'].join('\n'),
    );
    writePhp(
      'src/Broken.php',
      ['<?php', 'namespace app;', '', 'class Broken', '{', '    public function ref()', '    {', '        return Missing::class;', '    }', '}'].join('\n'),
    );
    call('method:src/Facade.php:app::Facade:run', 'method:src/IQueue.php:app::IQueue:push');
    call('method:src/CacheUser.php:app::CacheUser:read', 'method:src/ICache.php:app::ICache:get');
  }

  function rulesIndex(rules?: Record<string, unknown>): CodeIndex {
    return new CodeIndex({ path: rulesDb, ...(rules ? { rules } : {}) } as never, async () => undefined, undefined, edgesFile);
  }

  async function searchHit(index: CodeIndex, query: string, qualifiedName: string) {
    const hits = await index.search(query, 10);
    return hits.find((h) => h.qualifiedName === qualifiedName);
  }

  beforeEach(() => {
    makeRulesRepo();
    buildYiiFixtures();
  });
  afterEach(() => fs.rmSync(rulesRoot, { recursive: true, force: true }));

  it('adds no edges at all without rules', async () => {
    const index = rulesIndex();
    await index.sync();
    expect(index.status().rules).toBeUndefined();
    expect((await searchHit(index, 'YiiQueue', 'app::YiiQueue'))?.calledBy).toBe(0);
  });

  it('reads container bindings from code and from config, and only from container.definitions', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    const rules = index.status().rules!;
    expect(rules.bindings.resolved).toBe(2);
    // IQueue::push → YiiQueue::push and ICache::get → ArrayCache::get; the `routes` array adds nothing.
    expect(rules.byKind.implements_call).toBe(2);
    // Two users: the DI wiring names YiiQueue::class, and the facade reaches it through IQueue.
    expect((await searchHit(index, 'YiiQueue', 'app::YiiQueue'))?.calledBy).toBe(2);
    expect((await searchHit(index, 'ArrayCache', 'app::ArrayCache'))?.calledBy).toBe(1);
  });

  it('resolves a short name through `use … as` and counts a name it cannot resolve', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    const rules = index.status().rules!;
    // DiModule binds `Queue::class`, which is `app\YiiQueue` through the alias.
    expect(rules.bindings.resolved).toBe(2);
    expect(rules.skipped).toBeGreaterThan(0);
    expect(rules.classRefs.resolved).toBeLessThan(rules.classRefs.matched);
  });

  it('attaches behaviours, links their event handlers and their methods to the owner', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    const rules = index.status().rules!;
    expect(rules.behavior.resolved).toBe(1);
    expect(rules.byKind.attaches).toBe(1);
    // Two: the `events()` handler and `$this->touch()`, which only the behaviour declares.
    expect(rules.byKind.behavior_call).toBe(2);
    const { callers } = await index.callers('TouchBehavior', 10, 1);
    expect(callers.map((c) => c.qualifiedName)).toContain('app::Owner');
  });

  it('gives a custom component an edge and drops a stop-listed one', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    const rules = index.status().rules!;
    expect(rules.byKind.component_call).toBe(1);
    const store = rules.components.find((c) => c.name === 'store');
    expect(store).toMatchObject({ class: 'app\\Store', edges: 1 });
    const log = rules.components.find((c) => c.name === 'log');
    expect(log?.edges ?? 0).toBe(0);
  });

  it('counts a class-name reference as a user of the class', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    expect((await searchHit(index, 'Handler', 'app::Handler'))?.calledBy).toBe(1);
  });

  it('re-derives edges for a changed file and drops its stale ones', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    expect((await searchHit(index, 'YiiQueue', 'app::YiiQueue'))?.calledBy).toBe(2);

    writePhp(
      'src/Facade.php',
      ['<?php', 'namespace app;', '', 'class Facade', '{', '    public function run($job)', '    {', '        return $job;', '    }', '}'].join('\n'),
    );
    await index.sync();
    expect(index.status().rules!.scanned).toBe(1);
    // The DI wiring still references the class; the call through the interface is gone.
    expect((await searchHit(index, 'YiiQueue', 'app::YiiQueue'))?.calledBy).toBe(1);
    expect(index.status().rules!.byKind.implements_call).toBe(2);
  });

  it('binds through a DI closure that returns `new`, and counts the form separately', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    writePhp('src/IMailer.php', ['<?php', 'namespace app;', '', 'interface IMailer', '{', '    public function send($to);', '}'].join('\n'));
    writePhp('src/YiiMailer.php', ['<?php', 'namespace app;', '', 'class YiiMailer implements IMailer', '{', '    public function send($to)', '    {', '        return $to;', '    }', '}'].join('\n'));
    writePhp('src/INotifier.php', ['<?php', 'namespace app;', '', 'interface INotifier', '{', '    public function notify($to);', '}'].join('\n'));
    writePhp('src/MailNotifier.php', ['<?php', 'namespace app;', '', 'class MailNotifier implements INotifier', '{', '    public function notify($to)', '    {', '        return $to;', '    }', '}'].join('\n'));
    writePhp('src/SmsNotifier.php', ['<?php', 'namespace app;', '', 'class SmsNotifier implements INotifier', '{', '    public function notify($to)', '    {', '        return $to;', '    }', '}'].join('\n'));
    writePhp('src/MailUser.php', ['<?php', 'namespace app;', '', 'class MailUser', '{', '    public function write($to)', '    {', '        return $this->mailer->send($to);', '    }', '}'].join('\n'));
    writePhp(
      'src/Bindings.php',
      [
        '<?php',
        'namespace app;',
        '',
        'class Bindings',
        '{',
        '    public function register($container)',
        '    {',
        '        $container->setSingleton(IMailer::class, function () {',
        '            return new YiiMailer();',
        '        });',
        '        $container->set(INotifier::class, function ($flag) {',
        '            if ($flag) {',
        '                return new MailNotifier();',
        '            }',
        '            return new SmsNotifier();',
        '        });',
        '        $container->set(ICache::class, new ArrayCache());',
        '        $container->set(ILazy::class, function () {',
        '            return makeThing();',
        '        });',
        '    }',
        '}',
      ].join('\n'),
    );
    call('method:src/MailUser.php:app::MailUser:write', 'method:src/IMailer.php:app::IMailer:send');
    await index.sync();
    const rules = index.status().rules!;
    // Three classes built by closures resolve; the one that returns a call is skipped, not guessed.
    expect(rules.bindings.closure).toBe(3);
    expect(rules.bindings.new).toBe(1);
    expect(rules.byKind.implements_call).toBe(5);
    expect((await searchHit(index, 'YiiMailer', 'app::YiiMailer'))?.calledBy).toBe(1);
  });

  it('counts any use of a component name, not only a method call', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    writePhp(
      'src/Consumer.php',
      [
        '<?php',
        'namespace app;',
        '',
        'class Consumer',
        '{',
        '    public function save($value)',
        '    {',
        '        \\Yii::$app->store->put($value);',
        '        \\Yii::$app->log->write($value);',
        '        $store = \\Yii::$app->store;',
        '        $same = \\Yii::$app->get(\'store\');',
        '        return [$store, $same];',
        '    }',
        '}',
      ].join('\n'),
    );
    await index.sync();
    const rules = index.status().rules!;
    // One `calls` edge and one `uses` edge for the same holder: the store keeps them apart and the
    // second property reference adds nothing.
    expect(rules.byKind.component_call).toBe(1);
    expect(rules.byKind.component_ref).toBe(1);
    expect(rules.components.find((c) => c.name === 'store')).toMatchObject({ class: 'app\\Store', edges: 2 });
    // `log` is stop-listed, so its call and its reference both stay out.
    expect(rules.components.find((c) => c.name === 'log')?.edges ?? 0).toBe(0);
    expect((await searchHit(index, 'Store', 'app::Store'))?.calledBy).toBe(1);
  });

  it('applies the stop-list to a runtime component map too, with allow as the way back', async () => {
    const denied = rulesIndex({ preset: 'yii2', componentsMap: { store: 'app\\Store' }, componentsDeny: ['store'] });
    await denied.sync();
    expect(denied.status().rules!.byKind.component_call ?? 0).toBe(0);

    const allowed = rulesIndex({
      preset: 'yii2',
      componentsMap: { store: 'app\\Store' },
      componentsDeny: ['store'],
      componentsAllow: ['store'],
    });
    await allowed.sync();
    expect(allowed.status().rules!.byKind.component_call).toBe(1);
  });

  it('reports how many edges each rule kind produced', async () => {
    const index = rulesIndex({ preset: 'yii2' });
    await index.sync();
    const rules = index.status().rules!;
    expect(rules.edges).toBe(
      Object.values(rules.byKind).reduce((a, b) => a + b, 0),
    );
    expect(rules.lastScanMs).toBeGreaterThanOrEqual(0);
    expect(rules.files).toBeGreaterThan(0);
  });
});
