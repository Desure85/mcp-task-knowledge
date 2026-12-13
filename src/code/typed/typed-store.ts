/**
 * Edges a static analyser resolved: at `file:line` the receiver of `member` is `seed`, used inside
 * `owner`. Separate from the LSP store because the provenance matters for the weight: a docblock is
 * not a contract, so `phpdoc`-only edges are worth less than a native or inferred type.
 *
 * Shape mirrors `lsp/edge-store.ts` on purpose — one row per site, an answer replaces the previous run
 * of the same provider, and a query reads what is there without asking anything.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/** Where the receiver's type came from; `phpdoc-mismatch` is a docblock the analyser reported as wrong. */
export type TypedSource = 'native' | 'inferred' | 'phpdoc' | 'phpdoc-mismatch';

export interface TypedSite {
  /** Class id the receiver type resolved to — the "seed" of a who-uses edge. */
  seed: string;
  /** Class id the use is written in. */
  owner: string;
  source: TypedSource;
  file: string;
  line: number;
  member: string;
}

export interface TypedStatus {
  edges: number;
  bySource: Record<string, number>;
  lastRunAt?: string;
  runMs?: number;
  files?: number;
  provider?: string;
  error?: string;
}

export class TypedEdgeStore {
  private db?: Database.Database;

  constructor(
    private readonly file: string,
    private readonly provider = 'phpstan',
  ) {}

  open(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new Database(this.file);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS edges (provider TEXT NOT NULL, seed TEXT NOT NULL, owner TEXT NOT NULL,
        source TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, member TEXT NOT NULL,
        PRIMARY KEY (provider, seed, owner, file, line, member));
      CREATE INDEX IF NOT EXISTS typed_seed ON edges(provider, seed);`);
    this.db = db;
  }

  /**
   * One run replaces one provider's edges: a site that no longer resolves must disappear, and a
   * partial merge would keep stale types alive forever.
   */
  replace(run: { rows: TypedSite[]; runAt: string; runMs: number; files: number }): void {
    this.open();
    const del = this.db!.prepare('DELETE FROM edges WHERE provider = ?');
    const ins = this.db!.prepare('INSERT OR IGNORE INTO edges (provider, seed, owner, source, file, line, member) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const meta = this.db!.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)');
    this.db!.transaction(() => {
      del.run(this.provider);
      for (const row of run.rows) ins.run(this.provider, row.seed, row.owner, row.source, row.file, row.line, row.member);
      meta.run('lastRunAt', run.runAt);
      meta.run('runMs', String(run.runMs));
      meta.run('files', String(run.files));
    })();
  }

  /** Edges into these seeds, aggregated per owner and source. */
  edgesFor(seeds: string[]): Array<{ seed: string; owner: string; source: TypedSource; refs: number }> {
    if (seeds.length === 0) return [];
    this.open();
    const marks = seeds.map(() => '?').join(',');
    return this.db!
      .prepare(
        `SELECT seed, owner, source, COUNT(*) AS refs FROM edges
          WHERE provider = ? AND seed IN (${marks}) AND owner <> ''
          GROUP BY seed, owner, source`,
      )
      .all(this.provider, ...seeds) as Array<{ seed: string; owner: string; source: TypedSource; refs: number }>;
  }

  /** Distinct owners per seed — the typed part of the union used for rarity. */
  userCounts(seeds: string[]): Map<string, number> {
    if (seeds.length === 0) return new Map();
    this.open();
    const marks = seeds.map(() => '?').join(',');
    const out = new Map<string, number>();
    for (const row of this.db!
      .prepare(`SELECT seed, COUNT(DISTINCT owner) AS n FROM edges WHERE provider = ? AND seed IN (${marks}) GROUP BY seed`)
      .iterate(this.provider, ...seeds) as Iterable<{ seed: string; n: number }>) {
      out.set(row.seed, row.n);
    }
    return out;
  }

  stats(): TypedStatus {
    this.open();
    const bySource: Record<string, number> = {};
    for (const row of this.db!.prepare(`SELECT source, COUNT(*) AS n FROM edges WHERE provider = ? GROUP BY source`).iterate(this.provider) as Iterable<{ source: string; n: number }>) {
      bySource[row.source] = row.n;
    }
    const meta = new Map(
      (this.db!.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]),
    );
    const edges = Object.values(bySource).reduce((sum, value) => sum + value, 0);
    return {
      edges,
      bySource,
      provider: this.provider,
      ...(meta.get('lastRunAt') ? { lastRunAt: meta.get('lastRunAt') } : {}),
      ...(meta.get('runMs') ? { runMs: Number(meta.get('runMs')) } : {}),
      ...(meta.get('files') ? { files: Number(meta.get('files')) } : {}),
    };
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
