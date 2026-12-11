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
        'Works across languages (a Russian question finds English code). Returns symbols with file:line; read the code itself with codegraph or the file.',
      inputSchema: {
        project: z.string().optional(),
        query: z.string().min(1),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ project, query, limit }: { project?: string; query: string; limit?: number }) => {
      const { prj, index, problem } = await indexFor(project);
      if (!index) return errWith({ message: problem!, code: 'CODE_SOURCE_MISSING' });
      const hits = await index.search(query, limit ?? 20);
      return ok({ project: prj, hits, status: index.status() });
    },
  );

  ctx.server.registerTool(
    'code_status',
    {
      title: 'Code Index Status',
      description: 'State of the project code collection: symbols known from codegraph, symbols with vectors, last sync.',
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
