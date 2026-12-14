import { z } from 'zod/v3';
import type { ServerContext } from './context.js';
import path from 'node:path';
import { DATA_DIR, resolveProject } from '../config.js';
import { readProjectMetadata } from '../projects.js';
import { okJson, okText, errWith } from '../utils/respond.js';
import { CodeIndexRegistry, type CodeIndex } from '../code/code-index.js';
import type { CodeSymbol } from '../code/codegraph-source.js';
import type { VectorSearchAdapter } from '../search/index.js';
import { runHierarchy, runSearch, runUsages } from '../code/tool-actions.js';
import type { CodeIndexBrief } from '../code/code-index.js';
import { codeFormatDefault, egressSafe, renderBrief, renderFlow, renderGeneric, renderSearch, renderUsages } from '../code/code-text.js';

/**
 * `code` collection tools. A project opts in with `project_update {codegraph: {path}}` pointing at its
 * codegraph database; search then fuses codegraph's FTS with our vectors keyed by node id.
 *
 * One question — one tool. The modes used to be an enum on one tool, and in the 2026-12-12
 * measurement agents never reached it; a model picks a tool by its name.
 */
export function registerCodeTools(ctx: ServerContext): void {
  const registry = new CodeIndexRegistry(
    async () => (await ctx.ensureVectorAdapter()) as VectorSearchAdapter<CodeSymbol> | undefined,
    path.join(DATA_DIR, '.code-vectors'),
  );

  async function indexFor(project: string | undefined) {
    const prj = resolveProject(project);
    const config = (await readProjectMetadata(prj))?.codegraph;
    if (!config?.path) {
      return {
        prj,
        problem: `project '${prj}' has no codegraph source; set it with project_update {codegraph: {path: "<repo>/.codegraph/codegraph.db"}}`,
      };
    }
    const index = registry.get(prj, config);
    if (!index.available()) return { prj, problem: `codegraph database not found: ${config.path}` };
    const missing = index.schemaProblems();
    if (missing.length) {
      return { prj, problem: `codegraph schema is not compatible (missing ${missing.join(', ')}); check the codegraph version` };
    }
    return { prj, index };
  }

  /**
   * One project guard for every code tool: same resolution, same errors, same status, same two faces.
   *
   * The status block used to ride on every answer — nine kilobytes of rules components and LSP
   * internals per call — so the tools report one line and take `verbose: true` for the cabinet.
   * `format` picks the face: `text` is what the model reads, `json` the same answer as an object.
   */
  async function withIndex<T extends object>(
    project: string | undefined,
    work: (prj: string, index: CodeIndex) => Promise<T>,
    options: { verbose?: boolean; format?: 'text' | 'json'; text?: (payload: Record<string, unknown>) => string } = {},
  ) {
    const { prj, index, problem } = await indexFor(project);
    if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
    const payload = (await work(prj, index)) as Record<string, unknown>;
    const status = options.verbose ? index.status() : index.briefStatus();
    const data = { project: prj, ...payload, status };
    if ((options.format ?? codeFormatDefault()) === 'json') return okJson(data);
    const render = options.text ?? renderGeneric;
    return okText(egressSafe([ `${render(payload)}`, '', `status: ${renderBrief(status as CodeIndexBrief)}` ].join('\n')), data);
  }

  const projectArg = z.string().optional().describe('Project key; defaults to the current project');
  const formatArg = z
    .enum(['text', 'json'])
    .optional()
    .describe('`text` (default) is the compact answer for a model; `json` is the same data as an object');
  const verboseArg = z
    .boolean()
    .optional()
    .describe('Full status block (rules components, LSP internals, typed provenance) instead of the one-line summary');
  const limitArg = (fallback: number) =>
    z.number().int().min(1).max(500).optional().describe(`Maximum results (default ${fallback})`);
  const namespaceArg = z
    .string()
    .optional()
    .describe("Namespace prefix/suffix to pick between namesakes, e.g. 'common\\\\models\\\\wl\\\\billing\\\\type'");
  const bodyArgs = {
    include_body: z
      .enum(['none', 'head', 'full'])
      .optional()
      .describe('Read the source instead of opening the file: head = first lines, full = the element (a class is a skeleton)'),
    body_chars: z.number().int().min(100).max(200000).optional().describe('Character limit per element'),
    max_body_chars: z.number().int().min(0).max(1000000).optional().describe('Character budget for all bodies in the answer'),
  };

  ctx.server.registerTool(
    'code_search',
    {
      title: 'Code: find by meaning',
      description:
        'Where or how something is done, when you cannot name the symbol: finds code by meaning (RU or EN) over the project\'s codegraph index and its vectors. ' +
        'Each hit is file:line + symbol, with `usage {prod, tests, viaMagic, viaString, noProdUsage}` (noProdUsage = nothing in working code found it — verify by hand, it is not a dead-code proof). ' +
        'Add `include_body:"full"` to read the source instead of opening the file (a class comes back as a skeleton). Hits are candidates: with an exact name use codegraph_explore. ' +
        'A long question dilutes the lexical channel, so pass its aspects as a batch — `query: ["смена владельца workspace ownerId", "шардинг workspace ownerId shardId", "кеш workspace ownerId"]` — and one merged answer comes back. ' +
        "Example: {project:'alb', query:'where a card is charged', include_body:'head'}.",
      inputSchema: {
        project: projectArg,
        query: z
          .union([z.string().min(1), z.array(z.string().min(1)).min(1).max(10)])
          .describe('What to look for (any language), or a batch of short aspect-level queries fused into one answer (max 10)'),
        limit: limitArg(20),
        ...bodyArgs,
        usage: z.boolean().optional().describe('Annotate hits with working-code usage (default true)'),
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, limit, include_body, body_chars, max_body_chars, usage, format, verbose }: {
      project?: string;
      query: string | string[];
      limit?: number;
      include_body?: 'none' | 'head' | 'full';
      body_chars?: number;
      max_body_chars?: number;
      usage?: boolean;
      format?: 'text' | 'json';
      verbose?: boolean;
    }) =>
      withIndex(project, async (_prj, index) =>
        runSearch(index, {
          query,
          limit,
          includeBody: include_body,
          bodyChars: body_chars,
          maxBodyChars: max_body_chars,
          usage,
        }),
        { format, verbose, text: renderSearch }),
  );

  ctx.server.registerTool(
    'code_usages',
    {
      title: 'Code: who reads or calls it (impact)',
      description:
        'Start here: the complete impact map of a class or a member; check every group, then grep for what the map lists as out of scope. ' +
        'Give the exact target: `Workspace` (a class → who calls into it) or `Workspace.ownerId` / `Workspace::getOwner` (a member → every place that reads the field, the relation it stands for, the accessor, or names it in a query). ' +
        'The default answer is the map: groups by what the place does (write, condition, db-query, relation, argument, read), inside a group by directory, one line per method with its lines, each place `typed` (the receiver type is resolved), `via-relation` (the chain reaches the class through a declared relation) or `name-only`. ' +
        'Homonyms — array keys, case labels, string literals of another entity — are counted apart in `other`, not listed. ' +
        'Read one group with `group`, take every row with `view:"full"` (file:line, prod and tests apart). ' +
        'Add `include_body:"head"` to get the source of the methods it points at (strongest places first, budgeted) instead of opening those files. ' +
        "Example: {project:'alb', query:'Workspace.ownerId'}.",
      inputSchema: {
        project: projectArg,
        query: z.string().min(1).describe('Class or Class.member / Class::method'),
        limit: limitArg(100),
        namespace: namespaceArg,
        tests: z.boolean().optional().describe('Include the tests block as its own list (default true)'),
        seeds: z.number().int().min(1).max(100).optional().describe('class target: size of the core found by meaning (default 20)'),
        view: z.enum(['map', 'full']).optional().describe('`map` (default) is the grouped impact map; `full` is every file:line row'),
        group: z.string().optional().describe('Details of one map group: `write` or `write@api/modules/credentials`'),
        ...bodyArgs,
        offset: z.number().int().min(0).optional().describe('Method page offset inside `group`'),
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, limit, namespace, tests, seeds, view, group, offset, include_body, body_chars, max_body_chars, format, verbose }: {
      project?: string;
      query: string;
      limit?: number;
      namespace?: string;
      tests?: boolean;
      seeds?: number;
      view?: 'map' | 'full';
      group?: string;
      offset?: number;
      include_body?: 'none' | 'head' | 'full';
      body_chars?: number;
      max_body_chars?: number;
      format?: 'text' | 'json';
      verbose?: boolean;
    }) =>
      withIndex(project, async (_prj, index) =>
        runUsages(index, {
          query,
          limit,
          namespace,
          tests,
          seeds,
          view: view ?? 'map',
          group,
          offset,
          includeBody: include_body,
          bodyChars: body_chars,
          maxBodyChars: max_body_chars,
        }),
        { format, verbose, text: renderUsages }),
  );

  ctx.server.registerTool(
    'code_path',
    {
      title: 'Code: what happens next (the flow)',
      description:
        'The flow: given an entry point, what it calls, step by step — the shape of a "how does a request get processed" question that a map cannot answer. ' +
        'Walks codegraph `calls` edges breadth-first and prints up to `limit` paths; a hop that crosses a queue, a job or an event is marked `async`, and a hop with no outgoing calls is reported as the end of what the index knows (DI, string dispatch and events are not guessed). ' +
        'Give `to` to stop at a target and check whether the entry reaches it. ' +
        "Example: {project:'alb', from:'DefaultController::_hook', depth:6} or {from:'HookController::actionHookV2', to:'BundleRunner'}.",
      inputSchema: {
        project: projectArg,
        from: z.string().min(1).describe('Entry point: Class or Class::method'),
        to: z.string().optional().describe('Optional target: the walk stops when it is reached'),
        depth: z.number().int().min(1).max(12).optional().describe('How many call hops to walk (default 6)'),
        limit: z.number().int().min(1).max(10).optional().describe('How many paths to print (default 3)'),
        namespace: namespaceArg,
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, from, to, depth, limit, namespace, format, verbose }: {
      project?: string;
      from: string;
      to?: string;
      depth?: number;
      limit?: number;
      namespace?: string;
      format?: 'text' | 'json';
      verbose?: boolean;
    }) =>
      withIndex(project, async (_prj, index) => index.flow(from, { to, depth, limit, namespace }), {
        format,
        verbose,
        text: renderFlow,
      }),
  );

  ctx.server.registerTool(
    'code_hierarchy',
    {
      title: 'Code: implementations and subclasses',
      description:
        'Who implements, extends or attaches X: the inheritance closure over codegraph\'s extends/implements (and traits/mixins where the language has them), transitively up to `depth`, with the depth of each class. ' +
        'A shared short name comes back as `ambiguous` with the candidates instead of merging two namespaces; `truncated` says deeper levels exist. ' +
        "Example: {project:'alb', query:'common\\\\models\\\\wl\\\\billing\\\\type\\\\AbstractType', depth:3}.",
      inputSchema: {
        project: projectArg,
        query: z.string().min(1).describe('Class or interface, short or fully qualified'),
        depth: z.number().int().min(1).max(20).optional().describe('How many inheritance levels to walk (default 10)'),
        limit: limitArg(50),
        namespace: namespaceArg,
        ...bodyArgs,
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, depth, limit, namespace, include_body, body_chars, max_body_chars, format, verbose }: {
      project?: string;
      query: string;
      depth?: number;
      limit?: number;
      namespace?: string;
      include_body?: 'none' | 'head' | 'full';
      body_chars?: number;
      max_body_chars?: number;
      format?: 'text' | 'json';
      verbose?: boolean;
    }) =>
      withIndex(project, async (_prj, index) =>
        runHierarchy(index, {
          query,
          depth,
          limit,
          namespace,
          includeBody: include_body,
          bodyChars: body_chars,
          maxBodyChars: max_body_chars,
        }),
        { format, verbose }),
  );

  ctx.server.registerTool(
    'code_entrypoints',
    {
      title: 'Code: where it runs from',
      description:
        'Where and when this code runs: walks up the call graph from a method or class to a root and says what kind of root it is — web route (a controller action and its URL), console command, cron, queued job, webhook handler, bin script or main(). ' +
        'Answers with the path root → … → target, each step `file:line`, and which recognizer claimed it (`route-nodes`, `preset:yii2`, `universal:*`); when nothing calls it, says so and returns the last link instead of guessing. ' +
        "Example: {project:'alb', query:'Payment::processNewQueue'}.",
      inputSchema: {
        project: projectArg,
        query: z.string().min(1).describe('Class or Class::method'),
        depth: z.number().int().min(1).max(20).optional().describe('How far to walk up (default 8)'),
        limit: limitArg(20),
        namespace: namespaceArg,
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, depth, limit, namespace, format, verbose }: { project?: string; query: string; depth?: number; limit?: number; namespace?: string; format?: 'text' | 'json'; verbose?: boolean }) =>
      withIndex(project, async (_prj, index) => index.entrypoints(query, { depth, limit, namespace }), { format, verbose }),
  );

  ctx.server.registerTool(
    'code_events',
    {
      title: 'Code: events — who fires, who listens',
      description:
        'Who fires an event and who listens: give `Class` (everything that reacts when it saves), `Class::EVENT_X`, or a bare event name. ' +
        "Listeners come from behaviour attachments and their events() map plus on('name', …) in code; emitters from the event constant's references and emit/trigger('name') — each place names the recognizer that found it (`preset:yii2` is typed, `universal:emit-on` is name-match). " +
        "Example: {project:'alb', query:'Workspace::EVENT_AFTER_UPDATE'}.",
      inputSchema: {
        project: projectArg,
        query: z.string().min(1).describe('Class, Class::EVENT_X or an event name'),
        event: z.string().optional().describe('Event name when the query is just the class'),
        limit: limitArg(50),
        namespace: namespaceArg,
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, event, limit, namespace, format, verbose }: { project?: string; query: string; event?: string; limit?: number; namespace?: string; format?: 'text' | 'json'; verbose?: boolean }) =>
      withIndex(project, async (_prj, index) => index.events(query, { event, limit, namespace }), { format, verbose }),
  );

  ctx.server.registerTool(
    'search_code',
    {
      title: 'Search Code (deprecated alias)',
      description:
        'Deprecated: use code_search (find by meaning), code_usages (impact — who reads or calls X) or code_hierarchy (implementations). ' +
        'Kept for compatibility and every old parameter still works: `relation` callers | descendants | members dispatches to the same code paths.',
      inputSchema: {
        project: projectArg,
        query: z.string().min(1),
        limit: limitArg(20),
        relation: z.enum(['callers', 'descendants', 'members']).optional(),
        seeds: z.number().int().min(1).max(100).optional(),
        depth: z.number().int().min(1).max(20).optional(),
        namespace: namespaceArg,
        ...bodyArgs,
        usage: z.boolean().optional(),
        format: formatArg,
        verbose: verboseArg,
      },
    },
    async ({ project, query, limit, relation, seeds, depth, namespace, include_body, body_chars, max_body_chars, usage, format, verbose }: {
      project?: string;
      query: string;
      limit?: number;
      relation?: 'callers' | 'descendants' | 'members';
      seeds?: number;
      depth?: number;
      namespace?: string;
      include_body?: 'none' | 'head' | 'full';
      body_chars?: number;
      max_body_chars?: number;
      usage?: boolean;
      format?: 'text' | 'json';
      verbose?: boolean;
    }) =>
      withIndex(project, async (_prj, index) => {
        if (relation === 'descendants') {
          return { relation, ...(await runHierarchy(index, { query, depth, limit: limit ?? 50, namespace, includeBody: include_body, bodyChars: body_chars, maxBodyChars: max_body_chars })) };
        }
        if (relation === 'callers' || relation === 'members') {
          return { relation, ...(await runUsages(index, { query, limit: limit ?? (relation === 'members' ? 100 : 20), namespace, seeds })) };
        }
        const answer = await runSearch(index, { query, limit: limit ?? 20, includeBody: include_body, bodyChars: body_chars, maxBodyChars: max_body_chars, usage });
        return { bodyMode: answer.bodyMode, hits: answer.hits };
      }, { format, verbose, text: renderSearch }),
  );

  ctx.server.registerTool(
    'code_typed_refresh',
    {
      title: 'Code: refine call types (PHPStan)',
      description:
        'Runs the configured typed resolver over the project and stores the edges it resolves: the receiver class of each call site, with provenance (native signature, inferred from code, or phpdoc only). The analyser runs outside the repository and the repository is read only. Returns the provider state, the edge counts by provenance and how long the run took. ' +
        "Example: {project:'alb'}.",
      inputSchema: { project: projectArg, format: formatArg, verbose: verboseArg },
    },
    async ({ project, format, verbose }: { project?: string; format?: 'text' | 'json'; verbose?: boolean }) =>
      withIndex(project, async (_prj, index) => ({ typed: await index.refreshTyped() }), { format, verbose }),
  );

  ctx.server.registerTool(
    'code_status',
    {
      title: 'Code Index Status',
      description:
        'State of the project code collection: symbols known from codegraph, symbols with vectors, pending, percent, encoding rate (symbols/s) and ETA, last sync.',
      inputSchema: { project: projectArg, format: formatArg },
    },
    async ({ project, format }: { project?: string; format?: 'text' | 'json' }) => {
      const { prj, index, problem } = await indexFor(project);
      if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
      await index.sync();
      const status = index.status();
      // This tool is the cabinet: the one-line summary lives in every other answer.
      if ((format ?? codeFormatDefault()) === 'json') return okJson({ project: prj, ...status });
      return okText([`${renderBrief(index.briefStatus())}`, ...renderGeneric({ ...status, rules: status.rules ? { ...status.rules, components: status.rules.components.length } : undefined })].join('\n'), { project: prj, ...status });
    },
  );
}
