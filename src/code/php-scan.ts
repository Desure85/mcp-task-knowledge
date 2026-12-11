/**
 * A PHP scanner just deep enough for the project rules: it knows where strings, heredocs and
 * comments end and where brackets nest, which is what a regex cannot do (`'->set('` in a docblock,
 * `['class' => X::class]` inside another array, a `=>` in a closure). Nothing is parsed into an AST:
 * a construct the scanner cannot read confidently is reported as skipped instead of guessed.
 *
 * Two products per file: the token stream used for structure (container bindings, components,
 * behaviours, `X::class`) and `stripped` — the source with comments blanked out, same length and
 * line numbers, for user-supplied regexes that must not fire inside a comment.
 */
export type PhpTokenType = 'name' | 'var' | 'str' | 'num' | 'punct';

export interface PhpToken {
  t: PhpTokenType;
  /** Token text; for `str` the unquoted content, for `name` the raw name with `\` segments. */
  v: string;
  line: number;
}

export interface ScannedPhp {
  tokens: PhpToken[];
  stripped: string;
}

function lineStarts(src: string): number[] {
  const out = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

function lineAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const IDENT_START = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const IDENT_PART = (c: number): boolean => IDENT_START(c) || (c >= 48 && c <= 57);

export function scanPhp(src: string): ScannedPhp {
  const tokens: PhpToken[] = [];
  const starts = lineStarts(src);
  const n = src.length;
  let i = 0;
  // Comment spans blanked for the regex channel; everything else keeps its offsets.
  const masks: Array<[number, number]> = [];

  const push = (t: PhpTokenType, v: string, at: number): void => {
    tokens.push({ t, v, line: lineAt(starts, at) });
  };

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 10 || c === 32 || c === 9 || c === 13) {
      i++;
      continue;
    }
    // `//` and `#` line comments.
    if ((c === 47 && src.charCodeAt(i + 1) === 47) || c === 35) {
      const from = i;
      while (i < n && src.charCodeAt(i) !== 10) i++;
      masks.push([from, i]);
      continue;
    }
    // `/* … */`.
    if (c === 47 && src.charCodeAt(i + 1) === 42) {
      const from = i;
      i += 2;
      while (i < n && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
      i = Math.min(n, i + 2);
      masks.push([from, i]);
      continue;
    }
    // Heredoc / nowdoc: like a string, brackets and `=>` inside it are not structure.
    if (c === 60 && src.charCodeAt(i + 1) === 60 && src.charCodeAt(i + 2) === 60) {
      const at = i;
      i += 3;
      while (i < n && (src.charCodeAt(i) === 32 || src.charCodeAt(i) === 9)) i++;
      const quote = src.charCodeAt(i);
      if (quote === 39 || quote === 34) i++;
      let id = '';
      while (i < n && IDENT_PART(src.charCodeAt(i))) id += src[i++];
      if (quote === 39 || quote === 34) {
        if (src.charCodeAt(i) === quote) i++;
      }
      while (i < n && src.charCodeAt(i) !== 10) i++;
      i++;
      if (id) {
        const terminator = new RegExp(`^[ \\t]*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'm');
        const rest = src.slice(i);
        const found = terminator.exec(rest);
        if (found) i += found.index + found[0].length;
        else i = n;
      }
      push('str', id, at);
      continue;
    }
    if (c === 39 || c === 34) {
      const at = i;
      const quote = c;
      i++;
      let value = '';
      while (i < n) {
        const ch = src.charCodeAt(i);
        // Only `\\` and `\'` are escapes in single quotes; elsewhere the backslash is a namespace
        // separator and must survive (`'common\models\AppUser'`).
        if (ch === 92 && i + 1 < n) {
          const next = src[i + 1];
          if (next === src[i] || next === String.fromCharCode(quote)) {
            value += next;
            i += 2;
            continue;
          }
          value += src[i++];
          continue;
        }
        if (ch === quote) {
          i++;
          break;
        }
        value += src[i++];
      }
      push('str', value, at);
      continue;
    }
    if (c === 36) {
      const at = i;
      i++;
      let name = '';
      while (i < n && (IDENT_PART(src.charCodeAt(i)) || src.charCodeAt(i) === 92)) name += src[i++];
      push('var', `$${name}`, at);
      continue;
    }
    if (c >= 48 && c <= 57) {
      const at = i;
      while (i < n && /[0-9a-fA-FxX_.]/.test(src[i])) i++;
      push('num', src.slice(at, i), at);
      continue;
    }
    if (c === 92 || IDENT_START(c)) {
      const at = i;
      let name = '';
      if (c === 92) name = src[i++];
      while (i < n) {
        const part = src.charCodeAt(i);
        if (!IDENT_PART(part)) break;
        name += src[i++];
        // `A\B` is one name; a trailing `\` only continues when an identifier follows.
        if (i < n && src.charCodeAt(i) === 92 && i + 1 < n && IDENT_START(src.charCodeAt(i + 1))) name += src[i++];
      }
      push('name', name, at);
      continue;
    }
    const at = i;
    const two = src.slice(i, i + 3);
    if (two === '?->' || two === '...') i += 3;
    else if (src.slice(i, i + 2) === '::' || src.slice(i, i + 2) === '->' || src.slice(i, i + 2) === '=>') i += 2;
    else i++;
    push('punct', src.slice(at, i), at);
  }

  let stripped = '';
  let copied = 0;
  for (const [from, to] of masks) {
    stripped += src.slice(copied, from);
    let mask = '';
    const span = src.slice(from, to);
    for (let k = 0; k < span.length; k++) mask += span.charCodeAt(k) === 10 ? '\n' : ' ';
    stripped += mask;
    copied = to;
  }
  stripped += src.slice(copied);
  return { tokens, stripped };
}

export interface PhpHeader {
  namespace: string;
  /** Alias (or the last segment) → fully qualified name. */
  uses: Map<string, string>;
  /** `use A\B\{C, D};` and similar forms the header reader does not expand. */
  skippedUses: number;
}

/** `namespace` and `use` of a file, read from the comment-free source so `use` in prose is ignored. */
export function readHeader(stripped: string): PhpHeader {
  const head = stripped.slice(0, 24_000);
  const ns = /\bnamespace\s+([A-Za-z_\\][\w\\]*)\s*[;{]/.exec(head);
  const uses = new Map<string, string>();
  let skippedUses = 0;
  const re = /^[ \t]*use[ \t]+([A-Za-z_\\][\w\\]*)(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?[ \t]*;/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head))) {
    const fqn = m[1].replace(/^\\/, '');
    const alias = m[2] ?? fqn.slice(fqn.lastIndexOf('\\') + 1);
    uses.set(alias, fqn);
  }
  if (/^[ \t]*use[ \t]+[A-Za-z_\\][\w\\]*\\\{/m.test(head)) skippedUses++;
  return { namespace: ns ? ns[1].replace(/^\\/, '') : '', uses, skippedUses };
}

/** Candidates for a name as PHP would resolve it, most specific first. */
export function nameCandidates(raw: string, header: PhpHeader): string[] {
  const name = raw.trim();
  if (!name) return [];
  if (name.startsWith('\\')) return [name.slice(1)];
  const parts = name.split('\\');
  const alias = header.uses.get(parts[0]);
  const out: string[] = [];
  if (alias) out.push([alias, ...parts.slice(1)].join('\\'));
  // A name that already carries a separator is as often absolute as relative in Yii configs.
  if (parts.length > 1) out.push(name);
  if (header.namespace) out.push(`${header.namespace}\\${name}`);
  out.push(name);
  return [...new Set(out)];
}

/** Tokens of one bracketed group, with the helpers the extractors need. */
export class TokenRun {
  constructor(readonly tokens: PhpToken[]) {}

  /** Index of the bracket closing the one at `start`, or -1. */
  close(start: number): number {
    const open = this.tokens[start]?.v;
    const shut = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : '';
    if (!shut) return -1;
    let depth = 0;
    for (let i = start; i < this.tokens.length; i++) {
      const v = this.tokens[i].v;
      if (v === open) depth++;
      else if (v === shut && --depth === 0) return i;
    }
    return -1;
  }

  /** Top-level comma-separated ranges inside the bracket at `open` (exclusive of the brackets). */
  args(open: number): Array<[number, number]> {
    const end = this.close(open);
    if (end < 0) return [];
    const out: Array<[number, number]> = [];
    let from = open + 1;
    let depth = 0;
    for (let i = open + 1; i < end; i++) {
      const v = this.tokens[i].v;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      else if (v === ',' && depth === 0) {
        out.push([from, i]);
        from = i + 1;
      }
    }
    if (from < end) out.push([from, end]);
    return out;
  }

  /** Token index of the next `=>` at bracket depth 0 within [from, to). */
  nextArrow(from: number, to: number): number {
    let depth = 0;
    for (let i = from; i < to; i++) {
      const v = this.tokens[i].v;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      else if (v === '=>' && depth === 0) return i;
    }
    return -1;
  }

  /** Pairs of a keyed array body (the bracket at `open`), each as [lhsStart, lhsEnd, rhsStart, rhsEnd]. */
  pairs(open: number): Array<[number, number, number, number]> {
    const out: Array<[number, number, number, number]> = [];
    for (const [from, to] of this.args(open)) {
      const arrow = this.nextArrow(from, to);
      if (arrow < 0) continue;
      out.push([from, arrow, arrow + 1, to]);
    }
    return out;
  }

  /** `X::class` or a class-name string inside [from, to): the raw class name, or '' when absent. */
  className(from: number, to: number): string {
    for (let i = from; i < to - 1; i++) {
      if (this.tokens[i].t === 'name' && this.tokens[i + 1].v === '::' && this.tokens[i + 2]?.v === 'class') return this.tokens[i].v;
    }
    // Yii configs are equally often written with plain strings: 'common\models\AppUser'.
    for (let i = from; i < to; i++) {
      const tok = this.tokens[i];
      if (tok.t !== 'str') continue;
      const v = tok.v.trim();
      if (/^\\?[A-Za-z_][\w\\]*\\[A-Za-z_][\w\\]*$/.test(v) || /^\\?[A-Z][A-Za-z0-9_]*$/.test(v)) return v;
    }
    return '';
  }

  /** Only the `X::class` form: a string in the first argument of `->set()` is a cache key, not a class. */
  classRef(from: number, to: number): string {
    for (let i = from; i < to - 2; i++) {
      if (this.tokens[i].t === 'name' && this.tokens[i + 1].v === '::' && this.tokens[i + 2]?.v === 'class') return this.tokens[i].v;
    }
    return '';
  }

  /** Class name of a definition value: `X::class`, `'X'`, or `['class' => X]`. */
  definitionClass(from: number, to: number): string {
    if (this.tokens[from]?.v === '[') {
      for (const [lhsS, lhsE, rhsS, rhsE] of this.pairs(from)) {
        const key = this.stringOrName(lhsS, lhsE);
        if (key === 'class') return this.className(rhsS, rhsE);
      }
      return '';
    }
    return this.className(from, to);
  }

  /** A `'literal'` string or bare name at [from, to) as written, or ''. */
  literal(from: number, to: number): string {
    for (let i = from; i < to; i++) {
      const tok = this.tokens[i];
      if (tok.t === 'str') return tok.v.trim();
      if (tok.t === 'name') return tok.v.trim();
    }
    return '';
  }

  /** A `'key'` string or bare name at [from, to), lowercased, or ''. */
  stringOrName(from: number, to: number): string {
    for (let i = from; i < to; i++) {
      const tok = this.tokens[i];
      if (tok.t === 'str') return tok.v.trim().toLowerCase();
      if (tok.t === 'name' && tok.v.toLowerCase() !== 'array') return tok.v.trim().toLowerCase();
    }
    return '';
  }
}
