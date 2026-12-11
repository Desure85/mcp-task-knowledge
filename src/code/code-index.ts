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
}

/** A user of the topic found by `callers()`: a class or function that calls into the seed area. */
export interface CallerHit {
  id: string;
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
  score: number;
  /** Calls from this owner into the seed area. */
  links: number;
  /** Seed elements it calls into (up to 3), so the agent sees why it is listed. */
  via: string[];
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
   */
  async callers(query: string, limit: number, seeds = 20): Promise<{ seeds: CodeHit[]; callers: CallerHit[] }> {
    const core = await this.searchWithMode(query, seeds, 'off');
    const classes = new Map<string, string>();
    for (const [id, s] of this.symbols) if (s.kind !== 'method' && s.kind !== 'function') classes.set(`${s.filePath}\0${s.qualifiedName}`, id);
    const coreIds = new Set<string>();
    for (const hit of core) coreIds.add(this.ownerOf(hit.id, classes) ?? hit.id);
    const tally = new Map<string, { links: number; via: Map<string, number>; fanOut: number }>();
    const callSeeds = this.rules ? this.rules.aliasGroups([[...coreIds]])[0] : [...coreIds];
    for (const edge of this.source.callers(callSeeds)) {
      if (coreIds.has(edge.owner) || !this.symbolInfo(edge.owner)) continue;
      const entry = tally.get(edge.owner) ?? { links: 0, via: new Map<string, number>(), fanOut: 0 };
      entry.links += 1;
      entry.via.set(edge.seed, (entry.via.get(edge.seed) ?? 0) + 1);
      tally.set(edge.owner, entry);
    }
    // Overlay edges: a binding, a behaviour or a class-name reference is a use too, and on a Yii app
    // it is the only one codegraph has. Their owners' fan-out is not in codegraph's answer, so ask.
    if (this.rules) {
      for (const edge of this.rules.callers([...coreIds])) {
        const owner = this.rules.ownerOf(edge.source) ?? edge.source;
        if (coreIds.has(owner) || !this.symbolInfo(owner)) continue;
        const entry = tally.get(owner) ?? { links: 0, via: new Map<string, number>(), fanOut: 0 };
        entry.links += 1;
        entry.via.set(edge.target, (entry.via.get(edge.target) ?? 0) + 1);
        tally.set(owner, entry);
      }
    }
    // Fan-out is one lookup for the whole tally: as a column of the callers query it dominated the
    // cost of a search (a correlated count per returned row over a 500k-edge table).
    for (const [id, fanOut] of this.source.fanOut([...tally.keys()])) {
      const entry = tally.get(id);
      if (entry) entry.fanOut = fanOut;
    }
    const callers = [...tally.entries()]
      .flatMap(([id, t]) => {
        const s = this.symbolInfo(id);
        if (!s) return [];
        return [
          {
            id,
            qualifiedName: s.qualifiedName,
            kind: s.kind,
            file: s.filePath,
            line: s.startLine,
            links: t.links,
            score: t.links / Math.log2(2 + t.fanOut / 50),
            via: [...t.via.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([seed]) => this.symbolInfo(seed)?.qualifiedName ?? seed),
          },
        ];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return { seeds: core, callers };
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
