# Code collection: the LSP source

`code_usages` / `search_code {relation:"callers"}` answer "who uses X" from a union of sources, and a
language server is one of them. This page says what it does, what it costs, and what is honest to
expect from it.

## Why a language server at all

codegraph resolves calls it can name statically. Four questions it cannot answer, measured on the ALB
monolith (200 most-covered declarations):

| per declaration | codegraph | language server |
|---|---|---|
| distinct owners that reference/call it | 31.5 | 85.8 |

The gap is not noise: a call through an interface, a call on a variable typed from a PHPDoc
`@property`, an inherited method reached through the parent, and a relation chain
(`$access->workspace->ownerId`) are all invisible to a name-based resolver and visible to a server that
knows types.

## How it works

1. A **background pass** walks the project's declarations — classes and interfaces first, then
   functions, then public methods — and asks `textDocument/references` for each.
2. Every answer becomes **edges in our own store** (`DATA_DIR/.code-vectors/<project>.lsp.sqlite`), one
   row per reference site. Not in `codegraph.db`: that file belongs to codegraph and is rewritten on
   every re-index.
3. The store is **incremental**: a file stamp is recorded with every answer, an edited file drops the
   edges whose *sites* were in it, and the declarations those edges pointed at go back in the queue —
   their uses are unknown again, which is not the same as "no uses".
4. **Search reads the store**: the caller graph becomes `codegraph ∪ lsp ∪ lexical ∪ preset`, and one
   use seen by two typed sources is counted once (`src/code/lsp/merge.ts`).
5. While the pass is incomplete, `code_status.lsp` reports `indexing N%` and the answer says the same:
   partial coverage, never a false zero.

## On the fly (the default for an interactive deployment)

Waiting for a pass over 69k declarations is not an option for a person at a keyboard, so the primary
mode asks the server inside the query:

- `code_usages` asks `textDocument/references` for the seeds that have **no stored answer**, within a
  budget (`lsp.budgetMs`, default 2.5 s);
- what it learns is written to the same store, so the next question about that declaration is a store
  read — the index grows from use;
- a query never waits for the server to boot: the first one answers without LSP (`live.starting`), the
  next one after the server is up gets the live answers;
- `lsp.background: false` turns the pass off completely; with it on, the queue serves first the
  declarations queries actually asked about.

What it costs, measured on ALB (intelephense, warm storage):

| | value |
|---|---|
| server start / ready | 1.1 s / 0.6 s |
| first usable index from empty storage | 15.8 s |
| `references` p50 / p90 / max | 9–14 ms / 65–74 ms / 1.4 s |
| `code_usages` class, warm (store read + live asks) | cold 12.8 s (first query builds the symbol table), then p50 0.6 s |
| `code_usages` topic / `code_hierarchy` / `code_search` | 354 / 346 / 330 ms |
| memory | 340–600 MB |

Quality with no precompute at all (store at 1 %, live answers only): lsp-gold **0.47 / 0.42 / 0.39**
(@20/@50/@100) against **0.48 / 0.354 / 0.297** without any LSP, and **0.275 / 0.181 / 0.169** at 14 %
precomputed. At @20 the gain is not there; at @50 and @100 it is.

`rarityMinCoverage` (0.25) is the guard that makes a partial union safe: below it the LSP adds the
places it found without changing the owner counts that rarity is computed from.


## Typed resolver: PHPStan (the measured one)

The language server answers per declaration; PHPStan answers per call site, which is the other way
round and much cheaper for the sites that matter. The provider runs the analyser **outside** the
repository (docker, its cache and output in a scratch directory, the repository mounted read-only),
maps every call site to `seed` (receiver class) and `owner` (the class the call is written in), and
stores the edges with their provenance:

| provenance | meaning | weight |
|---|---|---|
| `native` | the receiver's type is the signature, the property or a literal | 1 |
| `inferred` | the analyser narrowed it from code (`new X`, `X::find()`, `instanceof`) | 1 |
| `phpdoc` | only a docblock says so | `CODE_PHPDOC_WEIGHT` (0.75) |
| `phpdoc-mismatch` | the analyser itself flagged the docblock as contradicting the code | name-only (0.5) |

```text
project_update { "codegraph": { "typed": { "phpstan": {
  "command": ["docker","run","--rm","-v","<repo>:<repo>:ro","-v","<tools>:/tools","-w","/tools",
              "php:7.4-cli","php","/tools/vendor/bin/phpstan","analyse","-c","/tools/phpstan-collect.neon",
              "--autoload-file","<repo>/vendor/autoload.php","--memory-limit=4G","<repo>/common/models"],
  "rowsPath": "<tools>/out/calls.jsonl", "errorsPath": "<tools>/out/errors.json", "files": 2005 } } }
code_typed_refresh { "project": "alb" }     # 20 s over common/models, 19.6k edges
code_status { "project": "alb" }            # typed { state, edges, bySource, lastRunAt, runMs, files }
```

Measured on ALB, `common/models` (2 005 files): **23 s**, 19 579 edges — native 7 002, inferred 283,
phpdoc 12 294. Increment is PHPStan's own result cache: **3 s** for one file, **12 s** for 500 files.
The rule does not run at a level that reports docblock contradictions (level 1: 0 of 6 540 messages),
so the `phpdoc-mismatch` path is implemented and tested but does not fire yet.

## Settings

```text
project_update { "codegraph": { "lsp": {
  "php": "phpactor",                "languages": { "typescript": ["typescript-language-server", "--stdio"] },
  "command": ["docker", "run", "-i", "my-ls"],   "timeoutMs": 5000,
  "memoryMb": 4096,                 "cpuPercent": 50,
  "idleUnloadMs": 1800000,          "storage": "/path/for/server/index" } } }
```

Every key is optional. `php` is `"phpactor"` (default, MIT), `"intelephense"` (opt-in, single-user
licence) or an argv; `command` overrides both and accepts a docker invocation; `timeoutMs` is the
per-request budget; `memoryMb` becomes `NODE_OPTIONS --max-old-space-size` for a Node-based server;
`cpuPercent` is the share the background pass may use; `idleUnloadMs` unloads the server after that
much idle time (0 keeps it); `storage` is where the server keeps its own index.

`lsp: false` turns the source off for a project. `LSP_DISABLE=1` turns it off for the whole process.

## Licences — the part that is not a technical choice

- **phpactor** (MIT) is the default for PHP: it can be installed, shipped and run for any number of
  users.
- **intelephense** free edition is licensed to *individual end users with an IDE/editor*; its paid
  edition is what provides `textDocument/implementation` and the call hierarchy. So:
  - it is never installed by us, and never bundled;
  - it is used only when the user asks for it (`lsp.php: "intelephense"`) or when it is already
    installed on the machine, and then `code_status` carries `licenceNote: "personal licence, single
    user only"`;
  - it is **not started** when the server has more than one user (`auth.db` count, or
    `LSP_MULTI_USER=1`) — a single-user licence cannot serve several people.
- Only methods the server declares in `initialize` are ever called. Measured on intelephense:
  `references` yes, `implementation` declared false, `prepareCallHierarchy` answered `-32601`. A client
  that asked anyway would record "nothing uses this" for every declaration — a silent lie.

## What it costs — measured, ALB (88,258 symbols, 69,491 declarations to ask about)

| | value |
|---|---|
| steady pass rate, early phase | ~195 declarations/min (`CODE_NAME_ONLY_WEIGHT` default, cpu 70 %) |
| steady pass rate, deep in the tree | 54–62 declarations/min (the server is indexing under our requests) |
| full first pass | ≈ 6 hours (69,491 declarations) |
| classes and interfaces only (the useful part first) | ≈ 1.4 hours (15,893) |
| server cold start, empty storage | ~2 minutes on this monolith |
| server warm start, existing storage | 4–15 s |
| server memory during the pass | 1.1–1.4 GB |
| request latency (p50 / p90) | 5–14 ms / 42–84 ms |
| our store, 5,000 declarations done | 24 MB |
| a member query after the carrier expansion | ~10 s, 400 files scanned |

The pass yields CPU (`cpuPercent`) and never blocks a query. It resumes after a restart: the store is
the queue — and with `background: false` it does not run at all, which is the interactive default.

## What the numbers say (and do not)

- Recall of the LSP-derived gold (`scripts/bench/eval-callers.mjs`) at **0% coverage**: 48 / 35 / 30
  (@20/@50/@100). At **~7% coverage**: 26 / 17 / 16 — lower. The most likely cause is bias, not the
  source: the first 7% are declarations in alphabetical file order, so their owners are mostly users of
  a few large classes, and rarity is computed over a partial union. `CODE_CALLERS_HUB_THRESHOLD=100000`
  does not change the result, so hub demotion is not the mechanism.
- The gold itself was produced **by** intelephense (`kb-exp/lsp/lsp_gold.py`), so a run with LSP on
  measures agreement with that oracle, not truth. The non-circular checks are
  `code_usages "Workspace.ownerId"` against grep (typed vs name-only, and every miss attributed) and the
  per-declaration coverage table above.
- The member scan is a different path and does not use the LSP: `Workspace.ownerId` gains nothing from
  it. What closed `AccessController.php:276` (`$access->workspace->ownerId`, a file that never names
  `Workspace`) was the carrier expansion — files that reach a class carrying a relation to the target,
  filtered by the member name and ordered by mention count.

## Reproducing the measurements

```bash
node scripts/bench/run-all.mjs --only A1,A2,A4,A5      # gold sets per configuration, one table
node scripts/bench/lsp-curve.mjs --interval 300        # (coverage, recall) points while the pass runs
node scripts/bench/usages-vs-grep.mjs                  # the member answer against grep, every miss attributed
```

Every block starts its own server on its own copy of a data directory and its own port; nothing touches
a running service.
