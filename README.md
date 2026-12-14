# MCP Task & Knowledge

> File-backed MCP server for task management, knowledge base, prompt library, and **agent memory** — for AI agents that need persistent, searchable context across sessions.

[![npm version](https://img.shields.io/npm/v/mcp-task-knowledge.svg)](https://www.npmjs.com/package/mcp-task-knowledge)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-2000+-green.svg)](#stats)
[![Coverage](https://img.shields.io/badge/coverage-92%25-green.svg)](#stats)

## What is this

A Model Context Protocol (MCP) server that gives AI agents:

- **Task management** — create, update, close, prioritize, tag, nest, depend (DAG)
- **Knowledge base** — Markdown documents with frontmatter, full-text + vector search
- **Prompt library** — templates, A/B testing, bandit-based variant selection
- **Agent memory** — extraction, temporal graph, user profiles, context assembly, dreaming
- **Skills/Rules/Workflows** — reusable agent harness components
- **Behavioral memory** — intent capture, failure logging, auto-heal, guardrails
- **Web UI** — Kanban board, knowledge editor, analytics, realtime updates

Works with Claude Desktop, Cursor, Claude Code, Windsurf, VS Code, OpenCode, and any MCP-compatible client.

## Quick Start

`DATA_DIR` is required and must be a writable directory: all tasks, knowledge docs,
prompts and the vector cache live there as plain files.

### From source

```bash
git clone https://github.com/Desure85/mcp-task-knowledge.git
cd mcp-task-knowledge
npm install
npm run build

# optional — enables the vector channel; without it the server runs BM25-only
node scripts/fetch-model.mjs gemma-q4

DATA_DIR="$HOME/.mcp-task-knowledge" node dist/index.js
```

The model downloader knows two presets (`node scripts/fetch-model.mjs` lists them):

| Preset | Size | Languages | When |
|---|---:|---|---|
| `gemma-q4` | 198 MB | 100+ | recommended: RU/EN/code mix |
| `labse-int8` | ~120 MB | 100+ | legacy baseline |

The server finds a model placed in `~/.local/share/mcp-task-knowledge/models`,
`$DATA_DIR/models`, `<repo>/models` or `/app/models` without any env variables.

### Docker

```bash
docker run -i --rm -v /data:/data ghcr.io/desure85/mcp-task-knowledge:cpu-cat-latest
```

Images are published as `bm25-*`, `cpu-*` and `gpu-*` variants; the `-cat` suffix means
"catalog enabled".

> **npm:** the package is not published yet, so `npm install -g mcp-task-knowledge` and
> `npx mcp-task-knowledge` fail until a `v*` tag is pushed (see *Releasing* below).

### Releasing (maintainers)

Releases are fully automated via [`.github/workflows/publish.yml`](.github/workflows/publish.yml):

```bash
# 1. Bump version in package.json, commit, push to master
# 2. Cut a version tag matching package.json:
git tag v1.0.21 && git push origin v1.0.21
```

The workflow verifies tag ↔ `package.json` version match, runs build + tests,
publishes to npm with provenance, and pushes a Docker image to GHCR.
Requires the `NPM_TOKEN` repo secret. Never run `npm publish` manually.

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mcp-task-knowledge": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-task-knowledge/dist/index.js"],
      "env": {
        "DATA_DIR": "/absolute/path/to/data",
        "EMBEDDINGS_MODEL_PATH": "/absolute/path/to/models/gemma-q4/onnx/model_q4.onnx",
        "EMBEDDINGS_DIM": "768",
        "EMBEDDINGS_QUERY_PREFIX": "task: search result | query:",
        "EMBEDDINGS_DOC_PREFIX": "title: none | text:"
      }
    }
  }
}
```

### Cursor / Windsurf / VS Code

See: [Integration Guides](docs/getting-started/integrations.md)

## Documentation

| Section | Description |
|---------|-------------|
| [Getting Started](docs/getting-started.md) | Installation, configuration, first steps |
| [Configuration](docs/getting-started/configuration.md) | Environment variables, JSON config, embeddings |
| [MCP Tools](docs/features/tools.md) | 129 tools by default, 131 with catalog: tasks, knowledge, search, memory, prompts |
| [Agent Memory](docs/features/agent-memory.md) | Extraction, temporal graph, profiles, context assembly |
| [Skills & Rules](docs/features/skills-rules.md) | Skills CRUD, rules engine, workflows |
| [Connectors](docs/features/connectors.md) | GitHub, Jira, Slack, Google Drive, Notion, Linear |
| [Backlog sync](docs/features/backlog-sync.md) | Read-only BACKLOG ↔ tracker reconciliation |
| [Storage sharding](docs/features/storage-sharding.md) | Two-character shards, legacy reads, archive/compaction |
| [Client compatibility](docs/compatibility.md) | Per-client config/protocol/live status and last-check date |
| [OpenCode Plugins](docs/plugins/opencode.md) | memory-recall, memory-sync, memory-extract, memory-dream |
| [Web UI](docs/features/web-ui.md) | Kanban, knowledge editor, prompts, analytics, realtime |
| [Docker & Deployment](docs/deployment/docker.md) | Docker images, compose, GHCR, Kubernetes |
| [API Reference](docs/api-reference.md) | All MCP tools with schemas (generated) |
| [Architecture](docs/architecture.md) | System design, ADRs, data flow |
| [Privacy](docs/privacy.md) | Local-first data manifest, egress points, PII masking |
| [Integration Guides](docs/getting-started/integrations.md) | Claude, Cursor, Windsurf, VS Code, OpenCode |

## Features

### Core

- 129 MCP tools by default (131 with catalog + dynamic tools enabled)
- BM25 + ONNX vector search + hybrid + two-stage rerank
- FTS5 full-text search (SQLite built-in)
- File-based storage (Markdown/JSON, no external DB)
- Obsidian-compatible (import/export)
- 2000+ tests, 92.7% coverage

### Agent Memory (vs Mem0/Zep/Letta/Supermemory)

- Memory extraction pipeline (conversation → facts)
- Temporal knowledge graph (bi-temporal, point-in-time queries)
- User profiles (auto-maintained, always-on context)
- Smart context assembly (RRF fusion, token-budget-aware)
- Entity-linking retrieval (third signal)
- Memory evolution, conflict resolution, automatic forgetting
- Sleep-time/dreaming agent (async refinement)
- Benchmark harness (LOCOMO, LongMemEval, BEAM, DMR)

### Infrastructure

- Multi-transport: stdio, HTTP (Streamable), TCP/Unix
- Auth: JWT, OAuth 2.1 PKCE, ACL, rate limiting
- Security: TLS/mTLS, audit logging, input sanitization
- Cluster: load balancer, sticky sessions, tool sharding, auto-scaling
- Sync: versioning, 3-way merge, event sourcing, E2E durability
- Realtime: WebSocket collaboration, presence, live updates
- Connectors: GitHub, Jira, Slack, Google Drive, Gmail, Notion, OneDrive, Linear, Web Crawler
- Framework adapters: LangGraph, AutoGen, CrewAI, LangChain

## Embeddings & search tuning

The vector channel is optional: without a model the server runs BM25-only and stays fully functional.

### Getting a model

```bash
node scripts/fetch-model.mjs gemma-q4          # into ~/.local/share/mcp-task-knowledge/models
node scripts/fetch-model.mjs gemma-q4 --dir /srv/models
```

The script prints the exact environment block to paste. Without a model the server starts in
BM25-only mode and says so in the log.

### Model choices (ONNX, CPU-friendly)

| Model | Size | Languages | Notes |
|---|---:|---|---|
| `google/embeddinggemma-2` (q4 ONNX) | 198 MB | 100+ | best on mixed RU/EN + code; exposes `sentence_embedding`, needs `image/audio/video_features` inputs fed empty |
| `sergeyzh/BERTA` (int8) | 124 MB | RU + EN | fastest RU-first option, mean pooling |
| `cointegrated/LaBSE-en-ru` | 515 MB | EN + RU | legacy baseline, GPU-safe |

The model file is auto-detected in `/app/models`, `<repo>/models`, `DATA_DIR/models` and
`~/.local/share/mcp-task-knowledge/models`, preferring an EmbeddingGemma bundle over BERTA
and a legacy `encoder.onnx` (LaBSE) — measured on the field/label sets with
`scripts/field-eval.mjs`: 74% vs 67% gold top-1, and 47–78% vs 47–57% per language outside
RU/EN. Set `EMBEDDINGS_AUTODETECT=0` to keep resolution explicit.

Instruction prefixes for EmbeddingGemma are applied automatically when
`EMBEDDINGS_QUERY_PREFIX` / `EMBEDDINGS_DOC_PREFIX` are not set, so an auto-detected model
does not silently run without the prefixes it was trained with. `EMBEDDINGS_DIM` is optional:
an encoder may project to a different width than its backbone config reports
(EmbeddingGemma: 512 → 768), so the adapter uses the real output width.

```bash
EMBEDDINGS_MODE=onnx-cpu
EMBEDDINGS_MODEL_PATH=/path/to/model.onnx
EMBEDDINGS_DIM=768
EMBEDDINGS_QUERY_PREFIX="task: search result | query:"
EMBEDDINGS_DOC_PREFIX="title: none | text:"
```

`EMBEDDINGS_QUERY_PREFIX` / `EMBEDDINGS_DOC_PREFIX` are for models trained with instruction
prefixes (Gemma, BERTA, E5); one trailing space is added automatically. Switching the model file
invalidates the vector cache by itself (keys include the model identity).

Pooling is read from the model's `1_Pooling/config.json` when present (Granite ships CLS
pooling; models with a `sentence_embedding` output use it, others fall back to masked mean).
Force it with `EMBEDDINGS_POOLING=cls|mean|model` if a model ships no pooling config.

### CPU channels

onnxruntime-node runs inference synchronously on the calling thread, so by default every batch
blocks the server's event loop and batches run one at a time. Embedding channels move inference to
worker threads, one session each: batches run in parallel and the server keeps answering while a
warmup encodes. Channels serve every embedding in the server — knowledge (all projects), tasks,
section chunks, warmup and in-request encoding.

| Variable | Default | Meaning |
|---|---|---|
| `EMBEDDINGS_CPU_PERCENT` | unset | share of physical cores for embeddings (1–100), split into channels automatically |
| `EMBEDDINGS_CHANNELS` | 1 | worker channels; overrides the split |
| `EMBEDDINGS_THREADS` | runtime default | intra-op threads per channel; overrides the split |
| `EMBEDDINGS_SPIN` | off | `1` lets idle ORT threads spin (steals cores from other channels) |
| `EMBEDDINGS_BATCH_SIZE` | 16 | texts per batch; smaller batches feed more channels |
| `EMBEDDINGS_MEM_PERCENT` | 25 | share of RAM the automatic split may use for channels |
| `EMBEDDINGS_CHANNEL_MB` | 700 | memory per channel used by that cap (the tuner measures it) |

Each channel is a separate copy of the model with its own buffers, so memory grows with the
channel count: roughly 0.4–0.8 GB per channel for EmbeddingGemma q4 (weights plus activations,
which grow with batch size and text length). The automatic split never starts more channels than
fit into `EMBEDDINGS_MEM_PERCENT` of RAM.

With none of the channel variables set, inference stays in-process as before.

The best layout depends on the machine. Measure it on your own texts:

```bash
node scripts/embeddings-autotune.mjs --percent 50 --mem-percent 8 --sample 100 --texts sample.txt
# physical cores: 36, budget: 50% = 18 threads, memory: 8% = 4.0 GB, sample: 100 texts
#   1 × 18: 7.5 texts/s, 1.3 GB
#   2 × 9: 9.4 texts/s, 1.9 GB
#   5 × 3: 8.7 texts/s, 3.0 GB
#   7 × 2: skipped, ~4.1 GB > 4.0 GB
# best: 2 channels × 9 threads, 9.4 texts/s, 1.9 GB
# EMBEDDINGS_CHANNELS=2  EMBEDDINGS_THREADS=9  EMBEDDINGS_CHANNEL_MB=444
```

Measured on 2× Xeon E5-2696 v3 (36 cores, AVX2, no AVX-512/VNNI), EmbeddingGemma q4, code
symbols of ~160 tokens: one in-process session on all threads 4.7 texts/s; 18 channels × 1 thread
12.4 texts/s. Hyper-threads add nothing (the SIMD units are shared) and throughput stops growing
at ~10–18 channels on that box, where memory bandwidth and other load become the limit. On CPUs
without VNNI the q4, int8 and fp32 variants of the model run at about the same speed, so keep q4.

### GPU

`EMBEDDINGS_MODE=onnx-gpu` uses onnxruntime-node's CUDA provider. Some GPU/driver combinations fail
on specific ops (known case: cuDNN `ReduceL2` on Pascal cards). The adapter runs a warm-up inference
and automatically falls back to CPU with a warning instead of leaving search without vectors.

Check the CUDA build first: onnxruntime-node 1.30 ships CUDA 13, which no longer supports
Pascal (GTX 10xx) and older cards. On such cards the CPU fallback above kicks in.

### Background indexing

Knowledge docs are indexed in the background, not inside the first search: startup warms
the current project, knowledge writes trigger a debounced re-index, and
`project_set_current` warms the project it switches to. After warmup the first
`search_knowledge` is a normal query (~100 ms for 146 docs on CPU) instead of a full
indexing pass (~40 s).

| Variable | Default | Meaning |
|---|---|---|
| `EMBEDDINGS_WARMUP` | on | `0` disables background indexing |
| `EMBEDDINGS_WARMUP_BUDGET_MS` | `180000` | max warmup time per project; `0` = unlimited |
| `EMBEDDINGS_WARMUP_PROJECTS` | `current` | `all` warms every project |

Progress is visible in `embeddings_status.warmup` (`state`, `indexed`, `total`, `reason`).
When the budget runs out, the remainder is indexed on demand by the next search.

### Lexical channel

BM25 ignores stops words (built-in EN/RU list plus `DATA_DIR/stopwords.txt` and `BM25_STOPWORDS`),
splits camelCase/snake_case identifiers, and drops query terms whose IDF is below
`BM25_MIN_IDF_RATIO` (default `0.2`) of the strongest term. Lexical hits below
`BM25_MIN_CONFIDENCE` (default `0.05`) of the query's maximum achievable BM25 score do not participate
in fusion. Both channels are merged with Reciprocal Rank Fusion, so a document found only by the
semantic channel can outrank a weak lexical match.

## Code collection (codegraph)

`search_code` finds code by meaning and by name, across languages: a Russian question finds English
code. The server does not index code itself. It reads the project's
[codegraph](https://github.com/colbymchenry/codegraph) database (MIT; read-only, short transactions,
so codegraph's WAL checkpoints are not held back) and adds semantic vectors per symbol.

One question, one tool — a model picks a tool by its name, so the modes are tools, not an enum:

| Question | Tool |
|---|---|
| how does X work / where is X done, no exact name | `code_search` — by meaning, RU or EN, `include_body`, `usage`; a broad question goes as one batch, `query:["aspect 1","aspect 2"]`, and the server fuses the aspects (RRF, one hit per file) |
| what breaks if X changes / who reads or calls X | `code_usages` — exact target `Class` or `Class.member`, every file:line, `typed` or `name-only`; `include_body:"head"` returns the method source of the strongest places |
| the flow of a request / where does this URL live | `code_path` — walks `calls` from a `Class::method` or from `route: POST billing/checkout`, marks queue/job/DI boundaries and says where the graph stops |
| which classes implement / extend X | `code_hierarchy` — transitive, `depth`, namesake-safe; DI, traits, behaviours |
| where does this run / what triggers it | `code_entrypoints` — route + URL, console, cron, job, webhook, bin/`main()` |
| who fires this event and who listens | `code_events` — behaviour `events()`, `on(...)`, emitters |
| exact name known, need the source and the call path | `codegraph_explore` |

### The LSP source

"Who uses X" is answered from `codegraph ∪ language server ∪ lexical ∪ preset`, never from one of them:

```text
project_update { "project": "alb", "codegraph": { "path": "/repo/.codegraph/codegraph.db",
  "lsp": { "php": "phpactor" } } }     # default is phpactor (MIT); "intelephense" is opt-in
code_status { "project": "alb" }        # lsp { state: off|indexing|ready|unavailable, done, total, percent, etaSeconds, server, licenceNote }
```

A background pass asks the server for references of every declaration and keeps the answers in our own
store next to the vectors (`DATA_DIR/.code-vectors/<project>.lsp.sqlite`), incremental by file stamp, so
a restart continues instead of re-indexing. Until a declaration is covered the answer comes from the
other sources and says `lsp: "indexing N%"`. On the ALB monolith the first pass runs at ~195
declarations/min (≈1.4 h for classes, ≈6 h for everything, 1.1–1.4 GB of server memory); without any
server everything still works, with `name-only` confidence where the type is unknown. Licences, measured
costs and what the numbers do and do not say: [docs/features/code-lsp.md](docs/features/code-lsp.md).

`search_code` still answers with its old `relation` parameter (callers | descendants | members) and is
marked deprecated in its description; every new tool and the alias run the same core.

```text
# once per project
project_update { "project": "alb", "codegraph": { "path": "/repo/.codegraph/codegraph.db", "include": ["src/"] } }
search_code   { "project": "alb", "query": "где списываются деньги с карты" }
code_status   { "project": "alb" }   # symbols, encoded, lastSyncAt
```

Two options answer the questions a location list cannot:

```text
# how it works: the source itself, budgeted, cut at a line boundary with `nextFrom` to continue
search_code { "project": "alb", "query": "how a WL billing type is charged", "include_body": "full" }

# what the implementations are: codegraph's extends/implements, transitively, namesake-safe
search_code { "project": "alb", "query": "common\\models\\wl\\billing\\type\\AbstractType", "relation": "descendants", "depth": 3 }
```

`include_body` is `none` (default), `head` or `full`; `body_chars` and `max_body_chars` cap one element
and the whole answer. A class in `full` mode is a skeleton — declaration, member signatures, and the
bodies of the members that are themselves hits — never the whole file. `relation: "descendants"` reports
a shared short name as `ambiguous` with the candidates instead of merging two namespaces, and says so
when the index carries no inheritance edges.

### Is it used

Every search hit carries `usage` — the question a body cannot answer:

```text
usage: { prod: 3, tests: 1, viaMagic: 0, viaString: 0, noProdUsage: false }
```

`prod` / `tests` are call sites and references from working code and from test files. `viaMagic` counts
`$obj->x` reaching a non-static `getX()` through Yii2 `__get` (`$obj->x = v` → `setX()`, view templates
included): that access leaves no edge in any graph, and a static accessor is never reached that way, so
`->x` is not looked for on statics and `::x` (a constant, never magic) is not looked for at all.
`viaString` counts the name quoted in code — `[$obj, 'getX']`, `call_user_func`, `rules()`,
`on(...)` — in the files that know the class. `noProdUsage: true` means nothing in working code was
found: that is "проверь вручную", not "dead code", because codegraph cannot see DI bindings or config
wiring. `usage: false` skips the source scan; the extra cost is one bounded pass over the files that
reach each hit.

### Who reads this field

`relation: "members"` answers the impact question grep is normally reached for:

```text
search_code { "project": "alb", "relation": "members", "query": "Workspace.ownerId" }
```

It resolves the class the way `descendants` does (a shared short name is disambiguated by the class that
actually has the member), then widens the member to the family Yii2 means by it: `ownerId` and the
relation `owner` (`hasOne(User::class, ['id' => 'ownerId'])` — reading one is reading the other), and
`getOwner` brings its property. Every line that touches any of them is returned with a snippet, prod and
tests apart, marked `typed` when the receiver's type is known (a typed parameter, `@var`, `$this`, a
`getX(): X` return) and `name-only` when only the name matched — a name-only hit may belong to another
class with the same field, which is why it is kept and flagged rather than dropped. Discovery covers
`->x`, `getX()` calls, quoted column names in `where`/`select`/`orderBy`, and `with('x')` /
`joinWith('x')`; a file that reaches the class only through another class's relation is not scanned.

### Setting up codegraph (optional)

codegraph is only needed for `search_code`. Without it, tasks, knowledge, memory and doc search work as
before, and `search_code` answers with a hint how to connect a source.

```bash
npm install -g @colbymchenry/codegraph   # Node 18+
cd /path/to/repo
codegraph init                           # builds .codegraph/codegraph.db (a large repo takes minutes)
codegraph status                         # symbols, files, languages
codegraph telemetry off                  # optional: it sends anonymous usage stats by default
```

Keep the index fresh, either way works:

- `codegraph install` adds codegraph as an MCP server to your agent (Claude Code, Cursor, Codex,
  opencode). While the agent runs, its file watcher re-indexes edits within ~1 s.
- Without the agent integration, run `codegraph sync -q` from git hooks (`post-checkout`,
  `post-merge`, `post-commit`) or on a timer. Sync is incremental.

Then point the project at the database with `project_update` (example above). The server picks up changes on its
next sync, so a branch switch re-encodes only the symbols whose text changed.

The server reads the database file, so it must run on the same machine as the repository (or see it
through a mount). A shared server indexing a chosen branch is not supported yet.

- **Lexical channel:** codegraph's own FTS (names, qualified names, docstrings). It works from the
  first second, before any vector exists.
- **Semantic channel:** EmbeddingGemma vectors keyed by codegraph node id. The text is the qualified
  name, `file:line`, docstring and the start of the body. Vectors are encoded in the background through
  the CPU channels, kept in memory and on disk (`<DATA_DIR>/.code-vectors/<project>.sqlite`, ~4 KB per symbol: ~250 MB for 60k symbols). A restart loads them in seconds; a different embedding model discards them.
- **Sync:** every `CODEGRAPH_SYNC_MS` (30 s) the server takes symbols whose `updated_at` moved and
  drops deleted ids. Only symbols whose text changed are re-encoded.
- **Graph** (`CODE_GRAPH`, default `related`): the top hits carry neighbours (class, callers, callees)
  and every hit carries `calledBy`, the calls codegraph sees into it. `relation: "callers"` answers
  "who uses X": the core found by meaning, then everyone who calls into it, ranked by links with
  hub damping (on ALB recall@20 of users went from 20% to 46%). codegraph does not see calls through
  interfaces, DI, routing or class-name strings, so `calledBy: 0` and a short caller list are leads to
  verify, not proof of dead code.
- **Seed weights** (`CODE_CALLERS_SEED_WEIGHT`, default on): a seed's links are worth that seed's own
  score in the fused result times its rarity, `log(N / (1 + users)) / log(N)` with `N` the classes in
  the graph and `users` the owners that call into it. A class used from everywhere — `Workspace` has
  351 owners on ALB — is a seed in almost any topic, and with one weight for all twenty its users
  buried the topic's own; weighting moved the LSP-user benchmark from 45/33/27 to 50/35/29 at
  @20/@50/@100. No edge is dropped: a seed the query names verbatim, by short or
  full name ("who uses Workspace"), keeps full weight and joins the core even when meaning alone
  would miss it. A seed used more widely than `CODE_CALLERS_HUB_THRESHOLD` (default 100 owners) lists
  after the topic's users, and the answer reports it under `hubs` with its total instead of flooding
  the list; `total` is the number of callers before `limit`. A caller that uses several different
  seeds gains `(1 + β·ln k)`, k the distinct seeds it calls into (`CODE_CALLERS_MULTI_SEED_BETA`,
  default 1; `0` restores the plain weighted sum, `CODE_CALLERS_MULTI_SEED_MODE=weight` sums their
  weights instead of counting them). `CODE_CALLERS_RARITY_POWER` and `CODE_CALLERS_RELEVANCE_POWER`
  sharpen either factor for A/B; `off` restores the plain link count.

- **Hits are candidates.** Code found by meaning may be dead, legacy or a helper next to the real
  mechanism; agents should confirm hits with `codegraph_explore` before writing conclusions.
- **Fusion:** convex, with its own weight `CODE_FUSION_ALPHA` (default 0.8). Code is mostly English
  while questions often are not, so the lexical channel carries more noise than in docs (0.5 lost 2 of
  16 hits on our pilot).
- **Filters** (`codegraph` settings): `kinds` (default class, interface, trait, struct, enum, method,
  function), `include`, `exclude` (default tests, vendor, node_modules, migrations, dot-dirs),
  `bodyChars` (700). `skipTrivial` (default on) drops pure accessors by their body (`return $this->x;`,
  `$this->x = $x;`), never by name: `isOverdue()` with logic stays.
- **Schema drift:** a codegraph upgrade may change its tables; `search_code` then reports the missing
  columns instead of failing.

### Project rules: the edges codegraph cannot see

A Yii2 app wires itself at runtime, so a static graph misses most of its edges: an interface is bound
to a class in `Yii::$container`, a service is reached through `Yii::$app-><component>`, a behaviour
adds methods when it is attached, and a class name in a config array is a reference only to a reader.
On a real app every one of those looks like dead code (`calledBy: 0`). Rules add those edges on our
side — codegraph is not modified; the overlay lives in
`<DATA_DIR>/.code-vectors/<project>.edges.sqlite`.

```text
project_update { "project": "alb", "codegraph": {
  "path": "/repo/.codegraph/codegraph.db",
  "rules": { "preset": "yii2", "componentsMap": { "workspace": "common\models\Workspace" } }
} }
```

`preset: "yii2"` covers:

| Rule | What it reads | Edge |
|------|---------------|------|
| binding (code) | `$container->set(I::class, Impl::class)` / `setSingleton`, and the factory form `set(I::class, function () { return new Impl(); })` — receiver is any variable or property | interface method → implementation method |
| binding (config) | `container.definitions` / `container.singletons` arrays, `I::class => Impl::class` | same |
| components | `components` arrays in the app configs (including a closure that `Yii::createObject`-s the class); `Yii::$app->name->method()`, `Yii::$app->name` as a value, `get`/`has`/`set('name')` | caller → `Name::method()`, and caller → component class |
| behaviours | `behaviors()` of a class, `events()` of a behaviour, behaviour methods called on the owner | owner → behaviour, owner → handler |
| class refs | `X::class` in a body | element → class |

Calls into the interface count for the implementation, and a component or a class name counts as a
user of the class. `code_status` reports `rules: {bindings, classRefs, behavior, components, edges,
skipped, scanned, lastScanMs}` — `bindings` also splits into `code`, `config`, `closure` and `new`, so a form
that resolves nothing is visible instead of silently adding noise. Any use of a component name is an
edge to its class, not only a method call: a Yii app reaches `workspace` and `space` as values. `skipped` counts what the scanner would not guess at — a closure in `behaviors()`, a name it
could not resolve to a class of the project.

Fields override the preset: `classRefs: false` turns the reference rule off, `componentsDeny` drops a
noisy component, `componentsAllow` keeps one that the stop-list drops (`db`, `user`, `request`, … are
dropped by default: they are reached from everywhere). `componentsMap` is for components created at
runtime (`Yii::$app->set('workspace', $obj)`), which no config can show. `magicGetters` (`$this->foo`
→ `getFoo()`) is off by default: a Yii app has them by the thousand.

A different container is a regex with two groups — interface and implementation, short name or FQN:

```jsonc
{ "rules": { "bindings": [{ "pattern": "container->bind\\(\\s*([\\w\\\\]+)::class,\\s*([\\w\\\\]+)::class" }] } }
```

The overlay is not part of codegraph: `codegraph_explore` and other MCP clients of the same database do
not see these edges, only `search_code`/`code_status` do.

## Stats

| Metric | Value |
|--------|-------|
| MCP tools | 129 |
| Tests | 2000+ |
| Coverage | 92.7% |
| Tasks done (BACKLOG) | 181/182 |
| OpenCode plugins | 7 |
| Connectors | 9 |
| Languages | TypeScript, Node.js 24 |

## License

MIT
