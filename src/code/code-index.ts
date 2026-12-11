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
import { CodegraphSource, type CodegraphConfig, type CodeSymbol } from './codegraph-source.js';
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
}

export interface CodeIndexStatus {
  symbols: number;
  encoded: number;
  lastSyncAt?: string;
  syncing: boolean;
  error?: string;
}

const LEXICAL_POOL = 200;
/** Symbols per embed call: keeps progress visible and lets queries interleave. */
const ENCODE_SLICE = 256;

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
  private storeLoaded = false;
  private lastUpdatedAt = 0;
  private syncing?: Promise<void>;
  private lastSyncAt?: string;
  private error?: string;

  constructor(
    config: CodegraphConfig,
    private readonly adapter: () => Promise<VectorSearchAdapter<CodeSymbol> | undefined>,
    storeFile?: string,
  ) {
    this.source = new CodegraphSource(config);
    if (storeFile) this.store = new CodeVectorStore(storeFile);
  }

  available(): boolean {
    return this.source.available();
  }

  schemaProblems(): string[] {
    return this.source.schemaProblems();
  }

  status(): CodeIndexStatus {
    return { symbols: this.symbols.size, encoded: this.vectors.size, lastSyncAt: this.lastSyncAt, syncing: Boolean(this.syncing), error: this.error };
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
      const vecs = await adapter.embed(slice.map((s) => s.text), 'doc');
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
    if (this.symbols.size === 0) await this.sync();
    const lexical: Array<SearchResult<CodeSymbol>> = this.source
      .lexical(query, LEXICAL_POOL)
      .flatMap((hit) => {
        const item = this.symbols.get(hit.id);
        return item ? [{ id: hit.id, score: hit.score, item }] : [];
      });
    let semantic: Array<SearchResult<CodeSymbol>> = [];
    const adapter = await this.adapter();
    if (adapter?.embed && this.vectors.size > 0) {
      // Only vectors already encoded: a query never waits for the background pass.
      const [q] = await adapter.embed([query], 'query');
      const scored: Array<SearchResult<CodeSymbol>> = [];
      for (const [id, { vec }] of this.vectors) {
        const item = this.symbols.get(id);
        if (item) scored.push({ id, score: dot(q, vec), item });
      }
      semantic = filterVectorByLead(scored, scored.length).sort((a, b) => b.score - a.score).slice(0, LEXICAL_POOL);
    }
    // Code is mostly English while questions often are not: the lexical channel misses or matches
    // noise, so the code collection leans on vectors (CODE_FUSION_ALPHA, default 0.8).
    const fused = fuseRankings(lexical, semantic, limit, { mode: 'convex', alpha: codeFusionAlpha() });
    return fused.map((r) => ({
      id: r.id,
      qualifiedName: r.item.qualifiedName,
      kind: r.item.kind,
      file: r.item.filePath,
      line: r.item.startLine,
      score: r.score,
      bm25Score: r.bm25Score ?? 0,
      vectorScore: r.vectorScore ?? 0,
    }));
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
    const index = new CodeIndex(config, this.adapter, file);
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
