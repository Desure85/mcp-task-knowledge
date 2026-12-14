/**
 * The compact answer of `code_usages` for a member: the impact map an agent reads instead of 100 KB of
 * file:line rows.
 *
 * The map is grouped by what a place does with the member (`write`, `condition`, `db-query`,
 * `relation`, `argument`, `read`) and, inside a role, by directory. Every zone states how many places
 * it holds and how many of them are proven, so no place disappears without a count; the examples are
 * one line per method (enclosing `Class::method` plus its lines) and the budget shrinks them, never the
 * zones or the roles.
 */
import type { MemberHit, UsageRole } from './code-members.js';
import type { LifecycleHooks, MembersResult } from './code-index.js';

export const IMPACT_ROLES: UsageRole[] = ['write', 'condition', 'db-query', 'relation', 'argument', 'read'];

const ROLE_TITLES: Record<UsageRole, string> = {
  write: 'запись/присваивание',
  condition: 'условие/сравнение/права',
  'db-query': 'запрос к БД',
  relation: 'переход по связи',
  argument: 'передача в вызов',
  read: 'чтение прочее',
};

export interface ImpactZone {
  zone: string;
  places: number;
  /** Places whose receiver is resolved (`typed`). */
  typed: number;
  /** Places that reach the class through a declared relation (`via-relation`) — neither proven nor a guess. */
  via: number;
  /** One line per method: `Class::method — path/in/zone:12,17 (typed)`. */
  samples?: string[];
}

export interface ImpactGroup {
  id: UsageRole;
  title: string;
  places: number;
  methods: number;
  typed: number;
  via: number;
  zones: ImpactZone[];
  /** Zones where only the name matched: counted, one `group:"role@zone"` away. */
  nameOnlyZones?: { zones: number; places: number };
  omittedZones?: { zones: number; places: number };
}

export interface ImpactMap {
  contract: string;
  groups: ImpactGroup[];
  other: { total: number; note: string; zones: Array<{ zone: string; places: number }> };
  tests: { total: number; zones: Array<{ zone: string; places: number }> };
  outOfScope: string[];
  truncated: boolean;
  scanned: { files: number; capped: boolean };
}

export interface ImpactMapOptions {
  /** Characters the map may spend; the tool wrapper stays inside 15 KB. */
  budget?: number;
  /** Entry point of a method, when the index can tell: `route: POST /api/x`. */
  entryOf?: (methodId: string) => string | undefined;
  /** Wiring the project's preset attaches to the class from outside — named, never guessed. */
  hooks?: LifecycleHooks;
}

const DEFAULT_BUDGET = 15200;

/** First directories of a file: `api/modules/credentials/controllers/X.php` → `api/modules/credentials`. */
export function zoneOf(file: string): string {
  const parts = file.split('/');
  return parts.slice(0, Math.max(0, parts.length - 1)).slice(0, 3).join('/') || '.';
}

interface MethodPlace {
  key: string;
  label: string;
  file: string;
  lines: number[];
  confidences: Record<string, number>;
  argument?: string;
  methodId?: string;
  /** 0 = typed, 1 = via-relation, 2 = name-only; the sort key that keeps strong places on top. */
  strength: number;
}

interface ZonePlan {
  zone: string;
  places: number;
  typed: number;
  via: number;
  methods: number;
  /** Resolved example first, then a relation-reached one: the two kinds an agent acts on differently. */
  picks: MethodPlace[];
}

interface RolePlan {
  id: UsageRole;
  title: string;
  places: number;
  methods: number;
  typed: number;
  via: number;
  proven: ZonePlan[];
  nameOnlyZones?: { zones: number; places: number };
}

function methodPlaces(hits: MemberHit[]): MethodPlace[] {
  const byKey = new Map<string, MethodPlace>();
  for (const hit of hits) {
    const key = hit.methodId ?? `${hit.file}:${hit.line}`;
    const place = byKey.get(key) ?? {
      key,
      label: hit.method ?? hit.file,
      file: hit.file,
      lines: [],
      confidences: {},
      argument: hit.argument,
      methodId: hit.methodId,
      strength: 2,
    };
    if (!place.lines.includes(hit.line)) place.lines.push(hit.line);
    const confidence = hit.confidence ?? 'name-only';
    place.confidences[confidence] = (place.confidences[confidence] ?? 0) + 1;
    place.strength = Math.min(place.strength, confidence === 'typed' ? 0 : confidence === 'via-relation' ? 1 : 2);
    byKey.set(key, place);
  }
  return [...byKey.values()].map((place) => ({ ...place, lines: place.lines.sort((a, b) => a - b) }));
}

function confidenceText(counts: Record<string, number>): string {
  const names = ['typed', 'via-relation', 'name-only'].filter((name) => counts[name]);
  return names.map((name) => (Object.keys(counts).length === 1 ? name : `${name} ${counts[name]}`)).join(', ');
}

function sampleLine(place: MethodPlace, zone: string, entryOf?: (methodId: string) => string | undefined): string {
  // The zone already names the directories, so the sample keeps only the path inside it: one line per
  // method costs a line and not a paragraph.
  const inside = place.file.startsWith(`${zone}/`) ? place.file.slice(zone.length + 1) : place.file;
  const entry = place.methodId ? entryOf?.(place.methodId) : undefined;
  const via = place.argument ? ` → ${place.argument}()` : '';
  return `${place.label}${via} — ${inside}:${place.lines.join(',')} (${confidenceText(place.confidences)})${entry ? ` [entry: ${entry}]` : ''}`;
}

/** Roles → zones → methods, computed once: the budget loop below only re-renders this plan. */
function planGroups(prod: MembersResult['prod']): RolePlan[] {
  const byRole = new Map<UsageRole, Map<string, MemberHit[]>>();
  for (const group of prod.files) {
    for (const hit of group.hits) {
      const role = (hit.role ?? 'read') as UsageRole;
      const zones = byRole.get(role) ?? new Map<string, MemberHit[]>();
      const zone = zoneOf(hit.file);
      zones.set(zone, [...(zones.get(zone) ?? []), hit]);
      byRole.set(role, zones);
    }
  }
  const plans: RolePlan[] = [];
  for (const role of IMPACT_ROLES) {
    const zones = byRole.get(role);
    if (!zones) continue;
    const proven: ZonePlan[] = [];
    const byName: ZonePlan[] = [];
    const methods = new Set<string>();
    let places = 0;
    let typed = 0;
    let via = 0;
    for (const [zone, hits] of zones) {
      const places_ = methodPlaces(hits).sort(
        (a, b) => a.strength - b.strength || b.lines.length - a.lines.length || a.file.localeCompare(b.file),
      );
      for (const place of places_) methods.add(place.key);
      const typedHere = hits.filter((hit) => hit.confidence === 'typed').length;
      const viaHere = hits.filter((hit) => hit.confidence === 'via-relation').length;
      places += hits.length;
      typed += typedHere;
      via += viaHere;
      const resolved = places_.find((place) => (place.confidences.typed ?? 0) > 0);
      const related = places_.find((place) => (place.confidences['via-relation'] ?? 0) > 0);
      const picks = [resolved, related !== resolved ? related : undefined].filter((place): place is MethodPlace => Boolean(place));
      const plan: ZonePlan = { zone, places: hits.length, typed: typedHere, via: viaHere, methods: places_.length, picks: picks.length ? picks : places_.slice(0, 1) };
      (typedHere + viaHere > 0 ? proven : byName).push(plan);
    }
    // A zone where the receiver is resolved or reached through a relation outranks a bigger zone of
    // name-only hits: the first is a place the change certainly reaches, the second may be another class.
    proven.sort((a, b) => b.via + b.typed - (a.via + a.typed) || b.places - a.places || a.zone.localeCompare(b.zone));
    plans.push({
      id: role,
      title: ROLE_TITLES[role],
      places,
      methods: methods.size,
      typed,
      via,
      proven,
      ...(byName.length
        ? { nameOnlyZones: { zones: byName.length, places: byName.reduce((sum, zone) => sum + zone.places, 0) } }
        : {}),
    });
  }
  return plans;
}

function renderGroups(
  plans: RolePlan[],
  sampled: Map<string, number>,
  zoneDepth: number,
  entryOf?: (methodId: string) => string | undefined,
): ImpactGroup[] {
  return plans.map((plan) => {
    const kept = plan.proven.slice(0, Math.max(1, zoneDepth));
    const dropped = plan.proven.slice(Math.max(1, zoneDepth));
    return {
      id: plan.id,
      title: plan.title,
      places: plan.places,
      methods: plan.methods,
      typed: plan.typed,
      via: plan.via,
      zones: kept.map((zone) => {
        const wanted = sampled.get(`${plan.id}@${zone.zone}`) ?? 0;
        return {
          zone: zone.zone,
          places: zone.places,
          typed: zone.typed,
          via: zone.via,
          ...(wanted > 0 ? { samples: zone.picks.slice(0, wanted).map((place) => sampleLine(place, zone.zone, entryOf)) } : {}),
        } satisfies ImpactZone;
      }),
      ...(plan.nameOnlyZones ? { nameOnlyZones: plan.nameOnlyZones } : {}),
      ...(dropped.length
        ? { omittedZones: { zones: dropped.length, places: dropped.reduce((sum, zone) => sum + zone.places, 0) } }
        : {}),
    };
  });
}

function zoneCounts(hits: Array<{ file: string; places: number }>): Array<{ zone: string; places: number }> {
  const byZone = new Map<string, number>();
  for (const hit of hits) byZone.set(zoneOf(hit.file), (byZone.get(zoneOf(hit.file)) ?? 0) + hit.places);
  return [...byZone.entries()].sort((a, b) => b[1] - a[1]).map(([zone, places]) => ({ zone, places }));
}

function contract(total: number, groups: number, tests: number): string {
  return (
    `Полная карта: ${groups} групп, ${total} мест${tests ? ` (+${tests} в тестах)` : ''}. ` +
    'Каждая группа — место, которое затронет изменение. Отметь в ответе каждую группу: учтено / не касается. ' +
    `Детали группы — group:"<id>" или group:"<id>@<zone>"; полный список — view:"full"; другая сущность — в other.`
  );
}

/**
 * Group the member hits into the map. Counts come first — a role or a zone that disappears is a place
 * the reader never learns about — and the examples are added afterwards, one per zone, skipping the
 * ones that do not fit: those stay one `group:"role@zone"` away.
 */
/**
 * The wiring a map cannot show, in the words of the project's own framework — or in none.
 *
 * A framework may run code on a class's lifecycle without the class naming it: an attached
 * behaviour, a listener, a subscriber. When its preset knows that wiring, the map names it; when it
 * does not, the line stays honest and generic instead of guessing one framework's vocabulary.
 */
export function describeHooks(hooks?: LifecycleHooks): string {
  const attached = hooks?.attached ?? [];
  if (attached.length) {
    const listed = attached.slice(0, 3).map((one) => {
      const handlers = one.handlers.slice(0, 3).join(', ');
      const more = one.handlers.length > 3 ? ` +${one.handlers.length - 3}` : '';
      return `${one.name} (${one.site})${handlers ? ` → ${handlers}${more}` : ''}`;
    });
    const rest = attached.length > 3 ? ` и ещё ${attached.length - 3}` : '';
    const hint = hooks?.hint ? ` ${hooks.hint.charAt(0).toUpperCase()}${hooks.hint.slice(1)}.` : '';
    return `Хуки жизненного цикла, привязанные к классу извне: ${listed.join('; ')}${rest}.${hint}`.replace('..', '.');
  }
  if (hooks?.preset) {
    return `Хуки жизненного цикла: пресет ${hooks.preset} не видит обработчиков, привязанных к классу извне${hooks.hint ? ` — ${hooks.hint}` : ''}.`;
  }
  return 'Хуки жизненного цикла не учтены картой: код, который фреймворк запускает на события класса, но который класс не упоминает — ищите регистрацию обработчиков рядом с классом.';
}

export function buildImpactMap(answer: MembersResult, options: ImpactMapOptions = {}): ImpactMap {
  const budget = options.budget ?? DEFAULT_BUDGET;
  const tests = answer.tests.total;
  const other = answer.other?.total ?? 0;
  const otherZones = zoneCounts((answer.other?.files ?? []).map((file) => ({ file: file.file, places: file.places })));
  const testZones = zoneCounts((answer.tests.files ?? []).map((file) => ({ file: file.file, places: file.hits.length })));
  const outOfScope = [
    describeHooks(options.hooks),
    'Кеш-ключи и имена, собранные из имени поля в рантайме: ищите имя поля в конкатенациях строк.',
    'Сырой SQL со столбцом в тексте запроса: ищите имя поля в *.sql и в вызовах query().',
  ];
  const plans = planGroups(answer.prod);
  const assemble = (sampled: Map<string, number>, zoneDepth: number): ImpactMap => {
    const groups = renderGroups(plans, sampled, zoneDepth, options.entryOf);
    return {
      contract: contract(answer.prod.total, groups.length, tests),
      groups,
      other: {
        total: other,
        note: 'вероятно другая сущность: ключ массива, метка case, строковый литерал — не обращение к свойству целевого класса',
        zones: otherZones.slice(0, 4),
      },
      tests: { total: tests, zones: testZones.slice(0, 3) },
      outOfScope,
      truncated: answer.truncated,
      scanned: answer.scanned,
    };
  };
  const fits = (map: ImpactMap): boolean => JSON.stringify(map).length <= budget;

  let zoneDepth = 40;
  let map = assemble(new Map(), zoneDepth);
  while (!fits(map) && zoneDepth > 1) {
    zoneDepth = zoneDepth > 10 ? 10 : zoneDepth > 4 ? 4 : 1;
    map = assemble(new Map(), zoneDepth);
  }
  // Order of the examples: a zone where the relation-reached kind is rare is exactly where one example
  // of it would be hidden behind the resolved ones, so the second example goes there first.
  const queue = plans
    .flatMap((plan) =>
      plan.proven.map((zone) => ({
        key: `${plan.id}@${zone.zone}`,
        mixed: zone.via > 0 && zone.typed > 0 ? 1 : 0,
        weight: zone.via * 1000 + zone.typed,
      })),
    )
    .sort((a, b) => b.mixed - a.mixed || (a.mixed && b.mixed ? a.weight - b.weight : b.weight - a.weight));
  const sampled = new Map<string, number>();
  for (const round of [1, 2]) {
    for (const item of queue) {
      if ((sampled.get(item.key) ?? 0) >= round) continue;
      const trial = new Map([...sampled, [item.key, round]]);
      const candidate = assemble(trial, zoneDepth);
      if (!fits(candidate)) continue;
      sampled.set(item.key, round);
      map = candidate;
    }
  }
  return map;
}

export interface ImpactGroupDetail {
  id: string;
  title?: string;
  places: number;
  methods: number;
  /** One line per method, the full list of the group or of one zone of it, paged by `offset`. */
  lines: string[];
  offset: number;
  limit: number;
  truncated: boolean;
}

/** Details of one group (`group:"write"` or `group:"write@api/modules/credentials"`). */
export function buildImpactGroup(
  answer: MembersResult,
  group: string,
  options: { offset?: number; limit?: number; entryOf?: (methodId: string) => string | undefined } = {},
): ImpactGroupDetail {
  const [role, zone] = group.split('@');
  const wanted = (role ?? '').trim() as UsageRole;
  const hits: MemberHit[] = [];
  for (const file of answer.prod.files) {
    for (const hit of file.hits) {
      if ((hit.role ?? 'read') !== wanted) continue;
      if (zone && zoneOf(hit.file) !== zone.trim()) continue;
      hits.push(hit);
    }
  }
  const methods = methodPlaces(hits).sort((a, b) => b.lines.length - a.lines.length || a.file.localeCompare(b.file));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? 40);
  const page = methods.slice(offset, offset + limit);
  return {
    id: group,
    ...(IMPACT_ROLES.includes(wanted) ? { title: ROLE_TITLES[wanted] } : {}),
    places: hits.length,
    methods: methods.length,
    lines: page.map((place) => sampleLine(place, zoneOf(place.file), options.entryOf)),
    offset,
    limit,
    truncated: offset + page.length < methods.length,
  };
}
