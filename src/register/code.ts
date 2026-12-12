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
        "Answers a question about the project's code: codegraph's symbol index and FTS fused with semantic vectors, plus the graph's own calls / extends / member edges. Pick the mode by the question, not by habit:\n\n" +
        "- 'how does X work / where is X done', no exact identifier → `{query}` (by meaning; RU or EN). Prefer it over grep when you cannot name the symbol.\n" +
        "- 'what breaks if X changes / who reads field X / who calls X' → `{relation:'members', query:'Workspace.ownerId'}`: every place that touches the member, file:line with a snippet, prod and tests apart. It resolves `Class.member`, `Class::method` or a fully qualified name, widens the member to the family Yii2 means (`ownerId` ↔ relation `owner`), and covers `->x`, `getX()` calls, quoted column names in where/select/orderBy, and `with('x')` / `joinWith('x')`. Each place is `typed` (the receiver's type is known) or `name-only` (only the name matched — may be another class with the same field, so it is flagged, not dropped). Use this instead of grep for impact analysis.\n" +
        "- 'which classes implement / extend X' → `{relation:'descendants', query:'Full\\\\Name'}`: transitive over extends/implements up to `depth`; a shared short name comes back as `ambiguous` with candidates instead of merging namespaces.\n" +
        "- 'who uses this class or service (by calls)' → `{relation:'callers'}`: call sites lifted to their owners, ranked by how much the query asked about each seed and how rare it is; `total` counts before `limit`, `hubs` names seeds used from everywhere.\n" +
        "- the exact name is known and you need the source and the call path → codegraph_explore.\n" +
        "Hits are candidates, not facts: `calledBy` is the number of calls codegraph sees into the element (0 = dead code, or a call through an interface, DI, routing or a class-name string), and every hit of a plain search carries `usage: {prod, tests, viaMagic, viaString, noProdUsage}` — call sites and references from working code, Yii2 magic property access (`$obj->x` reaching a non-static `getX()`, views included), the name quoted in code (`[$obj, 'getX']`, `call_user_func`, `rules()`, `on(...)`). `noProdUsage: true` means nothing in working code was found: verify by hand, it is not a verdict (codegraph sees calls, not DI bindings, and a static accessor is never reached through `->x`); turn the annotation off with `usage: false`.\n" +
        "Parameters: `project`, `query`, `relation` (callers | descendants | members), `limit`, `namespace` (descendants/members: pick between namesakes), `depth` (descendants, default 10), `seeds` (callers, size of the core), `include_body` (none | head | full — read the source instead of opening the file; a class in full is a skeleton: declaration, member signatures, and bodies only of the members that are hits), `body_chars` / `max_body_chars` (per element / per answer).\n" +
        "Example: `search_code {project:'alb', relation:'members', query:'Workspace.ownerId'}`.",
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
