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
        "Prefer it over grep when the question has no exact identifier to grep for (a Russian description, a concept); with an exact name, go straight to codegraph_explore. " +
        "relation='callers' answers \"who uses X\": finds X by meaning, then returns the classes and functions that call into it. Each seed weighs by how much the query asked about it and how rare it is (`seeds[].weight`), so a class used from everywhere does not crowd the list; a class the query names (`Workspace`) keeps full weight. `total` is the number of callers before `limit`; `hubs` marks seeds used more widely than the hub threshold — for those the answer lists the top, not everyone (codegraph sees direct calls, not calls through interfaces or DI).",
      inputSchema: {
        project: z.string().optional(),
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
        relation: z.enum(['callers']).optional().describe("'callers': return who uses what the query describes"),
        seeds: z.number().int().min(1).max(100).optional().describe('callers: size of the core found by meaning (default 20)'),
      },
    },
    async ({ project, query, limit, relation, seeds }: { project?: string; query: string; limit?: number; relation?: 'callers'; seeds?: number }) => {
      const { prj, index, problem } = await indexFor(project);
      if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
      if (relation === 'callers') {
        const result = await index.callers(query, limit ?? 20, seeds ?? 20);
        return ok({ project: prj, relation, ...result, status: index.status() });
      }
      const hits = await index.search(query, limit ?? 20);
      return ok({ project: prj, hits, status: index.status() });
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
