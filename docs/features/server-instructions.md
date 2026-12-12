# Server instructions in `initialize` (CM-03)

The MCP server advertises a short generated `instructions` string in `initialize`. It is built from the
live tool registry (domains and counts), never from a hardcoded list, and is capped at 15 lines.

## What is generated

```text
mcp-task-knowledge: 155 tools across 25 domains.
Workflow: tools_list {search:"..."} to find a name; tool_schema {name} for its input; tools_run {name, params} to call it.
Batch independent calls with tools_batch {items:[{name,params}]} (parallel, no stop flag); tools_run is sequential and supports stopOnError.
Domains: memory 31, tasks 22, project 19, prompts 16, knowledge 15, admin 11, tools 5, dashboard 4, package 4, cluster 3, graph 3, session 3, agents 2, embeddings 2, obsidian 2, profile 2, search 2, tool 2, changes 1, config 1, logs 1, mcp 1, mcp1 1, other 1, packages 1.
Prefer a domain tool when you already know its name; tools_run is for nested or discovered calls.
Search before guessing a tool name; do not invent tools, read the schema first.
Start with agent_bootstrap (rules, project, limits) or briefing; pass `project` explicitly. Check `results[].ok` in tools_run replies.
```

Counts reflect the stdio registry without catalog tools; the exact text is covered by
`tests/server-instructions.test.ts`, which compares domains against `ctx.toolRegistry`.

## Code section

When at least one project has a code collection (`metadata.codegraph.path`), seven more lines follow the
catalog, naming the projects and mapping a question to a mode:

```text
Code (search_code, collection on for alb) — pick the mode by the question, not by habit:
- "how does X work / where is X done", no exact name → search_code {query} (by meaning; RU or EN)
- "what breaks if X changes / who reads field X" → search_code {relation:"members", query:"Workspace.ownerId"} — every file:line, Yii ->x and 'x' in queries included; use this instead of grep for impact
- "which classes implement/extend X" → {relation:"descendants", query:"Full\Name"}; "who uses this class by calls" → {relation:"callers"}
- exact name known, need source + call path → codegraph_explore
Hits are candidates: noProdUsage means no callers found in working code (verify before trusting); read include_body:"full" instead of opening the file.
e.g. search_code {project:"alb", relation:"members", query:"Workspace.ownerId"}
```

The section exists because `search_code` was otherwise invisible at connect time: in the 2026-12-12 A/B
measurement an agent that was allowed to call it never did. It is written as "question → mode", because
the failure was reaching for grep out of habit, not failing to find the tool. It adds ≤900 characters, is
omitted entirely when no project has a code collection, and never displaces the operator block, which
stays first.
`codeProjects` is read once per server context from `DATA_DIR/projects/*.json`; a project that turns its
collection on appears after a restart, not mid-session.

## Wiring

- `src/core/server-instructions.ts`: `toolDomains`, `buildServerInstructions`, `codeSection`, `setServerInstructions`.
- `src/projects.ts`: `codeCollectionProjects()` — the project ids whose `metadata.codegraph.path` is set.
- `src/register/context.ts` / `setup.ts`: `ctx.codeProjects`, read when the context is built.
- `src/core/app-container.ts`: generated after registration in `defaultRegistration`.
- Per-session transports (`src/transport/http-transport.ts`, `stream-transport.ts`) and the bridge
  attach the same text to their low-level server.
- The SDK has no public instruction setter, so `setServerInstructions` writes the low-level
  `_instructions` field; covered by a setter test and visible through a real `Client.getInstructions()`.

## Client visibility

Protocol-level visibility is verified with the real SDK client over stdio (155-tool registry,
6 lines). CLI probes in a clean home were not able to reach a configured MCP server:

- `claude -p …` → exit 1, `Not logged in · Please run /login`.
- `opencode run …` → exit 0, `NONE`; it read `.config/opencode/opencode.jsonc` but no server was
  configured, so the model had no instructions to repeat.

CM-03b remains blocked on an authenticated, MCP-connected agent session; CM-03 itself closes on the
protocol contract and records the client limitation rather than claiming model visibility.
