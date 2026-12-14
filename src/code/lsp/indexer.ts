/**
 * Background pass that turns a language server into edges of OUR graph.
 *
 * Why precompute instead of asking on demand: rarity — how rare a seed is — is a function of how many
 * owners use it, and that number is only meaningful over the whole union graph. Asking the server for
 * the few seeds of one query would compute rarity from a partial graph and quietly rank worse. So the
 * pass walks declarations in priority order (classes, then functions, then public methods), stores
 * one row per reference site, and a search reads what is already there.
 *
 * Until the pass reaches a seed, "who uses" answers from codegraph and the lexical channel and says
 * `lsp: "indexing N%"` — the same honest shape as vectors: partial coverage, never a false zero.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { CodegraphSource } from '../codegraph-source.js';
import {
  DEFAULT_LSP_COMMANDS,
  LspProcess,
  defaultExcludes,
  defaultSettings,
  defaultStorage,
  ignoredSite,
  isDependencyLine,
  languageOf,
  type LspLocation,
} from './provider.js';
import { LspEdgeStore, fileStamp, type ElementRow, type LspEdgeAggregate, type StoredSite } from './edge-store.js';

/** Project-level settings: `project.codegraph.lsp` in the project metadata. */
export interface LspConfig {
  /** `false` turns the pass off for this project without removing the settings. */
  enabled?: boolean;
  /**
   * Server for PHP: `"phpactor"` (default, MIT — can be shipped), `"intelephense"` (personal licence,
   * never bundled) or an argv.
   */
  php?: string | string[];
  /** Same choice for any other language: `{typescript: ["typescript-language-server","--stdio"]}`. */
  languages?: Record<string, string | string[]>;
  /** Explicit argv for every language; wins over the per-language choice. */
  command?: string[];
  timeoutMs?: number;
  memoryMb?: number;
  /** How many elements one pass may work through; 0 = all (default). */
  limit?: number;
  /** CPU budget of the pass, percent (default 50): the rest of the machine belongs to queries. */
  cpuPercent?: number;
  /** Unload the server after this much idle time (default 30 min, 0 = keep). */
  idleUnloadMs?: number;
  /** Where the server keeps its own index (default `DATA_DIR/.code-lsp/<project>-<server>`). */
  storage?: string;
  /**
   * Ask the server inside a query when the declaration has no stored answer yet (default true). The
   * answer is written back, so the same question is a store read next time and the index grows from
   * use; the background pass fills the rest.
   */
  onDemand?: boolean;
  /** Time a single query may spend on live LSP requests (default 2500 ms): past it, the answer goes
   * without the missing seeds and says how many it left out. */
  budgetMs?: number;
  /** Live requests in flight at once (default 2). One server answers them in order; this only keeps
   * the pipeline full — the per-request latency is the server's, not ours. */
  parallel?: number;
  /**
   * Keep filling the store in the background (default true). With `false` the index grows only from
   * the queries themselves — the mode for an interactive deployment, where a pass would compete with
   * the answers for CPU: measured on ALB, a running pass added ~2 s to every usages query.
   */
  background?: boolean;
  /**
   * Below this coverage the LSP does not touch rarity: at 14 % the owners it knows are a biased
   * sample, and using them as the union would re-weight every seed. Live answers then only add the
   * places they found. Above it, rarity is computed over the union (default 0.25).
   */
  rarityMinCoverage?: number;
}

export type LspState = 'off' | 'indexing' | 'ready' | 'unavailable';

export interface LspStatus {
  state: LspState;
  done: number;
  total: number;
  percent: number;
  etaSeconds?: number;
  /** Elements per minute observed on this pass — the number the README quotes. */
  ratePerMinute?: number;
  server?: string;
  command?: string[];
  licenceNote?: string;
  edges?: number;
  pending?: number;
  latency?: { p50: number; p90: number };
  memoryMb?: number;
  /** First pass over a large repo is long; a restart continues instead of starting over. */
  resumed?: boolean;
  /** A live query may ask the server itself; `rarityFromLsp` says whether its owners count for rarity. */
  onDemand?: boolean;
  rarityFromLsp?: boolean;
  indexingMs?: number;
  error?: string;
}

const INTEL = 'intelephense';

/** A PHP server that exists on this machine, in the order the licence allows. */
export function resolvePhpServer(choice: string | string[] | undefined): { command: string[]; licenceNote?: string } | undefined {
  if (Array.isArray(choice)) return { command: choice };
  const wanted = choice?.toLowerCase();
  if (wanted && wanted !== INTEL && wanted !== 'phpactor') return { command: [choice!, '--stdio'] };
  if (wanted === INTEL) return intelephense();
  const phpactor = onPath('phpactor');
  if (phpactor) return { command: [phpactor, 'language-server'] };
  if (wanted === 'phpactor') return undefined;
  // Nothing configured: an installed intelephense is still better than no edges at all, but it is the
  // user's personal licence, so the answer says so.
  return intelephense();
}

function onPath(program: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, program);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

/** The installed intelephense, wherever npm put it, without ever installing it ourselves. */
export function intelephensePath(): string | undefined {
  const direct = onPath(INTEL);
  if (direct) return direct;
  const home = os.homedir();
  const roots = [
    path.join(home, '.nvm/versions/node'),
    path.join(home, '.npm-global/lib/node_modules'),
    path.join(home, '.local/lib/node_modules'),
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ];
  for (const root of roots) {
    const candidates: string[] = [];
    if (root.endsWith('node_modules')) candidates.push(path.join(root, INTEL, 'lib', `${INTEL}.js`));
    else {
      let entries: string[];
      try {
        entries = fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      } catch {
        continue;
      }
      for (const entry of entries) candidates.push(path.join(root, entry, 'lib/node_modules', INTEL, 'lib', `${INTEL}.js`));
    }
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const LICENCE_NOTE = 'intelephense: personal licence, single user only — do not ship or serve it to several users; phpactor (MIT) is the default';

function intelephense(): { command: string[]; licenceNote?: string } | undefined {
  const lib = intelephensePath();
  if (!lib) return undefined;
  return { command: [process.execPath, lib, '--stdio'], licenceNote: LICENCE_NOTE };
}

/** Several people on one server must not run a single-user licence. */
export function multiUser(dataDir: string): boolean {
  if (process.env.LSP_MULTI_USER === '1') return true;
  try {
    const db = new Database(path.join(dataDir, 'auth.db'), { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined;
      return (row?.n ?? 0) > 1;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export interface LspIndexerOptions {
  project: string;
  root: string;
  dataDir: string;
  config: LspConfig;
  source: CodegraphSource;
  /** Store file; defaults next to the vectors under `DATA_DIR/.code-lsp`. */
  storeFile: string;
}

export class LspIndexer {
  private readonly store: LspEdgeStore;
  private readonly config: LspConfig;
  private server?: LspProcess;
  private state: LspState = 'off';
  private total = 0;
  private done = 0;
  private error?: string;
  private startedAt?: number;
  private running = false;
  private stopping = false;
  private lastRequestAt = 0;
  private seededAt?: number;
  private idleTimer?: NodeJS.Timeout;
  private serverChoice?: { command: string[]; licenceNote?: string; language: string };

  constructor(private readonly options: LspIndexerOptions) {
    this.config = options.config;
    this.store = new LspEdgeStore(options.storeFile);
  }

  /** Status without touching the disk or starting anything: `code_status` is called often. */
  status(): LspStatus {
    if (process.env.LSP_DISABLE === '1') return { state: 'off', done: 0, total: 0, percent: 0, onDemand: false, rarityFromLsp: false };
    const base = {
      state: this.state,
      done: this.done,
      total: this.total,
      percent: this.total ? Math.min(100, Math.floor((this.done / this.total) * 100)) : 0,
      server: this.server?.serverName ?? this.serverChoice?.command.map((part) => path.basename(part)).join(' '),
      command: this.serverChoice?.command,
      licenceNote: this.serverChoice?.licenceNote,
      error: this.error,
      onDemand: this.config.onDemand !== false,
      rarityFromLsp: this.rarityReady(),
    };
    if (this.state === 'off' || this.state === 'unavailable') return base;
    const rate = this.ratePerMinute();
    const pending = Math.max(0, this.total - this.done);
    return {
      ...base,
      ...(rate ? { ratePerMinute: rate, etaSeconds: Math.round(pending / (rate / 60)) } : {}),
      latency: this.server?.latency,
      memoryMb: this.server?.memoryMb(),
      ...(this.server?.indexedMs ? { indexingMs: this.server.indexedMs } : {}),
      onDemand: this.config.onDemand !== false,
      rarityFromLsp: this.rarityReady(),
    };
  }

  /** Elements per minute of the current pass, smoothed by the pass's own clock. */
  private ratePerMinute(): number | undefined {
    if (!this.startedAt || this.done === 0) return undefined;
    const minutes = (Date.now() - this.startedAt) / 60_000;
    if (minutes <= 0.01) return undefined;
    return Math.round(this.done / minutes);
  }

  /** LSP edges of these seeds, aggregated per owner. Empty until the pass reached them. */
  edges(seeds: string[]): LspEdgeAggregate[] {
    // The store, not the pass: edges from a previous run stay usable before this run reaches them,
    // and a project without an LSP source has no indexer at all (so no edges to read).
    return this.store.edgesFor(seeds);
  }

  /** Reference sites of these declarations, for the `noProdUsage` tally of a search hit. */
  sitesOfSeeds(seeds: string[]): Array<{ seed: string; file: string; line: number; owner: string }> {
    return this.store.sitesOfSeeds(seeds);
  }

  /** Distinct owners per seed in the LSP part of the union (rarity denominator). */
  userCounts(seeds: string[]): Map<string, number> {
    return this.store.userCounts(seeds);
  }

  private store_edges(): number {
    try {
      return this.store.stats().edges;
    } catch {
      return 0;
    }
  }

  /** Share of declarations with a stored answer, 0..1. */
  coverage(): number {
    if (this.total <= 0) return 0;
    return Math.min(1, this.done / this.total);
  }

  /** Whether the union is complete enough for its owner counts to drive rarity. */
  rarityReady(): boolean {
    return this.coverage() >= (this.config.rarityMinCoverage ?? 0.25);
  }

  /**
   * On-the-fly answers for the seeds a query is about to rank: ask the server now, write what it says
   * into the store. This is the same `one()` the pass uses, so a live answer and a precomputed one are
   * indistinguishable afterwards — and the second question about the same declaration costs nothing.
   */
  async ensure(seeds: string[], budgetMs = this.config.budgetMs ?? 2500): Promise<{ asked: number; skipped: number; ms: number; starting?: boolean }> {
    const started = Date.now();
    // `LSP_DISABLE=1` turns the source off for the whole process, on-demand path included — it is the
    // switch used to measure the other providers on their own.
    if (this.config.enabled === false || this.config.onDemand === false || process.env.LSP_DISABLE === '1') {
      return { asked: 0, skipped: seeds.length, ms: 0 };
    }
    const missing = this.store.unanswered(seeds);
    if (missing.length === 0) return { asked: 0, skipped: 0, ms: 0 };
    // A query never waits for a server to boot: starting it takes tens of seconds on a large
    // repository, and that cost belongs to the background, not to the answer. The next query, once the
    // server is up, gets the live answers.
    if (!this.server) {
      if (this.state !== 'unavailable') void this.refresh();
      return { asked: 0, skipped: missing.length, ms: Date.now() - started, starting: true };
    }
    const rows = new Map(
      this.options.source
        .declarationsByIds(missing)
        .map((declaration) => [
          declaration.id,
          {
            id: declaration.id,
            file: declaration.file,
            line: declaration.line,
            character: Number(declaration.character ?? 0),
            kind: declaration.kind,
            name: declaration.name,
            stamp: '',
          },
        ]),
    );
    const queue = missing.map((id) => rows.get(id)).filter((row): row is ElementRow => Boolean(row));
    // A live query is a strong signal of what the project actually asks about.
    this.store.markQueried(missing);
    this.store.seedQueue(queue.map((row) => ({ ...row, stamp: fileStamp(path.join(this.options.root, row.file)) ?? '' })));
    let asked = 0;
    const parallel = Math.max(1, Math.min(8, this.config.parallel ?? 2));
    const deadline = started + Math.max(200, budgetMs);
    for (let i = 0; i < queue.length; i += parallel) {
      if (Date.now() >= deadline) break;
      const batch = queue.slice(i, i + parallel);
      const left = Math.max(0, deadline - Date.now());
      // The request timeout is the remaining budget: a batch cannot overrun the query by one slow
      // answer, which is what made a 2.5 s budget return after 10 s.
      const answers = await Promise.all(batch.map((row) => this.one(row, left, Math.min(left, this.config.timeoutMs ?? 5000))));
      answers.forEach((ok, index) => {
        if (ok) asked += 1;
        // A declaration the server did not answer must not be asked again by the next query for the
        // same budget: three misses park it, and the background pass retries it on the next reseed.
        else this.store.failElement(batch[index]!.id);
      });
    }
    return { asked, skipped: Math.max(0, queue.length - asked), ms: Date.now() - started };
  }

  /** Turns the pass on for a project: called from the index's refresh, never from a query. */
  enable(): void {
    if (this.state !== 'off') return;
    this.state = this.config.enabled === false ? 'off' : 'indexing';
  }

  /**
   * Queue work and make sure the loop runs. Cheap when nothing changed: the stamps of the files we
   * know are compared to the store, and only the differences re-enter the queue.
   */
  async refresh(): Promise<void> {
    if (this.config.enabled === false) {
      this.state = 'off';
      return;
    }
    if (!this.serverChoice) {
      const choice = this.choose();
      if (!choice) return;
      this.serverChoice = choice;
    }
    try {
      if (!this.server) {
        const spec = {
          command: this.serverChoice.command,
          root: this.options.root,
          storage: this.config.storage ?? defaultStorage(this.options.dataDir, this.options.project, this.serverChoice.language),
          timeoutMs: this.config.timeoutMs ?? 5000,
          memoryMb: this.config.memoryMb,
          licenceNote: this.serverChoice.licenceNote,
          exclude: defaultExcludes(),
        };
        this.store.identify(`${this.serverChoice.command.join(' ')}@${this.options.root}`);
        const settings = defaultSettings(this.serverChoice.command.join(' '), this.config.memoryMb);
        this.server = await LspProcess.start(spec, settings);
        // The server must lose every CPU race against an interactive query.
        try {
          if (this.server.pid) os.setPriority(this.server.pid, 10);
        } catch {
          /* not permitted on this platform; the pass's own pacing still applies */
        }
        if (!this.server.capabilities.usable) {
          // A server that was killed mid-pass may hold a lock on its own index and never answer; one
          // retry with a rebuilt index is cheap next to a pass that silently never starts.
          await this.server.stop();
          this.server = await LspProcess.start({ ...spec, clearCache: true }, settings);
        }
        if (!this.server.capabilities.usable) {
          this.state = 'unavailable';
          this.error = `server ${this.server.serverName} declares no textDocument/references`;
          await this.server.stop();
          this.server = undefined;
          return;
        }
        if (!this.startedAt) this.startedAt = Date.now();
        if (this.state === 'off') this.state = 'indexing';
      }
      this.enqueue();
      if (this.config.background !== false) void this.loop();
    } catch (e) {
      this.state = 'unavailable';
      this.error = e instanceof Error ? e.message : String(e);
      if (process.env.LSP_DEBUG === '1') console.error('[lsp] refresh failed', e);
    }
  }

  /** The server this project would use, and whether its licence allows it here. */
  private choose(): { command: string[]; licenceNote?: string; language: string } | undefined {
    const languages = this.languages();
    if (languages.length === 0) return undefined;
    const language = languages[0]!;
    if (this.config.command?.length) return { command: this.config.command, language };
    const perLanguage = this.config.languages?.[language];
    if (perLanguage) {
      const command = Array.isArray(perLanguage) ? perLanguage : [perLanguage, '--stdio'];
      return { command, language };
    }
    if (language === 'php') {
      const php = resolvePhpServer(this.config.php);
      if (!php) {
        this.state = 'unavailable';
        this.error = 'no PHP language server found — install phpactor (MIT) or set codegraph.lsp.php';
        return undefined;
      }
      if (/intelephense/i.test(php.command.join(' ')) && multiUser(this.options.dataDir)) {
        this.state = 'unavailable';
        this.error = 'intelephense is a single-user licence and this server has several users; use phpactor';
        return { ...php, language };
      }
      return { ...php, language };
    }
    const command = DEFAULT_LSP_COMMANDS[language];
    if (!command) return undefined;
    if (!onPath(command[0]!)) {
      this.state = 'unavailable';
      this.error = `language server not installed: ${command[0]} (set codegraph.lsp.languages.${language})`;
      return undefined;
    }
    return { command, language };
  }

  /** Languages the pass can cover, most declarations first: the primary one gets the server. */
  private languages(): string[] {
    return this.options.source
      .languageCounts()
      .filter((row) => row.language && row.language !== 'unknown')
      .map((row) => row.language);
  }

  private enqueue(): void {
    const language = this.serverChoice?.language;
    if (!language) return;
    const reseed = !this.seededAt || Date.now() - this.seededAt > 10 * 60_000;
    if (reseed) {
      const declarations = this.options.source.declarations([language]);
      this.total = declarations.length;
      const stamps = new Map<string, string>();
      const rows: ElementRow[] = [];
      for (const declaration of declarations) {
        const stamp = fileStamp(path.join(this.options.root, declaration.file));
        if (!stamp) continue;
        stamps.set(declaration.file, stamp);
        rows.push({
          id: declaration.id,
          file: declaration.file,
          line: declaration.line,
          character: Number(declaration.character ?? 0),
          kind: declaration.kind,
          name: declaration.name,
          stamp,
        });
      }
      // Stamps first: `changedFiles` drops the elements of every changed file, and on the first run
      // every file is new — seeding before it would erase the queue just written.
      this.store.changedFiles(stamps);
      this.store.seedQueue(rows);
      this.seededAt = Date.now();
    }
    // Sites also live in files that declare nothing (a controller using a service), so their stamps
    // count too: without them an edit there would leave the old edges in place.
    const extra = new Map<string, string>();
    for (const file of this.store.siteFiles()) {
      const stamp = fileStamp(path.join(this.options.root, file));
      if (stamp) extra.set(file, stamp);
    }
    if (extra.size) this.store.changedFiles(extra);
    // Stamps learned here must not read as "changed" on the next pass.
    for (const [file, stamp] of extra) this.store.saveStamp(file, stamp);
    const stats = this.store.stats();
    this.done = stats.elements - stats.pending;
    if (this.state !== 'unavailable') this.state = stats.pending === 0 && stats.edges > 0 ? 'ready' : 'indexing';
  }

  /** The pass itself: one request at a time, paced to `cpuPercent`, resumable at any point. */
  private async loop(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const limit = this.config.limit && this.config.limit > 0 ? this.config.limit : Infinity;
    let worked = 0;
    let failures = 0;
    try {
      while (!this.stopping && worked < limit) {
        const [element] = this.store.queue(1);
        if (!element) break;
        const answered = await this.one(element);
        worked += 1;
        if (answered) {
          this.done = Math.min(this.total, this.done + 1);
          failures = 0;
        } else {
          // The server did not answer (timeout, or it is parsing). A declaration must not stall the
          // whole pass: it goes back in the queue with a failure counted, and three failures park it
          // until the next reseed instead of asking it forever.
          this.store.failElement(element.id);
          failures += 1;
          if (failures >= 5) return;
        }
        if (worked % 200 === 0) this.server?.closeDocuments(5);
        await this.pace();
      }
      this.finishReadyIfDone();
    } finally {
      this.running = false;
      if (this.server && this.config.idleUnloadMs !== 0) this.scheduleUnload();
    }
  }

  private finishReadyIfDone(): void {
    const stats = this.store.stats();
    this.done = stats.elements - stats.pending;
    if (stats.pending === 0) this.state = 'ready';
  }

  private readonly lineCache = new Map<string, string[]>();

  /**
   * Position of the NAME in its declaration line. codegraph records the line's indentation
   * (`start_column` 0 or 4), and a language server resolves nothing at a position that is not on the
   * identifier, so the name is located in the text. Files are read once and kept in a small cache —
   * the queue is ordered by file, so consecutive elements hit the same document.
   */
  private positionOf(element: ElementRow): { line: number; character: number } {
    const absolute = path.join(this.options.root, element.file);
    let lines = this.lineCache.get(absolute);
    if (!lines) {
      try {
        lines = fs.readFileSync(absolute, 'utf8').split('\n');
      } catch {
        return { line: element.line, character: element.character };
      }
      if (this.lineCache.size > 200) {
        const oldest = this.lineCache.keys().next().value;
        if (oldest) this.lineCache.delete(oldest);
      }
      this.lineCache.set(absolute, lines);
    }
    const name = element.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const keyword = element.kind === 'method' || element.kind === 'function' ? 'function' : element.kind === 'class' ? 'class' : element.kind === 'interface' ? 'interface' : element.kind === 'trait' ? 'trait' : '';
    const pattern = keyword ? new RegExp(`\\b${keyword}\\s+&?\\s*${name}\\b`) : new RegExp(`\\$?${name}\\b`);
    for (let line = element.line - 1; line < Math.min(element.line + 3, lines.length); line++) {
      const match = pattern.exec(lines[line] ?? '');
      if (match) {
        const offset = match[0].search(new RegExp(name));
        return { line: line + 1, character: match.index + Math.max(0, offset) };
      }
    }
    return { line: element.line, character: element.character };
  }

  private readonly siteLines = new Map<string, string[]>();

  /** The text of one reference line, read once per file (an import is not a use). */
  private siteLine(file: string, line: number): string {
    let lines = this.siteLines.get(file);
    if (!lines) {
      try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
      } catch {
        lines = [];
      }
      // A declaration with hundreds of references touches hundreds of files; 400 entries thrashed and
      // re-read the same files for every element, which is where the pass's time went.
      if (this.siteLines.size > 4096) {
        const oldest = this.siteLines.keys().next().value;
        if (oldest) this.siteLines.delete(oldest);
      }
      this.siteLines.set(file, lines);
    }
    return lines[line - 1] ?? '';
  }

  /** One declaration → its reference sites, with the enclosing owner filled in. */
  private async one(element: ElementRow, waitMs?: number, timeoutMs?: number): Promise<boolean> {
    const server = this.server;
    if (!server) return false;
    if (!server.indexingDone) {
      // The first requests would queue behind indexing and time out; wait, bounded, then try anyway
      // (a server that never announces `indexingEnded` must not park the pass forever). A live query
      // passes its own smaller bound: it may not sit out a five-minute index.
      // A live query does not sit out the index: it answers without the seeds it could not ask about,
      // and the next question finds them. The background pass waits, because it has the time.
      if (waitMs !== undefined) return false;
      const deadline = Date.now() + 30 * 60_000;
      while (!server.indexingDone && Date.now() < deadline && !this.stopping && !server.dead) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!server.indexingDone) return false;
      if (!this.startedAt) this.startedAt = Date.now();
    }
    const language = languageOf(element.file) ?? this.serverChoice?.language ?? 'plaintext';
    this.lastRequestAt = Date.now();
    const at = this.positionOf(element);
    const locations = await server.references(element.file, at.line, at.character, timeoutMs);
    if (locations === undefined) return false;
    const sites: Array<StoredSite & { owner: string }> = [];
    const byFile = new Map<string, LspLocation[]>();
    for (const location of locations) {
      const relative = path.relative(this.options.root, location.file);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (ignoredSite(relative, defaultExcludes())) continue;
      if (isDependencyLine(this.siteLine(location.file, location.line))) continue;
      const list = byFile.get(relative) ?? [];
      list.push(location);
      byFile.set(relative, list);
    }
    const spans = this.options.source.ownersIn([...byFile.keys()]);
    for (const [file, list] of byFile) {
      const owners = (spans.get(file) ?? []).sort((a, b) => b.start - a.start);
      for (const location of list) {
        const owner = owners.find((span) => span.start <= location.line && location.line <= span.end);
        if (!owner || owner.id === element.id) continue;
        sites.push({ file, line: location.line, owner: owner.id });
      }
    }
    this.store.putOwnedSites(element.id, sites, language);
    // The site file's stamp is recorded as the moment we read it: next refresh compares against this,
    // so an edit there invalidates these edges instead of leaving them stale.
    for (const file of byFile.keys()) {
      const stamp = fileStamp(path.join(this.options.root, file));
      if (stamp) this.store.saveStamp(file, stamp);
    }
    this.store.finishElement(element.id, sites.length);
    return true;
  }

  /** Keeps the pass under its CPU budget: whatever the last request took, yield the remainder. */
  private async pace(): Promise<void> {
    const percent = Math.min(100, Math.max(5, this.config.cpuPercent ?? 50));
    if (percent >= 100) return;
    const budget = Math.round(((Date.now() - this.lastRequestAt) * (100 - percent)) / percent);
    // Yielding, not spinning: the loop shares one event loop with the tools that serve queries.
    if (budget > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(budget, 5000)));
  }

  private scheduleUnload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idle = this.config.idleUnloadMs ?? 30 * 60_000;
    if (idle <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.running) return;
      void this.unload();
    }, idle);
    this.idleTimer.unref?.();
  }

  /** Frees the server's memory; the store keeps everything, so a later query needs no re-index. */
  async unload(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) await server.stop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    await this.unload();
    this.store.close();
  }
}
