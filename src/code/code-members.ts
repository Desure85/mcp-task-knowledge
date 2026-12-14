/**
 * `relation: "members"` — who reads a field, a relation or an accessor.
 *
 * "What breaks if I change `Workspace.ownerId`" is not a question about meaning and not a question
 * about callers of a class: it is a question about every place that touches one member. codegraph
 * resolves calls, so accessor calls are in the graph; a field read (`$workspace->ownerId`) and a
 * column named in a query (`where(['ownerId' => …])`) are not — those are found by reading the files
 * that reach the class, and each place says whether the receiver's type was known or only the name
 * matched, because a name-only hit may belong to another class with the same field.
 */

export type MemberRole = 'field' | 'relation' | 'method';
/**
 * `literal` is the family of homonyms: `case 'owner':`, `$result['owner'] = …`, an API field name in
 * a partner's config. The name is there, the target class is not, so such a place is counted apart
 * instead of sharing the list with the places the change really reaches.
 */
export type MemberHitKind = 'arrow' | 'call' | 'query' | 'relation' | 'literal';
/**
 * `via-relation` sits between the other two: the receiver's own type was not inferred, but the chain
 * reaches the target through a relation that is declared to return it (`$credential->workspace->owner`,
 * `$sharing->owner->owner`). Stronger than a name match, weaker than a resolved type.
 */
export type Confidence = 'typed' | 'via-relation' | 'name-only';
/**
 * How a place uses the member — what an agent reading "what breaks" needs before the path: an
 * assignment breaks by writing, a query by naming the column, a comparison by rights.
 */
export type UsageRole = 'write' | 'condition' | 'db-query' | 'relation' | 'argument' | 'read';

export interface MemberAlias {
  name: string;
  role: MemberRole;
}

export interface MemberHit {
  file: string;
  /** 1-based line in the file. */
  line: number;
  /** The line as written, trimmed and capped — enough to recognise the call site. */
  snippet: string;
  /** Which member of the family matched (`ownerId` or the relation alias `owner`). */
  member: string;
  kind: MemberHitKind;
  confidence: Confidence;
  /** What the place does with the member; `read` is the fallback, never a guess. */
  role?: UsageRole;
  /** The method the place is passed to (`argument` role only): `setIdentity`. */
  argument?: string;
  /** Enclosing method as `Class::method`, for one line per method instead of one per line. */
  method?: string;
  /** Fully qualified enclosing method, the key entry points are looked up by. */
  methodId?: string;
}

export interface MemberFileHits {
  file: string;
  hits: MemberHit[];
}

export interface MemberScanContext {
  /** Canonical name of the class being looked at (`common.models.workspace`), for type comparison. */
  target: string;
  /** Every member name to look for, aliases included. */
  aliases: string[];
  /** Resolves a property's declared type in another class (`Access` + `workspace` → canonical name). */
  propertyType?: (className: string, property: string) => string | undefined;
  /** Says whether a property or variable of this name is declared to return the target class. */
  relationToTarget?: (name: string) => boolean;
}

/** `common\\models::Workspace` and `Common\\Models\\Workspace` both become `common.models.workspace`. */
export function canonicalName(name: string): string {
  return name
    .replace(/^\\+/, '')
    .replace(/::/g, '\\')
    .split('\\')
    .join('.')
    .toLowerCase();
}

const SNIPPET_CHARS = 180;

/** What a parsed file tells us about its receivers. */
export interface FileFacts {
  thisClass?: string;
  namespace?: string;
  /** `workspace` (lower case) → canonical name from the file's `use` lines. */
  uses: Map<string, string>;
  /** `$workspace` → the type as written. */
  vars: Map<string, string>;
  /** Property or relation type, by name as written in the class (`workspace`, `_workspace`). */
  properties: Map<string, string>;
  /** `$workspace` → `$credential->workspace`: the type is whatever that chain resolves to. */
  chains: Map<string, string>;
}

/** The type named in this file, resolved to a canonical name (`Workspace` → `common.models.workspace`). */
export function canonicalType(type: string, facts: FileFacts): string {
  if (type.startsWith('\\')) return canonicalName(type);
  if (type.includes('\\')) return canonicalName(facts.namespace ? `${facts.namespace}\\${type}` : type);
  return facts.uses.get(type.toLowerCase()) ?? canonicalName(facts.namespace ? `${facts.namespace}\\${type}` : type);
}

const CLASS_DECL = /^\s*(?:final\s+|abstract\s+)?class\s+([A-Za-z_]\w*)/;
const NAMESPACE_DECL = /^\s*namespace\s+([A-Za-z0-9_\\]+)\s*;/;
const USE_DECL = /^\s*use\s+([A-Za-z0-9_\\]+)(?:\s+as\s+(\w+))?;/;
const TYPED_PARAM = /([A-Z][A-Za-z0-9_\\]*)\s+\$(\w+)/g;
const VAR_ASSIGN = [
  /\$(\w+)\s*=\s*new\s+([A-Z][A-Za-z0-9_\\]*)/g,
  /\$(\w+)\s*=\s*([A-Z][A-Za-z0-9_\\]*)::(?:find|findOne|findAll)\b/g,
];
const VAR_ANNOTATION = /@var\s+([A-Z][A-Za-z0-9_\\]*)(?:\|[^$]*)?\s+\$(\w+)/g;
/** `$workspace = $credential->workspace;` — one hop of a chain, typed where the chain is. */
const CHAIN_ASSIGN = /\$(\w+)\s*=\s*(\$this|\$[A-Za-z_]\w*)((?:\s*->\s*[A-Za-z_]\w*)+)\s*;/g;
const PROPERTY_BLOCK = /@var\s+([A-Z][A-Za-z0-9_\\]*)(?:\|[A-Za-z_\\|]+)?\s*(?:\*\/)?\s*$/;
const PROPERTY_DECL = /^\s*(?:public|protected|private)\s+(?:static\s+)?\$(\w+)/;
const MAGIC_PROPERTY = /@property(?:-read|-write)?\s+([A-Z][A-Za-z0-9_\\]*)\s+\$(\w+)/g;

/** Short class name of a possibly qualified type, so `Access` and `common\...\Access` compare equal. */
export function shortClassName(type: string): string {
  const clean = type.replace(/^\\+/, '');
  const backslash = clean.lastIndexOf('\\');
  const colons = clean.lastIndexOf('::');
  const cut = Math.max(backslash, colons);
  if (cut < 0) return clean;
  return clean.slice(cut + (colons > backslash ? 2 : 1));
}

function propertyFromAccessor(name: string): string | undefined {
  const match = /^(?:get|set)([A-Z]\w*)$/.exec(name);
  if (!match) return undefined;
  return match[1]!.charAt(0).toLowerCase() + match[1]!.slice(1);
}

/**
 * The member names one query stands for. `ownerId` and its relation `owner` are the same question in
 * Yii2 (`hasOne(User::class, ['id' => 'ownerId'])`): reading the relation reads the key, so an impact
 * list that omits one of them is wrong. An accessor (`getOwner`) brings its property, and vice versa.
 */
export function aliasFamily(member: string): MemberAlias[] {
  const out = new Map<string, MemberRole>();
  const add = (name: string, role: MemberRole): void => {
    if (name && !out.has(name)) out.set(name, role);
  };
  add(member, 'field');
  const property = propertyFromAccessor(member);
  if (property) {
    out.set(member, 'method');
    add(property, 'relation');
    add(`${property}Id`, 'field');
  }
  if (/[a-z]Id$/.test(member)) add(member.slice(0, -2), 'relation');
  if (member.endsWith('_id') && member.length > 3) add(member.slice(0, -3), 'relation');
  if (!propertyFromAccessor(member) && !/[a-z]Id$/.test(member) && !member.endsWith('_id')) add(`${member}Id`, 'field');
  return [...out.entries()].map(([name, role]) => ({ name, role }));
}

/** Class name, variables and properties of one file. */
export function fileFacts(lines: string[]): FileFacts {
  const facts: FileFacts = { vars: new Map(), properties: new Map(), uses: new Map(), chains: new Map() };
  let pendingType: string | undefined;
  for (const line of lines) {
    // Only a declaration line can teach us a type; skipping the rest keeps this cheap on 279 files.
    if (!/[$@]|class |use |function |namespace /.test(line)) {
      if (line.trim()) pendingType = undefined;
      continue;
    }
    const namespaceDecl = NAMESPACE_DECL.exec(line);
    if (namespaceDecl && !facts.namespace) {
      facts.namespace = namespaceDecl[1];
      continue;
    }
    const classDecl = CLASS_DECL.exec(line);
    if (classDecl && !facts.thisClass) {
      facts.thisClass = classDecl[1];
      pendingType = undefined;
      continue;
    }
    const useDecl = USE_DECL.exec(line);
    if (useDecl) {
      const short = (useDecl[2] ?? useDecl[1]!.split('\\').pop()!).toLowerCase();
      facts.uses.set(short, canonicalName(useDecl[1]!));
      pendingType = undefined;
      continue;
    }
    for (const match of line.matchAll(MAGIC_PROPERTY)) facts.properties.set(match[2]!, shortClassName(match[1]!));
    const block = PROPERTY_BLOCK.exec(line);
    if (block) {
      pendingType = shortClassName(block[1]!);
      continue;
    }
    for (const match of line.matchAll(TYPED_PARAM)) facts.vars.set(match[2]!, shortClassName(match[1]!));
    for (const pattern of VAR_ASSIGN) {
      for (const match of line.matchAll(pattern)) facts.vars.set(match[1]!, shortClassName(match[2]!));
    }
    for (const match of line.matchAll(VAR_ANNOTATION)) facts.vars.set(match[2]!, shortClassName(match[1]!));
    for (const match of line.matchAll(CHAIN_ASSIGN)) facts.chains.set(match[1]!, `${match[2]}${match[3]!.replace(/\s+/g, '')}`);
    const property = PROPERTY_DECL.exec(line);
    if (property && pendingType) {
      facts.properties.set(property[1]!, pendingType);
      pendingType = undefined;
      continue;
    }
    if (!line.trim().startsWith('*') && !line.trim().startsWith('//') && line.trim()) pendingType = undefined;
  }
  return facts;
}

/**
 * Type of the expression a `->member` hangs off: `$this->access->workspace` is typed by walking
 * `$this` (the class of the file) and each property declaration in turn. Undefined means the receiver
 * could not be proven, and the hit is reported as `name-only`.
 */
export function receiverType(
  chain: string,
  facts: FileFacts,
  resolve: (className: string, property: string) => string | undefined,
  hops = 0,
): string | undefined {
  const segments = chain.split('->').map((part) => part.trim()).filter(Boolean);
  const head = segments[0];
  if (!head) return undefined;
  const named = (type: string | undefined): string | undefined => (type ? canonicalType(type, facts) : undefined);
  let current: string | undefined;
  if (head === '$this') {
    current = facts.thisClass ? canonicalName(facts.namespace ? `${facts.namespace}\\${facts.thisClass}` : facts.thisClass) : undefined;
  } else if (head.startsWith('$')) {
    current = named(facts.vars.get(head.slice(1)));
    // `$workspace = $credential->workspace;` — the type of a plain variable, when the file says where
    // it came from. Bounded, because two such assignments can name each other.
    const origin = facts.chains.get(head.slice(1));
    if (!current && origin && hops < 3 && origin !== chain) current = receiverType(origin, facts, resolve, hops + 1);
  } else return undefined;
  for (const segment of segments.slice(1)) {
    if (!current) return undefined;
    const property = segment.replace(/\(\)$/, '');
    // `$this->workspace` reaches the `_workspace` field through `getWorkspace()`; both spellings count.
    const declared = facts.properties.get(property) ?? facts.properties.get(`_${property}`);
    current = declared ? canonicalType(declared, facts) : resolve(current, property);
  }
  return current;
}

const RECEIVER_TAIL = /((?:\$this|\$[A-Za-z_]\w*)(?:->\s*[A-Za-z_]\w*)*)$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A line that names the class (`Workspace::find()`) makes a column string unambiguous. */
function namesTarget(line: string, target: string): boolean {
  const short = target.split('.').pop() ?? target;
  return new RegExp(`\\b${escapeRegExp(short)}\\b`, 'i').test(line);
}

/** Canonical name of the class declared in the parsed file, when it has one. */
function thisFile(facts: FileFacts): string | undefined {
  if (!facts.thisClass) return undefined;
  return canonicalName(facts.namespace ? `${facts.namespace}\\${facts.thisClass}` : facts.thisClass);
}

function snippetOf(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > SNIPPET_CHARS ? `${trimmed.slice(0, SNIPPET_CHARS)}…` : trimmed;
}

/** Methods whose array argument names the target's columns — that is a query, not a homonym. */
const QUERY_METHODS = new Set([
  'where', 'andWhere', 'orWhere', 'filterWhere', 'andFilterWhere', 'orFilterWhere', 'select', 'addSelect',
  'orderBy', 'addOrderBy', 'groupBy', 'addGroupBy', 'having', 'andHaving', 'indexBy', 'count', 'exists',
  'updateAll', 'deleteAll', 'findBy', 'findOne', 'findAll', 'find',
]);
/** Methods whose string argument is a relation name: loading it reads the key behind it. */
const RELATION_METHODS = new Set(['with', 'joinWith', 'innerJoinWith', 'hasOne', 'hasMany', 'hasManyToMany', 'viaTable']);
/** Methods that write attributes: the key names a column being set. */
const WRITE_METHODS = new Set(['create', 'update', 'insert', 'upsert', 'setAttributes', 'setAttribute', 'attributes', 'load', 'save']);
/** Calls that compare or test instead of passing a value on. */
const CONDITION_CALLS = new Set(['in_array', 'array_key_exists', 'array_search', 'isset', 'empty', 'switch', 'match', 'strcmp', 'strcasecmp']);
/** Keywords that own the parentheses, so they are not a callee receiving the member. */
const CONTROL_KEYWORDS = new Set([
  'if', 'elseif', 'else', 'while', 'for', 'foreach', 'switch', 'case', 'catch', 'return', 'throw', 'echo', 'print',
  'unset', 'array', 'list', 'exit', 'die', 'and', 'or', 'xor', 'function', 'fn', 'match',
]);
const COMPARISON = /(===?|!==?|<=?|>=?)/;

/**
 * The call a position sits inside: scanning back to the first unclosed `(` and reading the name before
 * it. `Yii::$app->user->setIdentity($x->owner->owner)` → `setIdentity`; `if ($x->ownerId == 1)` → `if`.
 */
function enclosingCall(line: string, index: number): string | undefined {
  let depth = 0;
  for (let at = index - 1; at >= 0; at -= 1) {
    const char = line.charAt(at);
    if (char === ')') depth += 1;
    else if (char === '(') {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      const named = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(line.slice(0, at));
      return named?.[1];
    }
  }
  return undefined;
}

/** What an `->member` does with the value on this line. Order is the precedence: the first match wins. */
function arrowRole(line: string, index: number, after: string): { role: UsageRole; argument?: string } {
  if (/^\s*->/.test(after)) return { role: 'relation' };
  if (/^\s*(\[\s*\])?\s*(?:[+\-*/%.]=|=(?![=>]))/.test(after)) return { role: 'write' };
  const call = enclosingCall(line, index);
  if (call && CONDITION_CALLS.has(call)) return { role: 'condition' };
  if (COMPARISON.test(after)) return { role: 'condition' };
  if (call && QUERY_METHODS.has(call)) return { role: 'db-query' };
  if (call && CONTROL_KEYWORDS.has(call)) return { role: /^(if|elseif|while|for|foreach|switch|case|match)$/.test(call) ? 'condition' : 'read' };
  if (call && WRITE_METHODS.has(call)) return { role: 'write' };
  if (call) return { role: 'argument', argument: call };
  return { role: 'read' };
}

/** A quoted name: a column in a query, a relation being loaded, or a homonym of the family. */
function quotedRole(line: string, index: number): { kind: MemberHitKind; role: UsageRole } {
  const call = enclosingCall(line, index);
  if (call && RELATION_METHODS.has(call)) return { kind: 'relation', role: 'relation' };
  if (call && WRITE_METHODS.has(call)) return { kind: 'query', role: 'write' };
  if (call && QUERY_METHODS.has(call)) return { kind: 'query', role: 'db-query' };
  if (call && CONDITION_CALLS.has(call)) return { kind: 'query', role: 'condition' };
  return { kind: 'literal', role: 'read' };
}

const CONFIDENCE_RANK: Record<Confidence, number> = { typed: 2, 'via-relation': 1, 'name-only': 0 };

/**
 * The confidence of a place whose receiver type was not inferred: `via-relation` when the chain
 * reaches the class through a relation that returns it — `$credential->workspace->owner` reads `owner`
 * off whatever `workspace` is, and `workspace` is declared to be the target. A bare variable counts by
 * the same name (`$workspace->owner` in a method that never names the class).
 */
function chainConfidence(tail: string | undefined, ctx: MemberScanContext): Confidence {
  const relationToTarget = ctx.relationToTarget;
  if (!tail || !relationToTarget) return 'name-only';
  const last = tail.split('->').map((part) => part.trim()).filter(Boolean).pop();
  if (!last) return 'name-only';
  const name = last.replace(/\(\)$/, '').replace(/^\$/, '');
  return name && relationToTarget(name) ? 'via-relation' : 'name-only';
}

/**
 * One file's places that touch the member: `->x` (and the accessor call), a quoted `'x'` / `'w.x'` in a
 * query, and `with('x')` / `joinWith('x')` for relations. A line is reported once per member and kind,
 * keeping the strongest confidence when the same text also matched without a known receiver.
 */
export function scanMembers(lines: string[], ctx: MemberScanContext): MemberHit[] {
  const resolve = ctx.propertyType ?? (() => undefined);
  const found = new Map<string, MemberHit>();
  const push = (hit: MemberHit): void => {
    const key = `${hit.line}:${hit.member}:${hit.kind}`;
    const existing = found.get(key);
    if (existing && CONFIDENCE_RANK[existing.confidence] >= CONFIDENCE_RANK[hit.confidence]) return;
    found.set(key, hit);
  };
  const aliases = ctx.aliases.map((name) => ({
    name,
    arrow: new RegExp(`->\\s*${escapeRegExp(name)}\\b(?!\\s*\\()`, 'g'),
    call: new RegExp(`(?:->|::)\\s*${escapeRegExp(name)}\\s*\\(`, 'g'),
    quoted: new RegExp(`(['"])(?:[A-Za-z_]\\w*\\.)?${escapeRegExp(name)}\\1`, 'g'),
  }));
  // A member name is a substring: most lines of a large file mention none, and parsing facts for
  // every line was the whole cost of the scan (279 files, ~250k lines).
  const candidates = lines.map((line, index) => (aliases.some((alias) => line.includes(alias.name)) ? index : -1)).filter((index) => index >= 0);
  if (candidates.length === 0) return [];
  const facts = fileFacts(lines);
  const own = thisFile(facts);
  candidates.forEach((index) => {
    const line = lines[index]!;
    const lineNumber = index + 1;
    const snippet = snippetOf(line);
    for (const alias of aliases) {
      for (const match of line.matchAll(alias.arrow)) {
        const start = match.index ?? 0;
        const tail = RECEIVER_TAIL.exec(line.slice(0, start))?.[1];
        const type = tail ? receiverType(tail, facts, resolve) : undefined;
        const confidence: Confidence = type && canonicalName(type) === ctx.target ? 'typed' : chainConfidence(tail, ctx);
        const { role, argument } = arrowRole(line, start, line.slice(start + match[0].length));
        push({ file: '', line: lineNumber, snippet, member: alias.name, kind: 'arrow', confidence, role, ...(argument ? { argument } : {}) });
      }
      const explicit = new RegExp(`([A-Za-z_][A-Za-z0-9_\\\\]*)::\\s*${escapeRegExp(alias.name)}\\s*\\(`).exec(line);
      const explicitTyped = explicit ? canonicalType(explicit[1]!, facts) === ctx.target : false;
      for (const match of line.matchAll(alias.call)) {
        const start = match.index ?? 0;
        const tail = RECEIVER_TAIL.exec(line.slice(0, start))?.[1];
        const receiver = tail ? receiverType(tail, facts, resolve) : undefined;
        const typed = explicitTyped || (receiver ? canonicalName(receiver) === ctx.target : false);
        const confidence: Confidence = typed ? 'typed' : chainConfidence(tail, ctx);
        const { role, argument } = arrowRole(line, start, line.slice(start + match[0].length));
        push({ file: '', line: lineNumber, snippet, member: alias.name, kind: 'call', confidence, role, ...(argument ? { argument } : {}) });
      }
      for (const match of line.matchAll(alias.quoted)) {
        const start = match.index ?? 0;
        // Only the call this name sits in decides: one line can hold `joinWith('owner')` and an
        // unrelated `orderBy(['ownerId' => …])`, and they are different kinds of place.
        const { kind, role } = quotedRole(line, start);
        // A homonym stays in the list only when the line itself is about the target class — a rules
        // array or a `create([...])` inside the class is a real place, `case 'owner':` in a partner's
        // API mapper is not.
        const relevant = kind !== 'literal' || namesTarget(line, ctx.target) || own === ctx.target;
        push({
          file: '',
          line: lineNumber,
          snippet,
          member: alias.name,
          kind: relevant ? (kind === 'literal' ? 'query' : kind) : 'literal',
          confidence: namesTarget(line, ctx.target) || own === ctx.target ? 'typed' : 'name-only',
          role,
        });
      }
    }
  });
  return [...found.values()].sort((a, b) => a.line - b.line || a.member.localeCompare(b.member));
}
