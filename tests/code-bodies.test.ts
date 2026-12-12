import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { classSkeletonEntries, renderBody, signatureEntries, sliceBody } from '../src/code/code-bodies.js';
import { CodeIndex, type CodeHit } from '../src/code/code-index.js';

let root: string;
let dbPath: string;

/** A class with two methods whose bodies differ, so a skeleton can be told from a whole file. */
const PAYMENT = [
  '<?php',
  '',
  'abstract class Payment',
  '{',
  '    public function getAmount(): float',
  '    {',
  '        return $this->amount;',
  '    }',
  '',
  '    public function charge($card): void',
  '    {',
  '        $this->gateway->charge($card);',
  '    }',
  '}',
];

const WL_ABSTRACT = [
  '<?php',
  '',
  'namespace wl;',
  '',
  'abstract class AbstractType',
  '{',
  '    abstract public function bill(): void;',
  '}',
];

function write(rel: string, lines: string[]): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'));
}

function node(
  db: Database.Database,
  id: string,
  kind: string,
  name: string,
  qualified: string,
  file: string,
  from: number,
  to: number,
): void {
  db.prepare(
    `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, docstring, signature, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, kind, name, qualified, file, 'php', from, to, null, '', 100);
}

function edge(db: Database.Database, source: string, target: string, kind: string): void {
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run(source, target, kind);
}

function makeRepo(options: { inheritance?: boolean } = {}): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgbodies-'));
  fs.mkdirSync(path.join(root, '.codegraph'));
  write('src/Payment.php', PAYMENT);
  write('src/wl/AbstractType.php', WL_ABSTRACT);
  write('src/wl/Transactions.php', [
    '<?php',
    '',
    'namespace wl;',
    '',
    'class Transactions extends AbstractType',
    '{',
    '    public function bill(): void',
    '    {',
    '    }',
    '}',
  ]);
  write('src/wl/MainBilling.php', [
    '<?php',
    '',
    'namespace wl;',
    '',
    'class MainBilling extends AbstractType',
    '{',
    '    public function rules()',
    '    {',
    '        return [];',
    '    }',
    '}',
  ]);
  write('src/wl/PlanDiscount.php', [
    '<?php',
    '',
    'namespace wl;',
    '',
    'class PlanDiscount extends MainBilling',
    '{',
    '}',
  ]);
  write('src/user/AbstractType.php', ['<?php', '', 'namespace user;', '', 'abstract class AbstractType', '{', '}']);
  write('src/user/Stripe.php', ['<?php', '', 'namespace user;', '', 'class Stripe extends AbstractType', '{', '}']);
  write('src/IRange.php', ['<?php', '', 'namespace wl;', '', 'interface IRange', '{', '}']);
  write('src/TransactionRanges.php', [
    '<?php',
    '',
    'namespace wl;',
    '',
    'class TransactionRanges implements IRange',
    '{',
    '}',
  ]);

  dbPath = path.join(root, '.codegraph/codegraph.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT,
             start_line INT, end_line INT, docstring TEXT, signature TEXT, updated_at INT);
           CREATE VIRTUAL TABLE nodes_fts USING fts5(id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
           CREATE TABLE edges (id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INT, col INT, provenance TEXT);`);

  node(db, 'c1', 'class', 'Payment', 'app::Payment', 'src/Payment.php', 3, 14);
  node(db, 'm1', 'method', 'getAmount', 'app::Payment::getAmount', 'src/Payment.php', 5, 8);
  node(db, 'm2', 'method', 'charge', 'app::Payment::charge', 'src/Payment.php', 10, 13);

  node(db, 'wlabs', 'class', 'AbstractType', 'wl::AbstractType', 'src/wl/AbstractType.php', 5, 8);
  node(db, 'wlabs_m', 'method', 'bill', 'wl::AbstractType::bill', 'src/wl/AbstractType.php', 7, 7);
  node(db, 'wltrx', 'class', 'Transactions', 'wl::Transactions', 'src/wl/Transactions.php', 5, 10);
  node(db, 'wlmain', 'class', 'MainBilling', 'wl::MainBilling', 'src/wl/MainBilling.php', 5, 11);
  node(db, 'wlmain_m', 'method', 'rules', 'wl::MainBilling::rules', 'src/wl/MainBilling.php', 7, 10);
  node(db, 'wlplan', 'class', 'PlanDiscount', 'wl::PlanDiscount', 'src/wl/PlanDiscount.php', 5, 7);
  node(db, 'usabs', 'class', 'AbstractType', 'user::AbstractType', 'src/user/AbstractType.php', 5, 7);
  node(db, 'ustripe', 'class', 'Stripe', 'user::Stripe', 'src/user/Stripe.php', 5, 7);
  node(db, 'irange', 'interface', 'IRange', 'wl::IRange', 'src/IRange.php', 5, 7);
  node(db, 'ranges', 'class', 'TransactionRanges', 'wl::TransactionRanges', 'src/TransactionRanges.php', 5, 7);

  edge(db, 'c1', 'm1', 'contains');
  edge(db, 'c1', 'm2', 'contains');
  edge(db, 'm2', 'm1', 'calls');
  edge(db, 'wlabs', 'wlabs_m', 'contains');
  edge(db, 'wlmain', 'wlmain_m', 'contains');
  if (options.inheritance !== false) {
    edge(db, 'wltrx', 'wlabs', 'extends');
    edge(db, 'wlmain', 'wlabs', 'extends');
    edge(db, 'wlplan', 'wlmain', 'extends');
    edge(db, 'ustripe', 'usabs', 'extends');
    edge(db, 'ranges', 'irange', 'implements');
  }
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
}

function hit(id: string, kind: string, qualifiedName: string, file: string, line: number): CodeHit {
  return { id, qualifiedName, kind, file, line, score: 1, bm25Score: 0, vectorScore: 0, calledBy: 0 };
}

async function ready(): Promise<CodeIndex> {
  const index = new CodeIndex({ path: dbPath }, async () => undefined);
  await index.sync();
  return index;
}

beforeEach(() => makeRepo());
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// ── bodies: the pure layer ────────────────────────────────────────────────────────────

describe('renderBody', () => {
  const entries = [
    { line: 10, text: '  public function charge($card): void' },
    { line: 11, text: '  {' },
    { line: 12, text: '    $this->gateway->charge($card);' },
    { line: 13, text: '  }' },
  ];

  it('numbers lines and stops at a line boundary', () => {
    const block = renderBody(entries, { from: 10, to: 13 }, 10_000);
    expect(block.text.split('\n')).toEqual([
      '10:   public function charge($card): void',
      '11:   {',
      '12:     $this->gateway->charge($card);',
      '13:   }',
    ]);
    expect(block).toMatchObject({ from: 10, to: 13, truncated: false, omittedLines: 0 });
    expect(block.nextFrom).toBeUndefined();
  });

  it('says where to continue instead of cutting a line in half', () => {
    const block = renderBody(entries, { from: 10, to: 13 }, 60);
    expect(block.truncated).toBe(true);
    expect(block.to).toBeLessThan(13);
    expect(block.nextFrom).toBe(block.to + 1);
    expect(block.text).not.toContain('$card);\n'); // never a half statement
    expect(block.omittedLines).toBe(4 - block.text.split('\n').length);
  });

  it('keeps a prefix of a single line longer than the whole budget and marks it partial', () => {
    const block = renderBody([{ line: 1, text: 'x'.repeat(500) }], { from: 1, to: 1 }, 60);
    expect(block.partialLine).toBe(true);
    expect(block.text.length).toBeLessThanOrEqual(60);
    expect(block.nextFrom).toBe(1);
  });

  it('an empty budget yields an empty, truncated block that still names the span', () => {
    const block = renderBody(entries, { from: 10, to: 13 }, 0);
    expect(block).toMatchObject({ from: 10, text: '', truncated: true, omittedLines: 4 });
    expect(block.span).toEqual({ from: 10, to: 13 });
  });
});

describe('signatureEntries and sliceBody', () => {
  const lines = PAYMENT;

  it('takes a declaration up to its opening brace, not the body', () => {
    expect(signatureEntries(lines, 10, 13).map((e) => e.line)).toEqual([10, 11]);
    expect(signatureEntries(lines, 5, 8).map((e) => e.text)).toEqual([
      '    public function getAmount(): float',
      '    {',
    ]);
    expect(signatureEntries(lines, 3, 14).map((e) => e.line)).toEqual([3, 4]);
  });

  it('closes a one-line declaration on its semicolon', () => {
    expect(signatureEntries(WL_ABSTRACT, 7, 7).map((e) => e.line)).toEqual([7]);
  });

  it('slices the element range out of the file', () => {
    const block = sliceBody(lines, 5, 8, 10_000);
    expect(block).toMatchObject({ from: 5, to: 8, truncated: false });
    expect(block.text.startsWith('5:     public function getAmount(): float')).toBe(true);
    expect(block.text).toContain('7:         return $this->amount;');
  });
});

describe('classSkeletonEntries', () => {
  it('shows signatures of every member and bodies only of the members it is given', () => {
    const skeleton = classSkeletonEntries(
      PAYMENT,
      { startLine: 3, endLine: 14 },
      [
        { id: 'm1', startLine: 5, endLine: 8 },
        { id: 'm2', startLine: 10, endLine: 13 },
      ],
      new Map(),
    );
    const text = skeleton.map((e) => e.text).join('\n');
    expect(text).toContain('abstract class Payment');
    expect(text).toContain('public function getAmount');
    expect(text).toContain('public function charge');
    expect(text).not.toContain('return $this->amount;');
    expect(text).not.toContain('$this->gateway->charge');
  });

  it('includes the body of a member that is shown, and nothing else of the file', () => {
    const bodies = new Map([
      [
        'm2',
        [
          { line: 10, text: '    public function charge($card): void' },
          { line: 11, text: '    {' },
          { line: 12, text: '        $this->gateway->charge($card);' },
          { line: 13, text: '    }' },
        ],
      ],
    ]);
    const skeleton = classSkeletonEntries(
      PAYMENT,
      { startLine: 3, endLine: 14 },
      [
        { id: 'm1', startLine: 5, endLine: 8 },
        { id: 'm2', startLine: 10, endLine: 13 },
      ],
      bodies,
    );
    const text = skeleton.map((e) => e.text).join('\n');
    expect(text).toContain('$this->gateway->charge($card);');
    expect(text).not.toContain('return $this->amount;');
    expect(skeleton.map((e) => e.line)).toEqual([...skeleton.map((e) => e.line)].sort((a, b) => a - b));
  });
});

// ── bodies: through the index ─────────────────────────────────────────────────────────

describe('CodeIndex.attachBodies', () => {
  it('does nothing in mode none', async () => {
    const index = await ready();
    const hits = [hit('m1', 'method', 'app::Payment::getAmount', 'src/Payment.php', 5)];
    index.attachBodies(hits, 'none');
    expect(hits[0].body).toBeUndefined();
  });

  it('returns a method body with file line numbers', async () => {
    const index = await ready();
    const hits = [hit('m2', 'method', 'app::Payment::charge', 'src/Payment.php', 10)];
    index.attachBodies(hits, 'full', 5_000, 20_000);
    expect(hits[0].body).toMatchObject({ from: 10, to: 13, truncated: false, span: { from: 10, to: 13 } });
    expect(hits[0].body!.text).toContain('12:         $this->gateway->charge($card);');
  });

  it('honours the per-element budget and points at the continuation line', async () => {
    const index = await ready();
    const hits = [hit('m2', 'method', 'app::Payment::charge', 'src/Payment.php', 10)];
    index.attachBodies(hits, 'head', 100, 20_000);
    expect(hits[0].body!.truncated).toBe(true);
    expect(hits[0].body!.text.length).toBeLessThanOrEqual(100);
    expect(hits[0].body!.nextFrom).toBe(hits[0].body!.to + 1);
    expect(hits[0].body!.span).toEqual({ from: 10, to: 13 });
  });

  it('spends the answer budget in hit order and marks what it could not include', async () => {
    const index = await ready();
    const hits = [
      hit('m2', 'method', 'app::Payment::charge', 'src/Payment.php', 10),
      hit('c1', 'class', 'app::Payment', 'src/Payment.php', 3),
    ];
    index.attachBodies(hits, 'full', 5_000, 200);
    expect(hits[0].body!.text).not.toBe('');
    expect(hits[1].body).toMatchObject({ omitted: true, text: '', span: { from: 3, to: 14 } });
    expect(hits[1].body!.reason).toMatch(/budget/);
  });

  it('a class in full mode is a skeleton, not the file, and carries the body of a hit member', async () => {
    const index = await ready();
    const alone = [hit('c1', 'class', 'app::Payment', 'src/Payment.php', 3)];
    index.attachBodies(alone, 'full', 5_000, 8_000);
    expect(alone[0].body).toMatchObject({ skeleton: true, span: { from: 3, to: 14 } });
    expect(alone[0].body!.text).toContain('public function charge');
    expect(alone[0].body!.text).not.toContain('$this->gateway->charge');

    const withMember = [
      hit('c1', 'class', 'app::Payment', 'src/Payment.php', 3),
      hit('m2', 'method', 'app::Payment::charge', 'src/Payment.php', 10),
    ];
    index.attachBodies(withMember, 'full', 5_000, 20_000);
    expect(withMember[0].body!.text).toContain('$this->gateway->charge($card);');
    expect(withMember[0].body!.text).not.toContain('return $this->amount;');
  });

  it('reports a hit whose file is gone instead of inventing a body', async () => {
    const index = await ready();
    const hits = [hit('m1', 'method', 'app::Payment::getAmount', 'src/Gone.php', 5)];
    index.attachBodies(hits, 'full');
    expect(hits[0].body).toMatchObject({ omitted: true });
    expect(hits[0].body!.reason).toMatch(/not on disk/);
  });
});

// ── descendants ──────────────────────────────────────────────────────────────────────

describe('CodeIndex.descendants', () => {
  it('walks extends transitively and keeps the depth', async () => {
    const index = await ready();
    const result = await index.descendants('wl\\AbstractType', { depth: 10, limit: 50, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds.map((s) => s.qualifiedName)).toEqual(['wl::AbstractType']);
    expect(result.total).toBe(3);
    expect(result.descendants.map((d) => [d.qualifiedName, d.depth])).toEqual([
      ['wl::MainBilling', 1],
      ['wl::Transactions', 1],
      ['wl::PlanDiscount', 2],
    ]);
    expect(result.descendants.every((d) => d.relation === 'extends')).toBe(true);
    expect(result.descendants.find((d) => d.qualifiedName === 'wl::PlanDiscount')!.parent).toBe('wl::MainBilling');
  });

  it('a subclass that never calls its parent still appears (callers would lose it)', async () => {
    const index = await ready();
    const callers = await index.callers('MainBilling', 10, 5);
    expect(callers.callers.map((c) => c.qualifiedName)).not.toContain('wl::MainBilling');
    const result = await index.descendants('wl\\AbstractType', { depth: 10, limit: 50, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.descendants.map((d) => d.qualifiedName)).toContain('wl::MainBilling');
  });

  it('reports namesakes instead of merging them, and resolves once the namespace is given', async () => {
    const index = await ready();
    const ambiguous = await index.descendants('AbstractType', { depth: 10, limit: 50, includeBody: 'none' });
    expect(ambiguous).toMatchObject({ ambiguous: true, name: 'AbstractType' });
    if (!('ambiguous' in ambiguous)) throw new Error('expected ambiguity');
    expect(ambiguous.candidates.map((c) => c.qualifiedName).sort()).toEqual(['user::AbstractType', 'wl::AbstractType']);
    expect(ambiguous.hint).toMatch(/namespace/);

    const namespaced = await index.descendants('AbstractType', {
      depth: 10,
      namespace: 'wl',
      limit: 50,
      includeBody: 'none',
    });
    if ('ambiguous' in namespaced) throw new Error('unexpected ambiguity');
    expect(namespaced.seeds.map((s) => s.qualifiedName)).toEqual(['wl::AbstractType']);
    expect(namespaced.descendants.map((d) => d.qualifiedName)).not.toContain('user::Stripe');
  });

  it('marks the walk truncated when deeper levels exist, and honours depth', async () => {
    const index = await ready();
    const shallow = await index.descendants('wl\\AbstractType', { depth: 1, limit: 50, includeBody: 'none' });
    if ('ambiguous' in shallow) throw new Error('unexpected ambiguity');
    expect(shallow.total).toBe(2);
    expect(shallow.truncated).toBe(true);
    const deep = await index.descendants('wl\\AbstractType', { depth: 2, limit: 50, includeBody: 'none' });
    if ('ambiguous' in deep) throw new Error('unexpected ambiguity');
    expect(deep.truncated).toBe(false);
  });

  it('includes implementers of an interface and names the relation', async () => {
    const index = await ready();
    const result = await index.descendants('IRange', { depth: 10, namespace: 'wl', limit: 50, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.descendants).toEqual([
      expect.objectContaining({ qualifiedName: 'wl::TransactionRanges', relation: 'implements', depth: 1 }),
    ]);
  });

  it('caps the answer at limit but reports the real total', async () => {
    const index = await ready();
    const result = await index.descendants('wl\\AbstractType', { depth: 10, limit: 1, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.descendants).toHaveLength(1);
    expect(result.total).toBe(3);
  });

  it('says the index cannot answer when it carries no inheritance edges', async () => {
    fs.rmSync(root, { recursive: true, force: true });
    makeRepo({ inheritance: false });
    const index = await ready();
    const result = await index.descendants('wl\\AbstractType', { depth: 10, limit: 50, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds).toHaveLength(1);
    expect(result.descendants).toEqual([]);
    expect(result.unavailable).toMatch(/no extends\/implements edges/);
  });

  it('says so when nothing matches the name', async () => {
    const index = await ready();
    const result = await index.descendants('NoSuchClass', { depth: 10, limit: 50, includeBody: 'none' });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    expect(result.seeds).toEqual([]);
    expect(result.unavailable).toMatch(/no class or interface/);
  });

  it('attaches bodies of the descendants in the same budgeted way', async () => {
    const index = await ready();
    const result = await index.descendants('wl\\AbstractType', {
      depth: 10,
      limit: 50,
      includeBody: 'full',
      itemChars: 5_000,
      totalChars: 20_000,
    });
    if ('ambiguous' in result) throw new Error('unexpected ambiguity');
    const main = result.descendants.find((d) => d.qualifiedName === 'wl::MainBilling')!;
    expect(main.body!.text).toContain('class MainBilling extends AbstractType');
    expect(main.body!.text).toContain('public function rules()');
  });
});
