/**
 * On-disk vectors of a code collection: a full pass over a large repository takes an hour or more,
 * so a restart must not repeat it. Keyed by node id + text hash; a different model fingerprint
 * discards the file contents, since vectors of two models are not comparable.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

export function textHash(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

export class CodeVectorStore {
  private db?: Database.Database;

  constructor(private readonly file: string) {}

  /** Opens the store for `fingerprint`, wiping it if it was written by another model. */
  open(fingerprint: string): void {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const db = new Database(this.file);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, hash TEXT NOT NULL, vec BLOB NOT NULL);`);
    const stored = (db.prepare(`SELECT value FROM meta WHERE key = 'fingerprint'`).get() as { value: string } | undefined)?.value;
    if (stored !== fingerprint) {
      db.exec('DELETE FROM vectors');
      db.prepare(`INSERT OR REPLACE INTO meta VALUES ('fingerprint', ?)`).run(fingerprint);
    }
    this.db = db;
  }

  load(): Map<string, { hash: string; vec: Float32Array }> {
    const out = new Map<string, { hash: string; vec: Float32Array }>();
    for (const row of this.db!.prepare('SELECT id, hash, vec FROM vectors').iterate() as Iterable<{ id: string; hash: string; vec: Buffer }>) {
      out.set(row.id, { hash: row.hash, vec: new Float32Array(row.vec.buffer.slice(row.vec.byteOffset, row.vec.byteOffset + row.vec.byteLength)) });
    }
    return out;
  }

  put(rows: Array<{ id: string; hash: string; vec: Float32Array }>): void {
    const insert = this.db!.prepare('INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)');
    this.db!.transaction(() => {
      for (const r of rows) insert.run(r.id, r.hash, Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength));
    })();
  }

  delete(ids: string[]): void {
    const del = this.db!.prepare('DELETE FROM vectors WHERE id = ?');
    this.db!.transaction(() => ids.forEach((id) => del.run(id)))();
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
