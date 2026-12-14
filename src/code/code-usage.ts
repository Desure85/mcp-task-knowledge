/**
 * Usage signals for a code search hit: is anything in working code reaching this element?
 *
 * codegraph gives `calls` and `references` edges, which is enough for a method or a constant and not
 * enough for a Yii2 model: `$model->amount` calls `getAmount()` through `__get`, `[$obj, 'getAmount']`
 * names it in a string, and neither leaves an edge. So the answer has three channels and never claims
 * more than it checked — a hit with no signal is "nothing found", not "dead code".
 */

export interface UsageCounts {
  /** Call sites and references from working code. */
  prod: number;
  /** Every signal from a test file: calls, magic access, string mentions. */
  tests: number;
  /** `->x` access that reaches a non-static `getX()` / `setX()` through Yii2 `__get`/`__set`. */
  viaMagic: number;
  /** The name quoted in code: dispatch arrays, `call_user_func`, Yii attribute lists, event handlers. */
  viaString: number;
  /** prod + viaMagic + viaString === 0: nothing in working code was found. */
  noProdUsage: boolean;
  /** A channel could not be evaluated for this hit, so an empty result is not a proof. */
  uncertain?: string[];
  note?: string;
}

export const NO_PROD_USAGE_NOTE =
  'вызовов в рабочем коде не найдено (учтены магические свойства Yii и строковые ссылки) — проверь вручную';

/** Where a usage signal comes from; `call` and `property` land in prod/tests, the rest in their own bucket. */
export type UsageSignal = 'call' | 'magic' | 'string' | 'property';

export interface UsageTally {
  prod: number;
  tests: number;
  viaMagic: number;
  viaString: number;
  uncertain: string[];
}

export function newTally(): UsageTally {
  return { prod: 0, tests: 0, viaMagic: 0, viaString: 0, uncertain: [] };
}

/** A test is a path under `tests/` or a Codeception/unit file by name, wherever it lives. */
export function isTestFile(filePath: string): boolean {
  return /(^|\/)tests\//.test(filePath) || /(Cest|Test)\.php$/.test(filePath);
}

const ACCESSOR = /^(get|set)([A-Z][A-Za-z0-9_]*)$/;

/**
 * Property behind a Yii2 accessor: `getItems` → `items`, `setUserId` → `userId`. Nested names keep
 * their case (`getUserID` → `userID`), because that is what `->userID` must look like.
 */
export function accessorProperty(name: string): string | null {
  const match = ACCESSOR.exec(name);
  if (!match) return null;
  return match[2]!.charAt(0).toLowerCase() + match[2]!.slice(1);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Occurrences of `->name` in source text. */
export function countArrows(text: string, name: string): number {
  return text.match(new RegExp(`->\\s*${escapeRegExp(name)}\\b`, 'g'))?.length ?? 0;
}

/** Occurrences of a quoted `'name'` / `"name"`: the string-reference channel. */
export function countQuoted(text: string, name: string): number {
  return text.match(new RegExp(`(['"])${escapeRegExp(name)}\\1`, 'g'))?.length ?? 0;
}

/** Every `->name` in a text, counted — one regex pass over a view instead of one pass per name. */
export function countArrowTokens(text: string, into: Map<string, number>): void {
  for (const match of text.matchAll(/->\s*([A-Za-z_]\w*)/g)) {
    const name = match[1]!;
    into.set(name, (into.get(name) ?? 0) + 1);
  }
}

export function addSignal(tally: UsageTally, file: string, count: number, signal: UsageSignal): void {
  if (count <= 0) return;
  const test = isTestFile(file);
  if (signal === 'call' || signal === 'property') {
    if (test) tally.tests += count;
    else tally.prod += count;
    return;
  }
  if (signal === 'magic') {
    if (test) tally.tests += count;
    else tally.viaMagic += count;
    return;
  }
  if (test) tally.tests += count;
  else tally.viaString += count;
}

export function finalizeUsage(tally: UsageTally): UsageCounts {
  const noProdUsage = tally.prod === 0 && tally.viaMagic === 0 && tally.viaString === 0;
  return {
    prod: tally.prod,
    tests: tally.tests,
    viaMagic: tally.viaMagic,
    viaString: tally.viaString,
    noProdUsage,
    ...(tally.uncertain.length ? { uncertain: tally.uncertain } : {}),
    ...(noProdUsage ? { note: NO_PROD_USAGE_NOTE } : {}),
  };
}
