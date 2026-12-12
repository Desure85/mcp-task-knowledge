import { z } from 'zod/v3';
import type { ServerContext } from './context.js';
import path from 'node:path';
import { DATA_DIR, resolveProject } from '../config.js';
import { readProjectMetadata } from '../projects.js';
import { ok, errWith } from '../utils/respond.js';
import { CodeIndexRegistry } from '../code/code-index.js';
import type { CodeSymbol } from '../code/codegraph-source.js';
import type { VectorSearchAdapter } from '../search/index.js';

/**
 * `code` collection tools. A project opts in with `project_update {codegraph: {path}}` pointing at
 * its codegraph database; search then fuses codegraph's FTS with our vectors keyed by node id.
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
      return { prj, problem: `project '${prj}' has no codegraph source; set it with project_update {codegraph: {path: "<repo>/.codegraph/codegraph.db"}}` };
    }
    const index = registry.get(prj, config);
    if (!index.available()) return { prj, problem: `codegraph database not found: ${config.path}` };
    const missing = index.schemaProblems();
    if (missing.length) return { prj, problem: `codegraph schema is not compatible (missing ${missing.join(', ')}); check the codegraph version` };
    return { prj, index };
  }

  ctx.server.registerTool(
    'search_code',
    {
      title: 'Search Code',
      description:
        "Search the project's code by meaning and by name: codegraph's symbol index (names, qualified names, docstrings) fused with semantic vectors of each symbol. " +
        'Works across languages (a Russian question finds English code). Returns symbols with file:line; top hits carry `related` graph neighbours. ' +
        'Hits are candidates, not facts: code found by meaning may be dead, legacy or a helper next to the real mechanism. Before concluding, confirm each one with codegraph_explore (who calls it, is it the current path). ' +
        '`calledBy` is the number of calls codegraph sees into the element; 0 means dead code or a call through an interface, DI, routing or a class-name string. ' +
        'Prefer it over grep when the question has no exact identifier to grep for (a Russian description, a concept); with an exact name, go straight to codegraph_explore. ' +
        "For a question about HOW something works, add `include_body: 'head'` (orientation) or `'full'` (the implementation, budgeted per element and per answer, cut at a line boundary with `nextFrom` where to continue) — the bodies are why you would otherwise open thirty files. " +
        "For 'what are the implementations / subclasses of X', use `relation: 'descendants'`: it resolves the class name namespace-aware (namesakes come back as `ambiguous` with candidates, never merged), walks codegraph's extends/implements edges transitively up to `depth`, and reports `truncated` when deeper ones exist. " +
        'relation=\'callers\' answers "who uses X": finds X by meaning, then returns the classes and functions that call into it. Each seed weighs by how much the query asked about it and how rare it is (`seeds[].weight`), so a class used from everywhere does not crowd the list; a class the query names (`Workspace`) keeps full weight. `total` is the number of callers before `limit`; `hubs` marks seeds used more widely than the hub threshold — for those the answer lists the top, not everyone (codegraph sees direct calls, not calls through interfaces or DI). ' +
        "Note that 'who uses X' is calls, not inheritance: a subclass that only overrides methods has no call edge, so ask for `descendants` to see it. " +
        "Every hit also carries `usage: {prod, tests, viaMagic, viaString, noProdUsage}` (turn it off with `usage: false`): call sites and references from working code, Yii2 magic property access (`$obj->x` reaching a non-static `getX()`, views included) and the name quoted in code (`[$obj, 'getX']`, `call_user_func`, `rules()`, `on(...)`). `noProdUsage: true` means nothing in working code was found — treat it as 'проверь вручную', not as dead code: codegraph sees calls, not DI bindings, and a static accessor is never reached through `->x`. " +
        "For impact — \"what breaks if I change this field/relation\" — use `relation: 'members'`: `search_code {relation:'members', query:'Workspace.ownerId'}` lists every place that touches the member (its relation and key count as one family), file:line with a snippet, prod and tests apart, each marked `typed` (the receiver's type is known) or `name-only` (only the name matched, may be another class).",
      inputSchema: {
        project: z.string().optional(),
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        relation: z
          .enum(['callers', 'descendants', 'members'])
          .optional()
          .describe(
            "'callers': who calls into the topic; 'descendants': classes that extend/implement the named class or interface, transitively",
          ),
        seeds: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('callers: size of the core found by meaning (default 20)'),
        include_body: z
          .enum(['none', 'head', 'full'])
          .optional()
          .describe(
            'none (default): hit locations only; head: the first lines of each element; full: the element source within the budgets (a class is a skeleton: declaration + member signatures + bodies of the members that are hits)',
          ),
        body_chars: z
          .number()
          .int()
          .min(100)
          .max(200000)
          .optional()
          .describe('include_body: character limit per element (default 800 for head, 4000 for full)'),
        max_body_chars: z
          .number()
          .int()
          .min(0)
          .max(1000000)
          .optional()
          .describe(
            'include_body: character budget for all bodies in the answer (default 8000 for head, 20000 for full)',
          ),
        depth: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('descendants: how many inheritance levels to walk (default 10; truncated=true when more exist)'),
        namespace: z
          .string()
          .optional()
          .describe(
            "descendants: namespace prefix/suffix to pick between namesakes, e.g. 'common\\\\models\\\\wl\\\\billing\\\\type'",
          ),
        usage: z
          .boolean()
          .optional()
          .describe(
            'search hits: annotate each with prod/tests call counts, Yii2 magic property access and string mentions (default true; false skips the source scan)',
          ),
      },
    },
    async ({
      project,
      query,
      limit,
      relation,
      seeds,
      include_body,
      body_chars,
      max_body_chars,
      depth,
      namespace,
      usage,
    }: {
      project?: string;
      query: string;
      limit?: number;
      relation?: 'callers' | 'descendants' | 'members';
      seeds?: number;
      include_body?: 'none' | 'head' | 'full';
      body_chars?: number;
      max_body_chars?: number;
      depth?: number;
      namespace?: string;
      usage?: boolean;
    }) => {
      const { prj, index, problem } = await indexFor(project);
      if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
      const bodyMode = include_body ?? 'none';
      if (relation === 'callers') {
        const result = await index.callers(query, limit ?? 20, seeds ?? 20);
        return ok({ project: prj, relation, ...result, status: index.status() });
      }
      if (relation === 'members') {
        const result = await index.members(query, { limit: limit ?? 100, namespace });
        return ok({ project: prj, relation, ...result, status: index.status() });
      }
      if (relation === 'descendants') {
        const result = await index.descendants(query, {
          depth: depth ?? 10,
          namespace,
          limit: limit ?? 50,
          includeBody: bodyMode,
          itemChars: body_chars,
          totalChars: max_body_chars,
        });
        return ok({ project: prj, relation, ...result, status: index.status() });
      }
      const hits = await index.search(query, limit ?? 20);
      index.attachBodies(hits, bodyMode, body_chars, max_body_chars);
      if (usage ?? true) index.attachUsage(hits);
      return ok({ project: prj, hits, bodyMode, status: index.status() });
    },
  );

  ctx.server.registerTool(
    'code_status',
    {
      title: 'Code Index Status',
      description: 'State of the project code collection: symbols known from codegraph, symbols with vectors, pending, percent, encoding rate (symbols/s) and ETA, last sync.',
      inputSchema: { project: z.string().optional() },
    },
    async ({ project }: { project?: string }) => {
      const { prj, index, problem } = await indexFor(project);
      if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
      await index.sync();
      return ok({ project: prj, ...index.status() });
    },
  );
}
