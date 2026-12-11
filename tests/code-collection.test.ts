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
