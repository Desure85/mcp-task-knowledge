/**
 * Project rules: edges codegraph cannot derive, added by us as an overlay.
 *
 * A Yii2 app hides most of its wiring from a static graph — an interface is bound to its class in
 * `Yii::$container`, a service is reached through `Yii::$app-><component>`, a behaviour attaches a
 * whole set of methods at runtime, and a class name in a config array is a reference only to a
 * reader. On ALB every one of those shows up as 0 callers, which reads as dead code.
 *
 * The rules are opt-in per project: without them the collection behaves exactly as codegraph alone.
 * The `yii2` preset is the whole set for a Yii2 app; `bindings` covers any other container, and each
 * field overrides what the preset turned on.
 */
export interface CodeBindingRule {
  /** Regex over the file source with two groups: (interface, implementation), short or FQN. */
  pattern: string;
}

export interface CodeRules {
  /** Yii2 wiring: container bindings in code and in config, components, behaviours, `X::class`. */
  preset?: 'yii2';
  /** Extra container bindings for a framework the preset does not know. */
  bindings?: CodeBindingRule[];
  /** `X::class` in a body is a reference from that element to the class. */
  classRefs?: boolean;
  /**
   * Components created at runtime (`Yii::$app->set('workspace', $obj)`), which no config can show:
   * component name → fully qualified class.
   */
  componentsMap?: Record<string, string>;
  /** Component names to include even though the default stop-list drops them. */
  componentsAllow?: string[];
  /** Component names to drop. */
  componentsDeny?: string[];
  /** `$this->foo` → `getFoo()`. Off by default: a Yii app has them by the thousand. */
  magicGetters?: boolean;
  /** Directories whose classes/functions are entrypoints by convention (`hook/`, `commands/`). */
  entrypointDirs?: string[];
  /** Files carrying a schedule (crontab, a console schedule config). */
  cronFiles?: string[];
  /** Base class names (or name suffixes) of queued jobs. */
  jobBaseClasses?: string[];
  /** Basenames of DI registrar files (`DiModule.php`). */
  diRegistrars?: string[];
  /** The method a queued job runs (`execute`). */
  jobMethod?: string;
}

export interface ResolvedRules {
  /** Bindings from `Yii::$container->set(...)` calls. */
  bindingCode: boolean;
  /** Bindings from `container.definitions` / `container.singletons` in config arrays. */
  bindingConfig: boolean;
  classRefs: boolean;
  components: boolean;
  behaviors: boolean;
  magicGetters: boolean;
  patterns: RegExp[];
  componentsMap: Map<string, string>;
  componentsAllow: Set<string>;
  componentsDeny: Set<string>;
}

/**
 * Components that are reached from everywhere and resolve to framework plumbing even when a project
 * overrides them: an edge from each of them is not a user of anything. A project adds one back with
 * `componentsAllow`, or drops a noisy custom one with `componentsDeny`.
 */
export const DEFAULT_COMPONENT_DENY = [
  'db',
  'log',
  'user',
  'request',
  'response',
  'session',
  'formatter',
  'security',
  'view',
  'mailer',
  'i18n',
  'errorHandler',
  'assetManager',
  'urlManager',
  'authManager',
];

/** Expands the preset into capabilities; explicit fields win over what the preset turned on. */
export function normalizeRules(rules?: CodeRules): ResolvedRules | undefined {
  if (!rules) return undefined;
  const preset = rules.preset === 'yii2';
  const patterns: RegExp[] = [];
  for (const rule of rules.bindings ?? []) {
    try {
      patterns.push(new RegExp(rule.pattern, 'g'));
    } catch {
      // A broken user pattern must not take the whole collection down; it simply yields nothing.
    }
  }
  const allow = new Set(rules.componentsAllow ?? []);
  const deny = new Set([...DEFAULT_COMPONENT_DENY, ...(rules.componentsDeny ?? [])]);
  // A name written into `componentsMap` is still a component: the stop-list applies to it too, and
  // `componentsAllow` is the way back in.
  const componentsMap = new Map(
    Object.entries(rules.componentsMap ?? {})
      .filter(([name]) => !deny.has(name) || allow.has(name))
      .map(([name, cls]) => [name, cls]),
  );
  const resolved: ResolvedRules = {
    bindingCode: preset,
    bindingConfig: preset,
    classRefs: rules.classRefs ?? preset,
    components: preset || componentsMap.size > 0,
    behaviors: preset,
    magicGetters: rules.magicGetters ?? false,
    patterns,
    componentsMap,
    componentsAllow: allow,
    componentsDeny: deny,
  };
  const active =
    resolved.bindingCode ||
    resolved.bindingConfig ||
    resolved.classRefs ||
    resolved.components ||
    resolved.behaviors ||
    resolved.magicGetters ||
    resolved.patterns.length > 0;
  return active ? resolved : undefined;
}

/** A binding site as the scanner found it, before names are resolved. */
export type RuleFact =
  | { k: 'binding'; iface: string; impl: string; rule: string; line: number }
  | { k: 'component'; name: string; cls: string; line: number }
  | { k: 'componentCall'; name: string; method: string; holder: string; line: number }
  | { k: 'componentRef'; name: string; holder: string; form: string; line: number }
  | { k: 'behavior'; owner: string; behavior: string; line: number }
  | { k: 'event'; behavior: string; handler: string; line: number }
  | { k: 'behaviorCall'; owner: string; method: string; line: number }
  | { k: 'classRef'; name: string; holder: string; line: number }
  | { k: 'magicGetter'; owner: string; prop: string; holder: string; line: number };

/** Edge kinds the overlay adds. `implements_call` is an alias between two methods, the rest are uses. */
export type RuleEdgeKind =
  | 'implements_call'
  | 'references'
  | 'attaches'
  | 'behavior_call'
  | 'component_call'
  | 'component_ref'
  | 'magic_getter';

export interface RuleEdge {
  source: string;
  target: string;
  kind: RuleEdgeKind;
  /** Which rule produced it — the trail from a surprising caller back to the binding site. */
  rule: string;
  /** `file:line` of the binding site. */
  site: string;
  /** Extra identity, e.g. the component name, so per-rule totals stay readable. */
  label?: string;
}
