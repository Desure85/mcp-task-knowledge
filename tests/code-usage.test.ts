import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodeIndex, type CodeHit } from '../src/code/code-index.js';
import {
  accessorProperty,
  countArrows,
  countQuoted,
  finalizeUsage,
  isTestFile,
  newTally,
  NO_PROD_USAGE_NOTE,
} from '../src/code/code-usage.js';

let root: string;
let dbPath: string;

const FILES: Record<string, string[]> = {
  'src/Fixed.php': [
    '<?php',
    '',
    'class Fixed',
    '{',
    '    const RATE = 1;',
    '    private $_amount;',
    '    public static function getFinalAmount(): float',
    '    {',
    '        return 1.0;',
    '    }',
    '    public function getAmount(): float',
    '    {',
    '        return $this->_amount * 2.0;',
    '    }',
    '}',
  ],
  'src/TestsOnly.php': [
    '<?php',
    '',
    'class TestsOnly',
    '{',
    '    public static function getFinalAmount(): float',
    '    {',
    '        return 2.0;',
    '    }',
    '}',
  ],
  'src/Other.php': [
    '<?php',
    '',
    'class Other',
    '{',
    '    const LIMIT = 10;',
    '    public function getSecret(): string',
    '    {',
    '        return "";',
    '    }',
    '    public function getLabel(): string',
    '    {',
    '        return "";',
    '    }',
    '}',
  ],
  'src/StaticOnly.php': [
    '<?php',
    '',
    'class StaticOnly',
    '{',
    '    public static function getName(): string',
    '    {',
    '        return "";',
    '    }',
    '}',
  ],
  'src/Plain.php': [
    '<?php',
    '',
    'class Plain',
    '{',
    '    public $total = 0;',
    '    public function getTotal(): float',
    '    {',
    '        return $this->total * 1.0;',
    '    }',
    '}',
  ],
  'src/ViewOnly.php': [
    '<?php',
    '',
    'class ViewOnly',
    '{',
    '    public function getCaption(): string',
    '    {',
    '        return "";',
    '    }',
    '}',
  ],
  'src/Caller.php': [
    '<?php',
    '',
    'class Caller',
    '{',
    '    public function run($fixed, $other, $plain, $static)',
    '    {',
    '        $sum   = Fixed::getFinalAmount();',
    '        $fee   = $fixed->amount;',
    '        $label = [$other, "getLabel"];',
    '        $real  = $plain->total;',
    '        $name  = $static->name;',
    '        $rate  = Fixed::RATE;',
    '        return [$sum, $fee, $label, $real, $name, $rate];',
    '    }',
    '}',
  ],
  'tests/FixedCest.php': [
    '<?php',
    '',
    'class FixedCest',
    '{',
    '    public function testAmounts($fixed)',
    '    {',
    '        $sum = TestsOnly::getFinalAmount();',
    '        $fee = $fixed->amount;',
    '        return [$sum, $fee];',
    '    }',
    '}',
  ],
  'tests/OtherCest.php': [
    '<?php',
    '',
    'class OtherCest',
    '{',
    '    public function testSecret($other)',
    '    {',
    '        return $other->secret;',
    '    }',
    '}',
  ],
  'backend/views/site/index.php': ['<?php', '', 'echo $model->caption;'],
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
  { id: 'c_fixed', kind: 'class', name: 'Fixed', qualified: 'app::Fixed', file: 'src/Fixed.php', from: 3, to: 15 },
  {
    id: 'k_rate',
    kind: 'constant',
    name: 'RATE',
    qualified: 'app::Fixed::RATE',
    file: 'src/Fixed.php',
    from: 5,
    to: 5,
  },
  {
    id: 'f_amount',
    kind: 'field',
    name: '_amount',
    qualified: 'app::Fixed::_amount',
    file: 'src/Fixed.php',
    from: 6,
    to: 6,
  },
  {
    id: 'm_final',
    kind: 'method',
    name: 'getFinalAmount',
    qualified: 'app::Fixed::getFinalAmount',
    file: 'src/Fixed.php',
    from: 7,
    to: 10,
    isStatic: true,
  },
  {
    id: 'm_amount',
    kind: 'method',
    name: 'getAmount',
    qualified: 'app::Fixed::getAmount',
    file: 'src/Fixed.php',
    from: 11,
    to: 14,
  },

  {
    id: 'c_tests',
    kind: 'class',
    name: 'TestsOnly',
    qualified: 'app::TestsOnly',
    file: 'src/TestsOnly.php',
    from: 3,
    to: 9,
  },
  {
    id: 'm_tests_final',
    kind: 'method',
    name: 'getFinalAmount',
    qualified: 'app::TestsOnly::getFinalAmount',
    file: 'src/TestsOnly.php',
    from: 5,
    to: 8,
    isStatic: true,
  },

  { id: 'c_other', kind: 'class', name: 'Other', qualified: 'app::Other', file: 'src/Other.php', from: 3, to: 14 },
  {
    id: 'k_limit',
    kind: 'constant',
    name: 'LIMIT',
    qualified: 'app::Other::LIMIT',
    file: 'src/Other.php',
    from: 5,
    to: 5,
  },
  {
    id: 'm_secret',
    kind: 'method',
    name: 'getSecret',
    qualified: 'app::Other::getSecret',
    file: 'src/Other.php',
    from: 6,
    to: 9,
  },
  {
    id: 'm_label',
    kind: 'method',
    name: 'getLabel',
    qualified: 'app::Other::getLabel',
    file: 'src/Other.php',
    from: 10,
    to: 13,
  },

  {
    id: 'c_static',
    kind: 'class',
    name: 'StaticOnly',
    qualified: 'app::StaticOnly',
    file: 'src/StaticOnly.php',
    from: 3,
    to: 9,
  },
  {
    id: 'm_static_name',
    kind: 'method',
    name: 'getName',
    qualified: 'app::StaticOnly::getName',
    file: 'src/StaticOnly.php',
    from: 5,
    to: 8,
    isStatic: true,
  },

  { id: 'c_plain', kind: 'class', name: 'Plain', qualified: 'app::Plain', file: 'src/Plain.php', from: 3, to: 11 },
  {
    id: 'f_plain_total',
    kind: 'field',
    name: 'total',
    qualified: 'app::Plain::total',
    file: 'src/Plain.php',
    from: 5,
    to: 5,
  },
  {
    id: 'm_plain_total',
    kind: 'method',
    name: 'getTotal',
    qualified: 'app::Plain::getTotal',
    file: 'src/Plain.php',
    from: 6,
    to: 9,
  },

  {
    id: 'c_view',
    kind: 'class',
    name: 'ViewOnly',
    qualified: 'app::ViewOnly',
    file: 'src/ViewOnly.php',
    from: 3,
    to: 9,
  },
  {
    id: 'm_view',
    kind: 'method',
    name: 'getCaption',
    qualified: 'app::ViewOnly::getCaption',
    file: 'src/ViewOnly.php',
    from: 5,
    to: 8,
  },

  { id: 'c_caller', kind: 'class', name: 'Caller', qualified: 'app::Caller', file: 'src/Caller.php', from: 3, to: 15 },
  { id: 'm_run', kind: 'method', name: 'run', qualified: 'app::Caller::run', file: 'src/Caller.php', from: 5, to: 14 },

  {
    id: 'c_fixed_cest',
    kind: 'class',
    name: 'FixedCest',
    qualified: 'tests::FixedCest',
    file: 'tests/FixedCest.php',
    from: 3,
    to: 11,
  },
  {
    id: 'm_fixed_cest',
    kind: 'method',
    name: 'testAmounts',
    qualified: 'tests::FixedCest::testAmounts',
    file: 'tests/FixedCest.php',
    from: 5,
    to: 10,
  },
  {
    id: 'c_other_cest',
    kind: 'class',
    name: 'OtherCest',
    qualified: 'tests::OtherCest',
    file: 'tests/OtherCest.php',
    from: 3,
    to: 9,
  },
  {
    id: 'm_other_cest',
    kind: 'method',
    name: 'testSecret',
    qualified: 'tests::OtherCest::testSecret',
    file: 'tests/OtherCest.php',
    from: 5,
    to: 8,
  },
];

function makeRepo(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgusage-'));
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
  for (const n of NODES)
    add.run(n.id, n.kind, n.name, n.qualified, n.file, 'php', n.from, n.to, null, '', 100, n.isStatic ? 1 : 0);
  const edge = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)');
  for (const n of NODES.filter((x) => x.kind === 'method' || x.kind === 'constant' || x.kind === 'field')) {
    const owner = NODES.find(
      (x) => x.kind === 'class' && x.qualified === n.qualified.slice(0, n.qualified.lastIndexOf('::')),
    );
    if (owner) edge.run(owner.id, n.id, 'contains');
  }
  // prod: Caller calls the static method, reads properties and the constant, imports two classes
  edge.run('m_run', 'm_final', 'calls');
  edge.run('m_run', 'k_rate', 'references');
  edge.run('m_run', 'c_caller', 'contains');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_run', 'c_fixed', 'imports');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_run', 'c_other', 'imports');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_run', 'c_plain', 'imports');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_run', 'c_static', 'imports');
  // tests only: a static call and a magic read
  edge.run('m_fixed_cest', 'm_tests_final', 'calls');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_fixed_cest', 'c_fixed', 'references');
  db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('m_other_cest', 'c_other', 'references');
  const file = db.prepare('INSERT INTO files (path, language, modified_at) VALUES (?, ?, ?)');
  for (const rel of Object.keys(FILES)) file.run(rel, 'php', 1);
  db.exec(`INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')`);
  db.close();
}

function hit(id: string, kind: string, qualifiedName: string, file: string, line: number): CodeHit {
  return { id, qualifiedName, kind, file, line, score: 1, bm25Score: 0, vectorScore: 0, calledBy: 0 };
}

async function ready(): Promise<CodeIndex> {
  const index = new CodeIndex(
    {
      path: dbPath,
      kinds: ['class', 'interface', 'trait', 'enum', 'method', 'function', 'constant', 'field', 'property'],
    },
    async () => undefined,
  );
  await index.sync();
  return index;
}

async function usageOf(id: string, kind: string, qn: string, file: string, line: number) {
  const index = await ready();
  const hits = [hit(id, kind, qn, file, line)];
  index.attachUsage(hits);
  return hits[0]!.usage!;
}

beforeEach(makeRepo);
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('usage helpers', () => {
  it('classifies test files by directory and by name', () => {
    expect(isTestFile('tests/unit/foo/BarCest.php')).toBe(true);
    expect(isTestFile('common/io/X/_tests/action.php')).toBe(false);
    expect(isTestFile('common/models/CardTest.php')).toBe(true);
    expect(isTestFile('common/models/Card.php')).toBe(false);
    expect(isTestFile('contest/Card.php')).toBe(false);
  });

  it('maps accessors to the property Yii2 __get would read', () => {
    expect(accessorProperty('getItems')).toBe('items');
    expect(accessorProperty('setUserId')).toBe('userId');
    expect(accessorProperty('getUserID')).toBe('userID');
    expect(accessorProperty('get')).toBeNull();
    expect(accessorProperty('getter')).toBeNull();
    expect(accessorProperty('calculate')).toBeNull();
  });

  it('counts only whole-name arrows and exact quoted names', () => {
    const text = '$a->items; $b->itemsCount; $c-> items; ["items", \'items\', "itemsExtra"]';
    expect(countArrows(text, 'items')).toBe(2);
    expect(countQuoted(text, 'items')).toBe(2);
  });

  it('flags only a fully empty prod side and keeps the wording', () => {
    const empty = finalizeUsage(newTally());
    expect(empty).toMatchObject({
      prod: 0,
      tests: 0,
      viaMagic: 0,
      viaString: 0,
      noProdUsage: true,
      note: NO_PROD_USAGE_NOTE,
    });
    expect(NO_PROD_USAGE_NOTE).toMatch(/проверь вручную/);
    const magic = newTally();
    magic.viaMagic = 1;
    expect(finalizeUsage(magic)).toMatchObject({ noProdUsage: false });
    expect(finalizeUsage(magic).note).toBeUndefined();
  });
});

describe('CodeIndex.attachUsage', () => {
  it('a static method with prod call sites is in use', async () => {
    expect(await usageOf('m_final', 'method', 'app::Fixed::getFinalAmount', 'src/Fixed.php', 7)).toMatchObject({
      prod: 1,
      tests: 0,
      noProdUsage: false,
    });
  });

  it('a static method called only from tests is flagged', async () => {
    const usage = await usageOf('m_tests_final', 'method', 'app::TestsOnly::getFinalAmount', 'src/TestsOnly.php', 5);
    expect(usage).toMatchObject({ prod: 0, tests: 1, viaMagic: 0, viaString: 0, noProdUsage: true });
    expect(usage.note).toBe(NO_PROD_USAGE_NOTE);
  });

  it('a non-static getter read as ->x in prod is in use through magic', async () => {
    const usage = await usageOf('m_amount', 'method', 'app::Fixed::getAmount', 'src/Fixed.php', 11);
    // one prod read in Caller, one in the test Cest
    expect(usage).toMatchObject({ prod: 0, viaMagic: 1, tests: 1, noProdUsage: false });
  });

  it('a non-static getter read as ->x only in tests is flagged', async () => {
    const usage = await usageOf('m_secret', 'method', 'app::Other::getSecret', 'src/Other.php', 6);
    expect(usage).toMatchObject({ prod: 0, viaMagic: 0, tests: 1, noProdUsage: true });
  });

  it('a static getter is never reached through ->x, so its magic read does not count', async () => {
    const usage = await usageOf('m_static_name', 'method', 'app::StaticOnly::getName', 'src/StaticOnly.php', 5);
    expect(usage).toMatchObject({ prod: 0, viaMagic: 0, tests: 0, noProdUsage: true });
  });

  it('a quoted name in code that knows the class is a string usage', async () => {
    const usage = await usageOf('m_label', 'method', 'app::Other::getLabel', 'src/Other.php', 10);
    expect(usage).toMatchObject({ prod: 0, viaString: 1, noProdUsage: false });
  });

  it('a constant used by prod code is in use, an unused one is flagged', async () => {
    expect(await usageOf('k_rate', 'constant', 'app::Fixed::RATE', 'src/Fixed.php', 5)).toMatchObject({
      prod: 1,
      noProdUsage: false,
    });
    expect(await usageOf('k_limit', 'constant', 'app::Other::LIMIT', 'src/Other.php', 5)).toMatchObject({
      prod: 0,
      tests: 0,
      noProdUsage: true,
    });
  });

  it('a declared property read as ->x is direct usage, not magic', async () => {
    const usage = await usageOf('f_plain_total', 'field', 'app::Plain::total', 'src/Plain.php', 5);
    // two prod reads: `$this->total` in the class and `$plain->total` in the caller
    expect(usage).toMatchObject({ prod: 2, viaMagic: 0, noProdUsage: false });
  });

  it('a getter over a declared property is not magic either', async () => {
    const usage = await usageOf('m_plain_total', 'method', 'app::Plain::getTotal', 'src/Plain.php', 6);
    // `->total` in prod hits the real property, so the accessor itself has no magic signal
    expect(usage).toMatchObject({ viaMagic: 0, noProdUsage: true });
  });

  it('a magic read in a view template counts', async () => {
    const usage = await usageOf('m_view', 'method', 'app::ViewOnly::getCaption', 'src/ViewOnly.php', 5);
    expect(usage).toMatchObject({ viaMagic: 1, noProdUsage: false });
  });

  it('leaves hits the index does not know alone', async () => {
    const index = await ready();
    const hits = [hit('ghost', 'method', 'app::Ghost::go', 'src/Ghost.php', 1)];
    index.attachUsage(hits);
    expect(hits[0]!.usage).toBeUndefined();
  });
});
