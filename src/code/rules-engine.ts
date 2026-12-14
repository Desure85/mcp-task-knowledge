/**
 * Turns project rules into overlay edges and answers graph questions that include them.
 *
 * The pass is incremental by content hash: codegraph already tracks every file it saw, so we rescan
 * only files whose hash changed (which also covers configs, where codegraph has no nodes at all).
 * Facts stay in the store per file, edges are re-derived from all facts, so a behaviour that gained
 * an `events()` handler updates its owners without their files being read again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { nameCandidates, readHeader, scanPhp } from './php-scan.js';
import { extractFacts, type FileClass, type FileHolder } from './rule-extract.js';
import { normalizeRules, type CodeRules, type ResolvedRules, type RuleEdge, type RuleFact } from './code-rules.js';
import { RuleStore } from './rule-store.js';
import type { CodeStructure, CodegraphSource, NodeLite } from './codegraph-source.js';

export interface RulesStatus {
  /** `matched` counts statements; `code`/`config`/`closure` count the bindings that resolved, per form. */
  bindings: { matched: number; resolved: number; code: number; config: number; closure: number; new: number };
  classRefs: { matched: number; resolved: number };
  behavior: { matched: number; resolved: number };
  components: Array<{ name: string; class: string; edges: number }>;
  edges: number;
  byKind: Record<string, number>;
  skipped: number;
  files: number;
  scanned: number;
  lastScanMs: number;
}

const CLASS_KINDS = new Set(['class', 'interface', 'trait', 'enum', 'struct']);

/** Bumped when the scanner changes meaning: a file whose hash is unchanged must still be re-read. */
const SCAN_VERSION = 11;

export class RulesEngine {
  private readonly rules: ResolvedRules;
  private readonly store: RuleStore;
  private structure?: CodeStructure;
  private lastScanMs = 0;
  private scanned = 0;
  private skipped = 0;
  private bindings = { matched: 0, resolved: 0, code: 0, config: 0, closure: 0, new: 0 };
  private classRefs = { matched: 0, resolved: 0 };
  private behavior = { matched: 0, resolved: 0 };
  private components: Array<{ name: string; class: string; edges: number }> = [];
  private componentClasses = new Map<string, NodeLite[]>();
  private edgeCounts: Record<string, number> = {};

  constructor(
    private readonly source: CodegraphSource,
    rules: CodeRules,
    edgesFile: string,
  ) {
    this.rules = normalizeRules(rules)!;
    this.store = new RuleStore(edgesFile);
  }

  status(): RulesStatus {
    return {
      bindings: this.bindings,
      classRefs: this.classRefs,
      behavior: this.behavior,
      components: this.components,
      edges: Object.values(this.edgeCounts).reduce((a, b) => a + b, 0),
      byKind: this.edgeCounts,
      skipped: this.skipped,
      files: this.store.fileCount(),
      scanned: this.scanned,
      lastScanMs: this.lastScanMs,
    };
  }

  /** Scans changed files and rebuilds the edges; synchronous, because status must report a full pass. */
  sync(): void {
    const started = Date.now();
    this.skipped = 0;
    // The rules are part of the fingerprint: changing them must not reuse edges they did not make.
    this.store.open(JSON.stringify({ v: SCAN_VERSION, root: this.source.root, rules: this.rulesDescription() }));
    const structure = this.source.structure();
    this.structure = structure;
    const files = this.source.phpFiles();
    const known = this.store.files();
    const trigger = this.trigger();
    let scanned = 0;
    for (const [file, hash] of files) {
      if (known.get(file)?.hash === hash) continue;
      const full = path.join(this.source.root, file);
      let text: string;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        this.skipped++;
        continue;
      }
      const scanStart = Date.now();
      // `scanned` counts files re-read this pass, tokenised or not: it is what `code_status` reports.
      scanned++;
      if (trigger && !trigger.some((needle) => text.includes(needle))) {
        this.store.replaceFile(file, hash, { ns: '', uses: [] }, [], Date.now() - scanStart);
        continue;
      }
      const { tokens, stripped } = scanPhp(text);
      const header = readHeader(stripped);
      if (header.skippedUses) this.skipped += header.skippedUses;
      const nodes = structure.byFile.get(file) ?? [];
      const facts = extractFacts(
        {
          path: file,
          header,
          tokens,
          stripped,
          patterns: this.rules.patterns,
          caps: {
            bindingCode: this.rules.bindingCode,
            bindingConfig: this.rules.bindingConfig,
            classRefs: this.rules.classRefs,
            components: this.rules.components,
            behaviors: this.rules.behaviors,
            magicGetters: this.rules.magicGetters,
          },
          holders: nodes as FileHolder[],
          classes: this.classesOf(nodes, structure),
        },
        () => this.skipped++,
      );
      this.store.replaceFile(file, hash, { ns: header.namespace, uses: [...header.uses] }, facts, Date.now() - scanStart);
    }
    for (const file of known.keys()) if (!files.has(file)) this.store.deleteFile(file);
    this.scanned = scanned;
    const edges = this.resolve(structure);
    this.store.replaceEdges(edges);
    const stats = this.store.stats();
    this.edgeCounts = stats.byKind;
    this.components = this.componentSummary(edges);
    this.lastScanMs = Date.now() - started;
  }

  /**
   * Node ids that stand for the same target: a class and its methods, an interface method and its
   * implementations. Groups are expanded together — one alias lookup per hop for all of them, since a
   * search asks about twenty hits at once and a per-hit query would cost more than the answer.
   */
  expandGroups(groups: string[][]): string[][] {
    const structure = this.structure;
    if (!structure || groups.length === 0) return groups.map((group) => [...new Set(group)]);
    const withMembers = groups.map((group) => {
      const out = new Set<string>(group);
      for (const id of group) for (const member of structure.membersByClassId.get(id) ?? []) out.add(member);
      return [...out];
    });
    const aliases = this.aliasMap(withMembers.flat());
    return withMembers.map((group) => {
      const out = new Set(group);
      let frontier = group;
      for (let hop = 0; hop < 3 && frontier.length > 0; hop++) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const other of aliases.get(id) ?? []) {
            if (out.has(other)) continue;
            out.add(other);
            next.push(other);
          }
        }
        frontier = next;
      }
      return [...out];
    });
  }

  expandIds(ids: string[]): string[] {
    return this.expandGroups([ids])[0];
  }

  /**
   * Only the interface↔implementation partners, and not the members: codegraph's own `callers` and
   * `incomingCalls` already count a class through its members, so adding them here would count the
   * same call twice and multiply the rows of the callers query.
   */
  aliasGroups(groups: string[][]): string[][] {
    const structure = this.structure;
    if (!structure || groups.length === 0) return groups.map((group) => [...new Set(group)]);
    const touched = groups.map((group) => {
      const ids = new Set<string>(group);
      for (const id of group) for (const member of structure.membersByClassId.get(id) ?? []) ids.add(member);
      return [...ids];
    });
    const aliases = this.aliasMap(touched.flat());
    return groups.map((group, i) => {
      const out = new Set(group);
      for (const id of touched[i]) for (const other of aliases.get(id) ?? []) out.add(other);
      return [...out];
    });
  }

  /** Use edges into each group, as a count of distinct users per group. */
  incomingGroups(groups: string[][]): number[] {
    const flat = [...new Set(groups.flat())];
    if (flat.length === 0) return groups.map(() => 0);
    const sources = new Map<string, Set<string>>();
    for (const row of this.store.edgesInto(flat)) {
      const set = sources.get(row.target) ?? new Set<string>();
      set.add(row.source);
      sources.set(row.target, set);
    }
    return groups.map((group) => {
      const users = new Set<string>();
      for (const id of group) for (const source of sources.get(id) ?? []) users.add(source);
      return users.size;
    });
  }

  incoming(ids: string[]): Map<string, number> {
    const counts = this.incomingGroups(this.expandGroups(ids.map((id) => [id])));
    return new Map(ids.map((id, i) => [id, counts[i]]));
  }

  /** Overlay neighbours in the same shape codegraph returns, so callers can merge them blindly. */
  neighbours(ids: string[]): Array<{ from: string; id: string; relation: 'calls' | 'called_by'; degree: number }> {
    const out: Array<{ from: string; id: string; relation: 'calls' | 'called_by'; degree: number }> = [];
    const seen = new Set<string>();
    const groups = this.expandGroups(ids.map((id) => [id]));
    groups.forEach((expanded, i) => {
      const id = ids[i];
      for (const row of this.store.edgesInto(expanded)) {
        const key = `${id}|${row.source}|called_by`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ from: id, id: row.source, relation: 'called_by', degree: 0 });
      }
      for (const row of this.store.edgesFrom(expanded)) {
        const key = `${id}|${row.target}|calls`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ from: id, id: row.target, relation: 'calls', degree: 0 });
      }
    });
    return out;
  }

  /** Raw use edges into these nodes; the caller lifts them to owning classes. */
  callers(ids: string[]): Array<{ source: string; target: string; label: string; site: string }> {
    return this.store.edgesInto(this.expandGroups([ids])[0]);
  }

  /** Undirected interface↔implementation pairs over the given nodes, for in-memory closure walks. */
  private aliasMap(ids: string[]): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const pair of this.store.aliasPairs([...new Set(ids)])) {
      for (const [a, b] of [
        [pair.source, pair.target],
        [pair.target, pair.source],
      ]) {
        const set = out.get(a) ?? new Set<string>();
        set.add(b);
        out.set(a, set);
      }
    }
    return out;
  }

  /**
   * Facts the rules extracted, by kind — the wiring a graph cannot show: which behaviour a class
   * attaches, which handler a behaviour maps to an event, which interface a DI registrar binds.
   */
  facts(kinds?: string[]): Array<{ path: string; fact: RuleFact }> {
    const wanted = kinds ? new Set(kinds) : undefined;
    return this.store.facts().filter((row) => !wanted || wanted.has(row.fact.k));
  }

  ownerOf(id: string): string | undefined {
    return this.structure?.ownerByNode.get(id) ?? (CLASS_KINDS.has(this.structure?.byId.get(id)?.kind ?? '') ? id : undefined);
  }

  node(id: string): NodeLite | undefined {
    return this.structure?.byId.get(id);
  }

  /** Names as written, for the fingerprint: the same rules must produce the same file. */
  private rulesDescription(): unknown {
    return {
      b: this.rules.bindingCode,
      bc: this.rules.bindingConfig,
      r: this.rules.classRefs,
      c: this.rules.components,
      bh: this.rules.behaviors,
      m: this.rules.magicGetters,
      p: this.rules.patterns.map((p) => p.source),
      cm: [...this.rules.componentsMap],
      al: [...this.rules.componentsAllow].sort(),
      de: [...this.rules.componentsDeny].sort(),
    };
  }

  /**
   * A file is only tokenised when it can produce something: on 23k PHP files a full tokenise per
   * pass costs seconds, a substring test costs almost nothing.
   */
  private trigger(): string[] | undefined {
    if (this.rules.patterns.length > 0) return undefined;
    const parts: string[] = [];
    if (this.rules.bindingCode) parts.push('->set');
    if (this.rules.bindingConfig) parts.push('container', 'definitions', 'singletons');
    if (this.rules.components) parts.push('components', 'Yii::$app->');
    if (this.rules.behaviors) parts.push('behaviors', 'events');
    if (this.rules.classRefs) parts.push('::class');
    if (this.rules.magicGetters) parts.push('function get');
    return parts.length ? parts : undefined;
  }

  private classesOf(nodes: NodeLite[], structure: CodeStructure): FileClass[] {
    const out: FileClass[] = [];
    for (const node of nodes) {
      if (!CLASS_KINDS.has(node.kind)) continue;
      out.push({
        ...node,
        methods: new Set(structure.methodsByClassFqn.get(node.qualifiedName)?.keys() ?? []),
      });
    }
    return out;
  }

  private resolve(structure: CodeStructure): RuleEdge[] {
    const facts = this.store.facts();
    const headers = this.store.files();
    this.bindings = { matched: 0, resolved: 0, code: 0, config: 0, closure: 0, new: 0 };
    this.classRefs = { matched: 0, resolved: 0 };
    this.behavior = { matched: 0, resolved: 0 };
    const edges: RuleEdge[] = [];
    const emitted = new Set<string>();
    const push = (edge: RuleEdge): void => {
      const key = `${edge.kind}|${edge.source}|${edge.target}|${edge.label ?? ''}`;
      if (emitted.has(key)) return;
      emitted.add(key);
      edges.push(edge);
    };
    const classOf = (raw: string, file: string): NodeLite | undefined => {
      const header = headers.get(file)?.header;
      const uses = new Map(header?.uses ?? []);
      for (const candidate of nameCandidates(raw, { namespace: header?.ns ?? '', uses, skippedUses: 0 })) {
        const node = structure.classesByFqn.get(candidate);
        if (node) return node;
      }
      return undefined;
    };
    // Facts carry the graph's `ns::Class` form; the class index is keyed by the PHP FQN.
    const classByQn = (qn: string): NodeLite | undefined => structure.classesByFqn.get(qn.replace(/::/g, '\\'));
    const behaviorQnOf = classByQn;

    const components = this.componentClasses = new Map<string, NodeLite[]>();
    for (const [name, cls] of this.rules.componentsMap) {
      const node = classOf(cls, '');
      if (node) components.set(name, [node]);
      else this.skipped++;
    }

    const attached = new Map<string, Set<string>>();
    const behaviorOf = new Map<string, NodeLite>();

    for (const { path: file, fact } of facts) {
      if (fact.k === 'binding') {
        this.bindings.matched++;
        const iface = classOf(fact.iface, file);
        const impl = classOf(fact.impl, file);
        if (!iface || !impl || iface.id === impl.id) {
          this.skipped++;
          continue;
        }
        this.bindings.resolved++;
        if (fact.rule === 'binding-closure') this.bindings.closure++;
        else if (fact.rule === 'binding-new') this.bindings.new++;
        else if (fact.rule === 'binding-config') this.bindings.config++;
        else this.bindings.code++;
        const implMethods = structure.methodsByClassFqn.get(impl.qualifiedName);
        for (const [name, ifaceMethod] of structure.methodsByClassFqn.get(iface.qualifiedName) ?? []) {
          const implMethod = implMethods?.get(name);
          if (!implMethod) continue;
          push({ source: ifaceMethod.id, target: implMethod.id, kind: 'implements_call', rule: fact.rule, site: `${file}:${fact.line}` });
        }
        continue;
      }
      if (fact.k === 'component') {
        if (this.rules.componentsDeny.has(fact.name) && !this.rules.componentsAllow.has(fact.name)) {
          this.skipped++;
          continue;
        }
        const node = classOf(fact.cls, file);
        if (!node) {
          this.skipped++;
          continue;
        }
        const list = components.get(fact.name) ?? [];
        if (!list.some((n) => n.id === node.id)) list.push(node);
        components.set(fact.name, list);
        continue;
      }
      if (fact.k === 'behavior') {
        this.behavior.matched++;
        const owner = behaviorQnOf(fact.owner);
        const target = classOf(fact.behavior, file);
        if (!owner || !target) {
          this.skipped++;
          continue;
        }
        this.behavior.resolved++;
        behaviorOf.set(target.qualifiedName, target);
        push({ source: owner.id, target: target.id, kind: 'attaches', rule: 'behavior', site: `${file}:${fact.line}` });
        const list = attached.get(owner.id) ?? new Set<string>();
        list.add(target.qualifiedName);
        attached.set(owner.id, list);
        continue;
      }
      if (fact.k === 'classRef') {
        this.classRefs.matched++;
        const target = classOf(fact.name, file);
        if (!target) {
          this.skipped++;
          continue;
        }
        const owner = this.ownerOf(fact.holder);
        // A class naming itself is not a use, and a reference without a containing element has no source.
        if (!owner || owner === target.id) continue;
        this.classRefs.resolved++;
        push({ source: fact.holder, target: target.id, kind: 'references', rule: 'classRef', site: `${file}:${fact.line}` });
        continue;
      }
    }

    // Second pass: everything that needs the component and behaviour maps above.
    for (const { path: file, fact } of facts) {
      if (fact.k === 'componentCall') {
        for (const node of components.get(fact.name) ?? []) {
          const method = structure.methodsByClassFqn.get(node.qualifiedName)?.get(fact.method);
          push({
            source: fact.holder,
            target: method?.id ?? node.id,
            kind: 'component_call',
            rule: 'component',
            label: fact.name,
            site: `${file}:${fact.line}`,
          });
        }
        continue;
      }
      if (fact.k === 'componentRef') {
        // `Yii::$app->workspace`, `->get('workspace')`: the holder uses the component class, whether it
        // then calls a method or only reads a property off it.
        for (const node of components.get(fact.name) ?? []) {
          push({
            source: fact.holder,
            target: node.id,
            kind: 'component_ref',
            rule: 'component',
            label: fact.name,
            site: `${file}:${fact.line}`,
          });
        }
        continue;
      }
      if (fact.k === 'event') {
        const behavior = behaviorQnOf(fact.behavior);
        const handler = behavior ? structure.methodsByClassFqn.get(behavior.qualifiedName)?.get(fact.handler) : undefined;
        if (!behavior || !handler) {
          this.skipped++;
          continue;
        }
        for (const [ownerId, behaviors] of attached) {
          if (!behaviors.has(behavior.qualifiedName)) continue;
          push({ source: ownerId, target: handler.id, kind: 'behavior_call', rule: 'events', site: `${file}:${fact.line}` });
        }
        continue;
      }
      if (fact.k === 'behaviorCall') {
        const owner = behaviorQnOf(fact.owner);
        if (!owner) continue;
        for (const qn of attached.get(owner.id) ?? []) {
          const method = structure.methodsByClassFqn.get(qn)?.get(fact.method);
          if (!method) continue;
          push({ source: owner.id, target: method.id, kind: 'behavior_call', rule: 'behavior', site: `${file}:${fact.line}` });
        }
        continue;
      }
      if (fact.k === 'magicGetter') {
        if (!this.rules.magicGetters) continue;
        const owner = behaviorQnOf(fact.owner);
        if (!owner || !fact.holder) continue;
        const name = `get${fact.prop.charAt(0).toUpperCase()}${fact.prop.slice(1)}`;
        const getter = structure.methodsByClassFqn.get(owner.qualifiedName)?.get(name);
        if (!getter) continue;
        push({ source: fact.holder, target: getter.id, kind: 'magic_getter', rule: 'magicGetter', site: `${file}:${fact.line}` });
      }
    }
    return edges;
  }

  private componentSummary(edges: RuleEdge[]): Array<{ name: string; class: string; edges: number }> {
    const counts = new Map<string, number>();
    for (const edge of edges) {
      if ((edge.kind !== 'component_call' && edge.kind !== 'component_ref') || !edge.label) continue;
      counts.set(edge.label, (counts.get(edge.label) ?? 0) + 1);
    }
    const names = new Set([...this.componentClasses.keys(), ...counts.keys()]);
    return [...names]
      .map((name) => ({
        name,
        class: (this.componentClasses.get(name) ?? []).map((node) => node.qualifiedName.replace(/::/g, '\\')).join(', '),
        edges: counts.get(name) ?? 0,
      }))
      .sort((a, b) => b.edges - a.edges || a.name.localeCompare(b.name));
  }
}
