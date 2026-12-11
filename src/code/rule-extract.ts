/**
 * Reads one file's token stream into binding facts. No resolution happens here: facts keep the
 * names as written plus the file that wrote them, so a later pass can resolve a short name against
 * that file's `use` block and re-derive edges without re-reading the source.
 */
import type { PhpHeader, PhpToken } from './php-scan.js';
import { TokenRun } from './php-scan.js';
import type { RuleFact } from './code-rules.js';

export interface FileHolder {
  id: string;
  kind: string;
  qualifiedName: string;
  startLine: number;
  endLine: number;
}

export interface FileClass extends FileHolder {
  /** Method names declared by this class in this file. */
  methods: Set<string>;
}

/** Which kinds of fact this project asked for; the scanner skips the rest instead of storing noise. */
export interface FileCapabilities {
  bindingCode: boolean;
  bindingConfig: boolean;
  classRefs: boolean;
  components: boolean;
  behaviors: boolean;
  magicGetters: boolean;
}

export interface FileContext {
  path: string;
  header: PhpHeader;
  tokens: PhpToken[];
  caps: FileCapabilities;
  /** Elements that can own a reference, innermost wins. */
  holders: FileHolder[];
  /** Classes and traits declared in this file. */
  classes: FileClass[];
  /** User-supplied binding patterns, applied to the comment-free source. */
  patterns: RegExp[];
  stripped: string;
}

export interface SkipLog {
  /** What the scanner saw but would not guess at. */
  (what: string, line: number): void;
}

/**
 * Classes a DI closure builds: every `return new X(...)` in its body. A closure that returns something
 * else, or builds through a variable, is counted and skipped rather than guessed at.
 */
function closureClasses(run: TokenRun, from: number, to: number, onSkip: SkipLog): string[] {
  const out: string[] = [];
  for (let i = from; i < to - 1; i++) {
    if (run.tokens[i].v !== 'return' || run.tokens[i + 1]?.v !== 'new') continue;
    const name = run.tokens[i + 2];
    if (name?.t === 'name' && name.v !== 'class' && name.v !== 'static') out.push(name.v);
    else onSkip('DI closure returns a dynamic class name', name?.line ?? run.tokens[i].line);
  }
  if (out.length === 0) onSkip('DI closure does not return `new X`', run.tokens[from]?.line ?? 0);
  return out;
}

function holderOf(holders: FileHolder[], line: number): FileHolder | undefined {
  let best: FileHolder | undefined;
  for (const h of holders) {
    if (h.startLine > line || h.endLine < line) continue;
    if (!best || h.endLine - h.startLine < best.endLine - best.startLine) best = h;
  }
  return best;
}

function classAt(classes: FileClass[], line: number): FileClass | undefined {
  let best: FileClass | undefined;
  for (const c of classes) {
    if (c.startLine > line || c.endLine < line) continue;
    if (!best || c.endLine - c.startLine < best.endLine - best.startLine) best = c;
  }
  return best;
}

export function extractFacts(ctx: FileContext, onSkip: SkipLog): RuleFact[] {
  const run = new TokenRun(ctx.tokens);
  const facts: RuleFact[] = [];
  const pushed = new Set<string>();
  const add = (fact: RuleFact): void => {
    const key = JSON.stringify(fact);
    if (pushed.has(key)) return;
    pushed.add(key);
    facts.push(fact);
  };

  const behavioursByClass = new Map<string, string[]>();
  const behaviourCalls: Array<{ owner: string; method: string; line: number }> = [];
  const magicGetters: Array<{ owner: string; prop: string; line: number }> = [];

  for (let i = 0; i < run.tokens.length; i++) {
    const tok = run.tokens[i];

    // `$container->set(I::class, Impl::class)`, its closure form and `setSingleton`. The receiver is
    // any variable or property: a Yii app binds through `Yii::$container`, `$container` and
    // `$this->container` alike, and a factory closing over other services is the common form in
    // modules. A first argument that is not a class reference is some other `->set()` (a cache, a
    // header), not a container.
    if (
      ctx.caps.bindingCode &&
      tok.v === '->' &&
      (run.tokens[i + 1]?.v === 'set' || run.tokens[i + 1]?.v === 'setSingleton') &&
      run.tokens[i + 2]?.v === '('
    ) {
      const args = run.args(i + 2);
      if (args.length < 2) continue;
      const iface = run.classRef(args[0][0], args[0][1]);
      if (!iface) continue;
      const second = run.tokens[args[1][0]];
      const isClosure = second?.v === 'function' || second?.v === 'static' || second?.v === 'fn';
      if (isClosure) {
        const built = closureClasses(run, args[1][0], args[1][1], onSkip);
        for (const impl of built) add({ k: 'binding', iface, impl, rule: 'binding-closure', line: tok.line });
        continue;
      }
      const impl = run.classRef(args[1][0], args[1][1]);
      if (!impl) {
        onSkip('container->set arguments are not class names', tok.line);
        continue;
      }
      add({ k: 'binding', iface, impl, rule: 'binding-code', line: tok.line });
      continue;
    }

    // `Yii::$app->name->method(...)`: the component is a class of the project, not of vendor, so
    // codegraph has no edge for it.
    if (
      ctx.caps.components &&
      tok.t === 'name' &&
      (tok.v === 'Yii' || tok.v === '\\Yii') &&
      run.tokens[i + 1]?.v === '::' &&
      run.tokens[i + 2]?.v === '$app' &&
      run.tokens[i + 3]?.v === '->'
    ) {
      let at = i + 4;
      let name = run.tokens[at]?.t === 'name' ? run.tokens[at].v : '';
      // `Yii::$app->get('workspace')` reaches the same component.
      if (name === 'get' && run.tokens[at + 1]?.v === '(') {
        const inner = run.tokens[at + 2];
        if (inner?.t === 'str') name = inner.v.trim();
        const close = run.close(at + 1);
        at = close > 0 ? close : at;
      }
      if (name && run.tokens[at + 1]?.v === '->' && run.tokens[at + 2]?.t === 'name' && run.tokens[at + 3]?.v === '(') {
        const holder = holderOf(ctx.holders, tok.line);
        if (holder) add({ k: 'componentCall', name, method: run.tokens[at + 2].v, holder: holder.id, line: tok.line });
        else onSkip(`component call to '${name}' outside any element`, tok.line);
      }
      continue;
    }

    // `X::class` — a reference only a reader of the code follows.
    if (ctx.caps.classRefs && tok.t === 'name' && run.tokens[i + 1]?.v === '::' && run.tokens[i + 2]?.v === 'class') {
      const holder = holderOf(ctx.holders, tok.line);
      if (holder) add({ k: 'classRef', name: tok.v, holder: holder.id, line: tok.line });
      else onSkip(`X::class outside any element (${tok.v})`, tok.line);
      continue;
    }

    // `function behaviors()` — the owners of behaviour classes.
    if (
      ctx.caps.behaviors &&
      tok.t === 'name' &&
      tok.v === 'function' &&
      run.tokens[i + 1]?.v === 'behaviors' &&
      run.tokens[i + 2]?.v === '('
    ) {
      const bodyOpen = run.close(i + 2) + 1;
      if (bodyOpen <= 0 || run.tokens[bodyOpen]?.v !== '{') {
        onSkip('behaviors() without a body', tok.line);
        continue;
      }
      const owner = classAt(ctx.classes, tok.line);
      if (!owner) {
        onSkip('behaviors() outside a class', tok.line);
        continue;
      }
      const bodyClose = run.close(bodyOpen);
      if (bodyClose < 0) {
        onSkip('behaviors() body is not closed', tok.line);
        continue;
      }
      let found = 0;
      // Every array literal in the body is inspected: Yii accepts a bare class, `NAME => class` and
      // `['class' => ...]`, and a model often builds the list before returning it.
      for (let k = bodyOpen + 1; k < bodyClose; k++) {
        if (run.tokens[k].v !== '[') continue;
        const listClose = run.close(k);
        if (listClose < 0 || listClose > bodyClose) continue;
        // An array that carries `'class'` is one behaviour definition: its other keys are options
        // (`'translationLinkClass' => X::class`), and an option is not a behaviour of the owner.
        const isDefinition = run
          .pairs(k)
          .some(([lhsS, lhsE]) => run.stringOrName(lhsS, lhsE) === 'class');
        for (const [from, to] of run.args(k)) {
          const arrow = run.nextArrow(from, to);
          const valueFrom = arrow >= 0 && run.tokens[from].v !== '[' ? arrow + 1 : from;
          const key = arrow >= 0 ? run.stringOrName(from, arrow) : '';
          const cls = isDefinition && key && key !== 'class' ? '' : run.definitionClass(valueFrom, to);
          const line = run.tokens[from]?.line ?? tok.line;
          if (!cls) {
            // Only a callable is a real "cannot read": options such as `'createdAtAttribute' => 'x'`
            // are not behaviour classes and must not be reported as skipped.
            const head = run.tokens[from]?.v;
            if (head === 'function' || head === 'fn' || head === 'static') onSkip('behaviors() entry is a closure', line);
            continue;
          }
          add({ k: 'behavior', owner: owner.qualifiedName, behavior: cls, line });
          const list = behavioursByClass.get(owner.qualifiedName) ?? [];
          list.push(cls);
          behavioursByClass.set(owner.qualifiedName, list);
          found++;
        }
      }
      if (found === 0) onSkip('behaviors() returned no class names', tok.line);
      continue;
    }

    // `function events()` — handlers the owner runs implicitly on save/validate.
    if (ctx.caps.behaviors && tok.t === 'name' && tok.v === 'function' && run.tokens[i + 1]?.v === 'events' && run.tokens[i + 2]?.v === '(') {
      const bodyOpen = run.close(i + 2) + 1;
      if (bodyOpen <= 0 || run.tokens[bodyOpen]?.v !== '{') {
        onSkip('events() without a body', tok.line);
        continue;
      }
      const owner = classAt(ctx.classes, tok.line);
      const bodyClose = run.close(bodyOpen);
      if (!owner || bodyClose < 0) {
        onSkip('events() outside a class or not closed', tok.line);
        continue;
      }
      let found = 0;
      // Handlers live in the returned array, so read the array literal, not the method body: a `=>`
      // inside `[...]` is never at the body's own depth.
      for (let k = bodyOpen + 1; k < bodyClose; k++) {
        if (run.tokens[k].v !== '[') continue;
        const listClose = run.close(k);
        if (listClose < 0 || listClose > bodyClose) continue;
        for (const [, , rhsS, rhsE] of run.pairs(k)) {
          const value = run.tokens[rhsS];
          if (value?.t === 'str' && rhsE - rhsS === 1) {
            add({ k: 'event', behavior: owner.qualifiedName, handler: value.v.trim(), line: value.line });
            found++;
            continue;
          }
          // A closure or an array of handlers: the scanner cannot name the method it calls.
          onSkip('events() handler is a closure or an array', value?.line ?? tok.line);
        }
      }
      if (found === 0) onSkip('events() declared no named handlers', tok.line);
      continue;
    }

    // Calls made on a model inside its own class: `$this->touch()` or `$model->touch()`, where
    // `touch` comes from an attached behaviour. Resolution keeps only names a behaviour declares.
    if (ctx.caps.behaviors && tok.v === '->' && run.tokens[i + 1]?.t === 'name' && run.tokens[i + 2]?.v === '(') {
      const method = run.tokens[i + 1].v;
      const owner = classAt(ctx.classes, tok.line);
      if (owner && !owner.methods.has(method)) behaviourCalls.push({ owner: owner.qualifiedName, method, line: tok.line });
      continue;
    }

    // `$this->foo` without a call: a Yii magic getter, optionally.
    if (ctx.caps.magicGetters && tok.t === 'var' && tok.v === '$this' && run.tokens[i + 1]?.v === '->' && run.tokens[i + 2]?.t === 'name' && run.tokens[i + 3]?.v !== '(') {
      const owner = classAt(ctx.classes, tok.line);
      if (owner) magicGetters.push({ owner: owner.qualifiedName, prop: run.tokens[i + 2].v, line: tok.line });
    }
  }

  // Behaviour calls and magic getters are only interesting in a class that has behaviours and a
  // getter respectively; filtering here keeps the fact table small on a 23k-file repository.
  for (const call of behaviourCalls) {
    if (!behavioursByClass.has(call.owner)) continue;
    add({ k: 'behaviorCall', owner: call.owner, method: call.method, line: call.line });
  }
  for (const getter of magicGetters) {
    add({ k: 'magicGetter', owner: getter.owner, prop: getter.prop, holder: holderOf(ctx.holders, getter.line)?.id ?? '', line: getter.line });
  }

  // Container config: only `container.definitions` / `container.singletons`, never any
  // `A::class => B::class` array — a factory map is a different thing and would flood the graph.
  for (const block of ctx.caps.bindingConfig ? configBlocks(run, 'container') : []) {
    for (const section of ['definitions', 'singletons']) {
      for (const open of configSections(run, block[0], block[1], section)) {
        for (const [lhsS, lhsE, rhsS, rhsE] of run.pairs(open)) {
          const iface = run.className(lhsS, lhsE);
          const impl = run.definitionClass(rhsS, rhsE);
          const line = run.tokens[lhsS]?.line ?? 0;
          if (!iface || !impl) {
            onSkip(`container.${section} entry is not a class pair`, line);
            continue;
          }
          add({ k: 'binding', iface, impl, rule: 'binding-config', line });
        }
      }
    }
  }

  // `components`: name → class, the only link between `Yii::$app->name` and a class.
  for (const block of ctx.caps.components ? configBlocks(run, 'components') : []) {
    for (const [lhsS, lhsE, rhsS, rhsE] of run.pairs(block[0])) {
      // A class constant as the key (`Credential::UPDATE_QUEUE_NAME`) names a component only at
      // runtime; its value is not in the graph, so there is nothing to bind the name to.
      const constantKey = run.tokens.slice(lhsS, lhsE).some((tok) => tok.v === '::');
      if (constantKey) {
        onSkip('component key is a class constant', run.tokens[lhsS]?.line ?? 0);
        continue;
      }
      // The component name is matched against `Yii::$app-><name>` at call sites, so its case counts.
      const name = run.literal(lhsS, lhsE);
      const cls = run.definitionClass(rhsS, rhsE);
      const line = run.tokens[lhsS]?.line ?? 0;
      if (!name) continue;
      if (!cls) {
        // Closures and factory callables are created at runtime: componentsMap covers those.
        onSkip(`component '${name}' has no static class`, line);
        continue;
      }
      add({ k: 'component', name, cls, line });
    }
  }

  // User-supplied regexes: two groups, interface and implementation, as written in the source.
  for (const pattern of ctx.patterns) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = pattern.exec(ctx.stripped)) && guard++ < 10_000) {
      const iface = (m[1] ?? '').trim();
      const impl = (m[2] ?? '').trim();
      if (!iface || !impl) {
        onSkip('custom binding pattern did not capture two names', 0);
        continue;
      }
      add({ k: 'binding', iface, impl, rule: 'binding-custom', line: ctx.stripped.slice(0, m.index).split('\n').length });
      if (m[0] === '') break;
    }
  }

  return facts;
}

/** Bracket ranges of every `'<key>' => [...]` array in the file. */
function configBlocks(run: TokenRun, key: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < run.tokens.length; i++) {
    const tok = run.tokens[i];
    if (tok.t !== 'str' || tok.v.trim().toLowerCase() !== key) continue;
    if (run.tokens[i + 1]?.v !== '=>') continue;
    // `'container' => [...]` and `'container' => array(...)` are both written in the wild.
    const value = run.tokens[i + 2];
    if (value?.v === '[') out.push([i + 2, run.close(i + 2)]);
    else if (value?.v === 'array' && run.tokens[i + 3]?.v === '(') out.push([i + 3, run.close(i + 3)]);
  }
  return out;
}

/** Bracket ranges of `'definitions' => [...]` (and any other section) inside a config block body. */
function configSections(run: TokenRun, from: number, to: number, section: string): number[] {
  const out: number[] = [];
  for (let i = from; i < to; i++) {
    const tok = run.tokens[i];
    if (tok.t !== 'str' || tok.v.trim().toLowerCase() !== section) continue;
    if (run.tokens[i + 1]?.v !== '=>') continue;
    if (run.tokens[i + 2]?.v === '[') out.push(i + 2);
    else if (run.tokens[i + 2]?.v === 'array' && run.tokens[i + 3]?.v === '(') out.push(i + 3);
  }
  return out;
}
