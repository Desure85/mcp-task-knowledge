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
import type { CodeRules } from './code-rules.js';
import type { LspConfig } from './lsp/indexer.js';
import type { PhpstanConfig } from './typed/phpstan.js';

export interface CodegraphConfig {
  /** Absolute path to `codegraph.db`; the repository root is two levels up. */
  path: string;
  /**
   * Route table of the project, dumped from its own config (`yii2` has no `route:list`): an array of
   * `{method, path, route, handler}` where `handler` is `ns::Class::actionX`. The server reads it for
   * `code_path {from:"route: …"}`; the file is the project's, not codegraph's, because the indexer
   * rebuilds its database and would drop anything written into it.
   */
  routes?: string;
  /**
   * Node kinds to index (default: class, interface, trait, struct, enum, method, function, constant,
   * field, property). A constant or a property is a thing an agent looks up by name — "where is this
   * defined, is it used" — so it is a symbol like any other.
   */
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
  /** Project rules: edges codegraph cannot see, added by us (see code-rules.ts). */
  rules?: CodeRules;
  /**
   * Language-server source of edges (`false` turns it off for this project). Off by itself when no
   * server is installed — the answer then says `lsp: "unavailable"` instead of pretending.
   */
  lsp?: LspConfig | false;
  /**
   * Typed resolvers that refine only the call sites the graph cannot type. PHPStan is the measured
   * one: the analyser runs outside the repository, its cache too, and the repository is read-only.
   */
  typed?: {
    phpstan?: PhpstanConfig;
    /** Whether a typed provider's owners count for rarity (default false: a partial run is biased). */
    countsForRarity?: boolean;
  };
}

export interface NodeLite {
  id: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  endLine: number;
}

/**
 * Name resolution for the overlay: codegraph knows node ids, while a binding is written as a name
 * (`Impl::class`, a string in a config), so the rules need both directions — name → node, and a
 * method → the class that declares it.
 */
export interface CodeStructure {
  byId: Map<string, NodeLite>;
  /** `App\Payment` → the class node. */
  classesByFqn: Map<string, NodeLite>;
  methodsByClassFqn: Map<string, Map<string, NodeLite>>;
  membersByClassId: Map<string, string[]>;
  ownerByNode: Map<string, string>;
  byFile: Map<string, NodeLite[]>;
  classesByFile: Map<string, NodeLite[]>;
}

const CLASS_KINDS = new Set(['class', 'interface', 'trait', 'enum', 'struct']);

export type Relation = 'calls' | 'called_by' | 'contains' | 'member_of';

export interface CodeSymbol {
  id: string;
  kind: string;
  /** Last segment of the qualified name: the method, property or constant name on its own. */
  name: string;
  qualifiedName: string;
  filePath: string;
  startLine: number;
  endLine: number;
  /** `static function`: no `->x` reaches it through Yii2 `__get`, and `::x` is a constant, never magic. */
  isStatic: boolean;
  updatedAt: number;
  text: string;
}

const DEFAULT_KINDS = ['class', 'interface', 'trait', 'struct', 'enum', 'method', 'function', 'constant', 'field', 'property'];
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
  is_static?: number | null;
}

export class CodegraphSource {
  readonly root: string;
  private readonly kinds: string[];
  private readonly include: string[];
  private readonly exclude: string[];
  private readonly skipTrivial: boolean;
  private readonly bodyChars: number;
  private visibilityColumn?: boolean;

  /** Path to the project's route table dump, when the project has one (`CodegraphConfig.routes`). */
  get routeTablePath(): string | undefined {
    return this.config.routes;
  }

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
          `SELECT id, kind, name, qualified_name, file_path, start_line, end_line, updated_at, docstring,
                  ${this.columns().has('is_static') ? 'is_static' : 'NULL AS is_static'}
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

  /**
   * Graph neighbours of the given nodes: what they call, what calls them, the class that contains a
   * method and the methods a class contains. `degree` is the neighbour's total `calls` fan-in, used
   * to damp hubs (loggers, helpers) that are called from everywhere.
   */
  neighbours(ids: string[]): Array<{ from: string; id: string; relation: Relation; degree: number }> {
    if (ids.length === 0 || !this.hasEdges()) return [];
    const marks = ids.map(() => '?').join(',');
    return this.read((db) =>
      db
        .prepare(
          `WITH pairs AS (
             SELECT source AS frm, target AS nid, CASE kind WHEN 'calls' THEN 'calls' ELSE 'contains' END AS relation
               FROM edges WHERE source IN (${marks}) AND kind IN ('calls','contains')
             UNION ALL
             SELECT target, source, CASE kind WHEN 'calls' THEN 'called_by' ELSE 'member_of' END
               FROM edges WHERE target IN (${marks}) AND kind IN ('calls','contains'))
           SELECT DISTINCT p.frm AS "from", p.nid AS id, p.relation AS relation,
                  (SELECT COUNT(*) FROM edges e WHERE e.target = p.nid AND e.kind = 'calls') AS degree
             FROM pairs p`,
        )
        .all(...ids, ...ids) as Array<{ from: string; id: string; relation: Relation; degree: number }>,
    );
  }

  private edges?: boolean;

  /** Older or partial indexes may lack `edges`; search then works without the graph. */
  /**
   * Who uses the given nodes: every `calls` edge into them or into the members of a given class,
   * lifted to the caller's owner (the class that contains the calling method, or the function itself).
   * `fanOut` is the owner's total outgoing calls, used to damp classes that call into everything.
   */
  callers(ids: string[]): Array<{ owner: string; seed: string }> {
    if (ids.length === 0 || !this.hasEdges()) return [];
    const marks = ids.map(() => '?').join(',');
    return this.read((db) =>
      db
        .prepare(
          `WITH targets AS (
             SELECT id AS seed, id AS target FROM nodes WHERE id IN (${marks})
             UNION
             SELECT source, target FROM edges WHERE source IN (${marks}) AND kind = 'contains'),
           hits AS (
             SELECT t.seed, e.source AS caller FROM targets t JOIN edges e ON e.target = t.target AND e.kind = 'calls')
           SELECT COALESCE(
                    (SELECT c.source FROM edges c JOIN nodes o ON o.id = c.source
                      WHERE c.target = h.caller AND c.kind = 'contains' AND o.kind IN ('class','interface','trait','struct','enum')
                      LIMIT 1),
                    h.caller) AS owner,
                  h.seed AS seed
             FROM hits h`,
        )
        .all(...ids, ...ids) as Array<{ owner: string; seed: string }>,
    );
  }

  /**
   * Inheritance closure over `extends` / `implements`, level by level in one recursive query. Rows at
   * a depth beyond `maxDepth` are the proof that the walk was cut rather than finished: the caller
   * reports that instead of silently claiming the list is complete. The `path` guard stops a cycle
   * (a class cannot inherit from itself, but a partial index can say it does).
   */
  subclasses(
    seedIds: string[],
    maxDepth: number,
  ): { rows: Array<{ id: string; depth: number; relation: string; parent: string }>; truncated: boolean } {
    if (seedIds.length === 0 || !this.hasInheritance()) return { rows: [], truncated: false };
    const marks = seedIds.map(() => '?').join(',');
    const rows = this.read(
      (db) =>
        db
          .prepare(
            `WITH RECURSIVE walk(id, depth, relation, parent, path) AS (
             SELECT e.source, 1, e.kind, e.target, e.target || '|' || e.source
               FROM edges e WHERE e.target IN (${marks}) AND e.kind IN ('extends','implements')
             UNION ALL
             SELECT e.source, w.depth + 1, e.kind, e.target, w.path || '|' || e.source
               FROM walk w JOIN edges e ON e.target = w.id AND e.kind IN ('extends','implements')
              WHERE w.depth <= ? AND instr(w.path, '|' || e.source) = 0)
           SELECT id, depth, relation, parent FROM walk LIMIT 5000`,
          )
          .all(...seedIds, maxDepth) as Array<{ id: string; depth: number; relation: string; parent: string }>,
    );
    return { rows: rows.filter((row) => row.depth <= maxDepth), truncated: rows.some((row) => row.depth > maxDepth) };
  }

  /** Classes this one extends (and interfaces it implements) — needed to find a property's type in a parent. */
  parents(classId: string): NodeLite[] {
    if (!this.hasEdges()) return [];
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line
             FROM edges e JOIN nodes n ON n.id = e.target
            WHERE e.source = ? AND e.kind IN ('extends','implements')`,
        )
        .all(classId) as Array<{ id: string; kind: string; name: string; qualified_name: string; file_path: string; start_line: number; end_line: number }>,
    );
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      qualifiedName: row.qualified_name,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
    }));
  }

  /** Incoming edges of these nodes with their `kind`, for a walk towards the program's entry points. */
  incomingEdges(ids: string[], kinds: string[]): Array<{ source: string; target: string; kind: string }> {
    if (ids.length === 0 || !this.hasEdges()) return [];
    const marks = ids.map(() => '?').join(',');
    const marksKinds = kinds.map(() => '?').join(',');
    return this.read((db) =>
      db
        .prepare(`SELECT source, target, kind FROM edges WHERE target IN (${marks}) AND kind IN (${marksKinds})`)
        .all(...ids, ...kinds) as Array<{ source: string; target: string; kind: string }>,
    );
  }

  /**
   * Route nodes codegraph's framework resolvers created (laravel, express, nestjs, …) with the handlers
   * each points at. Empty on an index whose language or framework has no resolver — a Yii2 index has none.
   */
  routeNodes(): Array<{ id: string; name: string; file: string; line: number; handlers: string[] }> {
    if (!this.hasEdges()) return [];
    const hasRoutes = this.read((db) => Boolean(db.prepare(`SELECT 1 FROM nodes WHERE kind = 'route' LIMIT 1`).get()));
    if (!hasRoutes) return [];
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT r.id AS id, r.name AS name, r.file_path AS file, r.start_line AS line,
                  (SELECT GROUP_CONCAT(e.target) FROM edges e WHERE e.source = r.id) AS handlers
             FROM nodes r WHERE r.kind = 'route'`,
        )
        .all() as Array<{ id: string; name: string; file: string; line: number; handlers: string | null }>,
    );
    return rows.map((row) => ({ ...row, handlers: (row.handlers ?? '').split(',').filter(Boolean) }));
  }

  /** Members codegraph records for a class (`contains` edges), in source order. */
  members(classId: string): NodeLite[] {
    if (!this.hasEdges()) return [];
    const rows = this.read(
      (db) =>
        db
          .prepare(
            `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line
             FROM edges e JOIN nodes n ON n.id = e.target
            WHERE e.source = ? AND e.kind = 'contains' ORDER BY n.start_line`,
          )
          .all(classId) as Array<{
          id: string;
          kind: string;
          name: string;
          qualified_name: string;
          file_path: string;
          start_line: number;
          end_line: number;
        }>,
    );
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      qualifiedName: row.qualified_name,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
    }));
  }

  /** Source lines of a file for one answer; `cache` keeps a file read once per call. */
  fileLines(filePath: string, cache: Map<string, string[]>): string[] | undefined {
    const cached = cache.get(filePath);
    if (cached) return cached;
    let lines: string[];
    try {
      lines = fs.readFileSync(path.join(this.root, filePath), 'utf8').split('\n');
    } catch {
      return undefined;
    }
    cache.set(filePath, lines);
    return lines;
  }

  private inheritance?: boolean;

  /** Older or partial indexes may carry no inheritance edges; "descendants" then says so. */
  hasInheritance(): boolean {
    if (this.inheritance === undefined) {
      this.inheritance =
        this.hasEdges() &&
        this.read((db) =>
          Boolean(db.prepare(`SELECT 1 FROM edges WHERE kind IN ('extends','implements') LIMIT 1`).get()),
        );
    }
    return this.inheritance;
  }

  /**
   * Edges that mean "something uses this element", with the user's file: `calls`, `references`,
   * `instantiates`, `extends`, `implements`. `contains` and `imports` are structure, not use — a
   * `use X;` line must not make X look alive. `sourceKind` is the user's node kind (a method that
   * calls, a class that extends).
   */
  usageEdges(ids: string[]): Array<{ id: string; kind: string; file: string; sourceKind: string }> {
    if (ids.length === 0 || !this.hasEdges()) return [];
    const marks = ids.map(() => '?').join(',');
    return this.read((db) =>
      db
        .prepare(
          `SELECT e.target AS id, e.kind AS kind, n.file_path AS file, n.kind AS sourceKind
             FROM edges e JOIN nodes n ON n.id = e.source
            WHERE e.target IN (${marks}) AND e.kind IN ('calls','references','instantiates','extends','implements')`,
        )
        .all(...ids) as Array<{ id: string; kind: string; file: string; sourceKind: string }>,
    );
  }

  private nodeIds = new Map<string, string | null>();

  /** A class node by its qualified name (with either separator), for the magic channel's owner lookup. */
  nodeIdByQualifiedName(qualifiedName: string): string | undefined {
    const cached = this.nodeIds.get(qualifiedName);
    if (cached !== undefined) return cached ?? undefined;
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT id FROM nodes WHERE qualified_name = ? AND kind IN ('class','interface','trait','struct','enum') LIMIT 1`,
        )
        .all(qualifiedName) as Array<{ id: string }>,
    );
    if (this.nodeIds.size > 2000) this.nodeIds.clear();
    const id = rows[0]?.id ?? null;
    this.nodeIds.set(qualifiedName, id);
    return id ?? undefined;
  }

  private classUsers = new Map<string, string[]>();

  /**
   * Files that reach a class — where a magic property can be read from. Imports are included: a file
   * that imports the class is where `$obj->x` would be written, even though the import is not a use.
   */
  classUserFiles(classId: string): string[] {
    const cached = this.classUsers.get(classId);
    if (cached) return cached;
    if (!this.hasEdges()) return [];
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT DISTINCT n.file_path AS file
             FROM edges e JOIN nodes n ON n.id = e.source
            WHERE e.target = ? AND e.kind IN ('references','instantiates','imports','calls','extends','implements')`,
        )
        .all(classId) as Array<{ file: string }>,
    );
    // Same filters as the symbols, except that tests stay: an impact list reports them apart, and a
    // lint copy under `.answer-DEV-…` or a vendor tree is not the code at all.
    const files = rows.map((row) => row.file).filter((file) => this.wantedPath(file, true));
    if (this.classUsers.size > 500) this.classUsers.clear();
    this.classUsers.set(classId, files);
    return files;
  }

  /** Yii view templates: a magic property is read there with no import of the class in sight. */
  viewFiles(): string[] {
    if (!this.hasFilesTable()) return [];
    return this.read((db) =>
      (db.prepare(`SELECT path FROM files WHERE language = 'php' AND path LIKE '%views/%'`).all() as Array<{ path: string }>).map(
        (row) => row.path,
      ),
    );
  }

  /** Stamp of the file table: a cached scan of the views is rebuilt when codegraph saw a change. */
  filesStamp(): string {
    if (!this.hasFilesTable()) return 'none';
    const row = this.read((db) => db.prepare(`SELECT COUNT(*) AS n, MAX(modified_at) AS m FROM files`).get()) as
      | { n: number; m: number | null }
      | undefined;
    return `${row?.n ?? 0}:${row?.m ?? 0}`;
  }

  private nodeColumns?: Set<string>;

  /** `is_static` is optional: an older index without it just cannot tell, and usage says so. */
  private columns(): Set<string> {
    if (!this.nodeColumns) {
      this.nodeColumns = new Set(
        (this.read((db) => db.prepare(`PRAGMA table_info(nodes)`).all()) as Array<{ name: string }>).map((column) => column.name),
      );
    }
    return this.nodeColumns;
  }

  /** Incoming `calls` per node (0 = nothing in the graph calls it: dead code, or reached via DI/routing). */
  incomingCalls(ids: string[]): Map<string, number> {
    const out = new Map<string, number>(ids.map((id) => [id, 0]));
    if (ids.length === 0 || !this.hasEdges()) return out;
    const marks = ids.map(() => '?').join(',');
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT t.id AS id, COUNT(e.source) AS n FROM nodes t
             LEFT JOIN edges m ON m.source = t.id AND m.kind = 'contains'
             LEFT JOIN edges e ON e.kind = 'calls' AND (e.target = t.id OR e.target = m.target)
            WHERE t.id IN (${marks}) GROUP BY t.id`,
        )
        .all(...ids) as Array<{ id: string; n: number }>,
    );
    for (const row of rows) out.set(row.id, row.n);
    return out;
  }

  private hasEdges(): boolean {
    if (this.edges === undefined) {
      this.edges = this.read((db) => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edges'`).get()));
    }
    return this.edges;
  }

  private filesTable?: boolean;

  /** Files codegraph tracks, so the overlay also scans configs that carry no nodes of their own. */
  phpFiles(): Map<string, string> {
    if (!this.hasFilesTable()) return new Map();
    const rows = this.read((db) => db.prepare(`SELECT path, content_hash FROM files WHERE language = 'php'`).all() as Array<{ path: string; content_hash: string }>);
    const out = new Map<string, string>();
    for (const row of rows) if (this.wantedPath(row.path)) out.set(row.path, row.content_hash);
    return out;
  }

  private hasFilesTable(): boolean {
    if (this.filesTable === undefined) {
      this.filesTable = this.read((db) => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'`).get()));
    }
    return this.filesTable;
  }

  private structureCache?: { stamp: string; value: CodeStructure };

  /** Class and method nodes of the filtered files; the overlay resolves every name against these. */
  structure(): CodeStructure {
    // Rebuilding this map costs ~0.7 s on a 70k-node index, and the rules pass runs every 30 s.
    const stamp = this.read((db) => {
      const row = db.prepare(`SELECT COUNT(*) AS n, MAX(updated_at) AS m FROM nodes`).get() as { n: number; m: number | null };
      return `${row.n}:${row.m}`;
    });
    if (this.structureCache?.stamp === stamp) return this.structureCache.value;
    const out: CodeStructure = {
      byId: new Map(),
      classesByFqn: new Map(),
      methodsByClassFqn: new Map(),
      membersByClassId: new Map(),
      ownerByNode: new Map(),
      byFile: new Map(),
      classesByFile: new Map(),
    };
    const classByQn = new Map<string, NodeLite>();
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT id, kind, name, qualified_name, file_path, start_line, end_line FROM nodes
            WHERE kind IN ('class','interface','trait','enum','struct','method','function')`,
        )
        .all() as Array<{ id: string; kind: string; name: string; qualified_name: string; file_path: string; start_line: number; end_line: number }>,
    );
    for (const row of rows) {
      if (!this.wanted(row)) continue;
      const node: NodeLite = {
        id: row.id,
        kind: row.kind,
        name: row.name,
        qualifiedName: row.qualified_name,
        filePath: row.file_path,
        startLine: row.start_line,
        endLine: row.end_line,
      };
      out.byId.set(node.id, node);
      const list = out.byFile.get(node.filePath) ?? [];
      list.push(node);
      out.byFile.set(node.filePath, list);
      if (CLASS_KINDS.has(node.kind)) {
        const fqn = node.qualifiedName.replace(/::/g, '\\');
        out.classesByFqn.set(fqn, node);
        classByQn.set(node.qualifiedName, node);
        const classes = out.classesByFile.get(node.filePath) ?? [];
        classes.push(node);
        out.classesByFile.set(node.filePath, classes);
      }
    }
    for (const node of out.byId.values()) {
      if (node.kind !== 'method') continue;
      const cut = node.qualifiedName.lastIndexOf('::');
      if (cut < 0) continue;
      const parent = classByQn.get(node.qualifiedName.slice(0, cut));
      if (!parent) continue;
      out.ownerByNode.set(node.id, parent.id);
      const methods = out.methodsByClassFqn.get(parent.qualifiedName) ?? new Map<string, NodeLite>();
      methods.set(node.name, node);
      out.methodsByClassFqn.set(parent.qualifiedName, methods);
      const members = out.membersByClassId.get(parent.id) ?? [];
      members.push(node.id);
      out.membersByClassId.set(parent.id, members);
    }
    this.structureCache = { stamp, value: out };
    return out;
  }

  /** Outgoing `calls` of these owners (a class counts its members), for damping in "who uses". */
  fanOut(ids: string[]): Map<string, number> {
    const out = new Map<string, number>(ids.map((id) => [id, 0]));
    if (ids.length === 0 || !this.hasEdges()) return out;
    const marks = ids.map(() => '?').join(',');
    const rows = this.read((db) =>
      db
        .prepare(
          `SELECT o.id AS id, (SELECT COUNT(*) FROM edges x WHERE x.kind = 'calls'
              AND (x.source = o.id OR x.source IN (SELECT target FROM edges m WHERE m.source = o.id AND m.kind = 'contains'))) AS n
             FROM nodes o WHERE o.id IN (${marks})`,
        )
        .all(...ids) as Array<{ id: string; n: number }>,
    );
    for (const row of rows) out.set(row.id, row.n);
    return out;
  }

  private classCountCache?: { at: number; value: number };

  /**
   * Classes in the graph: the scale for seed rarity in "who uses". Recounting 229k rows per query
   * costs more than the stale minute it saves, so the answer is cached briefly.
   */
  classCount(): number {
    const now = Date.now();
    if (this.classCountCache && now - this.classCountCache.at < 60_000) return this.classCountCache.value;
    const value = this.read((db) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM nodes WHERE kind IN ('class','interface','trait','struct','enum')`).get() as { n: number }).n,
    );
    this.classCountCache = { at: now, value };
    return value;
  }

  /**
   * Declarations the LSP pass asks about: a class is a declaration its users reference, and so is a
   * function or a method. Only public methods — a private one is used inside its own class, which
   * codegraph already resolves — and only the languages a server covers.
   */
  declarations(languages: string[]): Array<{ id: string; file: string; line: number; character: number; kind: string; name: string }> {
    if (languages.length === 0) return [];
    const marks = languages.map(() => '?').join(',');
    return this.read((db) =>
      db
        .prepare(
          `SELECT id, file_path AS file, start_line AS line, start_column AS character, kind, name
             FROM nodes
            WHERE kind IN ('class','interface','trait','function','method')
              AND language IN (${marks})
              ${this.publicMethodsOnly()}
            ORDER BY CASE kind WHEN 'class' THEN 0 WHEN 'interface' THEN 0 WHEN 'trait' THEN 0 WHEN 'function' THEN 1 ELSE 2 END, id`,
        )
        .all(...languages) as Array<{ id: string; file: string; line: number; character: number; kind: string; name: string }>,
    );
  }

  /**
   * Classes that name this one in a relation, a property or a `new` — the carriers of a chain like
   * `$access->workspace->ownerId`. A file that reaches such a carrier can read the target's member
   * without ever mentioning the target, which is why a member scan limited to files that name the
   * class misses it.
   */
  carriersOf(classId: string): string[] {
    return this.read((db) =>
      (
        db
          .prepare(
            `SELECT DISTINCT owner.source AS id FROM edges ref
               JOIN edges owner ON owner.target = ref.source AND owner.kind = 'contains'
               JOIN nodes n ON n.id = owner.source
              WHERE ref.target = ? AND ref.kind IN ('references','instantiates')
                AND n.kind IN ('class','interface','trait','struct','enum')`,
          )
          .all(classId) as Array<{ id: string }>
      ).map((row) => row.id),
    );
  }

  /** The same rows as `declarations`, for the ids a query actually asked about. */
  declarationsByIds(ids: string[]): Array<{ id: string; file: string; line: number; character: number; kind: string; name: string }> {
    if (ids.length === 0) return [];
    const out: Array<{ id: string; file: string; line: number; character: number; kind: string; name: string }> = [];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const marks = chunk.map(() => '?').join(',');
      const rows = this.read((db) =>
        db
          .prepare(
            `SELECT id, file_path AS file, start_line AS line, start_column AS character, kind, name
               FROM nodes WHERE id IN (${marks})`,
          )
          .all(...chunk) as Array<{ id: string; file: string; line: number; character: number; kind: string; name: string }>,
      );
      out.push(...rows);
    }
    return out;
  }

  /**
   * Whether this codegraph database has `nodes.visibility`.
   *
   * The column arrived with a codegraph version; an older database has methods of one visibility and
   * no column to filter by. Asking for it there fails the whole query, so the predicate is built from
   * what the schema actually has — the filter narrows, its absence does not break the answer.
   */
  private hasVisibility(): boolean {
    if (this.visibilityColumn === undefined) {
      try {
        const columns = this.read((db) => db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>);
        this.visibilityColumn = columns.some((column) => column.name === 'visibility');
      } catch {
        this.visibilityColumn = false;
      }
    }
    return this.visibilityColumn;
  }

  /** The public-methods-only predicate, or an empty string on a database that has no visibility. */
  private publicMethodsOnly(): string {
    return this.hasVisibility() ? " AND (kind <> 'method' OR visibility IS NULL OR visibility = 'public')" : '';
  }

  /** Declarations per language, one grouped query — how the pass picks the language it covers. */
  languageCounts(): Array<{ language: string; n: number }> {
    return this.read((db) =>
      db
        .prepare(
          `SELECT language, COUNT(*) AS n FROM nodes
            WHERE kind IN ('class','interface','trait','function','method')
              ${this.publicMethodsOnly()}
            GROUP BY language ORDER BY n DESC`,
        )
        .all() as Array<{ language: string; n: number }>,
    );
  }

  /**
   * Enclosing class/function of a reference site, one query per file: the owner of a use is the class
   * the use is written in, and that is what "who uses" returns.
   */
  ownersIn(files: string[]): Map<string, Array<{ start: number; end: number; id: string }>> {
    const out = new Map<string, Array<{ start: number; end: number; id: string }>>();
    if (files.length === 0) return out;
    for (let i = 0; i < files.length; i += 500) {
      const chunk = files.slice(i, i + 500);
      const marks = chunk.map(() => '?').join(',');
      const rows = this.read((db) =>
        db
          .prepare(
            `SELECT id, file_path AS file, start_line AS start, end_line AS "end" FROM nodes
              WHERE file_path IN (${marks}) AND kind IN ('class','interface','trait','enum','struct','function')`,
          )
          .all(...chunk) as Array<{ id: string; file: string; start: number; end: number }>,
      );
      for (const row of rows) {
        const list = out.get(row.file) ?? [];
        list.push({ start: row.start, end: row.end, id: row.id });
        out.set(row.file, list);
      }
    }
    return out;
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
    return this.wantedPath(row.file_path);
  }

  private wantedPath(file: string, keepTests = false): boolean {
    if (this.include.length && !this.include.some((prefix) => file.startsWith(prefix))) return false;
    if (this.exclude.some((part) => !(keepTests && part === 'tests/') && excluded(file, part))) return false;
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
      name: row.name,
      qualifiedName: row.qualified_name,
      filePath: row.file_path,
      startLine: row.start_line,
      endLine: row.end_line,
      isStatic: Boolean(row.is_static),
      updatedAt: row.updated_at,
      text: [`${row.qualified_name}`, `${row.file_path}:${row.start_line} (${row.kind})`, doc, body].filter(Boolean).join('\n'),
      body: full,
    };
  }
}
