/**
 * On-disk overlay of the edges our rules derive, plus the facts they were derived from.
 *
 * Facts are kept per file (deleted and rewritten when the file changes) and edges are re-derived
 * from all facts after each pass, so a rule fix or a new behaviour in one file is reflected in the
 * owners recorded elsewhere without re-reading those files. codegraph stays untouched: this is our
 * file, next to the vectors.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { RuleEdge, RuleFact } from './code-rules.js';

export interface StoredHeader {
  ns: string;
  uses: Array<[string, string]>;
}

export interface FactRow {
  path: string;
  fact: RuleFact;
}

export interface EdgeStats {
  edges: number;
  byKind: Record<string, number>;
  byRule: Record<string, number>;
  byLabel: Record<string, number>;
}

const CHUNK = 400;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

function encodeFact(fact: RuleFact): [string, string, string, string, number] {
  switch (fact.k) {
    case 'binding':
      return [fact.k, fact.iface, fact.impl, fact.rule, fact.line];
    case 'component':
      return [fact.k, fact.name, fact.cls, '', fact.line];
    case 'componentCall':
      return [fact.k, fact.name, fact.method, fact.holder, fact.line];
    case 'componentRef':
      return [fact.k, fact.name, fact.holder, fact.form, fact.line];
    case 'behavior':
      return [fact.k, fact.owner, fact.behavior, '', fact.line];
    case 'event':
      return [fact.k, fact.behavior, fact.handler, '', fact.line];
    case 'behaviorCall':
      return [fact.k, fact.owner, fact.method, '', fact.line];
    case 'classRef':
      return [fact.k, fact.name, fact.holder, '', fact.line];
    case 'magicGetter':
      return [fact.k, fact.owner, fact.prop, fact.holder, fact.line];
  }
}

function decodeFact(kind: string, a: string, b: string, c: string, line: number): RuleFact | undefined {
  switch (kind) {
    case 'binding':
      return { k: 'binding', iface: a, impl: b, rule: c, line };
    case 'component':
      return { k: 'component', name: a, cls: b, line };
    case 'componentCall':
      return { k: 'componentCall', name: a, method: b, holder: c, line };
    case 'componentRef':
      return { k: 'componentRef', name: a, holder: b, form: c, line };
    case 'behavior':
      return { k: 'behavior', owner: a, behavior: b, line };
    case 'event':
      return { k: 'event', behavior: a, handler: b, line };
    case 'behaviorCall':
      return { k: 'behaviorCall', owner: a, method: b, line };
    case 'classRef':
      return { k: 'classRef', name: a, holder: b, line };
    case 'magicGetter':
      return { k: 'magicGetter', owner: a, prop: b, holder: c, line };
    default:
      return undefined;
  }
}

export class RuleStore {
  private db?: Database.Database;

  constructor(private readonly file: string) {}

  /** Opens the store; a different rules fingerprint invalidates facts and edges alike. */
  open(fingerprint: string): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new Database(this.file);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, header TEXT NOT NULL, scan_ms INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS facts (path TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
               a TEXT NOT NULL, b TEXT NOT NULL, c TEXT NOT NULL, line INTEGER NOT NULL, PRIMARY KEY (path, seq));
             CREATE TABLE IF NOT EXISTS edges (source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
               rule TEXT NOT NULL, site TEXT NOT NULL, label TEXT NOT NULL DEFAULT '');
             CREATE INDEX IF NOT EXISTS edges_source ON edges(source);
             CREATE INDEX IF NOT EXISTS edges_target ON edges(target);`);
    const stored = (db.prepare(`SELECT value FROM meta WHERE key = 'fingerprint'`).get() as { value: string } | undefined)?.value;
    if (stored !== fingerprint) {
      db.exec(`DELETE FROM facts; DELETE FROM files; DELETE FROM edges;`);
      db.prepare(`INSERT OR REPLACE INTO meta VALUES ('fingerprint', ?)`).run(fingerprint);
    }
    this.db = db;
  }

  /** path → content hash of the file the facts were read from. */
  files(): Map<string, { hash: string; header: StoredHeader }> {
    const out = new Map<string, { hash: string; header: StoredHeader }>();
    for (const row of this.db!.prepare('SELECT path, hash, header FROM files').iterate() as Iterable<{ path: string; hash: string; header: string }>) {
      out.set(row.path, { hash: row.hash, header: JSON.parse(row.header) as StoredHeader });
    }
    return out;
  }

  replaceFile(file: string, hash: string, header: StoredHeader, facts: RuleFact[], scanMs: number): void {
    const del = this.db!.prepare('DELETE FROM facts WHERE path = ?');
    const ins = this.db!.prepare('INSERT INTO facts (path, seq, kind, a, b, c, line) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const up = this.db!.prepare('INSERT OR REPLACE INTO files (path, hash, header, scan_ms) VALUES (?, ?, ?, ?)');
    this.db!.transaction(() => {
      del.run(file);
      facts.forEach((fact, seq) => {
        const [kind, a, b, c, line] = encodeFact(fact);
        ins.run(file, seq, kind, a, b, c, line);
      });
      up.run(file, hash, JSON.stringify(header), scanMs);
    })();
  }

  deleteFile(file: string): void {
    this.db!.transaction(() => {
      this.db!.prepare('DELETE FROM facts WHERE path = ?').run(file);
      this.db!.prepare('DELETE FROM files WHERE path = ?').run(file);
    })();
  }

  facts(): FactRow[] {
    const out: FactRow[] = [];
    for (const row of this.db!
      .prepare('SELECT path, kind, a, b, c, line FROM facts ORDER BY path, seq')
      .iterate() as Iterable<{ path: string; kind: string; a: string; b: string; c: string; line: number }>) {
      const fact = decodeFact(row.kind, row.a, row.b, row.c, row.line);
      if (fact) out.push({ path: row.path, fact });
    }
    return out;
  }

  replaceEdges(edges: RuleEdge[]): void {
    const ins = this.db!.prepare('INSERT INTO edges (source, target, kind, rule, site, label) VALUES (?, ?, ?, ?, ?, ?)');
    this.db!.transaction(() => {
      this.db!.exec('DELETE FROM edges');
      for (const e of edges) ins.run(e.source, e.target, e.kind, e.rule, e.site, e.label ?? '');
    })();
  }

  /** Use edges whose target is one of `ids` — "who uses these". */
  edgesInto(ids: string[]): Array<{ source: string; target: string; kind: string; label: string; site: string }> {
    return this.query(ids, 'target');
  }

  /** Use edges whose source is one of `ids` — "what these use". */
  edgesFrom(ids: string[]): Array<{ source: string; target: string; kind: string; label: string; site: string }> {
    return this.query(ids, 'source');
  }

  /** Interface→implementation method pairs touching `ids`, both directions. */
  aliasPairs(ids: string[]): Array<{ source: string; target: string }> {
    const out: Array<{ source: string; target: string }> = [];
    for (const part of chunks([...new Set(ids)])) {
      const marks = part.map(() => '?').join(',');
      out.push(
        ...(this.db!
          .prepare(`SELECT source, target FROM edges WHERE kind = 'implements_call' AND (source IN (${marks}) OR target IN (${marks}))`)
          .all(...part, ...part) as Array<{ source: string; target: string }>),
      );
    }
    return out;
  }

  stats(): EdgeStats {
    const byKind: Record<string, number> = {};
    const byRule: Record<string, number> = {};
    const byLabel: Record<string, number> = {};
    let edges = 0;
    for (const row of this.db!.prepare('SELECT kind, rule, label, COUNT(*) AS n FROM edges GROUP BY kind, rule, label').iterate() as Iterable<{
      kind: string;
      rule: string;
      label: string;
      n: number;
    }>) {
      edges += row.n;
      byKind[row.kind] = (byKind[row.kind] ?? 0) + row.n;
      byRule[row.rule] = (byRule[row.rule] ?? 0) + row.n;
      if (row.label) byLabel[row.label] = row.n;
    }
    return { edges, byKind, byRule, byLabel };
  }

  fileCount(): number {
    // Nothing scanned yet: the store opens on the first pass, and a status call may come before it.
    if (!this.db) return 0;
    return (this.db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n;
  }

  private query(ids: string[], column: 'source' | 'target'): Array<{ source: string; target: string; kind: string; label: string; site: string }> {
    const out: Array<{ source: string; target: string; kind: string; label: string; site: string }> = [];
    for (const part of chunks([...new Set(ids)])) {
      const marks = part.map(() => '?').join(',');
      out.push(
        ...(this.db!
          .prepare(`SELECT source, target, kind, label, site FROM edges WHERE ${column} IN (${marks}) AND kind != 'implements_call'`)
          .all(...part) as Array<{ source: string; target: string; kind: string; label: string; site: string }>),
      );
    }
    return out;
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
