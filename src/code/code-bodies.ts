/**
 * Bodies for code search results: the text an agent would otherwise open the file for.
 *
 * codegraph knows a symbol's line range but not its text, and the index keeps only a truncated copy
 * (for embedding). So a body is read from the repository when the answer is built — only for the
 * handful of hits a query returns — and every body is budgeted twice: per element and for the whole
 * answer. A body that would not fit is cut at a line boundary and says where to continue, because a
 * half line of code is worse than none: it reads as a complete expression.
 */

export type BodyMode = 'none' | 'head' | 'full';

/** A line of source, numbered as in the file. */
export interface BodyLine {
  line: number;
  text: string;
}

export interface BodySpan {
  from: number;
  to: number;
}

/** One element's body as the answer carries it. */
export interface BodyBlock {
  /** First line included (1-based, file coordinates). */
  from: number;
  /** Last line included. */
  to: number;
  /** The element's own range, so the agent sees how much it is not looking at. */
  span: BodySpan;
  /** `N: text` lines, ready to read. Empty only when `omitted`. */
  text: string;
  truncated: boolean;
  /** Line to continue from when `truncated`: `to + 1`, or the cut line itself for a partial line. */
  nextFrom?: number;
  /** Lines of the element left out. */
  omittedLines: number;
  /** The kept first line was cut mid-line: a single line longer than the whole budget. */
  partialLine?: boolean;
  /** The answer's body budget ran out before this element: `text` is empty, `span` still says where to read. */
  omitted?: boolean;
  reason?: string;
  /** A class shown as a skeleton: declaration + member signatures, not the whole file. */
  skeleton?: boolean;
}

const HEAD_ITEM_CHARS = 800;
const HEAD_TOTAL_CHARS = 8_000;
const FULL_ITEM_CHARS = 4_000;
const FULL_TOTAL_CHARS = 20_000;

export interface BodyLimits {
  /** Characters of one element's body. */
  itemChars: number;
  /** Characters of bodies across one answer. */
  totalChars: number;
}

/** Defaults per mode, overridable per call. `head` is for orientation, `full` for "how does it work". */
export function bodyLimits(mode: Exclude<BodyMode, 'none'>, itemChars?: number, totalChars?: number): BodyLimits {
  const item = mode === 'full' ? FULL_ITEM_CHARS : HEAD_ITEM_CHARS;
  const total = mode === 'full' ? FULL_TOTAL_CHARS : HEAD_TOTAL_CHARS;
  return {
    itemChars: clampInt(itemChars ?? item, 100, 200_000),
    totalChars: clampInt(totalChars ?? total, 0, 1_000_000),
  };
}

function clampInt(value: number, min: number, max: number): number {
  const n = Math.floor(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}

/**
 * Render entries within a character budget, cutting at a line boundary. The first line may be cut
 * mid-line — better a visible prefix than an empty body — and `partialLine` says so.
 */
export function renderBody(entries: BodyLine[], span: BodySpan, maxChars: number): BodyBlock {
  const budget = Math.max(0, Math.floor(maxChars));
  const kept: BodyLine[] = [];
  let used = 0;
  let partial = false;
  for (const entry of entries) {
    const cost = `${entry.line}: ${entry.text}`.length + (kept.length > 0 ? 1 : 0);
    if (used + cost <= budget) {
      kept.push(entry);
      used += cost;
      continue;
    }
    if (kept.length === 0 && budget > `${entry.line}: `.length) {
      const room = budget - `${entry.line}: `.length;
      kept.push({ line: entry.line, text: entry.text.slice(0, room) });
      partial = true;
    }
    break;
  }
  const from = kept[0]?.line ?? span.from;
  const to = kept.length ? kept[kept.length - 1]!.line : span.from;
  const next = entries.find((entry) => entry.line > to);
  const truncated = Boolean(next) || partial;
  const shownLines = kept.length;
  return {
    from,
    to: Math.max(from, to),
    span,
    text: kept.map((entry) => `${entry.line}: ${entry.text}`).join('\n'),
    truncated,
    // A partially kept line continues on the same line: re-read it, not the next one.
    ...(truncated ? { nextFrom: partial ? from : next ? next.line : to + 1 } : {}),
    omittedLines: Math.max(0, span.to - span.from + 1 - shownLines),
    ...(partial ? { partialLine: true } : {}),
  };
}

/** Body of a symbol: its whole line range, then the budget. */
export function sliceBody(lines: string[], startLine: number, endLine: number, maxChars: number): BodyBlock {
  const span = { from: Math.max(1, startLine), to: Math.max(Math.max(1, startLine), endLine) };
  return renderBody(elementEntries(lines, span.from, span.to), span, maxChars);
}

/** Source lines of a range as entries, so a composed view keeps file line numbers. */
export function elementEntries(lines: string[], from: number, to: number): BodyLine[] {
  const out: BodyLine[] = [];
  for (let n = from; n <= to; n++) out.push({ line: n, text: lines[n - 1] ?? '' });
  return out;
}

/**
 * Declaration lines of an element: from its first line up to and including the opening brace (or the
 * `;` of a property / interface method). Four lines cover attributes + a multiline signature.
 */
export function signatureEntries(lines: string[], startLine: number, endLine: number, maxLines = 4): BodyLine[] {
  const out: BodyLine[] = [];
  const last = Math.min(endLine, startLine + maxLines - 1);
  for (let n = startLine; n <= last; n++) {
    const text = lines[n - 1] ?? '';
    out.push({ line: n, text });
    if (text.includes('{') || /;\s*(\/\/.*)?$/.test(text)) break;
  }
  return out;
}

export interface SkeletonMember {
  id: string;
  startLine: number;
  endLine: number;
}

/**
 * A class in `full` mode is not the whole file: its declaration, every member's signature, and the
 * bodies only of the members the agent is actually being shown (`bodies`). On a class that holds
 * thirty long methods, the full file answers nothing the signatures do not.
 */
export function classSkeletonEntries(
  lines: string[],
  cls: { startLine: number; endLine: number },
  members: SkeletonMember[],
  bodies: Map<string, BodyLine[]>,
): BodyLine[] {
  const out: BodyLine[] = [];
  const seen = new Set<number>();
  const push = (lines_: BodyLine[]): void => {
    for (const entry of lines_) {
      if (seen.has(entry.line)) continue;
      seen.add(entry.line);
      out.push(entry);
    }
  };
  push(signatureEntries(lines, cls.startLine, cls.endLine, 3));
  for (const member of [...members].sort((a, b) => a.startLine - b.startLine)) {
    const body = bodies.get(member.id);
    push(body ?? signatureEntries(lines, member.startLine, member.endLine));
  }
  return out.sort((a, b) => a.line - b.line);
}
