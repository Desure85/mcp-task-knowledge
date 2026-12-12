import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServerContext } from '../src/register/setup.js';
import { defaultRegistration } from '../src/core/app-container.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_SERVER_INSTRUCTION_LINES,
  buildServerInstructions,
  codeSection,
  serverInstructionsEnabled,
  setServerInstructions,
  toolDomains,
} from '../src/core/server-instructions.js';
import { codeCollectionProjects } from '../src/projects.js';
import { DATA_DIR } from '../src/config.js';

function lineCount(text: string): number {
  return text.split('\n').length;
}

describe('CM-03: generated server instructions', () => {
  it('honours MCP_INSTRUCTIONS=off for benchmarks', () => {
    delete process.env.MCP_INSTRUCTIONS;
    expect(serverInstructionsEnabled()).toBe(true);
    process.env.MCP_INSTRUCTIONS = 'off';
    expect(serverInstructionsEnabled()).toBe(false);
    delete process.env.MCP_INSTRUCTIONS;
  });

  it('derives domains and counts from tool names and keeps the protocol', () => {
    const tools = [
      { name: 'tasks_list' }, { name: 'tasks_create' }, { name: 'tasks_update' },
      { name: 'knowledge_list' }, { name: 'knowledge_get' },
      { name: 'memory_recall' },
      { name: 'tools_list' }, { name: 'tools_run' },
      { name: 'mcp.authenticate' },
    ];
    expect(toolDomains(tools)).toEqual([
      { domain: 'tasks', count: 3 },
      { domain: 'knowledge', count: 2 },
      { domain: 'tools', count: 2 },
      { domain: 'mcp', count: 1 },
      { domain: 'memory', count: 1 },
    ].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain)));
    const text = buildServerInstructions(tools);
    expect(text).toContain('tools_list');
    expect(text).toContain('tool_schema');
    expect(text).toContain('tools_run');
    expect(text).toContain('tools_batch');
    expect(text).toContain('tasks 3');
    expect(text).toContain('knowledge 2');
    expect(text).toContain('mcp 1');
    expect(lineCount(text)).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTION_LINES);
  });

  it('never exceeds 15 lines for a large registry', () => {
    const tools = Array.from({ length: 60 }, (_, index) => ({ name: `domain${index}_tool` }));
    const text = buildServerInstructions(tools);
    expect(lineCount(text)).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTION_LINES);
  });
});

describe('CM-03: the code section', () => {
  const tools = [
    { name: 'tasks_list' },
    { name: 'knowledge_list' },
    { name: 'search_knowledge' },
    { name: 'search_code' },
    { name: 'code_status' },
    { name: 'tools_list' },
  ];

  it('appears only when some project has a code collection', () => {
    const without = buildServerInstructions(tools);
    expect(without).not.toContain('search_code');
    expect(codeSection([])).toBe('');

    const withCode = buildServerInstructions(tools, { codeProjects: ['alb'] });
    expect(withCode).toContain('collection on for alb');
    expect(withCode).toContain('code_search');
    expect(withCode).toContain('code_usages');
    expect(withCode).toContain('code_hierarchy');
    expect(withCode).toContain('code_entrypoints');
    expect(withCode).toContain('code_events');
    expect(withCode).toContain('include_body:"full"');
    expect(withCode).toContain('noProdUsage');
    expect(withCode).toContain('codegraph_explore');
  });

  it('names the projects and abbreviates a long list', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const text = codeSection(many);
    expect(text).toContain('a, b, c, d, e, f, +2 more');
    expect(text).not.toContain('g,');
  });

  it('stays inside the character budget it was asked to stay in', () => {
    const delta = buildServerInstructions(tools, { codeProjects: ['alb'] }).length - buildServerInstructions(tools).length;
    expect(delta).toBeGreaterThan(400);
    expect(delta).toBeLessThanOrEqual(700);
  });

  it('names one tool per question, five lines at most', () => {
    const text = codeSection(['alb']);
    expect(text.split('\n')).toHaveLength(5);
    expect(text).toContain('Workspace.ownerId');
    expect(text).toContain('instead of grep for impact');
    expect(text).toContain('noProdUsage');
    for (const tool of ['code_search', 'code_usages', 'code_hierarchy', 'code_entrypoints', 'code_events']) expect(text).toContain(tool);
  });

  it('keeps the answer short with the section in place', () => {
    const text = buildServerInstructions(tools, { codeProjects: ['alb'] });
    expect(lineCount(text)).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTION_LINES);
    expect(MAX_SERVER_INSTRUCTION_LINES).toBeGreaterThanOrEqual(10);
  });

  it('reads the code projects from project metadata', () => {
    const dir = path.join(DATA_DIR, 'projects');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'with-code.json'), JSON.stringify({ createdAt: 'x', updatedAt: 'x', codegraph: { path: '/repo/.codegraph/codegraph.db' } }));
    fs.writeFileSync(path.join(dir, 'without-code.json'), JSON.stringify({ createdAt: 'x', updatedAt: 'x' }));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
    expect(codeCollectionProjects()).toEqual(['with-code']);
    expect(buildServerInstructions(tools, { codeProjects: codeCollectionProjects() })).toContain('collection on for with-code');
  });
});

describe('CM-03: initialize exposes instructions', () => {
  it('returns a non-empty, short instruction with every live domain and its count', async () => {
    const ctx = await createServerContext();
    await defaultRegistration(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'cm03-client', version: '0.0.1' });
    try {
      await ctx.server.connect(serverTransport);
      await client.connect(clientTransport);
      const instructions = client.getInstructions();
      expect(instructions).toBeTruthy();
      expect(lineCount(instructions!)).toBeLessThanOrEqual(MAX_SERVER_INSTRUCTION_LINES);
      expect(instructions).toContain('tools_list');
      expect(instructions).toContain('tool_schema');
      expect(instructions).toContain('tools_run');

      const tools = ctx.toolRegistry.list({ limit: 300 }).data.map((tool) => ({ name: tool.name }));
      for (const { domain, count } of toolDomains(tools)) {
        expect(instructions).toContain(`${domain} ${count}`);
      }
    } finally {
      await client.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
    }
  });

  it('setServerInstructions writes through to the low-level server', async () => {
    const ctx = await createServerContext();
    try {
      setServerInstructions(ctx.server, 'custom instructions');
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'cm03-setter', version: '0.0.1' });
      await ctx.server.connect(serverTransport);
      await client.connect(clientTransport);
      expect(client.getInstructions()).toBe('custom instructions');
      await client.close();
    } finally {
      await ctx.server.close().catch(() => undefined);
    }
  });
});
