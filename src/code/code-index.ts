/**
 * The `code` collection of a project: a virtual index over its codegraph database.
 *
 * Nothing is copied into knowledge docs. The lexical channel is codegraph's FTS; the semantic channel
 * is our vectors keyed by codegraph node id, encoded in the background and refreshed incrementally
 * from `updated_at`. Until vectors are ready, search answers from the lexical channel alone and
 * blends in semantics as encoding proceeds — the same two-stage idea as section chunks.
 */
import path from 'node:path';
import { filterVectorByLead, fuseRankings, type VectorSearchAdapter } from '../search/index.js';
import type { SearchResult } from '../types.js';
import { CodegraphSource, type CodegraphConfig, type CodeSymbol, type Relation } from './codegraph-source.js';
import {
  bodyLimits,
  classSkeletonEntries,
  elementEntries,
  renderBody,
  sliceBody,
  type BodyBlock,
  type BodyLimits,
  type BodyLine,
  type BodyMode,
} from './code-bodies.js';
import {
  accessorProperty,
  addSignal,
  countArrowTokens,
  countArrows,
  countQuoted,
  finalizeUsage,
  isTestFile,
  newTally,
  type UsageCounts,
  type UsageSignal,
  type UsageTally,
} from './code-usage.js';
import {
  aliasFamily,
  canonicalName,
  canonicalType,
  fileFacts,
  scanMembers,
  shortClassName,
  type FileFacts,
  type MemberFileHits,
  type MemberHit,
  type MemberRole,
} from './code-members.js';
import { RulesEngine, type RulesStatus } from './rules-engine.js';
import { CodeVectorStore, textHash } from './vector-store.js';

export interface CodeHit {
  id: string;
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
  score: number;
  bm25Score: number;
  vectorScore: number;
  /**
   * Calls into this element (for a class: into it or its members) that codegraph sees. 0 means a
   * candidate for dead code — or a call through an interface, DI, routing or a class-name string,
   * which codegraph does not resolve. Verify before relying on the hit.
   */
  calledBy: number;
  /** Graph neighbours (CODE_GRAPH=related|expand): where the hit is called from, what it calls, its class. */
  related?: Array<{ relation: Relation; qualifiedName: string; file: string; line: number }>;
  /** Source of the element (`include_body`): the text the agent would otherwise open the file for. */
  body?: BodyBlock;
  /** Usage signals (`usage: true`, the default): calls, Yii2 magic property access, string dispatch. */
  usage?: UsageCounts;
}

/** Name resolution of a "descendants" query: one class per namespace, never a silent merge of namesakes. */
export interface ClassSeed {
  id: string;
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
}

/** A class that inherits from the seeds, directly or through other classes. */
export interface DescendantHit extends ClassSeed {
  /** 1 = direct child of a seed. */
  depth: number;
  relation: 'extends' | 'implements';
  /** Qualified name of the class it inherits from. */
  parent: string;
  body?: BodyBlock;
}

export interface DescendantsResult {
  seeds: ClassSeed[];
  descendants: DescendantHit[];
  /** Descendants found before `limit`, not counting the cut. */
  total: number;
  /** Depth asked for; `truncated` says whether deeper classes exist. */
  depth: number;
  truncated: boolean;
  /** The index cannot answer: it carries no extends/implements edges. */
  unavailable?: string;
  bodyMode?: BodyMode;
}

/** Several classes share the name: the answer lists them and asks for the namespace instead of merging. */
export interface DescendantsAmbiguous {
  ambiguous: true;
  name: string;
  candidates: ClassSeed[];
  hint: string;
}

export type DescendantsAnswer = DescendantsResult | DescendantsAmbiguous;

/** One place that touches a member, grouped under its file. */
export interface MembersResult {
  /** The class the query named. */
  seeds: ClassSeed[];
  /** The member as written in the query (`ownerId`). */
  member: string;
  /** Every name that was searched for this member, with the Yii2 aliases (`ownerId` ↔ relation `owner`). */
  aliases: Array<{ name: string; role: MemberRole; declared: boolean }>;
  prod: { files: MemberFileHits[]; total: number };
  tests: { files: MemberFileHits[]; total: number };
  /** More places exist than `limit` allowed. */
  truncated: boolean;
  scanned: { files: number; capped: boolean };
  unavailable?: string;
}

export type MembersAnswer = MembersResult | DescendantsAmbiguous;

/** A user of the topic found by `callers()`: a class or function that calls into the seed area. */
export interface CallerHit {
  id: string;
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
  score: number;
  /** Calls from this owner into the seed area, raw edge count; `score` weighs each seed instead. */
  links: number;
  /** Seed elements it calls into (up to 3), so the agent sees why it is listed. */
  via: string[];
}

/** A seed of "who uses" and what its links are worth (see `callers()` for the formula). */
export interface CallerSeed extends CodeHit {
  /** Multiplier on every link from a caller into this seed. */
  weight: number;
  /** Distinct owners that call into the seed — the rarity input. */
  users: number;
  /** The query names this class (or a method of it) verbatim: full weight, no rarity penalty. */
  explicit?: boolean;
}

export interface CallersResult {
  seeds: CallerSeed[];
  callers: CallerHit[];
  /** Distinct callers found before `limit` cuts the list: the "всего N" of a hub. */
  total: number;
  /** Seeds used by more than `CODE_CALLERS_HUB_THRESHOLD` owners; the answer lists their top, not all. */
  hubs?: Array<{ id: string; qualifiedName: string; users: number }>;
}

export interface CodeIndexStatus {
  symbols: number;
  encoded: number;
  /** Symbols still waiting for a vector. */
  pending: number;
  /** Encoding speed over the last slices, symbols per second (absent when idle). */
  rate?: number;
  /** Estimated time to finish at that speed. */
  etaSeconds?: number;
  /** Share of symbols with vectors, 0..100. */
  percent: number;
  lastSyncAt?: string;
  syncing: boolean;
  error?: string;
  /** Overlay edges from the project rules; absent when the project has none. */
  rules?: RulesStatus;
}

const LEXICAL_POOL = 200;
/** Below this many characters a body fragment is noise, not a body: one line with its number rarely fits. */
const MIN_BODY_CHARS = 120;
/** Bytes of source the usage scan may read for one answer; past it the answer says the scan was cut. */
const USAGE_SCAN_BYTES = 8_000_000;
/** Files one hit may be looked up in: a class used in 300 files must not cost 300 reads per hit. */
const USAGE_SCAN_FILES = 48;
/** Files `members` reads: an impact list wants coverage, so the cap is high and its cut is reported. */
const MEMBERS_SCAN_FILES = 400;
/** Candidates a shared short name may have before the member is not probed: reading 200 files to say
 * "ambiguous" is a worse answer than saying it at once. */
const MAX_AMBIGUOUS_PROBE = 12;
/** Symbols per embed call: keeps progress visible and lets queries interleave. */
const ENCODE_SLICE = 256;

type GraphMode = 'off' | 'related' | 'expand';

/**
 * `CODE_GRAPH`: off = fusion only; related (default) = attach neighbours to the top hits; expand = also
 * let neighbours of the top hits in on their own semantic score plus a small bonus for the link.
 * On ALB (59k symbols) expand moved MRR 0.34 → 0.37 with recall unchanged; a variant that let
 * neighbours in on the parent's score lost 8 points of recall@100 and was dropped.
 */
function graphMode(): GraphMode {
  const raw = (process.env.CODE_GRAPH ?? 'related').toLowerCase();
  return raw === 'off' || raw === 'expand' ? raw : 'related';
}

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? fallback);
  return Number.isFinite(raw) ? raw : fallback;
}

/** Hits that get neighbours attached, and neighbours per hit. */
const RELATED_HITS = 5;
const RELATED_PER_HIT = 6;
const RELATION_ORDER: Relation[] = ['member_of', 'called_by', 'calls', 'contains'];

function codeFusionAlpha(): number {
  const raw = Number(process.env.CODE_FUSION_ALPHA ?? 0.8);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.8;
}

/**
 * `CODE_CALLERS_SEED_WEIGHT` (default on): weigh each seed by how much the query asked about it and
 * how rare it is, instead of treating all twenty as equally good. Off restores the plain link count
 * and exists for A/B runs.
 */
function seedWeighting(): boolean {
  const raw = (process.env.CODE_CALLERS_SEED_WEIGHT ?? 'on').toLowerCase();
  return raw !== 'off' && raw !== '0' && raw !== 'false';
}

/** `CODE_CALLERS_HUB_THRESHOLD` (default 100 owners): a seed used more widely is reported, not listed whole. */
function hubThreshold(): number {
  return Math.max(1, envNumber('CODE_CALLERS_HUB_THRESHOLD', 100));
}

/**
 * `CODE_CALLERS_RARITY_POWER` (default 1): how hard rarity bites. 1 is the plain `log(N/(1+users))`
 * term; above 1 separates a seed used by a tenth of the graph from one used by a handful of classes
 * faster than the log alone, which on ALB is what keeps `Workspace` (351 users) under the topic.
 */
function rarityPower(): number {
  const raw = envNumber('CODE_CALLERS_RARITY_POWER', 1);
  return Math.min(4, Math.max(0, raw));
}

/**
 * `CODE_CALLERS_RELEVANCE_POWER` (default 1): how hard the query's own score separates seeds. Below
 * 1 it flattens: the fused score is noisy, and on a broad topic the users of the 3rd seed are as
 * real as the users of the 1st, so down-weighting it by half drops true users for no gain.
 */
function relevancePower(): number {
  const raw = envNumber('CODE_CALLERS_RELEVANCE_POWER', 1);
  return Math.min(4, Math.max(0, raw));
}

/**
 * `CODE_CALLERS_MULTI_SEED_BETA` (default 1; 0 restores the plain weighted sum): how much a caller
 * gains for using several different seeds instead of one. Score × (1 + β·ln k), k = the distinct
 * seeds it calls into, so a class that touches three parts of the topic outranks one that repeats a
 * single call. On the LSP-user benchmark 1 adds one gold user at @20 and one at @100, flat between
 * 0.5 and 2, so the exact value is not load-bearing.
 */
function multiSeedBeta(): number {
  return Math.min(10, Math.max(0, envNumber('CODE_CALLERS_MULTI_SEED_BETA', 1)));
}

/** `CODE_CALLERS_MULTI_SEED_MODE`: `count` (default) counts distinct seeds, `weight` sums their weights. */
function multiSeedMode(): 'count' | 'weight' {
  return (process.env.CODE_CALLERS_MULTI_SEED_MODE ?? 'count').toLowerCase() === 'weight' ? 'weight' : 'count';
}

/**
 * The ln term of the multi-seed bonus. `count` is ln k; `weight` is ln(1 + Σ other seed weights /
 * the heaviest one), so using three equally relevant seeds counts more than three marginal ones.
 */
function multiSeedBonus(refs: Map<string, number>, weight: Map<string, number>): number {
  if (multiSeedMode() === 'weight') {
    let total = 0;
    let top = 0;
    for (const seed of refs.keys()) {
      const own = Math.max(0, weight.get(seed) ?? 0);
      total += own;
      if (own > top) top = own;
    }
    return Math.log(1 + (top > 0 ? (total - top) / top : 0));
  }
  return Math.log(Math.max(1, refs.size));
}

const SEED_CLASS_KINDS = new Set(['class', 'interface', 'trait', 'enum', 'struct']);

/** Qualified-name segments, however the query writes the separator. */
function nameSegments(name: string): string[] {
  return name.split(/::|\\+/).filter(Boolean);
}

/** A qualified name reduced to dotted lowercase segments, so `A\\B::C` and `a.b.c` compare equal. */
function dotName(name: string): string {
  return nameSegments(name).join('.').toLowerCase();
}

/** A namespace as a segment-aligned prefix or suffix of a normalized qualified name. */
function within(qualified: string, ns: string): boolean {
  return qualified === ns || qualified.startsWith(`${ns}.`) || qualified.includes(`.${ns}.`);
}

/** The class a member belongs to: `A\\B::C::m` → `A\\B::C`. */
function ownerClassOf(qualifiedName: string): string | undefined {
  const cut = qualifiedName.lastIndexOf('::');
  return cut > 0 ? qualifiedName.slice(0, cut) : undefined;
}

function asSeed(symbol: CodeSymbol): ClassSeed {
  return {
    id: symbol.id,
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    file: symbol.filePath,
    line: symbol.startLine,
  };
}

function omitted(span: { from: number; to: number }, reason: string): BodyBlock {
  return {
    from: span.from,
    to: span.to,
    span,
    text: '',
    truncated: true,
    omittedLines: span.to - span.from + 1,
    omitted: true,
    reason,
  };
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export class CodeIndex {
  private readonly source: CodegraphSource;
  private readonly symbols = new Map<string, CodeSymbol>();
  /**
   * Own vector table: the shared embeddings cache keeps ~128 MB in memory and reads the rest from
   * disk per item, which a 60k-symbol corpus would hit on every query.
   */
  private readonly vectors = new Map<string, { hash: string; vec: Float32Array }>();
  private readonly store?: CodeVectorStore;
  private readonly rules?: RulesEngine;
  private storeLoaded = false;
  /** Smoothed encoding speed, symbols per second. */
  private rate = 0;
  private lastUpdatedAt = 0;
  private syncing?: Promise<void>;
  private lastSyncAt?: string;
  private error?: string;
  private nameIndex?: { stamp: string; byShort: Map<string, string[]>; byFull: Map<string, string[]> };

  constructor(
    config: CodegraphConfig,
    private readonly adapter: () => Promise<VectorSearchAdapter<CodeSymbol> | undefined>,
    storeFile?: string,
    edgesFile?: string,
  ) {
    this.source = new CodegraphSource(config);
    if (storeFile) this.store = new CodeVectorStore(storeFile);
    if (config.rules && edgesFile) this.rules = new RulesEngine(this.source, config.rules, edgesFile);
  }

  available(): boolean {
    return this.source.available();
  }

  schemaProblems(): string[] {
    return this.source.schemaProblems();
  }

  status(): CodeIndexStatus {
    const symbols = this.symbols.size;
    const encoded = this.vectors.size;
    const pending = Math.max(0, symbols - encoded);
    const rate = pending > 0 && this.rate > 0 ? Math.round(this.rate * 10) / 10 : undefined;
    return {
      symbols,
      encoded,
      pending,
      percent: symbols ? Math.floor((encoded / symbols) * 1000) / 10 : 100,
      rate,
      etaSeconds: rate ? Math.round(pending / rate) : undefined,
      lastSyncAt: this.lastSyncAt,
      syncing: Boolean(this.syncing),
      error: this.error,
      rules: this.rules?.status(),
    };
  }

  /**
   * Pull symbols changed since the last sync, drop removed ones and encode the changes in the
   * background. Returns once the symbol table is current; encoding continues after it.
   */
  sync(): Promise<void> {
    if (this.syncing) return this.syncing;
    let run: Promise<void> | undefined = undefined;
    run = (async () => {
      // Yield first: without an await the body (and its finally) would finish before `run` is
      // stored, leaving a settled promise in `syncing` that blocks every later sync.
      await Promise.resolve();
      try {
        const changed = this.source.symbols(this.lastUpdatedAt);
        for (const symbol of changed) {
          this.symbols.set(symbol.id, symbol);
          if (symbol.updatedAt > this.lastUpdatedAt) this.lastUpdatedAt = symbol.updatedAt;
        }
        if (changed.length > 0 || this.symbols.size === 0) {
          const alive = this.source.ids();
          for (const id of this.symbols.keys()) {
            if (alive.has(id)) continue;
            this.symbols.delete(id);
            if (this.vectors.delete(id)) this.store?.delete([id]);
          }
        }
        this.rules?.sync();
        this.lastSyncAt = new Date().toISOString();
        this.error = undefined;
        if (changed.length > 0) void this.encode(changed);
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
      } finally {
        if (this.syncing === run) this.syncing = undefined;
      }
    })();
    this.syncing = run;
    return run!;
  }

  private async encode(changed: CodeSymbol[]): Promise<void> {
    const adapter = await this.adapter();
    if (!adapter?.embed) return;
    this.loadStore(adapter);
    const todo = changed.filter((s) => this.vectors.get(s.id)?.hash !== textHash(s.text));
    for (let i = 0; i < todo.length; i += ENCODE_SLICE) {
      const slice = todo.slice(i, i + ENCODE_SLICE);
      const started = Date.now();
      const vecs = await adapter.embed(slice.map((s) => s.text), 'doc');
      const seconds = (Date.now() - started) / 1000;
      if (seconds > 0) {
        const current = slice.length / seconds;
        this.rate = this.rate > 0 ? this.rate * 0.7 + current * 0.3 : current;
      }
      const rows: Array<{ id: string; hash: string; vec: Float32Array }> = [];
      slice.forEach((s, j) => {
        if (!vecs[j]?.length || !this.symbols.has(s.id)) return;
        const row = { id: s.id, hash: textHash(s.text), vec: vecs[j] };
        this.vectors.set(s.id, row);
        rows.push(row);
      });
      this.store?.put(rows);
    }
  }

  /** First encode after start: take vectors from disk, keyed to the current model. */
  private loadStore(adapter: VectorSearchAdapter<CodeSymbol>): void {
    if (!this.store || this.storeLoaded) return;
    this.storeLoaded = true;
    const fp = (adapter as { fingerprint?: () => unknown }).fingerprint?.();
    this.store.open(fp ? JSON.stringify(fp) : 'unknown');
    const gone: string[] = [];
    for (const [id, row] of this.store.load()) {
      if (this.symbols.has(id)) this.vectors.set(id, row);
      else gone.push(id);
    }
    if (gone.length) this.store.delete(gone);
  }

  async search(query: string, limit: number): Promise<CodeHit[]> {
    return this.searchWithMode(query, limit, graphMode());
  }

  private async searchWithMode(query: string, limit: number, mode: GraphMode): Promise<CodeHit[]> {
    if (this.symbols.size === 0) await this.sync();
    const lexical: Array<SearchResult<CodeSymbol>> = this.source
      .lexical(query, LEXICAL_POOL)
      .flatMap((hit) => {
        const item = this.symbols.get(hit.id);
        return item ? [{ id: hit.id, score: hit.score, item }] : [];
      });
    let semantic: Array<SearchResult<CodeSymbol>> = [];
    let queryVec: Float32Array | undefined;
    const adapter = await this.adapter();
    if (adapter?.embed && this.vectors.size > 0) {
      // Only vectors already encoded: a query never waits for the background pass.
      const [q] = await adapter.embed([query], 'query');
      queryVec = q;
      const scored: Array<SearchResult<CodeSymbol>> = [];
      for (const [id, { vec }] of this.vectors) {
        const item = this.symbols.get(id);
        if (item) scored.push({ id, score: dot(q, vec), item });
      }
      semantic = filterVectorByLead(scored, scored.length).sort((a, b) => b.score - a.score).slice(0, LEXICAL_POOL);
    }
    // Code is mostly English while questions often are not: the lexical channel misses or matches
    // noise, so the code collection leans on vectors (CODE_FUSION_ALPHA, default 0.8).
    const alpha = codeFusionAlpha();
    const pool = fuseRankings(lexical, semantic, mode === 'expand' ? LEXICAL_POOL : limit, { mode: 'convex', alpha });
    const ranked = mode === 'expand' && queryVec ? this.expandByGraph(pool, semantic, queryVec, alpha).slice(0, limit) : pool.slice(0, limit);
    const hits: CodeHit[] = ranked.map((r) => ({
      id: r.id,
      qualifiedName: r.item.qualifiedName,
      kind: r.item.kind,
      file: r.item.filePath,
      line: r.item.startLine,
      score: r.score,
      bm25Score: r.bm25Score ?? 0,
      vectorScore: r.vectorScore ?? 0,
      calledBy: 0,
    }));
    // Calls that reach the implementation through its interface or a component count as calls into it.
    // codegraph counts a class through its members itself, so only alias partners are added there;
    // the overlay store has no `contains` edges and needs the members spelled out.
    const groups = hits.map((hit) => [hit.id]);
    const forGraph = this.rules ? this.rules.aliasGroups(groups) : groups;
    const counts = this.source.incomingCalls([...new Set(forGraph.flat())]);
    const overlay = this.rules ? this.rules.incomingGroups(this.rules.expandGroups(groups)) : undefined;
    hits.forEach((hit, i) => {
      let viaGraph = 0;
      for (const id of forGraph[i]) viaGraph += counts.get(id) ?? 0;
      hit.calledBy = viaGraph + (overlay?.[i] ?? 0);
    });
    if (mode !== 'off') this.attachRelated(hits.slice(0, RELATED_HITS));
    return hits;
  }

  /**
   * `include_body`: read each hit's source, within a per-element and an answer-wide budget. A class
   * gets a skeleton — declaration, member signatures, and bodies only of the members that are hits
   * themselves — because "full" for a class means the class, not its whole file.
   */
  attachBodies(hits: CodeHit[], mode: BodyMode, itemChars?: number, totalChars?: number): void {
    this.fillBodies(hits, mode, itemChars, totalChars);
  }

  private fillBodies(
    items: Array<{ id: string; line: number; body?: BodyBlock }>,
    mode: BodyMode,
    itemChars?: number,
    totalChars?: number,
  ): void {
    if (mode === 'none' || items.length === 0) return;
    const limits: BodyLimits = bodyLimits(mode, itemChars, totalChars);
    const cache = new Map<string, string[]>();
    const shown = new Set(items.map((item) => item.id));
    let remaining = limits.totalChars;
    for (const item of items) {
      const symbol = this.symbols.get(item.id);
      const span = { from: item.line, to: symbol?.endLine ?? item.line };
      if (remaining < MIN_BODY_CHARS) {
        item.body = omitted(span, 'the answer body budget is used up; read the file for the rest');
        continue;
      }
      const lines = symbol ? this.source.fileLines(symbol.filePath, cache) : undefined;
      if (!lines) {
        item.body = omitted(span, 'the source file is not on disk (moved, generated or outside the checkout)');
        continue;
      }
      const max = Math.min(limits.itemChars, remaining);
      let block: BodyBlock;
      if (SEED_CLASS_KINDS.has(symbol!.kind)) {
        const members = this.source.members(item.id);
        const bodies = new Map<string, BodyLine[]>();
        if (mode === 'full') {
          for (const member of members) {
            if (shown.has(member.id)) bodies.set(member.id, elementEntries(lines, member.startLine, member.endLine));
          }
        }
        block = renderBody(
          classSkeletonEntries(lines, { startLine: span.from, endLine: span.to }, members, bodies),
          span,
          max,
        );
        block.skeleton = true;
      } else {
        block = sliceBody(lines, span.from, span.to, max);
      }
      // A budget too small for even one line shows nothing; say that instead of an empty body.
      item.body = block.text
        ? block
        : omitted(span, 'the answer body budget is too small for this element; read the file');
      remaining -= block.text.length;
    }
  }

  /**
   * `usage`: does anything in working code reach the hit. Calls and references come from codegraph;
   * `->x` and quoted names are read from the files that can see the class, because Yii2 `__get`/`__set`
   * and string dispatch leave no edge. Absence is reported as "nothing found", never as dead code.
   */
  attachUsage(hits: CodeHit[]): void {
    const known = hits.filter((hit) => this.symbols.has(hit.id));
    if (known.length === 0) return;
    const tallies = new Map<string, UsageTally>(known.map((hit) => [hit.id, newTally()]));
    for (const edge of this.source.usageEdges([...tallies.keys()])) addSignal(tallies.get(edge.id)!, edge.file, 1, 'call');
    const texts = new Map<string, string | undefined>();
    const lines = new Map<string, string[]>();
    let remaining = USAGE_SCAN_BYTES;
    const read = (file: string): string | undefined => {
      if (texts.has(file)) return texts.get(file);
      let text: string | undefined;
      if (remaining > 0) {
        const source = this.source.fileLines(file, lines);
        if (source) {
          text = source.join('\n');
          remaining -= text.length;
        }
      }
      texts.set(file, text);
      return text;
    };
    const views = known.some((hit) => this.hasMagicCandidate(hit)) ? this.viewArrowIndex() : undefined;
    for (const hit of known) {
      const tally = tallies.get(hit.id)!;
      const symbol = this.symbols.get(hit.id)!;
      const files = this.usageFiles(symbol, tally);
      this.addMagicSignals(symbol, tally, files, read, views);
      this.addStringSignals(symbol, tally, files, read);
      if (remaining <= 0) tally.uncertain.push('the usage scan ran out of its byte budget: some files were not read');
    }
    for (const hit of known) hit.usage = finalizeUsage(tallies.get(hit.id)!);
  }

  private hasMagicCandidate(hit: CodeHit): boolean {
    const symbol = this.symbols.get(hit.id);
    if (!symbol) return false;
    if (symbol.kind === 'field' || symbol.kind === 'property') return true;
    return symbol.kind === 'method' && !symbol.isStatic && accessorProperty(symbol.name) !== null;
  }

  /**
   * Yii2 magic: `$obj->x` reaches a non-static `getX()`, `$obj->x = v` reaches `setX()`, and a static
   * accessor is unreachable that way. `::x` is never magic in PHP (a constant), so it is not searched.
   * A class that declares a real property `x` is not magic either — that access is direct usage.
   */
  private addMagicSignals(
    symbol: CodeSymbol,
    tally: UsageTally,
    files: string[],
    read: (file: string) => string | undefined,
    views: Map<string, number> | undefined,
  ): void {
    const magic = symbol.kind === 'method';
    if (magic && symbol.isStatic) return;
    const property = magic ? accessorProperty(symbol.name) : symbol.kind === 'field' || symbol.kind === 'property' ? symbol.name : null;
    if (!property) return;
    const owner = ownerClassOf(symbol.qualifiedName);
    const classId = owner ? this.source.nodeIdByQualifiedName(owner) : undefined;
    if (!classId) return;
    if (magic) {
      const declared = this.source
        .members(classId)
        .some((member) => (member.kind === 'field' || member.kind === 'property') && member.name === property);
      if (declared) return;
    }
    const signal: UsageSignal = magic ? 'magic' : 'property';
    for (const file of files) {
      const text = read(file);
      if (text) addSignal(tally, file, countArrows(text, property), signal);
    }
    if (magic && views) addSignal(tally, 'views/', views.get(property) ?? 0, 'magic');
  }

  /** String dispatch: `[$obj, 'getX']`, `call_user_func`, Yii attribute lists, event handlers. */
  private addStringSignals(
    symbol: CodeSymbol,
    tally: UsageTally,
    files: string[],
    read: (file: string) => string | undefined,
  ): void {
    const names = new Set<string>([symbol.name]);
    if (symbol.kind === 'method') {
      const property = accessorProperty(symbol.name);
      if (property) names.add(property);
    }
    for (const file of files) {
      const text = read(file);
      if (!text) continue;
      let total = 0;
      for (const name of names) total += countQuoted(text, name);
      addSignal(tally, file, total, 'string');
    }
  }

  /**
   * Files worth reading for one hit: its own file and the files that reach its class, cut at
   * `USAGE_SCAN_FILES`. A class used in three hundred files must not cost three hundred reads per hit,
   * so the cut is reported in `uncertain` instead of pretending the scan covered everything.
   */
  private usageFiles(symbol: CodeSymbol, tally: UsageTally): string[] {
    const owner = ownerClassOf(symbol.qualifiedName);
    const classId = owner ? this.source.nodeIdByQualifiedName(owner) : undefined;
    const all = new Set<string>([symbol.filePath, ...(classId ? this.source.classUserFiles(classId) : [])]);
    const files = [...all].slice(0, USAGE_SCAN_FILES);
    if (all.size > files.length) {
      tally.uncertain.push(`usage scan covered ${files.length} of ${all.size} files that reach this element`);
    }
    return files;
  }

  private viewArrows?: { stamp: string; byName: Map<string, number> };

  /** `->name` over every view template, one pass, cached until codegraph reports a file change. */
  private viewArrowIndex(): Map<string, number> {
    const stamp = this.source.filesStamp();
    if (this.viewArrows?.stamp === stamp) return this.viewArrows.byName;
    const byName = new Map<string, number>();
    const cache = new Map<string, string[]>();
    for (const file of this.source.viewFiles()) {
      const source = this.source.fileLines(file, cache);
      if (!source) continue;
      for (const line of source) countArrowTokens(line, byName);
    }
    this.viewArrows = { stamp, byName };
    return byName;
  }

  /**
   * `relation: "members"` — who reads `Workspace.ownerId`, or calls `Workspace::getOwner`. The member
   * is resolved against the class, Yii2 aliases are added (`ownerId` ↔ relation `owner`), and every
   * line that touches any of them in the files reaching the class is reported with its confidence:
   * `typed` when the receiver's type is known, `name-only` when only the name matched.
   */
  async members(query: string, opts: { limit: number; namespace?: string }): Promise<MembersAnswer> {
    if (this.symbols.size === 0) await this.sync();
    const resolved = this.resolveMemberQuery(query, opts.namespace);
    if (!resolved) {
      return {
        seeds: [],
        member: query,
        aliases: [],
        prod: { files: [], total: 0 },
        tests: { files: [], total: 0 },
        truncated: false,
        scanned: { files: 0, capped: false },
        unavailable: `no class and member in the index match '${query}' — write it as Class.member, Class::method or a fully qualified name`,
      };
    }
    if ('ambiguous' in resolved) return resolved.ambiguous;
    const { cls, member } = resolved;
    const family = aliasFamily(member);
    const files = [...new Set([cls.filePath, ...this.source.classUserFiles(cls.id)])];
    const capped = files.length > MEMBERS_SCAN_FILES;
    const scanned = capped ? files.slice(0, MEMBERS_SCAN_FILES) : files;
    const lines = new Map<string, string[]>();
    const propertyTypes = new Map<string, string | undefined>();
    const facts = new Map<string, FileFacts>();
    const propertyType = (className: string, property: string): string | undefined =>
      this.propertyTypeOf(className, property, lines, propertyTypes, facts, 2);
    const prod: MemberFileHits[] = [];
    const tests: MemberFileHits[] = [];
    for (const file of scanned) {
      const source = this.source.fileLines(file, lines);
      if (!source) continue;
      const hits: MemberHit[] = scanMembers(source, {
        target: canonicalName(cls.qualifiedName),
        aliases: family.map((alias) => alias.name),
        propertyType,
      });
      if (hits.length === 0) continue;
      (isTestFile(file) ? tests : prod).push({ file, hits: hits.map((hit) => ({ ...hit, file })) });
    }
    const count = (groups: MemberFileHits[]): number => groups.reduce((sum, group) => sum + group.hits.length, 0);
    // The limit is spent on the most important hits, not on whole files: a typed hit proves the
    // receiver is this class, so it goes before any name-only hit, and then the answer is grouped
    // back by file. A file with twenty name-only hits must not push another file's typed hit out.
    const cut = (groups: MemberFileHits[]): MemberFileHits[] => {
      const flat = groups
        .flatMap((group) => group.hits)
        .sort((a, b) =>
          a.confidence === b.confidence ? a.file.localeCompare(b.file) || a.line - b.line : a.confidence === 'typed' ? -1 : 1,
        )
        .slice(0, Math.max(1, opts.limit));
      const byFile = new Map<string, MemberFileHits>();
      for (const hit of flat) {
        const group = byFile.get(hit.file) ?? { file: hit.file, hits: [] };
        group.hits.push(hit);
        byFile.set(hit.file, group);
      }
      return [...byFile.values()];
    };
    const prodTotal = count(prod);
    const testsTotal = count(tests);
    const prodFiles = cut(prod);
    const testsFiles = cut(tests);
    return {
      seeds: [{ id: cls.id, qualifiedName: cls.qualifiedName, kind: cls.kind, file: cls.filePath, line: cls.startLine }],
      member,
      aliases: family.map((alias) => ({ ...alias, declared: this.hasMemberNode(cls, alias.name) })),
      prod: { files: prodFiles, total: prodTotal },
      tests: { files: testsFiles, total: testsTotal },
      truncated: prodTotal > count(prodFiles) || testsTotal > count(testsFiles) || capped,
      scanned: { files: scanned.length, capped },
    };
  }

  /**
   * What a usages query points at: a class (`Workspace` → who calls into it) or a member
   * (`Workspace.ownerId`, `Workspace::getOwner` → who reads it). Resolution is the same as the two
   * modes use, so the answer and the mode can never disagree.
   */
  async resolveTarget(
    query: string,
    namespace?: string,
  ): Promise<
    | { kind: 'none' }
    | { kind: 'ambiguous'; name: string; candidates: ClassSeed[]; hint: string }
    | { kind: 'class'; label: ClassSeed }
    | { kind: 'member'; label: ClassSeed & { member: string } }
  > {
    if (this.symbols.size === 0) await this.sync();
    const member = this.resolveMemberQuery(query, namespace);
    if (member && 'ambiguous' in member) return { kind: 'ambiguous', ...member.ambiguous };
    if (member && 'cls' in member) {
      const cls = member.cls;
      return {
        kind: 'member',
        label: {
          id: cls.id,
          qualifiedName: cls.qualifiedName,
          kind: cls.kind,
          file: cls.filePath,
          line: cls.startLine,
          member: member.member,
        },
      };
    }
    const resolved = this.resolveClassSeeds(query, namespace);
    if (resolved.ambiguous) {
      return {
        kind: 'ambiguous',
        name: resolved.name ?? query,
        candidates: resolved.ambiguous,
        hint: `several classes are called ${resolved.name ?? query}; pass the fully qualified name or narrow it with namespace`,
      };
    }
    const seed = resolved.seeds[0];
    return seed ? { kind: 'class', label: seed } : { kind: 'none' };
  }

  /**
   * Framework attachments a hierarchy answer adds to the inheritance closure: what an interface is
   * bound to (DI), which classes a trait is mixed into, which classes a behaviour is attached to.
   * Filled by the preset; empty without one.
   */
  async hierarchyExtras(_query: string, _namespace?: string): Promise<Record<string, unknown>> {
    return {};
  }

  /** `common\models\Workspace.ownerId` / `Workspace::getOwner` → the class that resolves and the member. */
  private resolveMemberQuery(
    query: string,
    namespace?: string,
  ): { cls: CodeSymbol; member: string } | { ambiguous: DescendantsAmbiguous } | undefined {
    const segments = query.split(/[.\\:]+/).filter(Boolean);
    for (let cut = segments.length - 1; cut >= 1; cut--) {
      const prefix = segments.slice(0, cut).join('\\');
      const resolved = this.resolveClassSeeds(prefix, namespace);
      if (resolved.ambiguous) {
        // 206 classes are called Credential: reading every one of them to find the member costs
        // seconds, and the answer would still be `ambiguous`. Past a dozen, ask for the namespace.
        const declared =
          resolved.ambiguous.length > MAX_AMBIGUOUS_PROBE
            ? []
            : resolved.ambiguous.filter((candidate) => {
          const symbol = this.symbols.get(candidate.id);
                return symbol ? this.declaresMember(symbol, segments[cut]!) : false;
              });
        if (declared.length !== 1) {
          return {
            ambiguous: {
              ambiguous: true,
              name: resolved.name ?? prefix,
              candidates: resolved.ambiguous,
              hint: `several classes are called ${resolved.name ?? prefix}; pass the fully qualified name or narrow it with namespace`,
            },
          };
        }
        const symbol = this.symbols.get(declared[0]!.id);
        if (symbol) return { cls: symbol, member: segments[cut]! };
        continue;
      }
      const seed = resolved.seeds[0];
      if (resolved.seeds.length !== 1 || !seed) continue;
      const cls = this.symbols.get(seed.id);
      if (!cls) continue;
      return { cls, member: segments[cut]! };
    }
    return undefined;
  }

  /**
   * A class "has" a member when a node carries it or its docblock declares it (`@property int
   * $ownerId`) — the only honest way to pick one `Workspace` out of three when the query gives a
   * short name: the other two do not have the member at all.
   */
  private declaresMember(cls: CodeSymbol, name: string): boolean {
    if (this.hasMemberNode(cls, name)) return true;
    const lines = this.source.fileLines(cls.filePath, this.memberLines);
    if (!lines) return false;
    const property = new RegExp(`@property(?:-read|-write)?\\s+[A-Za-z0-9_\\\\]+\\s+\\$${name}\\b`);
    const accessor = new RegExp(`function\\s+${name}\\s*\\(`);
    return lines.some((line) => property.test(line) || accessor.test(line));
  }

  private symbolNames?: Set<string>;

  private hasMemberNode(cls: CodeSymbol, name: string): boolean {
    if (!this.symbolNames || this.symbolNames.size !== this.symbols.size) {
      this.symbolNames = new Set([...this.symbols.values()].map((symbol) => symbol.qualifiedName));
    }
    return this.symbolNames.has(`${cls.qualifiedName}::${name}`);
  }

  /**
   * Declared type of a property, for typing a receiver: the class's `@property` docblock, an `@var` on
   * the property (including the `_x` behind a `getX()`), then one or two parents. Undefined is honest.
   */
  private propertyTypeOf(
    className: string,
    property: string,
    lines: Map<string, string[]>,
    cache: Map<string, string | undefined>,
    factsCache: Map<string, FileFacts>,
    hops: number,
  ): string | undefined {
    const key = `${className}::${property}`;
    if (cache.has(key)) return cache.get(key);
    cache.set(key, undefined);
    const cls = this.classByShortName(className);
    if (!cls) return undefined;
    const source = this.source.fileLines(cls.filePath, lines);
    if (!source) return undefined;
    let declared: FileFacts | undefined = factsCache.get(cls.filePath);
    if (!declared) {
      declared = fileFacts(source);
      factsCache.set(cls.filePath, declared);
    }
    let found: string | undefined;
    if (source) {
      const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const variable = new RegExp(`\\$_{0,2}${escaped}\\b`);
      // `$this->workspace` is `getWorkspace()` in Yii2: its return type beats a guess about the field.
      const getter = new RegExp(`function\\s+get${property.charAt(0).toUpperCase()}${escaped.slice(1)}\\s*\\([^)]*\\)\\s*:\\s*\\??([A-Z][A-Za-z0-9_\\\\]*)`);
      for (let index = 0; index < source.length; index++) {
        const line = source[index]!;
        const magic = /@property(?:-read|-write)?\s+([A-Z][A-Za-z0-9_\\]*)\s+\$(\w+)/.exec(line);
        if (magic && magic[2] === property) {
          found = canonicalType(magic[1]!, declared);
          break;
        }
        const returns = getter.exec(line);
        if (returns) {
          found = canonicalType(returns[1]!, declared);
          break;
        }
        const annotation = /@var\s+([A-Z][A-Za-z0-9_\\]*)(?:\|[A-Za-z_\\|]+)?\s*(?:\*\/)?\s*$/.exec(line.trim());
        if (annotation) {
          const following = source.slice(index + 1, index + 4).join(' ');
          if (variable.test(following)) {
            found = canonicalType(annotation[1]!, declared);
            break;
          }
        }
      }
    }
    if (!found && hops > 0) {
      for (const parent of this.source.parents(cls.id)) {
        found = this.propertyTypeOf(shortClassName(parent.qualifiedName), property, lines, cache, factsCache, hops - 1);
        if (found) break;
      }
    }
    cache.set(key, found);
    return found;
  }

  private readonly memberLines = new Map<string, string[]>();
  private classByNameCache?: Map<string, CodeSymbol>;

  /** Class by canonical (`common.models.workspace`) or short (`Workspace`) name — chains pass both. */
  private classByShortName(name: string): CodeSymbol | undefined {
    if (!this.classByNameCache || this.classByNameCache.size === 0) {
      const map = new Map<string, CodeSymbol>();
      for (const symbol of this.symbols.values()) {
        if (!SEED_CLASS_KINDS.has(symbol.kind)) continue;
        const short = shortClassName(symbol.qualifiedName).toLowerCase();
        if (!map.has(short)) map.set(short, symbol);
        const canonical = canonicalName(symbol.qualifiedName);
        if (!map.has(canonical)) map.set(canonical, symbol);
      }
      this.classByNameCache = map;
    }
    return this.classByNameCache.get(name.toLowerCase());
  }

  /**
   * "What are the implementations of X": resolve the name to one class (namespace-aware, namesakes are
   * reported instead of merged), then walk `extends`/`implements` transitively. The edges are
   * codegraph's; without them the answer says so rather than guessing.
   */
  async descendants(
    query: string,
    opts: {
      depth: number;
      namespace?: string;
      limit: number;
      includeBody: BodyMode;
      itemChars?: number;
      totalChars?: number;
    },
  ): Promise<DescendantsAnswer> {
    if (this.symbols.size === 0) await this.sync();
    const resolved = this.resolveClassSeeds(query, opts.namespace);
    if (resolved.ambiguous) {
      return {
        ambiguous: true,
        name: resolved.name ?? query,
        candidates: resolved.ambiguous,
        hint:
          `several classes are called ${resolved.name ?? query}; pass the fully qualified name ` +
          `(e.g. ${resolved.ambiguous[0]!.qualifiedName}) or narrow it with namespace`,
      };
    }
    const seeds = resolved.seeds;
    if (seeds.length === 0) {
      return {
        seeds,
        descendants: [],
        total: 0,
        depth: opts.depth,
        truncated: false,
        unavailable: `no class or interface in the index matches '${query}'`,
      };
    }
    if (!this.source.hasInheritance()) {
      return {
        seeds,
        descendants: [],
        total: 0,
        depth: opts.depth,
        truncated: false,
        unavailable:
          'this codegraph index carries no extends/implements edges (older or partial index); re-index the repository with codegraph',
      };
    }
    const { rows, truncated } = this.source.subclasses(
      seeds.map((seed) => seed.id),
      opts.depth,
    );
    const closest = new Map<string, { depth: number; relation: string; parent: string }>();
    for (const row of rows) {
      const prev = closest.get(row.id);
      if (!prev || row.depth < prev.depth)
        closest.set(row.id, { depth: row.depth, relation: row.relation, parent: row.parent });
    }
    for (const seed of seeds) closest.delete(seed.id);
    const descendants: DescendantHit[] = [];
    for (const [id, meta] of closest) {
      const info = this.symbolInfo(id);
      if (!info) continue;
      descendants.push({
        id,
        qualifiedName: info.qualifiedName,
        kind: info.kind,
        file: info.filePath,
        line: info.startLine,
        depth: meta.depth,
        relation: meta.relation === 'implements' ? 'implements' : 'extends',
        parent: this.symbolInfo(meta.parent)?.qualifiedName ?? meta.parent,
      });
    }
    descendants.sort((a, b) => a.depth - b.depth || a.qualifiedName.localeCompare(b.qualifiedName));
    const total = descendants.length;
    const limited = descendants.slice(0, Math.max(1, opts.limit));
    if (opts.includeBody !== 'none') this.fillBodies(limited, opts.includeBody, opts.itemChars, opts.totalChars);
    return { seeds, descendants: limited, total, depth: opts.depth, truncated, bodyMode: opts.includeBody };
  }

  /**
   * The classes a query names, one namespace at a time. An exact qualified name wins over a suffix, a
   * suffix over a bare short name, and a bare name shared by two namespaces is ambiguity to report,
   * not a list to merge: two `AbstractType` are different type families.
   */
  private resolveClassSeeds(
    query: string,
    namespace?: string,
  ): { seeds: ClassSeed[]; ambiguous?: ClassSeed[]; name?: string } {
    const ns = namespace ? dotName(namespace) : undefined;
    const pool = [...this.symbols.values()].filter(
      (symbol) => SEED_CLASS_KINDS.has(symbol.kind) && (!ns || within(dotName(symbol.qualifiedName), ns)),
    );
    const segmentsById = new Map(
      pool.map((symbol) => [symbol.id, nameSegments(symbol.qualifiedName).map((part) => part.toLowerCase())]),
    );
    const seeds = new Map<string, ClassSeed>();
    for (const raw of query.match(/[A-Za-z_][A-Za-z0-9_]*(?:(?:\\+|::)[A-Za-z_][A-Za-z0-9_]*)*/g) ?? []) {
      const want = nameSegments(raw).map((part) => part.toLowerCase());
      if (want.length === 0) continue;
      const suffix = want.join('.');
      const exact = pool.filter((symbol) => (segmentsById.get(symbol.id) ?? []).join('.') === suffix);
      const matched =
        exact.length > 0
          ? exact
          : pool.filter((symbol) => {
              const parts = segmentsById.get(symbol.id) ?? [];
              return parts.length >= want.length && parts.slice(-want.length).join('.') === suffix;
            });
      if (matched.length > 1) return { seeds: [], ambiguous: matched.map((symbol) => asSeed(symbol)), name: raw };
      const hit = matched[0];
      if (hit) seeds.set(hit.id, asSeed(hit));
    }
    return { seeds: [...seeds.values()] };
  }

  /**
   * Neighbours of the top hits as candidates, judged by their own meaning: score = the neighbour's
   * cosine scaled like the semantic channel (min-max over its pool, times alpha) + CODE_GRAPH_BETA
   * (default 0.3) × parent score × hub damping. Below the semantic pool's floor a neighbour is dropped.
   */
  private expandByGraph(
    pool: Array<SearchResult<CodeSymbol> & { bm25Score?: number; vectorScore?: number }>,
    semantic: Array<SearchResult<CodeSymbol>>,
    q: Float32Array,
    alpha: number,
  ) {
    const beta = envNumber('CODE_GRAPH_BETA', 0.3);
    const top = pool.slice(0, envNumber('CODE_GRAPH_SEEDS', 20));
    const inPool = new Map(pool.map((r) => [r.id, r]));
    const max = semantic[0]?.score ?? 1;
    const min = semantic[semantic.length - 1]?.score ?? 0;
    const span = max - min || 1;
    const parentScore = new Map(top.map((r) => [r.id, r.score]));
    const best = new Map<string, number>();
    for (const edge of this.source.neighbours(top.map((r) => r.id))) {
      const vec = this.vectors.get(edge.id)?.vec;
      if (!vec || !this.symbols.has(edge.id)) continue;
      const cos = dot(q, vec);
      if (cos < min) continue;
      const own = alpha * Math.min(1, (cos - min) / span);
      const bonus = beta * (parentScore.get(edge.from) ?? 0) / Math.log2(2 + edge.degree);
      const existing = inPool.get(edge.id);
      const score = Math.max(existing?.score ?? 0, own) + bonus;
      best.set(edge.id, Math.max(best.get(edge.id) ?? 0, score));
    }
    const out = pool.map((r) => (best.has(r.id) ? { ...r, score: best.get(r.id)! } : r));
    for (const [id, score] of best) {
      if (inPool.has(id)) continue;
      out.push({ id, item: this.symbols.get(id)!, score, bm25Score: 0, vectorScore: dot(q, this.vectors.get(id)!.vec) });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /**
   * "Who uses X": find the topic's core by meaning (the top `seeds` hits, default 20 — a wider core
   * pulls in noise: on ALB 20 seeds gave recall@20 55% vs 38% for 50), lift method hits to their
   * classes, then rank every caller outside the core by calls into it, damped by the caller's total
   * fan-out so classes that call into everything (base controllers, facades) do not crowd the list.
   * Callers are not filtered by meaning: users of payments are controllers and jobs that do not read
   * like payments, which is exactly why the plain search misses them (recall@20 20%).
   *
   * A link is worth `seed.weight`: how much the query asked about that seed (its fused score, 0..1)
   * times how rare it is, `log(N / (1 + users)) / log(N)` with N the classes in the graph. Without
   * that, a class used from everywhere (`Workspace`, 351 owners on ALB) is a seed in almost any topic and
   * buries the topic's own users under its own. A class the query names verbatim keeps full weight:
   * "who uses Workspace" must return the users of Workspace.
   */
  async callers(query: string, limit: number, seeds = 20): Promise<CallersResult> {
    const core = await this.searchWithMode(query, seeds, 'off');
    const classes = new Map<string, string>();
    for (const [id, s] of this.symbols) if (s.kind !== 'method' && s.kind !== 'function') classes.set(`${s.filePath}\0${s.qualifiedName}`, id);
    const explicit = this.namedSeeds(query);
    const coreIds = new Set<string>();
    const relevance = new Map<string, number>();
    for (const hit of core) {
      const id = this.ownerOf(hit.id, classes) ?? hit.id;
      coreIds.add(id);
      relevance.set(id, Math.max(relevance.get(id) ?? 0, hit.score));
    }
    for (const id of explicit) {
      coreIds.add(id);
      relevance.set(id, 1);
    }
    const seedOfExpanded = new Map<string, string>();
    if (this.rules) {
      const groups = this.rules.expandGroups([...coreIds].map((id) => [id]));
      [...coreIds].forEach((id, i) => {
        for (const other of groups[i]) if (!seedOfExpanded.has(other)) seedOfExpanded.set(other, id);
      });
    }
    const seedOf = (id: string): string | undefined => seedOfExpanded.get(id) ?? (coreIds.has(id) ? id : undefined);
    const tally = new Map<string, { links: number; refs: Map<string, number>; via: Map<string, number>; fanOut: number }>();
    const users = new Map<string, Set<string>>();
    const use = (owner: string, seed: string): void => {
      const seen = users.get(seed) ?? new Set<string>();
      seen.add(owner);
      users.set(seed, seen);
      if (!this.symbolInfo(owner)) return;
      const entry = tally.get(owner) ?? { links: 0, refs: new Map<string, number>(), via: new Map<string, number>(), fanOut: 0 };
      entry.links += 1;
      entry.refs.set(seed, (entry.refs.get(seed) ?? 0) + 1);
      entry.via.set(seed, (entry.via.get(seed) ?? 0) + 1);
      tally.set(owner, entry);
    };
    const callSeeds = this.rules ? this.rules.aliasGroups([[...coreIds]])[0] : [...coreIds];
    for (const edge of this.source.callers(callSeeds)) {
      if (coreIds.has(edge.owner)) continue;
      use(edge.owner, seedOf(edge.seed) ?? edge.seed);
    }
    // Overlay edges: a binding, a behaviour or a class-name reference is a use too, and on a Yii app
    // it is the only one codegraph has. Their owners' fan-out is not in codegraph's answer, so ask.
    if (this.rules) {
      for (const edge of this.rules.callers([...coreIds])) {
        const owner = this.rules.ownerOf(edge.source) ?? edge.source;
        if (coreIds.has(owner)) continue;
        use(owner, seedOf(edge.target) ?? edge.target);
      }
    }
    const classCount = seedWeighting() ? this.source.classCount() : 0;
    const weighted = classCount > 1;
    const scale = Math.log(Math.max(2, classCount));
    const power = rarityPower();
    const relevanceWeight = relevancePower();
    const weight = new Map<string, number>();
    for (const id of coreIds) {
      const used = users.get(id)?.size ?? 0;
      const rarity = Math.max(0, Math.log(classCount / (1 + used)) / scale);
      const asked = Math.min(1, Math.max(0, relevance.get(id) ?? 0)) ** relevanceWeight;
      weight.set(id, explicit.has(id) ? 1 : asked * rarity ** power);
    }
    // Fan-out is one lookup for the whole tally: as a column of the callers query it dominated the
    // cost of a search (a correlated count per returned row over a 500k-edge table).
    for (const [id, fanOut] of this.source.fanOut([...tally.keys()])) {
      const entry = tally.get(id);
      if (entry) entry.fanOut = fanOut;
    }
    const threshold = hubThreshold();
    // A hub named by the query is asked about on purpose; an unnamed one is context, and its users
    // answer "who uses this class", not the topic — so they list after the topic's own users.
    const hubOnlySeed = new Set([...users.entries()].filter(([id, owners]) => owners.size > threshold && !explicit.has(id)).map(([id]) => id));
    const ranked = [...tally.entries()]
      .flatMap(([id, t]) => {
        const s = this.symbolInfo(id);
        if (!s) return [];
        let value = t.links;
        if (weighted) {
          value = 0;
          for (const [seed, refs] of t.refs) value += (weight.get(seed) ?? 0) * refs;
          const beta = multiSeedBeta();
          if (beta > 0) value *= 1 + beta * multiSeedBonus(t.refs, weight);
        }
        return [
          {
            id,
            qualifiedName: s.qualifiedName,
            kind: s.kind,
            file: s.filePath,
            line: s.startLine,
            links: t.links,
            score: value / Math.log2(2 + t.fanOut / 50),
            via: [...t.via.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([seed]) => this.symbolInfo(seed)?.qualifiedName ?? seed),
            hubOnly: weighted && ![...t.refs.keys()].some((seed) => !hubOnlySeed.has(seed)),
          },
        ];
      })
      .sort((a, b) => (a.hubOnly === b.hubOnly ? b.score - a.score : a.hubOnly ? 1 : -1));
    const callers: CallerHit[] = ranked.slice(0, limit).map(({ hubOnly: _hubOnly, ...hit }) => hit);
    const seedHits: CallerSeed[] = [];
    const added = new Set<string>();
    const pushSeed = (id: string, calledBy: Map<string, number>): void => {
      if (added.has(id)) return;
      const s = this.symbolInfo(id);
      if (!s) return;
      added.add(id);
      const hit = core.find((h) => (this.ownerOf(h.id, classes) ?? h.id) === id);
      seedHits.push({
        id,
        qualifiedName: s.qualifiedName,
        kind: s.kind,
        file: s.filePath,
        line: s.startLine,
        score: hit?.score ?? 1,
        bm25Score: hit?.bm25Score ?? 0,
        vectorScore: hit?.vectorScore ?? 0,
        calledBy: hit?.calledBy ?? calledBy.get(id) ?? 0,
        weight: weight.get(id) ?? 0,
        users: users.get(id)?.size ?? 0,
        ...(explicit.has(id) ? { explicit: true } : {}),
      });
    };
    const injected = [...explicit].filter((id) => !core.some((h) => (this.ownerOf(h.id, classes) ?? h.id) === id));
    const injectedCalls = injected.length ? this.source.incomingCalls(injected) : new Map<string, number>();
    for (const hit of core) pushSeed(this.ownerOf(hit.id, classes) ?? hit.id, injectedCalls);
    for (const id of explicit) pushSeed(id, injectedCalls);
    const hubs = [...users.entries()]
      .filter(([, owners]) => owners.size > threshold)
      .map(([id, owners]) => ({ id, qualifiedName: this.symbolInfo(id)?.qualifiedName ?? id, users: owners.size }))
      .sort((a, b) => b.users - a.users);
    return { seeds: seedHits, callers, total: ranked.length, ...(hubs.length ? { hubs } : {}) };
  }

  /**
   * Classes the query names verbatim, as ids: the short name as a token, or the full name with either
   * separator. A named method counts for the class that declares it. This is what keeps "who uses
   * Workspace" about Workspace even though a hub is not among the top hits by meaning.
   */
  private namedSeeds(query: string): Set<string> {
    const { byShort, byFull } = this.classNames();
    const out = new Set<string>();
    for (const raw of query.match(/[A-Za-z_][A-Za-z0-9_]*(?:(?:\\+|::)[A-Za-z_][A-Za-z0-9_]*)*/g) ?? []) {
      const parts = nameSegments(raw).map((part) => part.toLowerCase());
      if (parts.length === 0) continue;
      for (let cut = parts.length; cut > 0; cut--) {
        const ids = byFull.get(parts.slice(0, cut).join('.'));
        if (!ids?.length) continue;
        for (const id of ids) out.add(id);
        break;
      }
      if (parts.length === 1) for (const id of byShort.get(parts[0]) ?? []) out.add(id);
    }
    return out;
  }

  private classNames(): { byShort: Map<string, string[]>; byFull: Map<string, string[]> } {
    const stamp = `${this.symbols.size}:${this.lastUpdatedAt}`;
    if (this.nameIndex?.stamp === stamp) return this.nameIndex;
    const byShort = new Map<string, string[]>();
    const byFull = new Map<string, string[]>();
    const push = (map: Map<string, string[]>, key: string, id: string): void => {
      const list = map.get(key) ?? [];
      if (!list.includes(id)) list.push(id);
      map.set(key, list);
    };
    for (const s of this.symbols.values()) {
      if (!SEED_CLASS_KINDS.has(s.kind)) continue;
      const parts = nameSegments(s.qualifiedName).map((part) => part.toLowerCase());
      if (parts.length === 0) continue;
      push(byFull, parts.join('.'), s.id);
      push(byShort, parts[parts.length - 1], s.id);
    }
    this.nameIndex = { stamp, byShort, byFull };
    return this.nameIndex;
  }

  /** Class that contains a method: same file, qualified name without the last segment. */
  private ownerOf(id: string, classes: Map<string, string>): string | undefined {
    const s = this.symbols.get(id);
    if (!s || (s.kind !== 'method' && s.kind !== 'function')) return undefined;
    const parent = s.qualifiedName.includes('::') ? s.qualifiedName.slice(0, s.qualifiedName.lastIndexOf('::')) : undefined;
    if (!parent) return undefined;
    return classes.get(`${s.filePath}\0${parent}`);
  }

  private attachRelated(hits: CodeHit[]): void {
    const byHit = new Map<string, Array<{ relation: Relation; id: string; degree: number }>>();
    const add = (edge: { from: string; id: string; relation: Relation; degree: number }): void => {
      if (!this.symbolInfo(edge.id)) return;
      const list = byHit.get(edge.from) ?? [];
      list.push(edge);
      byHit.set(edge.from, list);
    };
    for (const edge of this.source.neighbours(hits.map((h) => h.id))) add(edge);
    if (this.rules) {
      const overlay = this.rules.neighbours(hits.map((h) => h.id));
      // The overlay does not compute fan-in; codegraph does, so hub neighbours still sort last.
      const degree = this.source.incomingCalls([...new Set(overlay.map((e) => e.id))]);
      for (const edge of overlay) add({ ...edge, degree: degree.get(edge.id) ?? 0 });
    }
    for (const hit of hits) {
      const list = (byHit.get(hit.id) ?? [])
        // Containing class first, then callers, then callees; within a relation the less generic first.
        .sort((a, b) => RELATION_ORDER.indexOf(a.relation) - RELATION_ORDER.indexOf(b.relation) || a.degree - b.degree)
        .slice(0, RELATED_PER_HIT);
      if (list.length === 0) continue;
      hit.related = list.flatMap((n) => {
        const s = this.symbolInfo(n.id);
        return s ? [{ relation: n.relation, qualifiedName: s.qualifiedName, file: s.filePath, line: s.startLine }] : [];
      });
    }
  }

  /** A symbol as the answer needs it: the indexed one, or a graph node the overlay added edges to. */
  private symbolInfo(id: string): { kind: string; qualifiedName: string; filePath: string; startLine: number } | undefined {
    const symbol = this.symbols.get(id);
    if (symbol) return symbol;
    const node = this.rules?.node(id);
    return node ? { kind: node.kind, qualifiedName: node.qualifiedName, filePath: node.filePath, startLine: node.startLine } : undefined;
  }
}

/** One index per project, created from the project's `codegraph` metadata. */
export class CodeIndexRegistry {
  private readonly indexes = new Map<string, { key: string; index: CodeIndex }>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly adapter: () => Promise<VectorSearchAdapter<CodeSymbol> | undefined>,
    /** Directory for per-project vector files; undefined keeps vectors in memory only. */
    private readonly storeDir?: string,
  ) {}

  get(project: string, config: CodegraphConfig): CodeIndex {
    const key = JSON.stringify(config);
    const existing = this.indexes.get(project);
    if (existing && existing.key === key) return existing.index;
    const file = this.storeDir ? path.join(this.storeDir, `${project}.sqlite`) : undefined;
    const edges = this.storeDir ? path.join(this.storeDir, `${project}.edges.sqlite`) : undefined;
    const index = new CodeIndex(config, this.adapter, file, edges);
    this.indexes.set(project, { key, index });
    this.startTimer();
    return index;
  }

  /** `CODEGRAPH_SYNC_MS` (default 30 s): how often known indexes pull changes from codegraph. */
  private startTimer(): void {
    if (this.timer) return;
    const raw = Number(process.env.CODEGRAPH_SYNC_MS ?? 30_000);
    const every = Number.isFinite(raw) && raw >= 1000 ? raw : 30_000;
    this.timer = setInterval(() => {
      for (const { index } of this.indexes.values()) void index.sync();
    }, every);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
