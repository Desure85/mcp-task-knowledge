import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LspEdgeStore, fileStamp } from '../src/code/lsp/edge-store.js';
import { linkValue, sourcesOf } from '../src/code/lsp/merge.js';

let dir: string;
let store: LspEdgeStore;

const element = (id: string, file: string, kind = 'class') => ({ id, file, line: 3, character: 6, kind, name: id.split(':').pop()!, stamp: 's1' });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-store-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const name of ['A.php', 'B.php', 'C.php', 'Site.php']) fs.writeFileSync(path.join(dir, 'src', name), '<?php\n');
});

afterEach(() => {
  store?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('lsp edge store', () => {
  it('keeps the queue when a first stamp is learned, and drops elements of a file that really changed', () => {
    store = new LspEdgeStore(path.join(dir, 'edges.sqlite'));
    store.identify('server@root');
    store.seedQueue([element('class:A', 'src/A.php'), element('class:B', 'src/B.php')]);
    expect(store.queue(10)).toHaveLength(2);

    // First sight of two files: learned, nothing dropped — the bug that emptied the queue on the
    // first refresh after seeding.
    expect(store.changedFiles(new Map([['src/A.php', 'v1'], ['src/B.php', 'v1']])).changed).toEqual([]);
    expect(store.queue(10)).toHaveLength(2);

    expect(store.changedFiles(new Map([['src/A.php', 'v2'], ['src/B.php', 'v1']])).changed).toEqual(['src/A.php']);
    const pending = store.queue(10).map((row) => row.id);
    expect(pending).toEqual(['class:B']);
  });

  it('requeues the seed whose uses lived in a changed file', () => {
    store = new LspEdgeStore(path.join(dir, 'edges.sqlite'));
    store.identify('server@root');
    store.seedQueue([element('class:A', 'src/A.php')]);
    expect(store.changedFiles(new Map([['src/A.php', 'v1'], ['src/Site.php', 'v1']]))).toEqual({ changed: [], requeued: [] });
    store.putOwnedSites('class:A', [{ file: 'src/Site.php', line: 4, owner: 'class:Consumer' }], 'php');
    store.finishElement('class:A', 1);
    expect(store.queue(10)).toHaveLength(0);

    // The use site changed: the edge is gone and its seed is pending again — "unknown", not "no uses".
    const result = store.changedFiles(new Map([['src/A.php', 'v1'], ['src/Site.php', 'v2']]));
    expect(result.changed).toEqual(['src/Site.php']);
    expect(result.requeued).toEqual(['class:A']);
    expect(store.edgesFor(['class:A'])).toHaveLength(0);
    expect(store.queue(10).map((row) => row.id)).toEqual(['class:A']);
  });

  it('replaces the sites of a seed instead of adding them twice, and aggregates per owner', () => {
    store = new LspEdgeStore(path.join(dir, 'edges.sqlite'));
    store.identify('server@root');
    store.putOwnedSites('class:A', [
      { file: 'src/Site.php', line: 4, owner: 'class:One' },
      { file: 'src/Site.php', line: 9, owner: 'class:One' },
      { file: 'src/B.php', line: 2, owner: 'class:Two' },
    ], 'php');
    const first = store.edgesFor(['class:A']).sort((a, b) => a.owner.localeCompare(b.owner));
    expect(first.map((row) => [row.owner, row.refs])).toEqual([['class:One', 2], ['class:Two', 1]]);
    expect(first[0]!.sources).toEqual(['lsp']);
    expect(store.userCounts(['class:A']).get('class:A')).toBe(2);

    store.putOwnedSites('class:A', [{ file: 'src/C.php', line: 1, owner: 'class:Three' }], 'php');
    const second = store.edgesFor(['class:A']);
    expect(second).toHaveLength(1);
    expect(second[0]!.owner).toBe('class:Three');
  });

  it('forgets a different server: edges are not comparable across servers', () => {
    const file = path.join(dir, 'edges.sqlite');
    store = new LspEdgeStore(file);
    store.identify('phpactor@root');
    store.putOwnedSites('class:A', [{ file: 'src/Site.php', line: 1, owner: 'class:One' }], 'php');
    expect(store.stats().edges).toBe(1);
    store.identify('intelephense@root');
    expect(store.stats().edges).toBe(0);
  });

  it('counts elements and pending separately, so a pass can resume', () => {
    store = new LspEdgeStore(path.join(dir, 'edges.sqlite'));
    store.identify('server@root');
    store.seedQueue([element('class:A', 'src/A.php'), element('App::run', 'src/A.php', 'method')]);
    store.finishElement('class:A', 0);
    expect(store.stats()).toMatchObject({ elements: 2, pending: 1 });
    // Classes first: the method waits behind a class that is still pending elsewhere.
    store.seedQueue([element('class:B', 'src/B.php')]);
    expect(store.queue(1)[0]!.id).toBe('class:B');
    expect(store.queue(5).at(-1)!.id).toBe('App::run');
  });

  it('stamps a file by mtime and size', () => {
    const file = path.join(dir, 'src/A.php');
    const first = fileStamp(file);
    expect(first).toBeTruthy();
    fs.writeFileSync(file, '<?php\n// longer\n');
    expect(fileStamp(file)).not.toBe(first);
    expect(fileStamp(path.join(dir, 'missing.php'))).toBeUndefined();
  });
});

describe('lsp merge', () => {
  it('counts one use seen by both typed sources once, and the name-only overlay by weight', () => {
    // The LSP contributes presence, not multiplicity: an owner it sees is worth one use.
    expect(linkValue({ graph: 3, lsp: 1, rules: 0 }, 0.5)).toBe(3);
    expect(linkValue({ graph: 1, lsp: 1, rules: 0 }, 0.5)).toBe(1);
    expect(linkValue({ graph: 0, lsp: 1, rules: 0 }, 0.5)).toBe(1);
    expect(linkValue({ graph: 0, lsp: 0, rules: 2 }, 0.5)).toBe(1);
    expect(linkValue({ graph: 0, lsp: 0, rules: 2 }, 1)).toBe(2);
    // A weight outside 0..1 would make a guess worth more than a resolved type.
    expect(linkValue({ graph: 0, lsp: 0, rules: 2 }, 5)).toBe(2);
    expect(linkValue({ graph: 0, lsp: 0, rules: 2 }, -1)).toBe(0);
  });

  it('weighs a docblock-only type between a resolved type and a name match', () => {
    expect(linkValue({ graph: 0, lsp: 0, rules: 0, phpdoc: 2 }, 0.5)).toBe(1.5);
    expect(linkValue({ graph: 0, lsp: 0, rules: 0, phpdoc: 2 }, 0.5, )).toBe(1.5);
    process.env.CODE_PHPDOC_WEIGHT = '0.5';
    expect(linkValue({ graph: 0, lsp: 0, rules: 0, phpdoc: 2 }, 0.5)).toBe(1);
    process.env.CODE_PHPDOC_WEIGHT = '1';
    expect(linkValue({ graph: 0, lsp: 0, rules: 0, phpdoc: 2 }, 0.5)).toBe(2);
    // A docblock guess may not outrank a resolved type, nor sink below a bare name match.
    process.env.CODE_PHPDOC_WEIGHT = '3';
    expect(linkValue({ graph: 0, lsp: 0, rules: 2, phpdoc: 0 }, 0.5)).toBe(1);
    delete process.env.CODE_PHPDOC_WEIGHT;
  });

  it('names the sources that contributed', () => {
    expect(sourcesOf({ graph: 1, lsp: 0, rules: 0 })).toEqual(['graph']);
    expect(sourcesOf({ graph: 1, lsp: 2, rules: 1 })).toEqual(['graph', 'lsp', 'rules']);
    expect(sourcesOf({ graph: 0, lsp: 0, rules: 0, phpdoc: 1 })).toEqual(['phpdoc']);
    expect(sourcesOf({ graph: 0, lsp: 0, rules: 0 })).toEqual([]);
  });
});
