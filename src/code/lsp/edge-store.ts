/**
 * Our store of LSP-derived edges — "this owner references this declaration".
 *
 * It lives next to the vectors, never inside `codegraph.db`: that file belongs to codegraph and is
 * rewritten on every re-index. Shape mirrors the reason it exists:
 *
 * - one row per reference SITE (`seed`, `owner`, `site_file`, `site_line`), so an answer can show
 *   where a use is and a claim about it can be checked;
 * - `elements` remembers every declaration already asked about, its position and the file stamp at
 *   that moment, which is what makes the pass resumable: a restart continues, it does not re-index;
 * - a changed file drops the edges whose SITES were in it and re-queues the seeds they pointed at,
 *   because those seeds' uses in that file are now unknown (not zero).
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface ElementRow {
  id: string;
  file: string;
  line: number;
  character: number;
  kind: string;
  name: string;
  stamp: string;
}

export interface StoredSite {
  file: string;
  line: number;
}

export interface LspEdgeAggregate {
  seed: string;
  owner: string;
  refs: number;
  sources: string[];
  /** First few sites, for the answer's `via`/`sources` and for hand-checks. */
  sites: StoredSite[];
}

export interface StoreStats {
  edges: number;
  elements: number;
  pending: number;
  sources: Record<string, number>;
}

/** How many times one declaration is re-asked before the pass leaves it for the next reseed. */
export const MAX_ASK_FAILURES = 3;

/** A file stamp that changes on any edit and costs one `stat`: mtime plus size. */
export function fileStamp(absolute: string): string | undefined {
  try {
    const stat = fs.statSync(absolute);
    return `${Math.round(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return undefined;
  }
}

export class LspEdgeStore {
  private db?: Database.Database;

  constructor(private readonly file: string) {}

  open(): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new Database(this.file);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, stamp TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS elements (id TEXT PRIMARY KEY, file TEXT NOT NULL, line INTEGER NOT NULL,
        character INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, stamp TEXT NOT NULL,
        refs INTEGER NOT NULL DEFAULT 0, done_at INTEGER, rank INTEGER NOT NULL DEFAULT 2,
        fails INTEGER NOT NULL DEFAULT 0, queried_at INTEGER);
      CREATE INDEX IF NOT EXISTS elements_queue ON elements(done_at, rank, file, line);
      CREATE TABLE IF NOT EXISTS edges (seed TEXT NOT NULL, owner TEXT NOT NULL, site_file TEXT NOT NULL,
        site_line INTEGER NOT NULL, language TEXT NOT NULL, provenance TEXT NOT NULL,
        PRIMARY KEY (seed, owner, site_file, site_line));
      CREATE INDEX IF NOT EXISTS edges_seed ON edges(seed);
      CREATE INDEX IF NOT EXISTS edges_site ON edges(site_file);`);
    // Columns added after the first release: an existing store keeps its edges, it just gains them.
    const columns = new Set((db.prepare('PRAGMA table_info(elements)').all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has('rank')) db.exec('ALTER TABLE elements ADD COLUMN rank INTEGER NOT NULL DEFAULT 2');
    if (!columns.has('fails')) db.exec('ALTER TABLE elements ADD COLUMN fails INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('queried_at')) db.exec('ALTER TABLE elements ADD COLUMN queried_at INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS elements_queue ON elements(done_at, rank, file, line)');
    this.db = db;
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  /** Wipes the store when the server or its root changed: edges of another server are not comparable. */
  identify(fingerprint: string): void {
    this.open();
    const row = this.db!.prepare(`SELECT value FROM meta WHERE key = 'fingerprint'`).get() as { value: string } | undefined;
    if (row?.value === fingerprint) return;
    this.db!.exec('DELETE FROM edges; DELETE FROM elements; DELETE FROM files;');
    this.db!.prepare(`INSERT OR REPLACE INTO meta VALUES ('fingerprint', ?)`).run(fingerprint);
  }

  stats(): StoreStats {
    this.open();
    const one = (sql: string): number => (this.db!.prepare(sql).get() as { n: number }).n;
    const sources: Record<string, number> = {};
    for (const row of this.db!.prepare(`SELECT provenance, COUNT(*) AS n FROM edges GROUP BY provenance`).iterate() as Iterable<{ provenance: string; n: number }>) {
      sources[row.provenance] = row.n;
    }
    return {
      edges: one('SELECT COUNT(*) AS n FROM edges'),
      elements: one('SELECT COUNT(*) AS n FROM elements'),
      pending: one('SELECT COUNT(*) AS n FROM elements WHERE done_at IS NULL'),
      sources,
    };
  }

  storedStamps(): Map<string, string> {
    this.open();
    const out = new Map<string, string>();
    for (const row of this.db!.prepare('SELECT path, stamp FROM files').iterate() as Iterable<{ path: string; stamp: string }>) out.set(row.path, row.stamp);
    return out;
  }

  saveStamp(file: string, stamp: string): void {
    this.open();
    this.db!.prepare('INSERT OR REPLACE INTO files VALUES (?, ?)').run(file, stamp);
  }

  /**
   * Applies the file stamps of a fresh pass: files whose stamp moved lose their edges (the uses in
   * them are unknown again) and the seeds those edges pointed at go back into the queue.
   */
  changedFiles(current: Map<string, string>): { changed: string[]; requeued: string[] } {
    this.open();
    const stored = this.storedStamps();
    const changed: string[] = [];
    // Only a file we have seen before can have "changed": a new stamp is learned, not a deletion —
    // otherwise the first refresh after seeding would drop the queue it had just written.
    for (const [file, stamp] of current) {
      if (stored.has(file) && stored.get(file) !== stamp) changed.push(file);
    }
    for (const file of stored.keys()) if (!current.has(file)) changed.push(file);
    // The stamps of this pass are written even when nothing changed: a file seen for the first time is
    // learned here, and without that record the next pass would call it new again.
    const save = this.db!.prepare('INSERT OR REPLACE INTO files VALUES (?, ?)');
    const drop = this.db!.prepare('DELETE FROM files WHERE path = ?');
    if (changed.length === 0) {
      this.db!.transaction(() => {
        for (const [file, stamp] of current) save.run(file, stamp);
        for (const file of stored.keys()) if (!current.has(file)) drop.run(file);
      })();
      return { changed, requeued: [] };
    }
    const marks = changed.map(() => '?').join(',');
    const seeds = new Set<string>();
    for (const row of this.db!.prepare(`SELECT DISTINCT seed FROM edges WHERE site_file IN (${marks})`).all(...changed) as Array<{ seed: string }>) {
      seeds.add(row.seed);
    }
    this.db!.prepare(`DELETE FROM edges WHERE site_file IN (${marks})`).run(...changed);
    this.db!.prepare(`DELETE FROM elements WHERE file IN (${marks})`).run(...changed);
    if (seeds.size) {
      const placeholders = [...seeds].map(() => '?').join(',');
      this.db!.prepare(`UPDATE elements SET done_at = NULL WHERE id IN (${placeholders})`).run(...seeds);
    }
    this.db!.transaction(() => {
      for (const [file, stamp] of current) save.run(file, stamp);
      for (const file of stored.keys()) if (!current.has(file)) drop.run(file);
    })();
    return { changed, requeued: [...seeds] };
  }

  /** The next batch of declarations to ask about: classes and functions first, then methods. */
  queue(limit: number): ElementRow[] {
    this.open();
    return this.db!
      .prepare(
        `SELECT id, file, line, character, kind, name, stamp FROM elements
          WHERE done_at IS NULL AND fails < ${MAX_ASK_FAILURES}
          -- What a query asked about goes before the alphabetical walk: the index grows where it is
          -- actually used, then the rest continues in kind order.
          ORDER BY (queried_at IS NOT NULL) DESC, queried_at DESC, rank, file, line, id LIMIT ?`,
      )
      .all(limit) as ElementRow[];
  }

  /** Declarations that have never been asked about, in pass order — the queue's source of truth. */
  seedQueue(rows: ElementRow[]): void {
    this.open();
    const insert = this.db!.prepare('INSERT OR IGNORE INTO elements (id, file, line, character, kind, name, stamp, refs, done_at, rank) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)');
    // A class or a function is a declaration users reference; a method comes last. The rank is stored,
    // not computed in the ORDER BY: sorting 69k rows on every `queue(1)` cost more than the question.
    const rankOf = (kind: string): number => (kind === 'class' || kind === 'interface' || kind === 'trait' ? 0 : kind === 'function' ? 1 : 2);
    this.db!.transaction(() => {
      for (const row of rows) insert.run(row.id, row.file, row.line, row.character, row.kind, row.name, row.stamp, rankOf(row.kind));
    })();
  }

  /**
   * Sites of a seed with their owner filled in. The owner is the class or function that encloses the
   * site line; the caller resolves it from codegraph, this store only holds what the server said.
   */
  putOwnedSites(seed: string, rows: Array<StoredSite & { owner: string }>, language: string, provenance = 'lsp'): void {
    this.open();
    const del = this.db!.prepare('DELETE FROM edges WHERE seed = ?');
    const ins = this.db!.prepare('INSERT OR IGNORE INTO edges (seed, owner, site_file, site_line, language, provenance) VALUES (?, ?, ?, ?, ?, ?)');
    this.db!.transaction(() => {
      del.run(seed);
      for (const row of rows) ins.run(seed, row.owner, row.file, row.line, language, provenance);
    })();
  }

  /** Marks the elements a live query is about to ask, so the background pass serves them next. */
  markQueried(ids: string[]): void {
    if (ids.length === 0) return;
    this.open();
    const at = Date.now();
    const update = this.db!.prepare('UPDATE elements SET queried_at = ? WHERE id = ?');
    this.db!.transaction(() => {
      for (const id of ids) update.run(at, id);
    })();
  }

  /**
   * Which of these declarations have no stored answer yet (absent from the table or still pending).
   * One that already failed `MAX_ASK_FAILURES` times is NOT returned: asking it again on every query
   * would spend the whole budget on the same declaration forever.
   */
  unanswered(ids: string[]): string[] {
    if (ids.length === 0) return [];
    this.open();
    const marks = ids.map(() => '?').join(',');
    const answered = new Set(
      (
        this.db!.prepare(`SELECT id FROM elements WHERE id IN (${marks}) AND done_at IS NOT NULL`).all(...ids) as Array<{ id: string }>
      ).map((row) => row.id),
    );
    const parked = new Set(
      (
        this.db!.prepare(`SELECT id FROM elements WHERE id IN (${marks}) AND done_at IS NULL AND fails >= ${MAX_ASK_FAILURES}`).all(...ids) as Array<{ id: string }>
      ).map((row) => row.id),
    );
    return ids.filter((id) => !answered.has(id) && !parked.has(id));
  }

  /** The server did not answer: back of the queue, not "no uses" — and not forever. */
  failElement(id: string): void {
    this.open();
    this.db!.prepare('UPDATE elements SET fails = fails + 1 WHERE id = ?').run(id);
  }

  finishElement(id: string, refs: number): void {
    this.open();
    this.db!.prepare('UPDATE elements SET done_at = ?, refs = ? WHERE id = ?').run(Date.now(), refs, id);
  }

  /** Aggregated edges for the given seeds, at most `sites` example sites each. */
  edgesFor(seeds: string[], sites = 3): LspEdgeAggregate[] {
    if (seeds.length === 0) return [];
    this.open();
    const marks = seeds.map(() => '?').join(',');
    const out = new Map<string, LspEdgeAggregate>();
    for (const row of this.db!
      .prepare(
        `SELECT seed, owner, site_file, site_line, provenance FROM edges
          WHERE seed IN (${marks}) AND owner <> '' ORDER BY seed, site_file, site_line`,
      )
      .iterate(...seeds) as Iterable<{ seed: string; owner: string; site_file: string; site_line: number; provenance: string }>) {
      const key = `${row.seed}\0${row.owner}`;
      const entry = out.get(key) ?? { seed: row.seed, owner: row.owner, refs: 0, sources: [], sites: [] };
      entry.refs += 1;
      if (!entry.sources.includes(row.provenance)) entry.sources.push(row.provenance);
      if (entry.sites.length < sites) entry.sites.push({ file: row.site_file, line: row.site_line });
      out.set(key, entry);
    }
    return [...out.values()];
  }

  /** Distinct owners per seed over the whole store — the union's rarity denominator. */
  userCounts(seeds: string[]): Map<string, number> {
    if (seeds.length === 0) return new Map();
    this.open();
    const marks = seeds.map(() => '?').join(',');
    const out = new Map<string, number>();
    for (const row of this.db!
      .prepare(`SELECT seed, COUNT(DISTINCT owner) AS n FROM edges WHERE seed IN (${marks}) AND owner <> '' GROUP BY seed`)
      .iterate(...seeds) as Iterable<{ seed: string; n: number }>) {
      out.set(row.seed, row.n);
    }
    return out;
  }

  /** Files that carry reference sites: an edit there invalidates edges without touching a declaration. */
  siteFiles(): string[] {
    this.open();
    return (this.db!.prepare('SELECT DISTINCT site_file AS file FROM edges').all() as Array<{ file: string }>).map((row) => row.file);
  }

  /** Reference sites of these seeds with their files: what `noProdUsage` must count. */
  sitesOfSeeds(seeds: string[]): Array<{ seed: string; file: string; line: number; owner: string }> {
    if (seeds.length === 0) return [];
    this.open();
    const marks = seeds.map(() => '?').join(',');
    return this.db!
      .prepare(`SELECT seed, site_file AS file, site_line AS line, owner FROM edges WHERE seed IN (${marks})`)
      .all(...seeds) as Array<{ seed: string; file: string; line: number; owner: string }>;
  }

  allElements(): ElementRow[] {
    this.open();
    return this.db!.prepare('SELECT id, file, line, character, kind, name, stamp FROM elements').all() as ElementRow[];
  }
}
