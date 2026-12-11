import type { KnowledgeDoc, Task, SearchResult } from '../types.js';
import { bm25Search } from './bm25.js';

export interface VectorWarmupOptions {
  /** Stop starting new batches after this many milliseconds. 0 = no limit. */
  budgetMs?: number;
}

export interface VectorWarmupResult {
  total: number;
  encoded: number;
  cached: number;
  elapsedMs: number;
  budgetExceeded: boolean;
}

export interface VectorSearchOptions {
  limit?: number;
  /** Score only items whose vectors are already cached; never encode in-request. */
  cachedOnly?: boolean;
}

export interface VectorSearchAdapter<T> {
  // Optional adapter; if provided, used alongside BM25 and merged
  search(query: string, items: Array<{ id: string; text: string; item: T }>, opts?: VectorSearchOptions): Promise<SearchResult<T>[]>;
  /**
   * Encode documents ahead of time so the first search after a write does not pay
   * for indexing. Optional: adapters without it fall back to search-based warming.
   */
  warmup?(items: Array<{ id: string; text: string }>, opts?: VectorWarmupOptions): Promise<VectorWarmupResult>;
  /** Raw vectors (cached by text), for callers that keep their own vector table. */
  embed?(texts: string[], kind?: 'query' | 'doc'): Promise<Float32Array[]>;
}

export async function searchBM25Only<T>(query: string, items: Array<{ id: string; text: string; item: T }>, limit = 20) {
  return bm25Search(items, query, { limit });
}

/** Standard RRF constant; keeps rank differences meaningful across channels. */
const RRF_K = 60;

/**
 * Share of the query's maximum achievable BM25 score below which a lexical hit is
 * treated as noise once the vector channel is active. 0.05 keeps a guard against
 * incidental single-token matches while still letting weak-but-real lexical hits
 * into the fusion: at 0.15 a correctly ranked RU hit (privacy query → Privacy doc,
 * BM25 rank 2, confidence 0.06) was dropped and fell from rank 1 to rank 4.
 */
const DEFAULT_LEXICAL_CONFIDENCE_FLOOR = 0.05;

/**
 * Minimum lead of a cosine score over the corpus mean for a vector-only hit to count.
 * Encoder cosines sit on a high, query-specific baseline (gemma2-q4: ~0.50-0.67), so an
 * absolute floor cannot tell noise from signal: gibberish tops out at 0.69 while real
 * hits start at 0.70. The lead over the mean separates them on a 1.5k-doc corpus:
 * gibberish / off-topic queries lead by 0.063-0.081, relevant ones (incl. paraphrases
 * with no shared words) by 0.091-0.156. Without it every scan returned the whole corpus.
 */
const DEFAULT_VECTOR_MIN_LEAD = 0.088;
/** Below this pool size the mean is not a baseline: the lead rule is skipped. */
const VECTOR_LEAD_MIN_POOL = 30;

function vectorMinLead(): number {
  const raw = Number(process.env.VECTOR_MIN_LEAD ?? DEFAULT_VECTOR_MIN_LEAD);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_VECTOR_MIN_LEAD;
}

/**
 * Keep vector hits that stand out from the query's own baseline (mean cosine over the
 * scored pool). `scored` must cover the whole pool, not a top slice, or the mean is biased.
 */
export function filterVectorByLead<T>(scored: SearchResult<T>[], poolSize: number, lead = vectorMinLead()): SearchResult<T>[] {
  if (lead <= 0 || poolSize < VECTOR_LEAD_MIN_POOL || scored.length === 0) return scored;
  const mean = scored.reduce((sum, r) => sum + r.score, 0) / scored.length;
  return scored.filter((r) => r.score - mean >= lead);
}

function lexicalConfidenceFloor(): number {
  const raw = Number(process.env.BM25_MIN_CONFIDENCE ?? DEFAULT_LEXICAL_CONFIDENCE_FLOOR);
  return Number.isFinite(raw) ? raw : DEFAULT_LEXICAL_CONFIDENCE_FLOOR;
}

/** `SEARCH_FUSION=convex` switches hybrid fusion from RRF to a convex score combination. */
export function fusionMode(): 'rrf' | 'convex' {
  return process.env.SEARCH_FUSION === 'convex' ? 'convex' : 'rrf';
}

/** Weight of the vector channel in convex fusion, `SEARCH_FUSION_ALPHA` in [0, 1] (default 0.5). */
export function fusionAlpha(): number {
  const raw = Number(process.env.SEARCH_FUSION_ALPHA ?? 0.5);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
}

function minMaxNormaliser(values: number[]): (value: number) => number {
  if (values.length === 0) return () => 0;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  return (value) => (hi > lo ? (value - lo) / (hi - lo) : 1);
}

/**
 * Fuse lexical and semantic rankings by rank, not by raw score: BM25 is unbounded
 * and cosine is bounded to [-1, 1], so max-merging them makes BM25 dominate.
 * A document found only by the vector channel can therefore outrank a weak BM25 hit.
 */
export function fuseRankings<T>(
  lexical: SearchResult<T>[],
  semantic: SearchResult<T>[],
  limit: number,
  options?: { mode?: 'rrf' | 'convex'; alpha?: number },
): SearchResult<T>[] {
  const fused = new Map<string, { base: SearchResult<T>; rrf: number; bm25Score?: number; vectorScore?: number }>();
  const addChannel = (list: SearchResult<T>[], channel: 'bm25' | 'vector') => {
    list.forEach((r, index) => {
      const entry = fused.get(r.id) ?? { base: r, rrf: 0 };
      entry.rrf += 1 / (RRF_K + index + 1);
      if (channel === 'bm25') entry.bm25Score = r.score;
      else entry.vectorScore = r.score;
      fused.set(r.id, entry);
    });
  };
  addChannel(lexical, 'bm25');
  const positiveSemantic = semantic.filter((r) => r.score > 0);
  addChannel(positiveSemantic, 'vector');
  if ((options?.mode ?? fusionMode()) === 'convex') {
    // Convex combination of min-max normalised scores (Bruch et al. 2023): unlike RRF it keeps
    // score margins, so a clear vector winner is not buried by several mediocre BM25 hits.
    const alpha = options?.alpha ?? fusionAlpha();
    const normB = minMaxNormaliser(lexical.map((r) => r.score));
    const normV = minMaxNormaliser(positiveSemantic.map((r) => r.score));
    for (const entry of fused.values()) {
      const b = entry.bm25Score !== undefined ? normB(entry.bm25Score) : 0;
      const v = entry.vectorScore !== undefined ? normV(entry.vectorScore) : 0;
      entry.rrf = (1 - alpha) * b + alpha * v;
    }
  }

  const ranked = Array.from(fused.values())
    .sort((a, b) => b.rrf - a.rrf)
    .slice(0, limit);
  const best = ranked[0]?.rrf ?? 0;
  // AC-05: `undefined` drops the key from JSON, so a single-channel hit hid the other score.
  return ranked.map(({ base, rrf, bm25Score, vectorScore }) => ({
    ...base,
    score: best > 0 ? rrf / best : 0,
    bm25Score: bm25Score ?? 0,
    vectorScore: vectorScore ?? 0,
  }));
}


/**
 * Verbatim anchors that tokenized BM25 cannot resolve: a path or `Class::method`
 * disintegrates into ubiquitous tokens (`common`, `php`, `messages`), so the
 * anchor stops discriminating. These are matched as substrings instead.
 */
const ANCHOR_PATTERNS = [
  /[\w./-]+\.(?:php|md|json|ya?ml|ts|tsx|js|mjs|sh|sql|xml|twig)(?::\d+(?:-\d+)?)?/g,
  /\b[A-Z][A-Za-z0-9_]+::[a-zA-Z_][a-zA-Z0-9_]*\b/g,
  /\b(?:DEV|BT|AUD|FRONT)-\d+\b/g,
  /!\d{2,}\b/g,
];

export function extractAnchors(query: string): string[] {
  const found: string[] = [];
  for (const pattern of ANCHOR_PATTERNS) {
    for (const match of query.matchAll(pattern)) found.push(match[0].toLowerCase());
  }
  return Array.from(new Set(found));
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when the query consists of anchors only ("DEV-7158", "a/b.php:12"). */
export function isAnchorOnlyQuery(query: string, anchors: string[]): boolean {
  if (!anchors.length) return false;
  const stripped = anchors.reduce((acc, anchor) => acc.replace(new RegExp(escapeRegExp(anchor), 'gi'), ' '), query);
  return !/[a-zа-яё0-9]/i.test(stripped);
}

function exactMatches<T>(
  items: Array<{ id: string; text: string; item: T }>,
  anchors: string[]
): SearchResult<T>[] {
  if (!anchors.length) return [];
  const hits: SearchResult<T>[] = [];
  for (const it of items) {
    const text = it.text.toLowerCase();
    const matched = anchors.filter((anchor) => text.includes(anchor)).length;
    if (matched > 0) hits.push({ id: it.id, score: matched, item: it.item, exactMatches: matched });
  }
  return hits.sort((a, b) => b.score - a.score);
}

/**
 * Verbatim hits outrank everything: a query that names a file, symbol or ticket wants the
 * document containing that exact string, not its semantic neighbours. Shared by the in-memory
 * hybrid path and the FTS read path (SC-03c) so both keep the same identifier lookup.
 */
export function promoteExactMatches<T>(
  query: string,
  items: Array<{ id: string; text: string; item: T }>,
  ranked: SearchResult<T>[],
  limit: number,
): SearchResult<T>[] {
  const anchors = extractAnchors(query);
  if (!anchors.length) return ranked.slice(0, limit);
  const exact = exactMatches(items, anchors);
  if (isAnchorOnlyQuery(query, anchors) && exact.length === 0) return [];
  if (!exact.length) return ranked.slice(0, limit);
  const anchorOnly = isAnchorOnlyQuery(query, anchors);
  const exactIds = new Set(exact.map((hit) => hit.id));
  const promoted = exact.map((hit) => {
    const base = ranked.find((r) => r.id === hit.id);
    return { ...(base ?? hit), score: 1, exactMatches: hit.exactMatches };
  });
  // An identifier-only query ("DEV-7581") asks for the documents that contain it; lexical
  // and semantic neighbours sharing a token like "DEV" are noise (a 1.5k corpus returned 500).
  if (anchorOnly) return promoted.slice(0, limit);
  return [...promoted, ...ranked.filter((r) => !exactIds.has(r.id))].slice(0, limit);
}

export async function hybridSearch<T>(
  query: string,
  items: Array<{ id: string; text: string; item: T }>,
  options?: {
    limit?: number;
    vectorAdapter?: VectorSearchAdapter<T>;
    /** Called when the vector adapter throws — lets callers record degradation (TD-011). */
    onVectorError?: (err: unknown) => void;
  }
): Promise<SearchResult<T>[]> {
  const limit = options?.limit ?? 20;
  if (!options?.vectorAdapter) return bm25Search(items, query, { limit });

  const poolSize = Math.min(Math.max(items.length, 1), Math.max(limit * 4, 50));
  const bm25 = bm25Search(items, query, { limit: poolSize });
  try {
    const all = await options.vectorAdapter.search(query, items, { limit: items.length });
    const vec = filterVectorByLead(all, items.length).slice(0, poolSize);
    const floor = lexicalConfidenceFloor();
    const lexical = floor > 0 ? bm25.filter((r) => (r.bm25Confidence ?? 1) >= floor) : bm25;
    const fused = fuseRankings(lexical, vec, poolSize);
    return promoteExactMatches(query, items, fused, limit);
  } catch (err) {
    options.onVectorError?.(err);
    return bm25.slice(0, limit);
  }
}

export function buildTextForTask(t: Task): string {
  return [t.title, t.description || '', (t.tags || []).join(' '), (t.links || []).join(' '), t.status, t.priority].join('\n');
}

export function buildTextForDoc(d: KnowledgeDoc): string {
  return [d.title, (d.tags || []).join(' '), d.content].join('\n');
}

// --- Two-stage (prefilter -> chunked) search for big knowledge docs ---

export interface ChunkingOptions {
  // Target size of chunk in characters (approx). Defaults to 2000.
  chunkSize?: number;
  // Overlap between adjacent chunks in characters. Defaults to 200.
  chunkOverlap?: number;
}

export interface TwoStageKnowledgeSearchOptions extends ChunkingOptions {
  // How many docs to pass to the second stage (chunked) search. Defaults to 30.
  prefilterLimit?: number;
  // Final result size to return. Defaults to 20.
  limit?: number;
  // Optional vector adapter for hybrid search per-chunk.
  vectorAdapter?: VectorSearchAdapter<{ doc: KnowledgeDoc; chunkIndex: number }>;
}

export function chunkText(text: string, opts?: ChunkingOptions): string[] {
  const size = Math.max(1, opts?.chunkSize ?? 2000);
  const overlap = Math.max(0, Math.min(size - 1, opts?.chunkOverlap ?? 200));
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(text.length, start + size);
    chunks.push(text.slice(start, end));
    if (end === text.length) break;
    start = end - overlap;
  }
  return chunks;
}

export function buildChunksForDoc(d: KnowledgeDoc, opts?: ChunkingOptions): Array<{ id: string; text: string; item: { doc: KnowledgeDoc; chunkIndex: number } }> {
  const baseId = d.id;
  const chunks = chunkText(d.content || '', opts);
  if (chunks.length === 1) {
    return [{ id: `${baseId}#0`, text: buildTextForDoc(d), item: { doc: d, chunkIndex: 0 } }];
  }
  return chunks.map((c, idx) => ({ id: `${baseId}#${idx}`, text: [d.title, (d.tags || []).join(' '), c].join('\n'), item: { doc: d, chunkIndex: idx } }));
}

// Stage 1: doc-level BM25 to select top-M docs. Stage 2: chunked hybrid search only within those docs.
export async function twoStageHybridKnowledgeSearch(
  query: string,
  docs: KnowledgeDoc[],
  options?: TwoStageKnowledgeSearchOptions
): Promise<SearchResult<KnowledgeDoc>[]> {
  const prefilterLimit = options?.prefilterLimit ?? 30;
  const finalLimit = options?.limit ?? 20;

  // Stage 1: doc-level BM25
  const docItems = docs.map((d) => ({ id: d.id, text: buildTextForDoc(d), item: d }));
  const stage1 = await searchBM25Only(query, docItems, prefilterLimit);
  const stage1Docs = stage1.map((r) => r.item);

  // Stage 2: chunk within top-M docs
  const perDocChunks = stage1Docs.flatMap((d) => buildChunksForDoc(d, options));
  const chunkResults = await hybridSearch(query, perDocChunks, { limit: Math.max(finalLimit * 3, 50), vectorAdapter: options?.vectorAdapter });

  // Aggregate back to documents by taking the best chunk score per doc
  const bestByDoc = new Map<string, SearchResult<KnowledgeDoc>>();
  for (const r of chunkResults) {
    const docId = r.item.doc.id;
    const existing = bestByDoc.get(docId);
    const projected: SearchResult<KnowledgeDoc> = { id: docId, score: r.score, item: r.item.doc };
    if (!existing || projected.score > existing.score) bestByDoc.set(docId, projected);
  }
  return Array.from(bestByDoc.values()).sort((a, b) => b.score - a.score).slice(0, finalLimit);
}

// --- Section chunks for the vector channel ---

/** `SEARCH_CHUNKS=on`: also score heading-scoped sections, encoded in the background after docs. */
export function chunkedVectors(): boolean {
  return process.env.SEARCH_CHUNKS === 'on';
}

/**
 * Split a markdown doc into heading-scoped sections of at most `maxChars`, each prefixed with
 * the doc title and its heading path, so a chunk embeds with its own context. The encoder sees
 * only the first few hundred tokens of a text: without chunks a long doc is its opening alone.
 */
export function sectionChunks(title: string, content: string, maxChars = 900): string[] {
  const path: string[] = [];
  const sections: Array<{ path: string; body: string[] }> = [{ path: '', body: [] }];
  for (const line of (content || '').split('\n')) {
    const heading = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      path.length = level - 1;
      path[level - 1] = heading[2];
      sections.push({ path: path.filter(Boolean).join(' › '), body: [] });
    } else {
      sections[sections.length - 1].body.push(line);
    }
  }
  const out: string[] = [];
  for (const section of sections) {
    const body = section.body.join('\n').trim();
    if (!body && !section.path) continue;
    const head = [title, section.path].filter(Boolean).join(' › ');
    let buffer = '';
    for (const paragraph of body.split(/\n{2,}/)) {
      if (buffer && buffer.length + paragraph.length > maxChars) {
        out.push(`${head}\n${buffer}`);
        buffer = '';
      }
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph.slice(0, maxChars * 2);
    }
    if (buffer || section.path) out.push(`${head}\n${buffer}`);
  }
  return out.length ? out : [title];
}

/** Chunk items of one doc; ids are `<docId>#<n>`, tags ride on the first chunk. */
export function chunkItems<D extends { id: string; title: string; content?: string; tags?: string[] }>(
  doc: D,
): Array<{ id: string; text: string; item: D }> {
  return sectionChunks(doc.title, doc.content || '').map((text, i) => ({
    id: `${doc.id}#${i}`,
    text: i === 0 && doc.tags?.length ? `${text}\n${doc.tags.join(' ')}` : text,
    item: doc,
  }));
}

/**
 * Doc score = max(whole-doc vector, best cached chunk). Chunks arrive in the background, so a
 * doc without chunks yet keeps its whole-doc score and quality improves as encoding proceeds.
 */
export function mergeChunkScores<T>(docHits: SearchResult<T>[], chunkHits: SearchResult<T>[]): SearchResult<T>[] {
  const best = new Map<string, SearchResult<T>>();
  for (const hit of docHits) best.set(hit.id, hit);
  for (const hit of chunkHits) {
    const id = hit.id.replace(/#\d+$/, '');
    const prev = best.get(id);
    if (!prev || hit.score > prev.score) best.set(id, { ...hit, id });
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}
