/**
 * Framework presets: the layer that is neither the graph nor the language.
 *
 * The core asks "who calls this" and "what does the graph say"; a preset says what the framework means
 * by it — in Yii2 a root is a controller action with a URL, a console command, a queued job or a
 * behaviour attached to a model, and a name inside `where(['ownerId' => …])` is a column, not a
 * string. Everything deployment-specific (where webhooks live, which file holds the schedule, what the
 * job base class is called) comes from `metadata.codegraph.rules`, never from this module.
 */
import type { CodeRules } from './code-rules.js';
import type { CodegraphSource, NodeLite } from './codegraph-source.js';
import type { RulesEngine } from './rules-engine.js';

export type EntrypointKind = 'route' | 'console' | 'cron' | 'job' | 'webhook' | 'main' | 'bin' | 'script' | 'unknown';

export interface EntrypointOptions {
  /** Directories whose classes/functions are entrypoints by convention (`hook/`, `commands/`). */
  entrypointDirs: string[];
  /** Files carrying a schedule (crontab, a console schedule config). */
  cronFiles: string[];
  /** Base class names (or name suffixes) of queued jobs. */
  jobBaseClasses: string[];
  /** Basenames of DI registrar files (`DiModule.php`). */
  diRegistrars: string[];
  /** The method a queued job runs. */
  jobMethod: string;
}

export interface PresetEntry {
  kind: EntrypointKind;
  /** What a person would call this entry: a URL, `controller/action`, a job name. */
  label: string;
  confidence: 'typed' | 'name-match';
}

export interface PresetContext {
  source: CodegraphSource;
  rules?: RulesEngine;
  options: EntrypointOptions;
}

export interface PresetBinding {
  iface: string;
  impl: string;
  site: string;
}

export interface PresetAttachment {
  owner: string;
  behavior: string;
  site: string;
}

export interface CodePreset {
  name: string;
  /** `$obj->x` reaches a non-static `getX()`. */
  magicAccess: boolean;
  /** A name inside a query array is the class's column. */
  queryStrings: boolean;
  /** Entry-point conventions of this deployment, preset defaults with project overrides. */
  options: EntrypointOptions;
  /** How this framework enters the application, from a class or an action method. */
  classify(root: NodeLite, ctx: PresetContext): PresetEntry | undefined;
  /** Container bindings the framework's registrars declare. */
  bindings(ctx: PresetContext): PresetBinding[];
  /** Behaviours attached to classes. */
  behaviors(ctx: PresetContext): PresetAttachment[];
  /** Event wiring the framework declares, as `emitter-site → handler` facts. */
  events(ctx: PresetContext): Array<{ behavior: string; handler: string; site: string }>;
  /**
   * Wiring the framework attaches to a class from outside — the handlers an impact map cannot see
   * because nothing in the class mentions them.
   */
  lifecycle(ctx: PresetContext, owner: string): PresetLifecycleAttachment[];
  /** How a reader finds that wiring by hand, in this framework's own terms. */
  lifecycleHint: string;
}

/** A handler attached to `owner` from outside, with the site that attaches it. */
export interface PresetLifecycleAttachment {
  name: string;
  site: string;
  handlers: string[];
}

const YII2_OPTIONS: EntrypointOptions = {
  entrypointDirs: [],
  cronFiles: [],
  jobBaseClasses: ['Job'],
  diRegistrars: ['DiModule.php'],
  jobMethod: 'execute',
};

/** Project overrides on top of the preset defaults. */
export function entrypointOptions(rules?: CodeRules): EntrypointOptions {
  return {
    entrypointDirs: rules?.entrypointDirs ?? YII2_OPTIONS.entrypointDirs,
    cronFiles: rules?.cronFiles ?? YII2_OPTIONS.cronFiles,
    jobBaseClasses: rules?.jobBaseClasses ?? YII2_OPTIONS.jobBaseClasses,
    diRegistrars: rules?.diRegistrars ?? YII2_OPTIONS.diRegistrars,
    jobMethod: rules?.jobMethod ?? YII2_OPTIONS.jobMethod,
  };
}

const CONTROLLER_PATH = /(^|\/)(?:modules\/([^/]+)\/)?controllers\/([A-Za-z0-9_]+)Controller\.php$/;

/** `Billing` → `billing`, `AmoCrm` → `amo-crm`. */
export function kebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase();
}

/** `actionExecuteForDebts` → `execute-for-debts`; not an action → undefined. */
export function actionId(methodName: string): string | undefined {
  const match = /^action([A-Z].*)$/.exec(methodName);
  return match ? kebab(match[1]!) : undefined;
}

function withOptions(options: EntrypointOptions): CodePreset {
  return {
    name: 'yii2',
    magicAccess: true,
    queryStrings: true,
    options,

    classify(root, ctx) {
      const path = root.filePath;
      const options = ctx.options;
      const isMethod = root.kind === 'method' || root.kind === 'function';
      const action = isMethod ? actionId(root.name) : undefined;

      // A directory of entry surfaces (`hook/`, `commands/`) makes its *handlers* entrypoints; a model
      // that happens to live next to them is not one.
      if (isMethod && options.entrypointDirs.some((dir) => path.startsWith(dir))) {
        return { kind: 'webhook', label: `${path}::${root.name}`, confidence: 'typed' };
      }
      const controller = CONTROLLER_PATH.exec(path);
      if (controller && action) {
        const module = controller[2] ? kebab(controller[2]) : '';
        const console = /(^|\/)console\//.test(path);
        const tail = [module, kebab(controller[3]!), action].filter(Boolean).join('/');
        return console
          ? { kind: 'console', label: tail, confidence: 'typed' }
          : { kind: 'route', label: `/${tail}`, confidence: 'typed' };
      }
      if (!isMethod) {
        const job = options.jobBaseClasses.some((base) => root.name.endsWith(base) || base === root.name);
        if (job) return { kind: 'job', label: root.name, confidence: 'typed' };
      }
      if (isMethod && root.name === options.jobMethod) {
        const owner = ctx.source.structure().ownerByNode.get(root.id);
        const ownerNode = owner ? ctx.source.structure().byId.get(owner) : undefined;
        if (ownerNode && options.jobBaseClasses.some((base) => ownerNode.name.endsWith(base))) {
          return { kind: 'job', label: ownerNode.name, confidence: 'typed' };
        }
      }
      return undefined;
    },

    bindings(ctx) {
      return (ctx.rules?.facts(['binding']) ?? []).flatMap((row) => {
        const fact = row.fact;
        return fact.k === 'binding' ? [{ iface: fact.iface, impl: fact.impl, site: `${row.path}:${fact.line}` }] : [];
      });
    },

    behaviors(ctx) {
      return (ctx.rules?.facts(['behavior']) ?? []).flatMap((row) => {
        const fact = row.fact;
        return fact.k === 'behavior' ? [{ owner: fact.owner, behavior: fact.behavior, site: `${row.path}:${fact.line}` }] : [];
      });
    },

    events(ctx) {
      return (ctx.rules?.facts(['event']) ?? []).flatMap((row) => {
        const fact = row.fact;
        return fact.k === 'event' ? [{ behavior: fact.behavior, handler: fact.handler, site: `${row.path}:${fact.line}` }] : [];
      });
    },

    lifecycleHint: 'ищите behaviours( в файле класса',
    lifecycle(ctx, owner) {
      const attached = (ctx.rules?.facts(['behavior']) ?? []).flatMap((row) => {
        const fact = row.fact;
        return fact.k === 'behavior' && fact.owner === owner ? [{ name: fact.behavior, site: `${row.path}:${fact.line}`, handlers: [] as string[] }] : [];
      });
      const handlers = (ctx.rules?.facts(['event']) ?? []).flatMap((row) => (row.fact.k === 'event' ? [{ behavior: row.fact.behavior, handler: row.fact.handler }] : []));
      for (const behaviour of attached) behaviour.handlers = handlers.filter((h) => h.behavior === behaviour.name).map((h) => h.handler);
      return attached;
    },
  };
}

const PRESETS: Record<string, (options: EntrypointOptions) => CodePreset> = {
  yii2: withOptions,
};

/** The preset a project turned on, with its options; a project without one gets the core only. */
export function presetFor(rules?: CodeRules): CodePreset | undefined {
  const factory = rules?.preset ? PRESETS[rules.preset] : undefined;
  return factory ? factory(entrypointOptions(rules)) : undefined;
}

/** Every preset a project may name — the extension point documented in the README. */
export function presetNames(): string[] {
  return Object.keys(PRESETS);
}
