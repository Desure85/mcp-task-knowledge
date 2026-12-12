/**
 * CM-03: server-level `instructions` for MCP `initialize`.
 *
 * MCP clients expose `instructions` from `initialize` to the model. The text is generated from the
 * live tool registry — domain names and counts are derived from registered tool names, never
 * hardcoded — and stays short (≤ 15 lines plus the optional code section). Full guidance and profiles
 * belong to AA-08; this module only provides the verifiable minimum: where to look, how to inspect a
 * tool, how to call it — and, for a project with a code collection, that search_code exists.
 */

import fs from 'node:fs';

export const MAX_SERVER_INSTRUCTION_LINES = 15;
/** Cap for the operator block: it is read by every client on every connect. */
export const MAX_OPERATOR_INSTRUCTION_CHARS = 4000;

/**
 * Operator-supplied guidance appended to the generated text: which projects hold what, when to
 * search. Deployment-specific, so it lives in a file (`MCP_INSTRUCTIONS_FILE`), not in code.
 * Read on every build so an edit applies to the next connection without a restart.
 */
export function operatorInstructions(path = process.env.MCP_INSTRUCTIONS_FILE): string {
  if (!path) return '';
  try {
    const text = fs.readFileSync(path, 'utf8').trim();
    return text.length > MAX_OPERATOR_INSTRUCTION_CHARS ? text.slice(0, MAX_OPERATOR_INSTRUCTION_CHARS) : text;
  } catch {
    return '';
  }
}

export interface InstructionTool {
  name: string;
}

export interface ServerInstructionOptions {
  /** Projects whose code collection is on (`metadata.codegraph`); the code section needs at least one. */
  codeProjects?: string[];
}

/** Projects named in the code section before the list is abbreviated. */
const MAX_NAMED_CODE_PROJECTS = 6;

/**
 * The code section: search_code is invisible in the generated text otherwise, and in the 2026-12-12
 * measurement an agent allowed to call it never did — it did not know the tool existed. It is written
 * as "question → mode", because the failure was picking grep by habit, not failing to find the tool.
 */
export function codeSection(projects: string[]): string {
  if (projects.length === 0) return '';
  const named =
    projects.slice(0, MAX_NAMED_CODE_PROJECTS).join(', ') +
    (projects.length > MAX_NAMED_CODE_PROJECTS ? `, +${projects.length - MAX_NAMED_CODE_PROJECTS} more` : '');
  return [
    `Code (search_code, collection on for ${named}) — pick the mode by the question, not by habit:`,
    '- "how does X work / where is X done", no exact name → search_code {query} (by meaning; RU or EN)',
    '- "what breaks if X changes / who reads field X" → search_code {relation:"members", query:"Workspace.ownerId"} — every file:line, Yii ->x and \'x\' in queries included; use this instead of grep for impact',
    '- "which classes implement/extend X" → {relation:"descendants", query:"Full\\\\Name"}; "who uses this class by calls" → {relation:"callers"}',
    '- exact name known, need source + call path → codegraph_explore',
    'Hits are candidates: noProdUsage means no callers found in working code (verify before trusting); read include_body:"full" instead of opening the file.',
    `e.g. search_code {project:"${projects[0]}", relation:"members", query:"Workspace.ownerId"}`,
  ].join('\n');
}

/** Group tool names by their leading namespace (`tasks_list` → `tasks`, `mcp.authenticate` → `mcp`). */
export function toolDomains(tools: InstructionTool[]): Array<{ domain: string; count: number }> {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const separator = tool.name.includes('_') ? tool.name.indexOf('_') : tool.name.indexOf('.');
    const domain = separator > 0 ? tool.name.slice(0, separator) : 'other';
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

/** `MCP_INSTRUCTIONS_CATALOG=brief` shortens the generated tool catalog to one line (default `full`). */
export function toolCatalogMode(): 'full' | 'brief' {
  return process.env.MCP_INSTRUCTIONS_CATALOG === 'brief' ? 'brief' : 'full';
}

/** Build the `initialize.instructions` text from the live registry. */
export function buildServerInstructions(tools: InstructionTool[], options: ServerInstructionOptions = {}): string {
  const domains = toolDomains(tools);
  const domainText = domains.map(({ domain, count }) => `${domain} ${count}`).join(', ') || 'none';
  const lines = [
    `mcp-task-knowledge: ${tools.length} tools across ${domains.length} domains.`,
    'Workflow: tools_list {search:"..."} to find a name; tool_schema {name} for its input; tools_run {name, params} to call it.',
    'Batch independent calls with tools_batch {items:[{name,params}]} (parallel, no stop flag); tools_run is sequential and supports stopOnError.',
    `Domains: ${domainText}.`,
    'Prefer a domain tool when you already know its name; tools_run is for nested or discovered calls.',
    'Search before guessing a tool name; do not invent tools, read the schema first.',
    'Start with agent_bootstrap (rules, project, limits) or briefing; pass `project` explicitly. Check `results[].ok` in tools_run replies.',
  ];
  const catalog = toolCatalogMode() === 'brief'
    ? [lines[0] + ' Find a tool with tools_list {search}; read tool_schema {name} before calling; pass `project` explicitly.']
    : lines;
  const generated = catalog.slice(0, MAX_SERVER_INSTRUCTION_LINES).join('\n');
  const operator = operatorInstructions();
  // The operator knows this deployment's data; put it first so clients that truncate or skim still see it.
  return [operator, generated, codeSection(options.codeProjects ?? [])].filter(Boolean).join('\n\n');
}

interface InstructionTarget {
  server?: { _instructions?: string };
  _instructions?: string;
}

/**
 * The MCP SDK exposes `instructions` only in the server constructor and has no public setter; tools
 * are registered after construction, so the generated text is attached to the low-level server that
 * `initialize` reads. Both `McpServer` (wraps `server`) and the low-level `Server` (used by the
 * bridge) are supported.
 */
export function setServerInstructions(target: unknown, instructions: string): void {
  const holder = target as InstructionTarget;
  const lowLevel = holder.server ?? holder;
  lowLevel._instructions = instructions;
}

/** CM-05: benchmark toggle; default is on, `MCP_INSTRUCTIONS=off` removes the field. */
export function serverInstructionsEnabled(): boolean {
  return process.env.MCP_INSTRUCTIONS !== 'off';
}
