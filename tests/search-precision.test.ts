import { describe, it, expect, afterEach } from 'vitest';
import { hybridSearch, filterVectorByLead, promoteExactMatches } from '../src/search/index.js';
import type { VectorSearchAdapter } from '../src/search/index.js';

type Doc = { id: string };

/** Cosines on a high shared baseline, like a real encoder: noise ~0.62-0.69. */
function corpus(n: number) {
  return Array.from({ length: n }, (_, i) => ({ id: `d${i}`, text: `document number ${i} about topic ${i % 7}`, item: { id: `d${i}` } }));
}
function adapterFrom(scores: (id: string) => number): VectorSearchAdapter<Doc> {
  return {
    search: async (_q, items, opts) =>
      items.map((it) => ({ id: it.id, score: scores(it.id), item: it.item })).sort((a, b) => b.score - a.score).slice(0, opts?.limit ?? 20),
  };
}
const flatNoise = (id: string) => 0.62 + (Number(id.slice(1)) % 10) * 0.007;

describe('vector lead filter', () => {
  afterEach(() => { delete process.env.VECTOR_MIN_LEAD; });

  it('drops every vector hit when nothing stands out from the baseline (gibberish query)', async () => {
    const items = corpus(200);
    const results = await hybridSearch('zzqx', items, { limit: 50, vectorAdapter: adapterFrom(flatNoise) });
    expect(results).toEqual([]);
  });

  it('keeps a semantic hit that leads the baseline, even with no shared words', async () => {
    const items = corpus(200);
    const results = await hybridSearch('zzqx', items, { limit: 50, vectorAdapter: adapterFrom((id) => (id === 'd42' ? 0.8 : flatNoise(id))) });
    expect(results.map((r) => r.id)).toEqual(['d42']);
  });

  it('skips the rule on small pools, where the mean is not a baseline', () => {
    const scored = [{ id: 'a', score: 0.9, item: {} }, { id: 'b', score: 0.8, item: {} }];
    expect(filterVectorByLead(scored, scored.length)).toHaveLength(2);
  });

  it('VECTOR_MIN_LEAD=0 disables the rule', async () => {
    process.env.VECTOR_MIN_LEAD = '0';
    const items = corpus(100);
    const results = await hybridSearch('zzqx', items, { limit: 10, vectorAdapter: adapterFrom(flatNoise) });
    expect(results).toHaveLength(10);
  });
});

describe('identifier-only queries', () => {
  const items = [
    { id: 'a', text: 'fix for DEV-7581 curl errno', item: { id: 'a' } },
    { id: 'b', text: 'unrelated DEV-1234 note', item: { id: 'b' } },
    { id: 'c', text: 'another DEV-9999 entry', item: { id: 'c' } },
  ];
  const ranked = items.map((it, i) => ({ id: it.id, score: 1 - i * 0.1, item: it.item }));

  it('returns only documents containing the identifier', () => {
    expect(promoteExactMatches('DEV-7581', items, ranked, 10).map((r) => r.id)).toEqual(['a']);
  });

  it('keeps neighbours when the query has words besides the identifier', () => {
    expect(promoteExactMatches('DEV-7581 curl timeout', items, ranked, 10).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('operator instructions (MCP_INSTRUCTIONS_FILE)', () => {
  afterEach(() => { delete process.env.MCP_INSTRUCTIONS_FILE; delete process.env.MCP_INSTRUCTIONS_CATALOG; });

  it('puts the operator file before the generated block', async () => {
    const { buildServerInstructions } = await import('../src/core/server-instructions.js');
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'instr-')), 'i.md');
    fs.writeFileSync(file, 'Projects: alb — facts.');
    process.env.MCP_INSTRUCTIONS_FILE = file;
    const text = buildServerInstructions([{ name: 'tasks_list' }]);
    expect(text.startsWith('Projects: alb — facts.\n\nmcp-task-knowledge: 1 tools')).toBe(true);
  });

  it('shortens the tool catalog to one line with MCP_INSTRUCTIONS_CATALOG=brief', async () => {
    const { buildServerInstructions } = await import('../src/core/server-instructions.js');
    const tools = [{ name: 'tasks_list' }, { name: 'knowledge_get' }];
    const full = buildServerInstructions(tools);
    process.env.MCP_INSTRUCTIONS_CATALOG = 'brief';
    const brief = buildServerInstructions(tools);
    expect(brief.split('\n')).toHaveLength(1);
    expect(brief).toContain('tools_list');
    expect(full.split('\n').length).toBeGreaterThan(1);
  });

  it('ignores a missing file', async () => {
    const { buildServerInstructions } = await import('../src/core/server-instructions.js');
    process.env.MCP_INSTRUCTIONS_FILE = '/nonexistent/instructions.md';
    expect(buildServerInstructions([{ name: 'tasks_list' }])).not.toContain('\n\n');
  });
});
