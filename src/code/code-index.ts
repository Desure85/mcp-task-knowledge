/**
 * The `code` collection of a project: a virtual index over its codegraph database.
 *
 * Nothing is copied into knowledge docs. The lexical channel is codegraph's FTS; the semantic channel
 * is our vectors keyed by codegraph node id, encoded in the background and refreshed incrementally
 * from `updated_at`. Until vectors are ready, search answers from the lexical channel alone and
 * blends in semantics as encoding proceeds — the same two-stage idea as section chunks.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { filterVectorByLead, fuseRankings, type VectorSearchAdapter } from '../search/index.js';
import type { SearchResult } from '../types.js';

/** Rank-fusion constant and the widest batch `code_search` accepts in one call. */
const RRF_K = 60;
const MAX_BATCH_QUERIES = 10;
/** Nodes one flow walk may visit before it stops: a hub-heavy graph must not hang the tool. */
const MAX_FLOW_NODES = 2000;
/** Hits taken from one aspect before the merge; see `searchMany`. */
const BATCH_DEPTH = 15;
import { CodegraphSource, type CodegraphConfig, type CodeSymbol, type NodeLite, type Relation } from './codegraph-source.js';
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
import type { CodeRules } from './code-rules.js';
import { entrypointOptions, presetFor, type CodePreset, type EntrypointKind, type PresetEntry, type PresetLifecycleAttachment } from './presets.js';
import { binTargets, cronMentions, dockerCommands, eventPairs, pythonMain, routeRegistrations, type RouteRegistration } from './recognizers.js';
import { CodeVectorStore, textHash } from './vector-store.js';
import { LspIndexer, type LspState, type LspStatus } from './lsp/indexer.js';
import { TypedEdgeStore } from './typed/typed-store.js';
import { PhpstanResolver, type TypedResolverStatus } from './typed/phpstan.js';
import { emptyCounts, linkValue, sourcesOf, type LinkCounts } from './lsp/merge.js';

/**
 * The language a file is written in, from its extension.
 *
 * Events do not cross a language boundary: a PHP model's `EVENT_AFTER_UPDATE` and a jQuery
 * `trigger('change')` in a template are not the same wiring, even when the template mentions the
 * class name in a comment. TypeScript and JavaScript count as one language, because a `.ts` class is
 * used from `.js` all the time.
 */
const LANGUAGES: Record<string, string> = {
  php: 'php',
  php5: 'php',
  phtml: 'php',
  ts: 'js',
  tsx: 'js',
  mts: 'js',
  cts: 'js',
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  py: 'python',
  rb: 'ruby',
  go: 'go',
  java: 'java',
  cs: 'csharp',
  kt: 'kotlin',
  rs: 'rust',
};

/**
 * A browser event call, whatever the file is called.
 *
 * A PHP view template is a `.php` file that carries JavaScript: `$('#x').trigger('change')` and
 * `.on('click', …)` inside it belong to the browser, not to the model whose page it renders. The
 * language of the file cannot see that, so the call itself is read: a jQuery selector, `addEventListener`,
 * `window.` or `document.` is browser code. `$this->trigger('x')` is not — the selector needs a quote.
 */
const BROWSER_EVENT = /\$\(\s*['"`]|addEventListener\s*\(|\b(?:window|document)\s*\./;

export function eventRuntime(file: string, snippet: string): string {
  return BROWSER_EVENT.test(snippet) ? 'js' : languageOf(file);
}

export function languageOf(file: string): string {
  const dot = file.lastIndexOf('.');
  const ext = dot > 0 ? file.slice(dot + 1).toLowerCase() : '';
  return LANGUAGES[ext] ?? ext;
}

/** One row of the project's route dump (`method`, `path`, `route`, `handler`). */
export interface RouteRow {
  method?: string;
  path?: string;
  route?: string;
  handler?: string;
}

export type RouteMatch =
  | { kind: 'none' }
  | { kind: 'ambiguous'; candidates: RouteRow[] }
  | { kind: 'one'; row: RouteRow };

/**
 * Match a query against a route table: exact `METHOD path`, then exact path, then partial.
 *
 * The table is a dump of the app's own rules, and the query comes from a research task ("where does
 * POST billing/checkout live"), so exactness decides: several equal matches are reported as
 * ambiguous instead of picking one — a route guess starts a walk in the wrong layer.
 */
export function matchRouteTable(table: RouteRow[], query: string): RouteMatch {
  const wanted = query.trim().toLowerCase().replace(/^https?:\/\/[^/]+/, '').replace(/\/$/, '');
  if (!wanted) return { kind: 'none' };
  const scored = table
    .map((row) => {
      const method = (row.method ?? '').toLowerCase();
      const pathOnly = (row.path ?? '').toLowerCase();
      const full = `${method} ${pathOnly}`.trim();
      const exact = full === wanted || pathOnly === wanted;
      const partial = full.includes(wanted) || wanted.includes(pathOnly);
      return { row, score: exact ? 2 : partial ? 1 : 0 };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return { kind: 'none' };
  const best = scored.filter((hit) => hit.score === scored[0]!.score).map((hit) => hit.row);
  if (best.length > 1) return { kind: 'ambiguous', candidates: best };
  return { kind: 'one', row: best[0]! };
}

/** One hop of a flow: the same fields a map row carries, plus whether the graph stops here. */
export interface FlowHop {
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
  /** Calls into this element that the index sees — hubs with a huge fan-in are usually helpers. */
  fanIn: number;
  /** No outgoing `calls` the index sees: queue, event, DI or string dispatch — the graph stops. */
  ends?: boolean;
  /** The hop carries the flow across an async boundary (job, queue, event). */
  boundary?: string;
}

export interface FlowPath {
  hops: FlowHop[];
  /** The path reaches the `to` target. */
  reached: boolean;
}

/** Marks a hop that the index crosses asynchronously: after it, the flow continues in a worker. */
function boundaryOf(qualifiedName: string, file: string): string | undefined {
  if (/\/(jobs?|queue)\//.test(file)) return 'queue/job';
  if (/(Job|Queue|Event|EventStop|Mutex)$/.test(qualifiedName.split('::').pop() ?? '')) return 'async hop';
  return undefined;
}

/**
 * Fuse the aspect lists of one batched query into one answer.
 *
 * Rank fusion rewards consensus, so a single huge class that matches every aspect takes half the
 * answer and pushes other files out (measured on bench-hard3: 4 of 28 gold files reachable at
 * limit 20 without the cap, against 12 with it). One hit per file first is also what the reader
 * wants — the answer is a list of places to open, and one file is opened once; repeat hits fill
 * the tail only when there are fewer distinct files than requested.
 */
export function mergeBatchHits(lists: CodeHit[][], limit: number): CodeHit[] {
  const scored = new Map<string, { hit: CodeHit; rrf: number }>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const entry = scored.get(hit.id) ?? { hit, rrf: 0 };
      entry.rrf += 1 / (RRF_K + rank + 1);
      scored.set(hit.id, entry);
    });
  }
  const ranked = [...scored.values()].sort((a, b) => b.rrf - a.rrf);
  const best = ranked[0]?.rrf ?? 0;
  const spread: typeof ranked = [];
  const rest: typeof ranked = [];
  const seen = new Set<string>();
  for (const entry of ranked) {
    if (seen.has(entry.hit.file)) rest.push(entry);
    else {
      seen.add(entry.hit.file);
      spread.push(entry);
    }
  }
  return [...spread, ...rest].slice(0, limit).map(({ hit, rrf }) => ({ ...hit, score: best > 0 ? rrf / best : 0 }));
}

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
  /** The line that made this hit match — the query's own words, or the declaration when none is there. */
  snippet?: string;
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
  /**
   * Places that carry the name without touching the target class: a `case 'owner':`, an array key in a
   * partner's payload, a plain string. Counted per file so the answer can say how much was set aside
   * without spending the list on it.
   */
  other: { total: number; files: Array<{ file: string; places: number }> };
  /** More places exist than `limit` allowed. */
  truncated: boolean;
  scanned: { files: number; capped: boolean };
  unavailable?: string;
}

export type MembersAnswer = MembersResult | DescendantsAmbiguous;

/** One way the code is entered, with the chain that leads there. */
export interface EntrypointHit {
  kind: EntrypointKind;
  /** URL, `controller/action`, job or script name. */
  label: string;
  confidence: 'typed' | 'name-match';
  /** Which source claimed this root: `route-nodes`, `preset:yii2`, `universal:bin`, … */
  recognizer: string;
  file: string;
  line: number;
  qualifiedName: string;
  /** Root → … → target, each step file:line. */
  path: Array<{ qualifiedName: string; file: string; line: number }>;
}

export interface EventListenerHit {
  file: string;
  line: number;
  handler: string;
  behavior?: string;
  attachedBy?: string;
  confidence: 'typed' | 'name-match';
  recognizer: string;
}

export interface EventEmitterHit {
  file: string;
  line: number;
  qualifiedName: string;
  snippet: string;
  confidence: 'typed' | 'name-match';
  recognizer: string;
}

export interface BehaviorEvents {
  behavior: string;
  site: string;
  line?: number;
  events: Array<{ event: string; handler: string; line: number }>;
}

export interface EventsResult {
  event?: string;
  class?: ClassSeed;
  listeners: EventListenerHit[];
  emitters: EventEmitterHit[];
  behaviors?: BehaviorEvents[];
  total: number;
  truncated: boolean;
  unavailable?: string;
  recognizers: string[];
  /** Hits in another language: counted apart, never mixed into this class's listeners or emitters. */
  otherLanguage?: { total: number; languages: string[]; files: string[] };
  ambiguous?: boolean;
  name?: string;
  candidates?: ClassSeed[];
  hint?: string;
}

export interface EntrypointsResult {
  target?: unknown;
  entries?: EntrypointHit[];
  total?: number;
  truncated?: boolean;
  unavailable?: string;
  /** When nothing was found: the last link reached, so the answer is actionable. */
  lastLinks?: Array<{ qualifiedName: string; file: string; line: number }>;
  /** Every recognizer that was applied, so a missing framework preset is visible. */
  recognizers: string[];
  ambiguous?: boolean;
  name?: string;
  candidates?: ClassSeed[];
  hint?: string;
}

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
  /** Which sources produced these links: `graph`, `lsp`, `rules`. Absent on single-source answers. */
  sources?: string[];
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
  /** Live LSP ask of this query: how many declarations were asked, how many the budget left out. */
  live?: { asked: number; skipped: number; ms: number; starting?: boolean };
}

/** Wiring a framework attaches to a class from outside, as the impact map reports it. */
export interface LifecycleHooks {
  /** Framework preset that knows this wiring; absent when the project has none. */
  preset?: string;
  /** How a reader finds the wiring by hand, in the preset's own terms. */
  hint?: string;
  attached: PresetLifecycleAttachment[];
}

/** What a tool answer says about the index by default — one line, not the whole status. */
export interface CodeIndexBrief {
  symbols: number;
  /** Share of symbols with a vector, 0..100. */
  percent: number;
  /** Symbols still waiting for a vector; absent when nothing waits. */
  pending?: number;
  /** `off` (no language server), `on-demand` (asked per query), `indexing`, `ready`, `unavailable`. */
  lsp: LspState | 'on-demand';
  /** Components the project rules bound, when the project has rules. */
  rules?: number;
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
  /** Language-server source: coverage of its pass, never a claim that code is unused. */
  lsp?: LspStatus;
  /** Typed resolver (PHPStan): edges, their provenance, and when the run last happened. */
  typed?: TypedResolverStatus;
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
/**
 * How many same-named classes are opened to see which one declares the member. 206 classes are called
 * `Credential`, so the probe stayed at a dozen; measured on ALB, a dozen was also what kept
 * `Workspace.name` and `User.email` ambiguous (the declaring class sat past the cut), so it is 32.
 */
const MAX_AMBIGUOUS_PROBE = 32;

/** Kinds that belong to a class rather than standing on their own as a seed of "who uses". */
const MEMBER_KINDS = new Set(['method', 'function', 'constant', 'field', 'property', 'variable']);

/** Carriers of a member chain (a relation typed as the target) that widen the member scan. */
const MEMBERS_CARRIERS = 200;

/** Bytes a member query may read while filtering carrier files by the member name. */
const MEMBERS_PREFILTER_BYTES = 64 * 1024 * 1024;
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

/**
 * `CODE_NAME_ONLY_WEIGHT` (default 0.5): what a link is worth when only the name matched — an overlay
 * edge from a class-name string or a binding. A link resolved by codegraph or confirmed by the LSP is
 * worth 1: the type is known, so the use is real.
 */
function nameOnlyWeight(): number {
  const raw = Number(process.env.CODE_NAME_ONLY_WEIGHT ?? 0.5);
  if (!Number.isFinite(raw) || raw < 0) return 0.5;
  return Math.min(1, raw);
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

/**
 * What the search may return when it looks for seeds of "who uses": a class, or a member that is
 * resolved to its owner. Constants, fields and properties are excluded — they are in the pool for
 * `code_search` (a constant is a thing you look up by name), and letting them compete for the twenty
 * seed slots is what dropped "вебхуки" from 20 of 20 to 2: the slots went to `*_URL` constants whose
 * owners use everything and to no use of the topic.
 */
const SEED_SEARCH_KINDS = new Set([...SEED_CLASS_KINDS, 'method', 'function']);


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

/** `Workspace::EVENT_AFTER_UPDATE`, `Workspace.EVENT_AFTER_UPDATE`, `EVENT_AFTER_UPDATE` or `class=…&event=…`. */
export function parseEventQuery(query: string, explicit?: string): { className?: string; event?: string } {
  const text = query.trim();
  if (explicit) return { className: text || undefined, event: explicit };
  const parts = text.split(/::|\s*[./]\s*/).filter(Boolean);
  const isEvent = (part: string | undefined): boolean => Boolean(part && (/^EVENT_|^on[A-Z_]|_EVENT$/.test(part) || /^[a-z][a-zA-Z0-9]*[A-Z]/.test(part)));
  if (parts.length >= 2 && isEvent(parts[parts.length - 1])) {
    return { className: parts.slice(0, -1).join('\\'), event: parts[parts.length - 1] };
  }
  if (parts.length === 1 && isEvent(parts[0])) return { event: parts[0] };
  return { className: text };
}

/** `EVENT_AFTER_UPDATE => [$this, 'updateUser']` / `=> 'updateUser'` pairs of a `behaviors()`/`events()` body. */
export function behaviorEventMap(lines: string[]): Array<{ event: string; handler: string; line: number }> {
  const out: Array<{ event: string; handler: string; line: number }> = [];
  let pending: string | undefined;
  lines.forEach((line, index) => {
    const constant = /(?:^|[^A-Za-z0-9_])(EVENT_[A-Z0-9_]+|[a-z][a-zA-Z0-9]*Event)\b/.exec(line);
    if (constant) pending = constant[1]!;
    if (!pending) return;
    const arrow = /=>\s*(?:\[\s*\$this\s*,\s*)?['"]([A-Za-z_][\w]*)['"]/.exec(line);
    if (arrow) {
      out.push({ event: pending, handler: arrow[1]!, line: index + 1 });
      pending = undefined;
      return;
    }
    if (/[;}]\s*$/.test(line) && !line.includes('=>')) pending = undefined;
  });
  return out;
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
  private readonly lsp?: LspIndexer;
  private readonly typed?: { store: TypedEdgeStore; resolver: PhpstanResolver };
  private readonly typedCountsForRarity: boolean = false;
  private readonly preset?: CodePreset;
  private readonly rulesConfig?: CodeRules;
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
    if (storeFile && config.typed?.phpstan) {
      const store = new TypedEdgeStore(storeFile.replace(/\.sqlite$/, '.typed.sqlite'));
      const root = path.dirname(path.dirname(path.resolve(config.path)));
      this.typedCountsForRarity = config.typed.countsForRarity === true;
      this.typed = {
        store,
        resolver: new PhpstanResolver({
          project: path.basename(storeFile, '.sqlite'),
          root,
          config: config.typed.phpstan,
          store,
          // codegraph writes `namespace::Class`; PHPStan writes `namespace\\Class`.
          resolveClass: (name) => this.symbolByNormalized(name)?.id,
          ownerAt: (file, line) => {
            const spans = this.source.ownersIn([file]).get(file) ?? [];
            return spans.filter((span) => span.start <= line && line <= span.end).sort((a, b) => b.start - a.start)[0]?.id;
          },
        }),
      };
    }
    if (config.lsp !== false && storeFile) {
      // Our own file next to the vectors: codegraph rewrites its database on every re-index.
      this.lsp = new LspIndexer({
        project: path.basename(storeFile, '.sqlite'),
        root: path.dirname(path.dirname(path.resolve(config.path))),
        dataDir: path.dirname(path.dirname(storeFile)),
        config: config.lsp ?? {},
        source: this.source,
        storeFile: storeFile.replace(/\.sqlite$/, '.lsp.sqlite'),
      });
    }
    this.preset = presetFor(config.rules);
    this.rulesConfig = config.rules;
  }

  available(): boolean {
    return this.source.available();
  }

  schemaProblems(): string[] {
    return this.source.schemaProblems();
  }

  /** Runs the configured typed resolver once and returns its state. */
  async refreshTyped(): Promise<TypedResolverStatus> {
    if (!this.typed) return { state: 'off', running: false, edges: 0, bySource: {} };
    await this.typed.resolver.refresh();
    return this.typed.resolver.status();
  }

  /**
   * One line for every tool answer: how far the index got and whether a language server adds edges.
   * The full `status()` (rules components, LSP internals, typed provenance) is a cabinet of its own —
   * it costs ~9 KB per response, so tools ask for it only with `verbose: true`.
   */
  briefStatus(): CodeIndexBrief {
    const symbols = this.symbols.size;
    const encoded = this.vectors.size;
    const pending = Math.max(0, symbols - encoded);
    const lsp = this.lsp?.status();
    const rules = this.rules?.status();
    return {
      symbols,
      percent: symbols ? Math.floor((encoded / symbols) * 1000) / 10 : 100,
      ...(pending ? { pending } : {}),
      // `off` with onDemand means the server answers a query when asked, not that it is unused.
      lsp: !lsp ? 'off' : lsp.onDemand && lsp.state === 'off' ? 'on-demand' : lsp.state,
      ...(rules ? { rules: rules.components.length } : {}),
    };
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
      lsp: this.lsp?.status(),
      typed: this.typed?.resolver.status(),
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
        // The pass is background work like encoding: it never blocks a search and resumes where it
        // stopped, so a restart does not re-ask the server about declarations already covered.
        if (this.lsp && process.env.LSP_DISABLE !== '1') void this.lsp.refresh();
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

  /**
   * A batch of short queries — the aspects of one question — answered as one list.
   *
   * One long question dilutes the lexical channel (its terms are OR-ed, so any single common word
   * matches), and an agent that splits the question itself gets more of the codebase per call. The
   * split used to live only in the prompt; here one call carries the aspects and the answer fuses
   * them by rank, keeping the top BATCH_DEPTH of each so one aspect cannot flood the answer.
   */
  async searchMany(queries: string[], limit: number): Promise<CodeHit[]> {
    const parts = [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, MAX_BATCH_QUERIES);
    if (parts.length === 0) return [];
    if (parts.length === 1) return this.search(parts[0]!, limit);
    // Depth per aspect is measured, not guessed: the answer is cut to `limit` anyway, so a pool
    // deeper than BATCH_DEPTH only adds candidates the cut throws away, while a shallower one loses
    // the places that sit on ranks 4-10 inside their aspect (webhook: 2 of 5 gold files at depth 5,
    // all 5 at depth 10). A lexical-only filter (bm25 > 0) was tried and did not beat plain depth,
    // so it stays out of the merge.
    const depth = Math.min(limit, BATCH_DEPTH);
    const lists: CodeHit[][] = [];
    for (const part of parts) lists.push(await this.search(part, depth));
    return mergeBatchHits(lists, limit);
  }

  /**
   * The flow: what an entry point does, step by step.
   *
   * The map answers "who touches X", which is the wrong shape for "what happens next": a documentation
   * question about a request walks from a controller into a handler, a queue and a job. codegraph holds
   * those `calls` edges, so the walk is a breadth-first search; what it cannot hold — a queue boundary,
   * an event, DI, a class name in a string — is not guessed. A hop with no outgoing calls is reported as
   * an end, and a hop whose name or path says job/queue/event is marked as the place the flow continues
   * in a worker, because that is exactly where a reader has to switch from one call chain to another.
   */
  async flow(
    from: string,
    options: { to?: string; depth?: number; limit?: number; namespace?: string } = {},
  ): Promise<{ from?: FlowHop; to?: FlowHop; paths: FlowPath[]; ends: FlowHop[]; calls?: FlowHop[]; reached?: boolean; route?: string; unavailable?: string }> {
    // The route table resolves to a controller action by qualified name, so the walk needs the symbols
    // loaded even when it never asks `resolveTarget` for a class.
    if (this.symbols.size === 0) await this.sync();
    // `route: POST billing/checkout` (or a bare URL path) is how a research task starts — "where does
    // this endpoint live" — so the walk may begin at the handler, not at a class name nobody knows yet.
    const route = this.routeStarts(from);
    if (route.ambiguous) {
      return { paths: [], ends: [], unavailable: `several routes match '${route.query}': ${route.ambiguous.join('; ')}` };
    }
    if (route.requested && route.ids.length === 0 && route.handler) {
      return {
        paths: [],
        ends: [],
        route: route.label,
        unavailable: `route ${route.label} points at ${route.handler}, which is not in the index — reindex the project or check the route's controller name`,
      };
    }
    if (route.requested && route.ids.length === 0) {
      // The walk cannot start at a route the index does not carry, and guessing a handler by the
      // route text would be worse than saying so: routes come from codegraph's route pass.
      const indexed = this.source.routeNodes().length;
      return {
        paths: [],
        ends: [],
        unavailable: indexed === 0
          ? `no route nodes in this project's index: the route table is not indexed (codegraph route pass), so '${route.query}' cannot be resolved — pass a Class::method instead`
          : `no route matches '${route.query}' among ${indexed} indexed routes`,
      };
    }
    let starts: string[];
    let start: FlowHop | undefined;
    if (route.ids.length > 0) {
      starts = route.ids;
      start = this.hopOf(starts[0]!);
    } else {
      const target = await this.resolveTarget(from, options.namespace);
      if (target.kind === 'none') {
        return { paths: [], ends: [], unavailable: `no class, member or route in the index matches '${from}'` };
      }
      if (target.kind === 'ambiguous') {
        return { paths: [], ends: [], unavailable: `'${from}' is ambiguous: ${target.candidates.map((c) => c.qualifiedName).join(', ')}` };
      }
      // A class is not a step: its `calls` are its members' calls, so the walk starts at the methods
      // that look like entries and falls back to the first few when the naming says nothing.
      starts = target.kind === 'member' ? [target.label.id] : this.entryMethodsOf(target.label.id);
      start = starts[0] ? this.hopOf(starts[0]) : undefined;
      if (!start) return { paths: [], ends: [], unavailable: `'${from}' has no methods to walk` };
    }
    if (!start) return { paths: [], ends: [], unavailable: `'${from}' is not in the index` };

    let targetId: string | undefined;
    if (options.to) {
      const to = await this.resolveTarget(options.to, options.namespace);
      if (to.kind === 'class' || to.kind === 'member') targetId = to.label.id;
      if (!targetId) return { paths: [], ends: [], from: start, unavailable: `target '${options.to}' is not in the index` };
    }

    const depth = Math.min(Math.max(Math.floor(options.depth ?? 6), 1), 12);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 3), 1), 10);
    const seen = new Map<string, number>(starts.map((id) => [id, 0] as [string, number]));
    const parent = new Map<string, string | null>(starts.map((id) => [id, null] as [string, string | null]));
    const leaves: string[] = [];
    let frontier: string[] = [...starts];
    let firstLevel: string[] = [];
    let reached = false;
    for (let level = 0; level < depth && frontier.length > 0 && !reached; level++) {
      const edges = this.source.neighbours(frontier).filter((edge) => edge.relation === 'calls' && edge.from !== edge.id);
      const childrenOf = new Map<string, string[]>();
      for (const edge of edges) {
        const list = childrenOf.get(edge.from) ?? [];
        list.push(edge.id);
        childrenOf.set(edge.from, list);
      }
      for (const node of frontier) {
        const children = childrenOf.get(node) ?? [];
        if (children.length === 0) leaves.push(node);
      }
      const next: string[] = [];
      for (const edge of edges) {
        if (seen.has(edge.id) || seen.size > MAX_FLOW_NODES) continue;
        seen.set(edge.id, level + 1);
        parent.set(edge.id, edge.from);
        next.push(edge.id);
        if (targetId && edge.id === targetId) {
          reached = true;
          break;
        }
      }
      if (level === 0) firstLevel = next.slice(0, 12);
      frontier = next;
    }
    // A node with children left unexpanded is not an end: only a node with no outgoing calls is,
    // and calling the depth limit an end would report a truncated walk as a boundary of the flow.

    const rebuild = (endId: string): FlowPath => {
      const ids: string[] = [];
      let cursor: string | null | undefined = endId;
      const guard = new Set<string>();
      while (cursor && !guard.has(cursor)) {
        guard.add(cursor);
        ids.push(cursor);
        cursor = parent.get(cursor) ?? null;
      }
      const hops = ids.reverse().map((id) => this.hopOf(id)).filter((hop): hop is FlowHop => Boolean(hop));
      for (let i = 0; i < hops.length; i++) {
        const hop = hops[i]!;
        const next = hops[i + 1];
        if (!next) hop.ends = true;
        const boundary = boundaryOf(hop.qualifiedName, hop.file);
        if (boundary) hop.boundary = boundary;
      }
      return { hops, reached: Boolean(targetId) && ids[ids.length - 1] === targetId };
    };

    // What the answer may claim: a path to the target when it exists, otherwise the paths that end
    // where the flow actually changes hands (queue, job, event). Deepest-leaf paths are not shown:
    // they wander into whatever hub happened to be called last (a partner API, a logger), which reads
    // as a flow and is not one.
    const boundaryLeaves = leaves.filter((id) => {
      const hop = this.hopOf(id);
      return Boolean(hop?.boundary);
    });
    const paths: FlowPath[] = [];
    if (targetId && seen.has(targetId)) {
      paths.push(rebuild(targetId));
    } else {
      const ordered = (boundaryLeaves.length > 0 ? boundaryLeaves : [])
        .map((id) => ({ id, depth: seen.get(id) ?? 0 }))
        .sort((a, b) => b.depth - a.depth)
        .slice(0, limit);
      for (const leaf of ordered) {
        const path = rebuild(leaf.id);
        if (path.hops.length > 1) paths.push(path);
      }
    }
    const reachedTarget = targetId !== undefined && seen.has(targetId);
    const ends = leaves.filter((id, index) => leaves.indexOf(id) === index).map((id) => this.hopOf(id)).filter((hop): hop is FlowHop => Boolean(hop)).slice(0, 5);
    const toHop = targetId ? this.hopOf(targetId) : undefined;
    const calls = paths.length === 0
      ? firstLevel.map((id) => this.hopOf(id)).filter((hop): hop is FlowHop => Boolean(hop))
      : [];
    return {
      from: start,
      ...(toHop ? { to: toHop } : {}),
      paths,
      ends,
      ...(calls.length ? { calls } : {}),
      reached: reachedTarget,
      ...(targetId && !reachedTarget
        ? { unavailable: `the walk did not reach '${toHop?.qualifiedName ?? options.to}' within ${depth} hops: the flow changes hands at a queue, an event or DI, which codegraph does not cross` }
        : {}),
    };
  }

  /**
   * Handler ids of a route the caller named (`route: POST billing/checkout`, a bare URL path).
   *
   * codegraph stores routes as nodes with edges to their handlers, so a route is the one question
   * whose answer is already structural: no name of a class is needed to ask where an endpoint lives.
   * More than one match is reported as ambiguous rather than picking one — a route guess that starts
   * a walk is worse than asking for the exact route.
   */
  private routesCache?: Array<{ method?: string; path?: string; route?: string; handler?: string }>;
  private routesTable(): Array<{ method?: string; path?: string; route?: string; handler?: string }> {
    if (this.routesCache) return this.routesCache;
    const file = this.source.routeTablePath;
    if (!file) return (this.routesCache = []);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { routes?: Array<Record<string, string>> };
      this.routesCache = (parsed.routes ?? []).filter((row) => row.path);
    } catch {
      this.routesCache = [];
    }
    return this.routesCache;
  }

  private routeStarts(from: string): { ids: string[]; label?: string; query?: string; ambiguous?: string[]; requested?: boolean; handler?: string } {
    const raw = /^(?:route|url)\s*:\s*(.+)$/i.exec(from.trim())?.[1]
      ?? (/^\/[\w\-/]+$/.test(from.trim()) ? from.trim() : undefined);
    if (!raw) return { ids: [] };
    const query = raw.trim().toLowerCase().replace(/^https?:\/\/[^/]+/, '').replace(/\/$/, '');
    if (!query) return { ids: [], requested: true };
    // The project's own route table first: codegraph has no route pass for a Yii2 app, and the dump
    // carries the controller action the route points at, which is the node a walk starts from.
    const match = matchRouteTable(this.routesTable(), query);
    if (match.kind === 'ambiguous') {
      return {
        ids: [],
        query,
        ambiguous: match.candidates.slice(0, 6).map((row) => `${row.method ?? ''} ${row.path ?? ''} → ${row.route ?? ''}`.trim()),
      };
    }
    if (match.kind === 'one') {
      const row = match.row;
      const node = row.handler ? this.symbolByQualified(row.handler) : undefined;
      return {
        ids: node ? [node.id] : [],
        label: `${row.method ?? ''} ${row.path ?? ''} → ${row.route ?? ''}`.trim(),
        query,
        requested: true,
        ...(node ? {} : { handler: row.handler }),
      };
    }
    const matches = this.source.routeNodes().filter((route) => {
      const name = route.name.toLowerCase();
      return name.includes(query) || query.includes(name.replace(/^[a-z]+\s+/, ''));
    });
    if (matches.length === 1) {
      const only = matches[0]!;
      return { ids: only.handlers, label: only.name, query };
    }
    if (matches.length > 1) {
      return { ids: [], query, ambiguous: matches.slice(0, 6).map((route) => route.name) };
    }
    return { ids: [], query, requested: true };
  }

  /** Methods a class walk starts from: `action*`/`handle`/`run`/`_hook` first, else the first members. */
  private entryMethodsOf(classId: string): string[] {
    const members = this.source.members(classId);
    const named = members.filter((member) => /^(action|handle|run|execute|process|dispatch|_hook|hook)/i.test(member.name));
    const chosen = (named.length > 0 ? named : members).slice(0, 5);
    return chosen.length > 0 ? chosen.map((member) => member.id) : [];
  }

  /** One node as a flow hop, or undefined when the index does not carry it. */
  private hopOf(id: string): FlowHop | undefined {
    const symbol = this.symbols.get(id);
    if (!symbol) return undefined;
    return {
      qualifiedName: symbol.qualifiedName,
      kind: symbol.kind,
      file: symbol.filePath,
      line: symbol.startLine,
      fanIn: this.source.neighbours([id]).filter((edge) => edge.relation === 'called_by').length,
      ...(boundaryOf(symbol.qualifiedName, symbol.filePath)
        ? { boundary: boundaryOf(symbol.qualifiedName, symbol.filePath) }
        : {}),
    };
  }

  /**
   * `kinds` narrows the pool before fusion, not after: both channels and their normalisation then
   * work over one kind of symbol. Filtering afterwards would leave the scores of a mixed pool, and on
   * "who uses" that is visible — five `*_oauthUrl` constants pushed five Credential classes out of the
   * twenty seeds while the classes themselves scored as if the constants were not there.
   */
  private async searchWithMode(query: string, limit: number, mode: GraphMode, kinds?: Set<string>): Promise<CodeHit[]> {
    if (this.symbols.size === 0) await this.sync();
    const lexical: Array<SearchResult<CodeSymbol>> = this.source
      .lexical(query, LEXICAL_POOL)
      .flatMap((hit) => {
        const item = this.symbols.get(hit.id);
        if (!item || (kinds && !kinds.has(item.kind))) return [];
        return [{ id: hit.id, score: hit.score, item }];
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
        if (item && (!kinds || kinds.has(item.kind))) scored.push({ id, score: dot(q, vec), item });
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
    // Why it matched: a hit is a candidate, and a candidate the reader cannot see is a guess. The line
    // that carries the query's own words inside the element is the cheapest honest answer; the
    // declaration stands in when the words are only in the name or the signature.
    const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).filter((term) => term.length >= 2).map((term) => term.toLowerCase());
    const lines = new Map<string, string[]>();
    for (const hit of hits) {
      const source = this.source.fileLines(hit.file, lines);
      if (!source?.length) continue;
      const from = Math.max(0, hit.line - 1);
      const window = source.slice(from, from + 12);
      const hitLine = window.find((line) => terms.some((term) => line.toLowerCase().includes(term)));
      const chosen = hitLine ?? window.find((line) => line.trim().length > 0);
      if (chosen) hit.snippet = chosen.trim().slice(0, 160);
    }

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

  /**
   * Source of one element by its qualified name — what `code_usages` map rows need, since a row
   * carries the enclosing method's `methodId` (a qualified name) and not the node id.
   */
  bodyOf(qualifiedName: string, mode: BodyMode, itemChars?: number, totalChars?: number): BodyBlock | undefined {
    if (mode === 'none') return undefined;
    const symbol = this.symbolByQualified(qualifiedName);
    if (!symbol) return undefined;
    const item: { id: string; line: number; body?: BodyBlock } = { id: symbol.id, line: symbol.startLine };
    this.fillBodies([item], mode, itemChars, totalChars);
    return item.body;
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
    // An LSP reference is a use with a known type — the channel that sees `$access->workspace->ownerId`.
    if (this.lsp) for (const site of this.lsp.sitesOfSeeds([...tallies.keys()])) addSignal(tallies.get(site.seed)!, site.file, 1, 'call');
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
        other: { total: 0, files: [] },
        truncated: false,
        scanned: { files: 0, capped: false },
        unavailable: `no class and member in the index match '${query}' — write it as Class.member, Class::method or a fully qualified name`,
      };
    }
    if ('ambiguous' in resolved) return resolved.ambiguous;
    const { cls, member } = resolved;
    const family = aliasFamily(member);
    const relationsToTarget = this.relationNamesTo(cls);
    // Files that name the class, plus files that reach a class carrying a relation to it: a chain
    // `$access->workspace->ownerId` lives in a file that never mentions Workspace by name. That set is
    // thousands of files wide, so it is filtered by the member name before the scan cap — reading a
    // file that cannot contain `->ownerId` costs more than the cap saves.
    const carriers = this.source.carriersOf(cls.id).slice(0, MEMBERS_CARRIERS);
    const memberNames = family.map((alias) => alias.name);
    const prefilter = new Map<string, string[]>();
    const mentionsOf = new Map<string, number>();
    let budget = MEMBERS_PREFILTER_BYTES;
    const carrierFiles: string[] = [];
    for (const carrier of carriers) {
      for (const file of this.source.classUserFiles(carrier)) {
        if (prefilter.has(file)) continue;
        if (budget <= 0) break;
        const source = this.source.fileLines(file, new Map());
        if (!source) {
          prefilter.set(file, []);
          continue;
        }
        budget -= source.join('\n').length;
        const mentions = source.filter((line) => memberNames.some((name) => line.includes(name))).length;
        if (mentions === 0) continue;
        prefilter.set(file, source);
        carrierFiles.push(file);
        mentionsOf.set(file, mentions);
      }
      if (budget <= 0) break;
    }
    // A file with ten `->ownerId` lines is a better use of the scan cap than one with a single
    // mention: the cap is spent where the member actually lives.
    carrierFiles.sort((a, b) => (mentionsOf.get(b) ?? 0) - (mentionsOf.get(a) ?? 0));
    const files = [...new Set([cls.filePath, ...this.source.classUserFiles(cls.id), ...carrierFiles])];
    const capped = files.length > MEMBERS_SCAN_FILES;
    const scanned = capped ? files.slice(0, MEMBERS_SCAN_FILES) : files;
    const lines = new Map<string, string[]>();
    const propertyTypes = new Map<string, string | undefined>();
    const facts = new Map<string, FileFacts>();
    const propertyType = (className: string, property: string): string | undefined =>
      this.propertyTypeOf(className, property, lines, propertyTypes, facts, 2);
    const prod: MemberFileHits[] = [];
    const tests: MemberFileHits[] = [];
    const otherByFile = new Map<string, number>();
    let otherTotal = 0;
    for (const file of scanned) {
      const source = this.source.fileLines(file, lines);
      if (!source) continue;
      const hits: MemberHit[] = scanMembers(source, {
        target: canonicalName(cls.qualifiedName),
        aliases: family.map((alias) => alias.name),
        propertyType,
        relationToTarget: (name) => relationsToTarget.has(name.toLowerCase()),
      });
      if (hits.length === 0) continue;
      const places: MemberHit[] = [];
      for (const hit of hits) {
        if (hit.kind === 'literal') {
          otherTotal += 1;
          otherByFile.set(file, (otherByFile.get(file) ?? 0) + 1);
          continue;
        }
        places.push({ ...hit, file, ...this.methodOf(file, hit.line) });
      }
      if (places.length > 0) (isTestFile(file) ? tests : prod).push({ file, hits: places });
    }
    const count = (groups: MemberFileHits[]): number => groups.reduce((sum, group) => sum + group.hits.length, 0);
    // The limit is spent on the most important hits, not on whole files: a typed hit proves the
    // receiver is this class, so it goes before any name-only hit, and then the answer is grouped
    // back by file. A file with twenty name-only hits must not push another file's typed hit out.
    const cut = (groups: MemberFileHits[]): MemberFileHits[] => {
      const rank = (hit: MemberHit): number => (hit.confidence === 'typed' ? 0 : hit.confidence === 'via-relation' ? 1 : 2);
      const flat = groups
        .flatMap((group) => group.hits)
        .sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file) || a.line - b.line)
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
      other: {
        total: otherTotal,
        files: [...otherByFile.entries()].sort((a, b) => b[1] - a[1]).map(([file, places]) => ({ file, places })),
      },
      truncated: prodTotal > count(prodFiles) || testsTotal > count(testsFiles) || capped,
      scanned: { files: scanned.length, capped },
    };
  }

  /**
   * What a usages query points at: a class (`Workspace` → who calls into it) or a member
   * (`Workspace.ownerId`, `Workspace::getOwner` → who reads it). Resolution is the same as the two
   * modes use, so the answer and the mode can never disagree.
   */
  /**
   * What the project's preset knows about handlers attached to this class from outside.
   *
   * The impact map lists every place of the code that mentions the member; a framework may also run
   * code on the class's own lifecycle without the class mentioning it (an attached behaviour, a
   * listener, a subscriber). That wiring is real and invisible to a member scan, so the map names it
   * instead of leaving the reader with a map that looks complete.
   */
  lifecycleHooks(qualifiedName: string): LifecycleHooks {
    const preset = this.preset;
    if (!preset) return { attached: [] };
    const attached = this.rules
      ? preset.lifecycle({ source: this.source, rules: this.rules, options: entrypointOptions(this.rulesConfig) }, qualifiedName)
      : [];
    return { preset: preset.name, hint: preset.lifecycleHint, attached };
  }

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
      // The walk starts from the member node when the index has one (a method/field), not the class:
      // "where does this code run" is about the method, and the class has different callers.
      const memberNode = this.symbolByQualified(`${cls.qualifiedName}::${member.member}`);
      return {
        kind: 'member',
        label: {
          id: memberNode?.id ?? cls.id,
          qualifiedName: cls.qualifiedName,
          kind: cls.kind,
          file: cls.filePath,
          line: memberNode?.startLine ?? cls.startLine,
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
   * Empty without a preset — the graph alone is the core answer.
   */
  async hierarchyExtras(query: string, namespace?: string): Promise<Record<string, unknown>> {
    if (!this.preset) return {};
    const target = await this.resolveTarget(query, namespace);
    if (target.kind !== 'class') return {};
    const ctx = { source: this.source, rules: this.rules, options: this.preset.options };
    const short = shortClassName(target.label.qualifiedName);
    const canonical = canonicalName(target.label.qualifiedName);
    const bindings = this.preset.bindings(ctx).filter((binding) => canonicalName(binding.iface) === canonical);
    const behaviors = this.preset.behaviors(ctx).filter((row) => shortClassName(row.owner) === short);
    const traits = this.traitsOf(target.label.id);
    const attachedTo = this.preset
      .behaviors(ctx)
      .filter((row) => shortClassName(row.behavior) === short)
      .map((row) => ({ owner: row.owner, site: row.site }));
    const extras: Record<string, unknown> = {};
    if (bindings.length) extras.di = bindings.map((binding) => ({ ...binding, source: 'di' as const }));
    if (behaviors.length) extras.behaviors = behaviors;
    if (traits.length) extras.traits = traits;
    if (attachedTo.length) extras.attachedTo = attachedTo;
    return extras;
  }

  /** Traits a class mixes in (`use T;` inside the class body), with the classes they bring methods to. */
  private traitsOf(classId: string): Array<{ qualifiedName: string; file: string; line: number }> {
    const lines = new Map<string, string[]>();
    const node = this.source.structure().byId.get(classId);
    if (!node) return [];
    const source = this.source.fileLines(node.filePath, lines);
    if (!source) return [];
    const out: Array<{ qualifiedName: string; file: string; line: number }> = [];
    for (let index = node.startLine - 1; index < Math.min(source.length, node.endLine); index++) {
      const match = /^\s*use\s+([A-Z][A-Za-z0-9_\\\\]*)\s*;/.exec(source[index]!);
      if (!match) continue;
      const name = shortClassName(match[1]!);
      const trait = [...this.symbols.values()].find((symbol) => symbol.kind === 'trait' && shortClassName(symbol.qualifiedName) === name);
      if (trait) out.push({ qualifiedName: trait.qualifiedName, file: trait.filePath, line: trait.startLine });
    }
    return out;
  }

  /**
   * Who fires an event and who listens. Input is `Class::EVENT`, `Class` (all its events) or a bare
   * event name. Listeners come from the preset's behaviour attachments and their `events()` map, plus
   * `on('name', …)` in code; emitters from the event constant's references and `emit/trigger('name')`.
   * Without a preset the universal `emit`/`on` pairs still answer, with `name-match` confidence.
   */
  async events(query: string, opts: { event?: string; limit?: number; namespace?: string }): Promise<EventsResult> {
    if (this.symbols.size === 0) await this.sync();
    const recognizers = ['event-constant', 'preset:behaviors', 'universal:emit-on'];
    const limit = Math.max(1, opts.limit ?? 50);
    const parsed = parseEventQuery(query, opts.event);
    const classTarget = parsed.className ? await this.resolveTarget(parsed.className, opts.namespace) : undefined;
    let cls = classTarget && classTarget.kind === 'class' ? classTarget.label : undefined;
    if (classTarget && classTarget.kind === 'ambiguous' && this.preset) {
      // `Workspace` names three classes; the one with behaviour attachments is the model whose events
      // are being asked about. That is the same "which class has this" rule members uses.
      const ctx = { source: this.source, rules: this.rules, options: this.preset.options };
      const attached = new Set(this.preset.behaviors(ctx).map((row) => row.owner));
      const candidates = classTarget.candidates.filter((candidate) => attached.has(candidate.qualifiedName));
      if (candidates.length === 1) cls = candidates[0];
    }
    if (classTarget && classTarget.kind === 'ambiguous' && !cls) {
      return { listeners: [], emitters: [], total: 0, truncated: false, recognizers, ambiguous: true, ...classTarget };
    }
    const eventName = parsed.event;
    if (!cls && !eventName) {
      return { listeners: [], emitters: [], total: 0, truncated: false, recognizers, unavailable: `cannot read an event from '${query}'` };
    }
    const listeners: EventListenerHit[] = [];
    const emitters: EventEmitterHit[] = [];
    const behaviors: BehaviorEvents[] = [];
    const lines = new Map<string, string[]>();

    if (cls && this.preset) {
      const ctx = { source: this.source, rules: this.rules, options: this.preset.options };
      const short = shortClassName(cls.qualifiedName);
      for (const attachment of this.preset.behaviors(ctx)) {
        if (shortClassName(attachment.owner) !== short) continue;
        const behaviorFile = this.fileOfClass(attachment.behavior);
        const source = behaviorFile ? this.source.fileLines(behaviorFile, lines) : undefined;
        // A behaviour from a package (vendor) has no file in the index: it is still attached, and the
        // answer says so instead of dropping it.
        const mapped = source ? behaviorEventMap(source) : [];
        const chosen = eventName ? mapped.filter((pair) => pair.event === eventName) : mapped;
        const siteLine = attachment.site.split(':').pop();
        for (const pair of chosen) {
          if (!behaviorFile) continue;
          listeners.push({
            file: behaviorFile,
            line: pair.line,
            handler: `${shortClassName(attachment.behavior)}::${pair.handler}`,
            behavior: attachment.behavior,
            attachedBy: attachment.site,
            confidence: 'typed',
            recognizer: 'preset:behaviors',
          });
        }
        behaviors.push({
          behavior: attachment.behavior,
          site: attachment.site,
          ...(siteLine ? { line: Number(siteLine) } : {}),
          ...(behaviorFile ? { file: behaviorFile } : {}),
          events: mapped,
        });
      }
      // The model's own `behaviors()` may also carry `'on' => [...]` handlers; scan its file.
      const classFile = cls.file;
      const classLines = this.source.fileLines(classFile, lines);
      if (classLines) {
        for (const pair of behaviorEventMap(classLines)) {
          if (eventName && pair.event !== eventName) continue;
          listeners.push({ file: classFile, line: pair.line, handler: pair.handler, confidence: 'typed', recognizer: 'preset:behaviors' });
        }
      }
    }

    const constants = eventName ? this.eventConstants(eventName, cls?.qualifiedName) : [];
    if (constants.length) {
      const edges = this.source.incomingEdges(constants.map((constant) => constant.id), ['references', 'calls']);
      for (const edge of edges) {
        const node = this.nodeLite(edge.source);
        if (!node) continue;
        emitters.push({ file: node.filePath, line: node.startLine, qualifiedName: node.qualifiedName, snippet: '', confidence: 'typed', recognizer: 'event-constant' });
      }
    }

    // Universal `emit('x')` / `on('x', h)` pairs: in files that reach the class, or everywhere for a bare event.
    // A class's events are in its own language: a template that mentions the class name and fires a
    // jQuery event is wiring of another runtime, counted apart instead of mixed into the listeners.
    const classLanguage = cls ? languageOf(cls.file) : undefined;
    const otherLanguage: Array<{ file: string; line: number; snippet: string; language: string }> = [];
    const scanFiles = cls ? [cls.file, ...this.source.classUserFiles(cls.id)] : this.sampleFiles();
    for (const file of new Set(scanFiles)) {
      const source = this.source.fileLines(file, lines);
      if (!source) continue;
      for (const pair of eventPairs(source)) {
        if (eventName && pair.event !== eventName) continue;
        if (!eventName && cls && !source.some((line) => line.includes(shortClassName(cls.qualifiedName)))) continue;
        const language = eventRuntime(file, pair.snippet);
        if (classLanguage && language !== classLanguage) {
          otherLanguage.push({ file, line: pair.line, snippet: pair.snippet, language });
          continue;
        }
        if (pair.kind === 'emit') emitters.push({ file, line: pair.line, qualifiedName: '', snippet: pair.snippet, confidence: 'name-match', recognizer: 'universal:emit-on' });
        else listeners.push({ file, line: pair.line, handler: pair.snippet, confidence: 'name-match', recognizer: 'universal:emit-on' });
      }
    }

    const dedupe = <T extends { file: string; line: number }>(items: T[]): T[] => {
      const seen = new Map<string, T>();
      for (const item of items) {
        const key = `${item.file}:${item.line}`;
        const existing = seen.get(key);
        if (!existing || ((existing as { confidence?: string }).confidence !== 'typed' && (item as { confidence?: string }).confidence === 'typed')) seen.set(key, item);
      }
      return [...seen.values()];
    };
    const allListeners = dedupe(listeners).slice(0, limit);
    const allEmitters = dedupe(emitters).slice(0, limit);
    return {
      event: eventName,
      ...(cls ? { class: cls } : {}),
      listeners: allListeners,
      emitters: allEmitters,
      ...(behaviors.length ? { behaviors } : {}),
      total: allListeners.length + allEmitters.length,
      ...(otherLanguage.length
        ? {
            otherLanguage: {
              total: otherLanguage.length,
              languages: [...new Set(otherLanguage.map((hit) => hit.language))],
              files: [...new Set(otherLanguage.map((hit) => hit.file))].slice(0, 5),
            },
          }
        : {}),
      truncated: listeners.length > allListeners.length || emitters.length > allEmitters.length,
      recognizers,
      ...(allListeners.length === 0 && allEmitters.length === 0
        ? { unavailable: `no listener or emitter found for ${eventName ?? 'this class'} — the event may be wired in configuration outside the index` }
        : {}),
    };
  }

  /** Files of an unclassed event query: the PHP app surface, capped, for `emit/on` pairs. */
  private sampleFiles(): string[] {
    return [...this.symbols.values()]
      .filter((symbol) => symbol.kind === 'class')
      .map((symbol) => symbol.filePath)
      .slice(0, 0);
  }

  private fileOfClass(className: string): string | undefined {
    const cls = this.classByShortName(shortClassName(className)) ?? this.classByShortName(className);
    return cls?.filePath;
  }

  /** Event constants with this short name, preferring the class's own hierarchy. */
  private eventConstants(name: string, classQualified?: string): Array<{ id: string; qualifiedName: string }> {
    const out: Array<{ id: string; qualifiedName: string }> = [];
    for (const symbol of this.symbols.values()) {
      if (symbol.kind !== 'constant' || symbol.name !== name) continue;
      out.push({ id: symbol.id, qualifiedName: symbol.qualifiedName });
    }
    if (classQualified) {
      out.sort((a, b) => Number(b.qualifiedName.startsWith(classQualified)) - Number(a.qualifiedName.startsWith(classQualified)));
    }
    return out.slice(0, 5);
  }

  /**
   * Where the element is entered: routes, console commands, cron, queued jobs, webhook handlers, `main`
   * or a bin script. Walks up the call graph to a root and classifies it per preset, then per universal
   * recognizer; every entry says which recognizer found it, and a class with no caller at all comes
   * back as the honest "no root found" with the last links.
   */
  async entrypoints(query: string, opts: { depth?: number; limit?: number; namespace?: string }): Promise<EntrypointsResult> {
    if (this.symbols.size === 0) await this.sync();
    const target = await this.resolveTarget(query, opts.namespace);
    const recognizers = this.recognizerNames();
    if (target.kind === 'ambiguous') {
      return { ambiguous: true, ...target, entries: [], total: 0, truncated: false, recognizers };
    }
    if (target.kind === 'none') {
      return { entries: [], total: 0, truncated: false, unavailable: `no class or member matches '${query}'`, recognizers, ambiguous: false };
    }
    const seedIds = target.kind === 'member' ? [target.label.id] : [target.label.id, ...this.source.members(target.label.id).map((member) => member.id)];
    const depth = Math.max(1, Math.min(20, opts.depth ?? 8));
    const limit = Math.max(1, opts.limit ?? 20);
    const parents = new Map<string, string | undefined>();
    const visited = new Set<string>(seedIds);
    for (const id of seedIds) parents.set(id, undefined);
    let frontier = [...seedIds];
    // The framework calls a job's `execute`, so nothing in the code calls the method itself: the
    // upward walk would stop there and answer "the job is the entry". What hands work to the
    // framework is the class being constructed and queued, so the walk continues from the class —
    // through `instantiates`/`calls` edges to whatever enqueues it, and up to a route or a cron.
    if (target.kind === 'member') {
      const owner = this.symbolByQualified(target.label.qualifiedName);
      if (owner && !visited.has(owner.id) && owner.id !== target.label.id) {
        visited.add(owner.id);
        parents.set(owner.id, target.label.id);
        frontier.push(owner.id);
      }
    }
    const roots: Array<{ id: string; entry: PresetEntry; recognizer: string }> = [];
    // The seed itself can be the entry: a controller action or a webhook handler has no caller in the
    // code, it is called by the framework. Walking only upwards would report "no entry found" on it.
    for (const id of seedIds) {
      const entry = this.classifyEntry(id);
      if (entry) roots.push({ id, entry: entry.entry, recognizer: entry.recognizer });
    }
    for (let level = 0; level < depth && frontier.length > 0 && visited.size < 3000; level++) {
      const edges = this.source.incomingEdges(frontier, ['calls', 'instantiates']);
      const overlay = this.rules?.callers(frontier) ?? [];
      const next: string[] = [];
      const consider = (source: string, via: string): void => {
        if (visited.has(source)) return;
        visited.add(source);
        parents.set(source, via);
        const entry = this.classifyEntry(source);
        if (entry) {
          roots.push({ id: source, entry: entry.entry, recognizer: entry.recognizer });
          return;
        }
        next.push(source);
      };
      for (const edge of edges) consider(edge.source, edge.target);
      for (const edge of overlay) consider(edge.source, edge.target);
      frontier = next;
    }
    const entries = roots.slice(0, limit).map((root) => {
      const node = this.nodeLite(root.id)!;
      return {
        kind: root.entry.kind,
        label: root.entry.label,
        confidence: root.entry.confidence,
        recognizer: root.recognizer,
        file: node.filePath,
        line: node.startLine,
        qualifiedName: node.qualifiedName,
        path: this.pathTo(root.id, parents),
      };
    });
    const lastLinks =
      entries.length === 0
        ? seedIds
            .map((id) => this.nodeLite(id))
            .filter((node): node is NodeLite => Boolean(node))
            .map((node) => ({ qualifiedName: node.qualifiedName, file: node.filePath, line: node.startLine }))
        : [];
    return {
      target: target.label,
      entries,
      total: roots.length,
      truncated: roots.length > entries.length,
      ...(entries.length === 0
        ? { unavailable: 'no entry point found: nothing in working code calls this, and no route, console command, cron line, job or script reaches it', lastLinks }
        : {}),
      recognizers,
    };
  }

  private pathTo(id: string, parents: Map<string, string | undefined>): Array<{ qualifiedName: string; file: string; line: number }> {
    const out: Array<{ qualifiedName: string; file: string; line: number }> = [];
    let current: string | undefined = id;
    while (current) {
      const node = this.nodeLite(current);
      if (node) out.push({ qualifiedName: node.qualifiedName, file: node.filePath, line: node.startLine });
      current = parents.get(current);
    }
    return out.reverse();
  }

  private recognizerNames(): string[] {
    const names = ['call-graph', 'route-nodes'];
    if (this.preset) names.push(`preset:${this.preset.name}`);
    names.push('universal:routes', 'universal:bin', 'universal:docker', 'universal:script', 'universal:cron');
    return names;
  }

  /** A full node (with `name`) for the indexed symbol or an overlay node, whichever knows it. */
  private nodeLite(id: string): NodeLite | undefined {
    const symbol = this.symbols.get(id);
    if (symbol) {
      return {
        id: symbol.id,
        kind: symbol.kind,
        name: symbol.name,
        qualifiedName: symbol.qualifiedName,
        filePath: symbol.filePath,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
      };
    }
    const node = this.rules?.node(id);
    if (!node) return undefined;
    return { ...node, name: node.name || (node.qualifiedName.split('::').pop() ?? node.qualifiedName) };
  }

  /** The first recognizer that claims a root: codegraph routes, then the preset, then the universal ones. */
  private classifyEntry(id: string): { entry: PresetEntry; recognizer: string } | undefined {
    const node = this.nodeLite(id);
    if (!node) return undefined;
    const route = this.routeIndex().get(node.id);
    if (route) return { entry: { kind: 'route', label: route, confidence: 'typed' }, recognizer: 'route-nodes' };
    const preset = this.preset?.classify(node, { source: this.source, rules: this.rules, options: this.preset.options });
    if (preset) return { entry: preset, recognizer: `preset:${this.preset!.name}` };
    const universal = this.universalEntry(node);
    return universal ? { entry: universal.entry, recognizer: universal.recognizer } : undefined;
  }

  private routeIndexCache?: Map<string, string>;

  /** Handler id → route label, from codegraph's own route nodes. */
  private routeIndex(): Map<string, string> {
    if (this.routeIndexCache) return this.routeIndexCache;
    const map = new Map<string, string>();
    for (const route of this.source.routeNodes()) for (const handler of route.handlers) if (!map.has(handler)) map.set(handler, route.name);
    this.routeIndexCache = map;
    return map;
  }

  private binFilesCache?: string[];
  private dockerCache?: string[];
  private routeRegistrationsCache?: Map<string, RouteRegistration[]>;

  /** bin scripts, Dockerfile commands, `bin/` paths, `main()`, route registrations in the node's file. */
  private universalEntry(node: NodeLite): { entry: PresetEntry; recognizer: string } | undefined {
    const options = this.preset?.options;
    this.binFilesCache ??= this.rootFile('package.json') ? binTargets(this.rootFile('package.json')!).map((target) => target.replace(/^\.\//, '')) : [];
    if (this.binFilesCache.some((target) => node.filePath === target || node.filePath.endsWith(`/${target}`))) {
      return { entry: { kind: 'bin', label: this.binFilesCache.find((target) => node.filePath.endsWith(target)) ?? node.filePath, confidence: 'name-match' }, recognizer: 'universal:bin' };
    }
    this.dockerCache ??= this.rootFile('Dockerfile') ? dockerCommands(this.rootFile('Dockerfile')!) : [];
    if (this.dockerCache.some((command) => command.includes(node.filePath) || command.includes(shortClassName(node.qualifiedName)))) {
      return { entry: { kind: 'main', label: this.dockerCache.find((command) => command.includes(node.filePath)) ?? 'Dockerfile', confidence: 'name-match' }, recognizer: 'universal:docker' };
    }
    if (/^(bin|scripts|tools)\//.test(node.filePath) || node.filePath === 'src/index.ts' || node.filePath === 'src/main.ts') {
      return { entry: { kind: 'script', label: node.filePath, confidence: 'name-match' }, recognizer: 'universal:script' };
    }
    const lines = new Map<string, string[]>();
    const source = this.source.fileLines(node.filePath, lines);
    if (source) {
      if (node.name === 'main') {
        const mainLine = pythonMain(source);
        if (mainLine || /function\s+main\s*\(/.test(source.join('\n'))) {
          return { entry: { kind: 'main', label: `${node.filePath}:main`, confidence: 'name-match' }, recognizer: 'universal:script' };
        }
      }
      const short = shortClassName(node.qualifiedName);
      const registration = (this.routeRegistrationsIn(node.filePath, source) ?? []).find(
        (route) => route.snippet.includes(short) || route.snippet.includes(node.name),
      );
      if (registration) {
        return { entry: { kind: 'route', label: `${registration.method} ${registration.path}`, confidence: 'name-match' }, recognizer: 'universal:routes' };
      }
    }
    for (const file of options?.cronFiles ?? []) {
      const text = this.rootFile(file);
      if (!text) continue;
      const hits = cronMentions(text, shortClassName(node.qualifiedName));
      if (hits.length) return { entry: { kind: 'cron', label: `${file}:${hits[0]}`, confidence: 'typed' }, recognizer: 'universal:cron' };
    }
    return undefined;
  }

  private routeRegistrationsIn(file: string, lines: string[]): RouteRegistration[] {
    this.routeRegistrationsCache ??= new Map();
    const cached = this.routeRegistrationsCache.get(file);
    if (cached) return cached;
    const found = routeRegistrations(lines);
    this.routeRegistrationsCache.set(file, found);
    return found;
  }

  private rootFiles = new Map<string, string | undefined>();

  private rootFile(relative: string): string | undefined {
    if (!this.rootFiles.has(relative)) {
      const lines = new Map<string, string[]>();
      const source = this.source.fileLines(relative, lines);
      this.rootFiles.set(relative, source ? source.join('\n') : undefined);
    }
    return this.rootFiles.get(relative);
  }

  /** `common\models\Workspace.ownerId` / `Workspace::getOwner` → the class that resolves and the member. */
  private resolveMemberQuery(
    query: string,
    namespace?: string,
  ): { cls: CodeSymbol; member: string } | { ambiguous: DescendantsAmbiguous } | undefined {
    const segments = query.split(/[.\\:]+/).filter(Boolean);
    for (let cut = segments.length - 1; cut >= 1; cut--) {
      const prefix = segments.slice(0, cut).join('\\');
      const resolved = this.resolveClassSeeds(prefix, namespace, true);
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

  private normalizedNames?: Map<string, CodeSymbol>;

  /**
   * A class by its name with either separator: codegraph writes `namespace::Class`, PHPStan and the
   * language server write `namespace\\Class`, and the same class must resolve from both.
   */
  private symbolByNormalized(name: string): CodeSymbol | undefined {
    if (!this.normalizedNames || this.normalizedNames.size === 0) {
      const map = new Map<string, CodeSymbol>();
      for (const symbol of this.symbols.values()) {
        if (!SEED_CLASS_KINDS.has(symbol.kind)) continue;
        const key = symbol.qualifiedName.replace(/::/g, '\\').toLowerCase();
        if (!map.has(key)) map.set(key, symbol);
      }
      this.normalizedNames = map;
    }
    return this.normalizedNames.get(name.replace(/^\\+/, '').replace(/::/g, '\\').toLowerCase());
  }

  private byQualified?: Map<string, CodeSymbol>;
  private byQualifiedFor = -1;

  /** An indexed symbol by its qualified name (the `symbols` map is keyed by node id). */
  private symbolByQualified(qualifiedName: string): CodeSymbol | undefined {
    // Keyed on the symbol count, not on the map size: two symbols can share a qualified name, and then
    // the map is always smaller than the source and was rebuilt on every lookup.
    if (!this.byQualified || this.byQualifiedFor !== this.symbols.size) {
      this.byQualified = new Map([...this.symbols.values()].map((symbol) => [symbol.qualifiedName, symbol]));
      this.byQualifiedFor = this.symbols.size;
    }
    return this.byQualified.get(qualifiedName);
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
  private readonly relationNamesCache = new Map<string, Set<string>>();
  private methodRangesCache?: Map<string, Array<{ id: string; name: string; qualifiedName: string; start: number; end: number }>>;
  private readonly entryLabels = new Map<string, string>();

  /**
   * Names of the properties and relations that are declared to return this class. A chain that passes
   * through one of them reaches the class even when no receiver type could be inferred
   * (`$credential->workspace->owner`), which is what `via-relation` reports.
   */
  private relationNamesTo(cls: CodeSymbol): Set<string> {
    const cached = this.relationNamesCache.get(cls.id);
    if (cached) return cached;
    const names = new Set<string>();
    const short = shortClassName(cls.qualifiedName);
    const annotated = new RegExp(`@property(?:-read|-write)?\\s+\\\\?${short}\\s+\\$(\\w+)`, 'g');
    const getter = new RegExp(`function\\s+get(\\w+)\\s*\\([^)]*\\)\\s*:\\s*\\??\\\\?${short}\\b`, 'g');
    const lines = new Map<string, string[]>();
    for (const carrierId of this.source.carriersOf(cls.id).slice(0, MEMBERS_CARRIERS)) {
      const node = this.nodeLite(carrierId);
      if (!node) continue;
      const source = this.source.fileLines(node.filePath, lines);
      if (!source) continue;
      for (const line of source) {
        for (const match of line.matchAll(annotated)) names.add(match[1]!.toLowerCase());
        for (const match of line.matchAll(getter)) names.add(match[1]!.toLowerCase());
      }
    }
    this.relationNamesCache.set(cls.id, names);
    return names;
  }

  /** Enclosing method of a line, and its qualified name — the key for one line per method. */
  private methodOf(file: string, line: number): { method?: string; methodId?: string } {
    if (!this.methodRangesCache) {
      const byFile = new Map<string, Array<{ id: string; name: string; qualifiedName: string; start: number; end: number }>>();
      for (const symbol of this.symbols.values()) {
        if (symbol.kind !== 'method' && symbol.kind !== 'function') continue;
        const list = byFile.get(symbol.filePath) ?? [];
        list.push({ id: symbol.id, name: symbol.name, qualifiedName: symbol.qualifiedName, start: symbol.startLine, end: symbol.endLine });
        byFile.set(symbol.filePath, list);
      }
      for (const list of byFile.values()) list.sort((a, b) => a.start - b.start);
      this.methodRangesCache = byFile;
    }
    const ranges = this.methodRangesCache.get(file);
    if (!ranges) return {};
    let best: { name: string; qualifiedName: string; start: number } | undefined;
    for (const range of ranges) {
      if (range.start <= line && line <= range.end && (!best || range.start >= best.start)) best = range;
    }
    if (!best) return {};
    const parts = best.qualifiedName.split('::');
    const owner = parts.length >= 3 ? parts[parts.length - 2] : undefined;
    return { method: owner ? `${owner}::${best.name}` : best.name, methodId: best.qualifiedName };
  }

  /**
   * The preset's answer for one node, without the graph walk its job branch would need: a method named
   * `execute` belongs to a class named `…Job`, and that name is in the qualified name already.
   */
  private entryByDeclaration(node: NodeLite): PresetEntry | undefined {
    const preset = this.preset;
    if (!preset) return undefined;
    if (node.kind === 'method' && node.name === preset.options.jobMethod) {
      const parts = node.qualifiedName.split('::');
      const owner = parts[parts.length - 2];
      if (owner && preset.options.jobBaseClasses.some((base) => owner.endsWith(base))) return { kind: 'job', label: owner, confidence: 'typed' };
    }
    return preset.classify(node, { source: this.source, rules: this.rules, options: preset.options });
  }

  /**
   * How the code is entered, when the index can tell without walking calls: a controller action, a
   * console action, a job, a webhook handler. The universal roots (bin, Dockerfile, main) are left out
   * on purpose — they cost a file read per node, and a sample line does not earn it.
   */
  entryLabel(qualifiedName: string): string | undefined {
    const cached = this.entryLabels.get(qualifiedName);
    if (cached !== undefined) return cached || undefined;
    const symbol = this.symbolByQualified(qualifiedName);
    const node = symbol ? this.nodeLite(symbol.id) : undefined;
    const route = node ? this.routeIndex().get(node.id) : undefined;
    const preset = node && this.preset ? this.entryByDeclaration(node) : undefined;
    const label = route ? `route: ${route}` : preset ? `${preset.kind}: ${preset.label}` : '';
    this.entryLabels.set(qualifiedName, label);
    return label || undefined;
  }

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
    exactOnly = false,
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
      const rawWant = nameSegments(raw);
      const want = rawWant.map((part) => part.toLowerCase());
      if (want.length === 0) continue;
      const suffix = want.join('.');
      const matches = pool.filter((symbol) => (segmentsById.get(symbol.id) ?? []).join('.') === suffix);
      // A `Class.member` prefix must name the class, and the last segment carries the class name:
      // matching it case-insensitively turns the namespace `…\workspace` into the class `Workspace`.
      // `Class.member` is written either fully qualified or as a bare short name. A short name means
      // "a class called exactly this"; a qualified prefix means "exactly this qualified name".
      const exact = exactOnly
        ? want.length === 1
          ? pool.filter((symbol) => (nameSegments(symbol.qualifiedName).pop() ?? '') === rawWant[0])
          : matches.filter((symbol) => (nameSegments(symbol.qualifiedName).pop() ?? '') === rawWant[rawWant.length - 1])
        : matches;
      // A suffix match is a convenience for a short or partial name. For a `Class.member` prefix it is
      // wrong: `common\models\workspace` is a namespace, and its last segment must not be read as the
      // class `Workspace` (case aside), which is exactly how the behaviour class lost its owner.
      const matched = exact.length > 0 || exactOnly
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
    // A seed of "who uses" is a class: a member hit is asked about as its owner, and a free constant
    // or a property is not a seed at all. Asking for more hits than seeds and collapsing them keeps
    // the list at `seeds` classes even though the search pool now carries constants and fields —
    // measured on "вебхуки", where `Api::Client::MODE_OAUTH` occupied a seed slot and produced nothing.
    // The pool is `seeds` wide, exactly as before the symbol kinds were widened: the fusion
    // normalises scores over the pool, so a wider request would change every seed's relevance weight
    // and the ranking with it — a silent change of the formula under the guise of a seed fix.
    const core = await this.searchWithMode(query, seeds, 'off', SEED_SEARCH_KINDS);
    const classes = new Map<string, string>();
    for (const [id, s] of this.symbols) if (s.kind !== 'method' && s.kind !== 'function') classes.set(`${s.filePath}\0${s.qualifiedName}`, id);
    const explicit = this.namedSeeds(query);
    const coreIds = new Set<string>();
    const relevance = new Map<string, number>();
    for (const hit of core) {
      // A class matched by the query is the seed; a member hit (a constant or a field named verbatim)
      // is asked about as its owner — the member itself has no "who uses" of its own beyond that.
      const owner = SEED_CLASS_KINDS.has(hit.kind) ? hit.id : this.ownerOf(hit.id, classes);
      if (!owner) continue;
      if (coreIds.has(owner)) continue;
      coreIds.add(owner);
      relevance.set(owner, Math.max(relevance.get(owner) ?? 0, hit.score));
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
    /**
     * One (owner, seed) link with its count per SOURCE, not one number: a use codegraph resolved and
     * a use the LSP confirmed are the same use, and counting both would double it. The link is worth
     * the largest typed count (`graph`, `lsp`) plus the name-only overlay times its weight.
     */
    // On-the-fly: the seeds nobody has asked about yet are asked now, inside the query's budget. The
    // answers land in the store, so the same question next time is a pure read and the index grows
    // from use; the background pass fills the rest.
    const live = await this.lsp?.ensure([...coreIds]);
    const lspRarity = this.lsp?.rarityReady() ?? false;
    const weightOnly = nameOnlyWeight();
    const tally = new Map<string, { refs: Map<string, number>; via: Map<string, number>; sources: Set<string>; fanOut: number; counts?: Map<string, LinkCounts> }>();
    const users = new Map<string, Set<string>>();
    const use = (owner: string, seed: string, source: keyof LinkCounts): void => {
      const seen = users.get(seed) ?? new Set<string>();
      // Rarity needs the union, and a partial union is not one: below `rarityMinCoverage` the owners
      // the LSP found are a biased sample, so they add places without re-weighting every seed.
      // A resolver run over part of the project is a biased sample, and a docblock is a guess: neither
      // may re-weight every seed. They add places; the weight comes from the graph's own owners.
      const partial = source === 'phpdoc' || (source === 'native' && !this.typedCountsForRarity);
      if (!partial && (source !== 'lsp' || lspRarity)) {
        seen.add(owner);
        users.set(seed, seen);
      }
      if (!this.symbolInfo(owner)) return;
      let entry = tally.get(owner);
      if (!entry) {
        entry = { refs: new Map<string, number>(), via: new Map<string, number>(), sources: new Set<string>(), fanOut: 0 };
        tally.set(owner, entry);
      }
      entry.via.set(seed, (entry.via.get(seed) ?? 0) + 1);
      if (!entry.sources.has(source)) entry.sources.add(source);
      // One use seen by codegraph and by the LSP is one use; a name-only overlay is a fraction of one.
      const counts = (entry.counts ??= new Map<string, LinkCounts>());
      const current = counts.get(seed) ?? emptyCounts();
      current[source] += 1;
      counts.set(seed, current);
      entry.refs.set(seed, linkValue(current, weightOnly));
    };
    const callSeeds = this.rules ? this.rules.aliasGroups([[...coreIds]])[0] : [...coreIds];
    for (const edge of this.source.callers(callSeeds)) {
      if (coreIds.has(edge.owner)) continue;
      use(edge.owner, seedOf(edge.seed) ?? edge.seed, 'graph');
    }
    // LSP edges: the server resolves types codegraph cannot (`$access->workspace->ownerId`, a call
    // through an interface), so its links are typed by construction.
    // Typed resolver edges: a native signature or an inference from code is worth a resolved type;
    // a docblock-only type is worth less (it may lie), and a docblock the analyser itself flagged is
    // worth no more than a name match.
    const typedEdges = this.typed?.store.edgesFor([...coreIds]) ?? [];
    for (const edge of typedEdges) {
      if (coreIds.has(edge.owner)) continue;
      use(edge.owner, edge.seed, edge.source === 'native' || edge.source === 'inferred' ? 'native' : 'phpdoc');
    }
    const lspEdges = this.lsp?.edges([...coreIds]) ?? [];
    for (const edge of lspEdges) {
      if (coreIds.has(edge.owner)) continue;
      const seed = seedOf(edge.seed) ?? this.ownerOf(edge.seed, classes) ?? edge.seed;
      // One use, not one per site: a language server lists every mention (a type hint, a signature, a
      // `new`), and counting them would let a file that names a class five times outrank a file that
      // calls it. What the LSP adds is an OWNER that codegraph missed, and the type that makes the link
      // typed — multiplicity is codegraph's own count.
      use(edge.owner, seedOf(seed) ?? seed, 'lsp');
    }
    // Overlay edges: a binding, a behaviour or a class-name reference is a use too, and on a Yii app
    // it is the only one codegraph has. Their owners' fan-out is not in codegraph's answer, so ask.
    if (this.rules) {
      for (const edge of this.rules.callers([...coreIds])) {
        const owner = this.rules.ownerOf(edge.source) ?? edge.source;
        if (coreIds.has(owner)) continue;
        use(owner, seedOf(edge.target) ?? edge.target, 'rules');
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
        let links = 0;
        for (const refs of t.refs.values()) links += refs;
        let value = links;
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
            links: Math.round(links * 100) / 100,
            score: value / Math.log2(2 + t.fanOut / 50),
            via: [...t.via.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([seed]) => this.symbolInfo(seed)?.qualifiedName ?? seed),
            ...(t.counts ? { sources: [...new Set([...t.counts.values()].flatMap((counts) => sourcesOf(counts)))] } : {}),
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
    return {
      seeds: seedHits,
      callers,
      total: ranked.length,
      ...(hubs.length ? { hubs } : {}),
      ...(live && live.asked > 0 ? { live } : {}),
    };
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
  /**
   * The class a seed belongs to: a method, a function, but also a constant or a field — the index
   * carries those kinds (a constant is something an agent looks up by name), and a constant left as
   * its own seed takes one of the twenty seed slots while contributing no calls at all. Measured on
   * "авторизация через oauth": `Api::Client::MODE_OAUTH` as a seed halved the answer (62 → 31 callers).
   */
  private ownerOf(id: string, classes: Map<string, string>): string | undefined {
    const s = this.symbols.get(id);
    if (!s || !MEMBER_KINDS.has(s.kind)) return undefined;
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
