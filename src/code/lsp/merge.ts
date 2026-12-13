/**
 * How a link from one owner into one seed is counted, and what it is worth.
 *
 * Three sources can see the same use: codegraph's resolved call, the language server's reference, and
 * our own overlay (a binding, a class-name string). The first two know the type, so they are the same
 * use seen twice — the count is their maximum, not their sum. The overlay is a name match, worth a
 * fraction, and it is summed because codegraph does not see those uses at all.
 */
export interface LinkCounts {
  graph: number;
  lsp: number;
  rules: number;
  /** Links a typed resolver (PHPStan) confirmed: a native signature or an inference from code. */
  native?: number;
  /**
   * Links typed only by a PHPDoc tag. A docblock is not a contract: `@property Workspace $x` may be
   * wrong, and both the language server and PHPStan believe it. So these are worth less than a native
   * or inferred type and more than a bare name match.
   */
  phpdoc?: number;
}

/**
 * `CODE_PHPDOC_WEIGHT` (default 0.75): what a docblock-typed link is worth, clamped between the
 * name-only weight and a resolved type — a guess from a docblock must not outrank either.
 */
export function phpdocWeight(nameOnlyWeight: number): number {
  const raw = Number(process.env.CODE_PHPDOC_WEIGHT ?? 0.75);
  const value = Number.isFinite(raw) ? raw : 0.75;
  return Math.min(1, Math.max(Math.min(1, Math.max(0, nameOnlyWeight)), value));
}

export function emptyCounts(): LinkCounts {
  return { graph: 0, lsp: 0, rules: 0 };
}

/** The count a link is worth. `nameOnlyWeight` is `CODE_NAME_ONLY_WEIGHT` (default 0.5). */
export function linkValue(counts: LinkCounts, nameOnlyWeight: number): number {
  const typed = Math.max(counts.graph, counts.lsp, counts.native ?? 0);
  const weight = Math.min(1, Math.max(0, nameOnlyWeight));
  return typed + phpdocWeight(weight) * (counts.phpdoc ?? 0) + weight * counts.rules;
}

/** Which sources contributed, in a stable order, for the answer's `sources` list. */
export function sourcesOf(counts: LinkCounts): string[] {
  const out: string[] = [];
  if (counts.graph > 0) out.push('graph');
  if (counts.lsp > 0) out.push('lsp');
  if ((counts.native ?? 0) > 0) out.push('native');
  if ((counts.phpdoc ?? 0) > 0) out.push('phpdoc');
  if (counts.rules > 0) out.push('rules');
  return out;
}
