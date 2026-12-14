/**
 * What each code tool *does*, separate from how MCP exposes it.
 *
 * The tools are split by the question (a model picks a tool by its name, and in the 2026-12-12
 * measurement agents never reached an enum parameter deep enough to choose a mode). The core below is
 * one implementation: `code_usages` and `code_usages` through `search_code` share every code path, and
 * a tool registration only decides which arguments exist and which sentence describes them.
 */
import type { BodyBlock, BodyMode } from './code-bodies.js';
import type { CallersResult, CodeIndex, DescendantHit, MembersResult } from './code-index.js';
import { buildImpactGroup, buildImpactMap } from './code-map.js';

export interface SearchParams {
  /** One question, or the aspects of it: a batch is fused into one ranked answer (`searchMany`). */
  query: string | string[];
  limit?: number;
  includeBody?: BodyMode;
  bodyChars?: number;
  maxBodyChars?: number;
  usage?: boolean;
  namespace?: string;
}


/** Methods whose source a map answer carries: the strongest places first, one body per method. */
const BODY_METHODS_MAX = 5;

/**
 * Bodies for the map's method rows. A row carries `methodId` (a qualified name), so the source is
 * the method, not the file: a 2000-line helper answers with the 30-line method that reads the field.
 * Strongest places (typed before via-relation before name-only) are shown first, and the answer-wide
 * budget is honoured across them so five long methods cannot flood the map.
 */
function methodBodies(
  index: CodeIndex,
  members: MembersResult,
  mode: BodyMode,
  itemChars?: number,
  totalChars?: number,
): Array<{ label: string; file: string } & BodyBlock> {
  if (mode === 'none') return [];
  const seen = new Set<string>();
  const picked: Array<{ id: string; label: string; file: string; strength: number }> = [];
  for (const file of members.prod.files ?? []) {
    for (const hit of file.hits) {
      const id = hit.methodId;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      picked.push({
        id,
        label: hit.method ?? id,
        file: hit.file,
        strength: hit.confidence === 'typed' ? 0 : hit.confidence === 'via-relation' ? 1 : 2,
      });
    }
  }
  picked.sort((a, b) => a.strength - b.strength);
  const out: Array<{ label: string; file: string } & BodyBlock> = [];
  let remaining = totalChars ?? 8_000;
  for (const place of picked.slice(0, BODY_METHODS_MAX)) {
    const block = index.bodyOf(place.id, mode, itemChars, Math.min(remaining, itemChars ?? 800));
    if (!block?.text) continue;
    remaining -= block.text.length;
    out.push({ label: place.label, file: place.file, ...block });
    if (remaining < 300) break;
  }
  return out;
}

export interface UsagesParams {
  query: string;
  limit?: number;
  namespace?: string;
  /** Read the source of the methods the map points at — the files the caller would otherwise open. */
  includeBody?: BodyMode;
  bodyChars?: number;
  maxBodyChars?: number;
  /** `false` drops the tests block (and marks the tests it would have shown). */
  tests?: boolean;
  depth?: number;
  seeds?: number;
  /** `map` is the compact impact map; `full` is every file:line row. Default: `full`. */
  view?: 'map' | 'full';
  /** Details of one group of the map: `write` or `write@api/modules/credentials`. */
  group?: string;
  offset?: number;
}

export interface HierarchyParams {
  query: string;
  depth?: number;
  limit?: number;
  namespace?: string;
  includeBody?: BodyMode;
  bodyChars?: number;
  maxBodyChars?: number;
}

/**
 * A plain search: hits, their source when asked, and whether working code reaches them.
 *
 * A hit nothing in working code reaches is a candidate for dead code — and it used to rank above the
 * places that are actually called, because relevance and liveness are different questions. When the
 * usage signal is on, the answer reads a pool twice the requested size, then keeps the called places
 * first and the unreached ones after them. Nothing is dropped: a dead template still answers "where
 * is this written", it just stops pushing a live place off the page.
 */
export function demoteUnreached<T extends { usage?: object }>(hits: T[]): T[] {
  const dead = (hit: T): boolean => (hit.usage as { noProdUsage?: boolean } | undefined)?.noProdUsage === true;
  return [...hits.filter((hit) => !dead(hit)), ...hits.filter(dead)];
}

export async function runSearch(index: CodeIndex, params: SearchParams) {
  const limit = params.limit ?? 20;
  const wantUsage = params.usage ?? true;
  const pool = wantUsage ? Math.min(limit * 2, 100) : limit;
  const queries = Array.isArray(params.query) ? params.query : [params.query];
  const hits = await index.searchMany(queries, pool);
  index.attachBodies(hits, params.includeBody ?? 'none', params.bodyChars, params.maxBodyChars);
  if (wantUsage) index.attachUsage(hits);
  const ordered = wantUsage ? demoteUnreached(hits) : hits;
  return { hits: ordered.slice(0, limit), bodyMode: params.includeBody ?? 'none', ...(ordered.length > limit ? { ranked: ordered.length } : {}) };
}

/**
 * "What breaks if I change X / who uses X": one target, one list. A member target (`Workspace.ownerId`,
 * `Workspace::getOwner`) answers with every place that touches it; a class target answers with who
 * calls into it. The mode is in the answer, so the caller never guesses.
 */
export async function runUsages(index: CodeIndex, params: UsagesParams) {
  const target = await index.resolveTarget(params.query, params.namespace);
  if (target.kind === 'ambiguous') return { mode: 'ambiguous' as const, ...target };
  if (target.kind === 'none') {
    // Not a class or a member, so it is a topic: "who uses payments" is the same question asked the
    // other way round, and it is answered by the seed-relevance ranking, not refused.
    const callers = await index.callers(params.query, params.limit ?? 20, params.seeds ?? 20);
    if (callers.callers.length > 0) return { mode: 'callers' as const, topic: true, ...callers };
    return {
      mode: 'none' as const,
      query: params.query,
      unavailable: `no class in the index matches '${params.query}' — write it as Class, Class.member or a fully qualified name`,
    };
  }
  if (target.kind === 'member') {
    // A map or a group counts every place, so the row limit of the detailed answer does not apply:
    // the whole point of the compact view is that the counts are real and the cut is reported.
    const limit = params.limit ?? (params.view === 'map' || params.group ? 500 : 100);
    const members = await index.members(params.query, { limit, namespace: params.namespace });
    if ('ambiguous' in members) return { mode: 'ambiguous' as const, ...members };
    const entryOf = (methodId: string): string | undefined => index.entryLabel(methodId);
    if (params.group) {
      return {
        mode: 'members' as const,
        target: target.label,
        member: members.member,
        group: buildImpactGroup(members, params.group, { offset: params.offset, limit: params.limit, entryOf }),
        truncated: members.truncated,
        scanned: members.scanned,
      };
    }
    const bodies = methodBodies(index, members, params.includeBody ?? 'none', params.bodyChars, params.maxBodyChars);
    if (params.view === 'map') {
      const map = buildImpactMap(members, { entryOf, hooks: index.lifecycleHooks(target.label.qualifiedName) });
      return {
        mode: 'members' as const,
        target: target.label,
        member: members.member,
        aliases: members.aliases,
        ...map,
        ...(bodies.length ? { bodies } : {}),
        ...(params.tests === false ? { tests: { total: members.tests.total, zones: [] } } : {}),
        testsIncluded: params.tests !== false,
      };
    }
    const answer: MembersResult & { testsIncluded: boolean; bodies?: typeof bodies } = {
      ...members,
      testsIncluded: params.tests !== false,
      ...(bodies.length ? { bodies } : {}),
      ...(params.tests === false ? { tests: { files: [], total: members.tests.total } } : {}),
    };
    return { mode: 'members' as const, target: target.label, ...answer };
  }
  const callers: CallersResult = await index.callers(params.query, params.limit ?? 20, params.seeds ?? 20);
  return { mode: 'callers' as const, target: target.label, ...callers };
}

/** "Who implements / extends / attaches X": the inheritance closure plus framework attachments. */
export async function runHierarchy(index: CodeIndex, params: HierarchyParams) {
  const answer = await index.descendants(params.query, {
    depth: params.depth ?? 10,
    namespace: params.namespace,
    limit: params.limit ?? 50,
    includeBody: params.includeBody ?? 'none',
    itemChars: params.bodyChars,
    totalChars: params.maxBodyChars,
  });
  if ('ambiguous' in answer) return answer;
  const related = await index.hierarchyExtras(params.query, params.namespace);
  return { ...answer, ...related };
}

/** The shape of one descendant row as the answer carries it (re-exported for the tool tests). */
export type { DescendantHit };
