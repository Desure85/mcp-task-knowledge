/**
 * Read-only view of a project's codegraph index (`.codegraph/codegraph.db`).
 *
 * codegraph keeps the index live (file watcher, ~1 s), so the server never indexes code itself: it
 * reads symbols for embedding and uses codegraph's own FTS as the lexical channel. Every read opens
 * the database read-only and closes it right away, so no long reader holds back codegraph's WAL
 * checkpoints. Language-agnostic: codegraph normalises kinds and qualified names for every language.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface CodegraphConfig {
  /** Absolute path to `codegraph.db`; the repository root is two levels up. */
  path: string;
  /** Node kinds to index (default: class, interface, trait, struct, enum, method, function). */
  kinds?: string[];
  /** Path prefixes to index; empty = everything. */
  include?: string[];
  /** Path prefixes or fragments to skip (default: tests, vendor, migrations, dot-dirs). */
  exclude?: string[];
  /**
   * Skip pure accessors (default true): bodies that only return or assign one property. Decided
   * by the body, not the name — `isPaymentOverdue()` or a one-line business rule carry meaning.
   */
  skipTrivial?: boolean;
  /** Characters of the symbol body put into its text (default 700). */
  bodyChars?: number;
}

export interface CodeSymbol {
  id: string;
  kind: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  endLine: number;
  updatedAt: number;
  text: string;
}

const DEFAULT_KINDS = ['class', 'interface', 'trait', 'struct', 'enum', 'method', 'function'];
const DEFAULT_EXCLUDE = ['tests/', 'test/', 'vendor/', 'node_modules/', '/migrations/', '.'];
/** Statement of a pure accessor: `return $this->x;`, `return this.x`, `$this->x = $x;`, `self.x = x`. */
const ACCESSOR_STATEMENT = /^(return\s+(\$this->|this\.|self\.)[\w]+;?|(\$this->|this\.|self\.)[\w]+\s*=\s*\$?[\w]+;?|return\s+\$this;?)$/;

/** Body without the signature line and braces is one or two accessor statements. */
export function isPureAccessor(body: string): boolean {
  const lines = body
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && line !== '{' && line !== '}' && !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*'));
  return lines.length > 0 && lines.length <= 2 && lines.every((line) => ACCESSOR_STATEMENT.test(line));
}

/** `.` = any dot-directory; `/x/` = fragment anywhere; `x/` = top-level prefix or nested dir. */
function excluded(file: string, part: string): boolean {
  if (part === '.') return /(^|\/)\./.test(file);
  if (part.startsWith('/')) return file.includes(part);
  return file.startsWith(part) || file.includes(`/${part}`);
}

interface NodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  start_line: number;
  end_line: number;
  updated_at: number;
  docstring: string | null;
}

export class CodegraphSource {
  readonly root: string;
  private readonly kinds: string[];
  private readonly include: string[];
  private readonly exclude: string[];
  private readonly skipTrivial: boolean;
  private readonly bodyChars: number;

  constructor(private readonly config: CodegraphConfig) {
    this.root = path.dirname(path.dirname(path.resolve(config.path)));
    this.kinds = config.kinds?.length ? config.kinds : DEFAULT_KINDS;
    this.include = config.include ?? [];
    this.exclude = config.exclude ?? DEFAULT_EXCLUDE;
    this.skipTrivial = config.skipTrivial ?? true;
    this.bodyChars = config.bodyChars ?? 700;
  }

  available(): boolean {
    return fs.existsSync(this.config.path);
  }

  /**
   * We read codegraph's database, not its API, so a codegraph upgrade may change the schema.
   * Returns the missing pieces (empty = compatible) so callers report it instead of failing later.
   */
  schemaProblems(): string[] {
    const need: Record<string, string[]> = {
      nodes: ['id', 'kind', 'name', 'qualified_name', 'file_path', 'start_line', 'end_line', 'updated_at', 'docstring'],
      nodes_fts: [],
    };
    return this.read((db) =>
      Object.entries(need).flatMap(([table, cols]) => {
        const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
        if (have.size === 0) return [`table ${table}`];
        return cols.filter((c) => !have.has(c)).map((c) => `${table}.${c}`);
      }),
    );
  }

  /** Symbols changed after `since` (epoch ms), with their embedding text. */
  symbols(since = 0): CodeSymbol[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT id, kind, name, qualified_name, file_path, start_line, end_line, updated_at, docstring
             FROM nodes WHERE updated_at > ? AND kind IN (${this.kinds.map(() => '?').join(',')})`,
        )
        .all(since, ...this.kinds) as NodeRow[],
    );
    const lines = new Map<string, string[]>();
    return rows
      .filter((row) => this.wanted(row))
      .map((row) => this.toSymbol(row, lines))
      .filter((symbol) => !(this.skipTrivial && (symbol.kind === 'method' || symbol.kind === 'function') && isPureAccessor(symbol.body)))
      .map(({ body: _body, ...symbol }) => symbol);
  }

  /** Ids of every symbol that passes the filters — the sync drops cached ids missing here. */
  ids(): Set<string> {
    const rows = this.read((db) =>
      db
        .prepare(`SELECT id, kind, name, file_path, start_line, end_line FROM nodes WHERE kind IN (${this.kinds.map(() => '?').join(',')})`)
        .all(...this.kinds) as NodeRow[],
    );
    return new Set(rows.filter((row) => this.wanted(row)).map((row) => row.id));
  }

  /** codegraph's own FTS (names, qualified names, docstrings) as the lexical channel. */
  lexical(query: string, limit: number): Array<{ id: string; score: number }> {
    const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).filter((t) => t.length >= 2);
    if (terms.length === 0) return [];
    const match = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT n.id, n.kind, n.name, n.file_path, n.start_line, n.end_line, bm25(nodes_fts) AS rank
             FROM nodes_fts JOIN nodes n ON n.rowid = nodes_fts.rowid
            WHERE nodes_fts MATCH ? AND n.kind IN (${this.kinds.map(() => '?').join(',')})
            ORDER BY rank LIMIT ?`,
        )
        .all(match, ...this.kinds, limit * 4) as Array<NodeRow & { rank: number }>,
    );
    // bm25() is negative, lower is better; flip it so higher means more relevant.
    return rows.filter((row) => this.wanted(row)).slice(0, limit).map((row) => ({ id: row.id, score: -row.rank }));
  }

  private read<R>(work: (db: Database.Database) => R): R {
    const db = new Database(this.config.path, { readonly: true, fileMustExist: true });
    try {
      db.pragma('busy_timeout = 2000');
      return work(db);
    } finally {
      db.close();
    }
  }

  private wanted(row: Pick<NodeRow, 'kind' | 'name' | 'file_path' | 'start_line' | 'end_line'>): boolean {
    const file = row.file_path;
    if (this.include.length && !this.include.some((prefix) => file.startsWith(prefix))) return false;
    if (this.exclude.some((part) => excluded(file, part))) return false;
    return true;
  }

  private toSymbol(row: NodeRow, cache: Map<string, string[]>): CodeSymbol & { body: string } {
    if (!cache.has(row.file_path)) {
      try {
        cache.set(row.file_path, fs.readFileSync(path.join(this.root, row.file_path), 'utf8').split('\n'));
      } catch {
        cache.set(row.file_path, []);
      }
    }
    const full = cache.get(row.file_path)!.slice(row.start_line - 1, row.end_line).join('\n');
    const body = full.slice(0, this.bodyChars);
    const doc = (row.docstring ?? '').trim();
    return {
      id: row.id,
      kind: row.kind,
      qualifiedName: row.qualified_name,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      updatedAt: row.updated_at,
      text: [`${row.qualified_name}`, `${row.file_path}:${row.start_line} (${row.kind})`, doc, body].filter(Boolean).join('\n'),
      body: full,
    };
  }
}
