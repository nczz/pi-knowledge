# pi-knowledge

Local-first RAG knowledge server for Pi, OMP, and MCP-compatible coding agents.

Index your codebase, docs, PDFs, URLs, and notes into persistent knowledge bases shared through a profile daemon. `pi-knowledge` combines semantic embeddings, BM25 keyword search, code-aware chunking, reranking, diagnostics, and stable large-project indexing so agents can answer from your actual project knowledge instead of guessing.

Pi and [OMP](https://omp.sh/) use the packaged extension entry with their native hooks and tool guidance. External agents use the standalone MCP command over stdio or loopback Streamable HTTP.

## Why It Matters

Agents lose project context between sessions and cannot fit large repositories into one prompt. `pi-knowledge` gives Pi, OMP, and MCP clients durable, searchable project memory:

- Search code and documentation by meaning, exact symbols, or both.
- Look up lightweight code symbols, Markdown headings, config keys, and environment variables before broader search.
- Keep private source data local by default.
- Re-index changed files incrementally.
- Diagnose stale, stuck, or low-quality indexes.
- Handle large repositories with persisted progress instead of silent hangs.

Unlike `pi-memory` (which manages the agent's own notes), `pi-knowledge` indexes **your existing files** and makes them semantically searchable by the agent.

## Highlights

- **Default-first shared service**: Pi, OMP, CLI, and MCP share one long-lived daemon and storage domain for the zero-config `default` profile; advanced users can select isolated named profiles.
- **Hybrid retrieval**: lexical-anchored BM25 + semantic vectors + normalized weighted score fusion, with semantic mode for vector-only conceptual recall.
- **Code- and document-aware indexing**: recursive AST chunking for supported code, heading-aware Markdown chunks, and an embedding-safe finalizer that preserves oversized multilingual tails without adding a heavy document runtime.
- **Structured URL indexing**: preserves HTML headings, paragraphs, lists, tables, and entities as lightweight Markdown-like text without a browser, Docling runtime, or new dependency.
- **Lightweight symbol lookup**: indexes functions, methods, classes, interfaces, types, variables, route-like handlers, Markdown headings, config keys, and env vars for exact agent lookup.
- **Better agent answers**: adaptive context windows, diversity reranking, optional cross-encoder reranking, and diagnostics.
- **Large-project stability**: persisted indexing progress, capped batches, streaming vector scans, and stuck-job detection.
- **Private by default**: local embeddings run without an API key.
- **Standalone MCP**: `pi-knowledge-mcp` provides stdio and authenticated loopback Streamable HTTP; both are read-only by default, with explicit local-root, network, write, and admin capabilities.

## Feature Comparison

| Feature | pi-knowledge | kiro-cli knowledge | pi-memory |
|---------|:---:|:---:|:---:|
| Index arbitrary files/dirs | ✅ | ✅ | ❌ |
| Multiple named knowledge bases | ✅ | ✅ | ❌ |
| Semantic (vector) search | ✅ | ✅ | ✅ (via qmd) |
| BM25 keyword search | ✅ | ✅ | ✅ (via qmd) |
| **Hybrid search + weighted score fusion** | ✅ | ❌ | partial |
| **Cross-encoder reranking** | ✅ | ❌ | ❌ |
| **Adaptive contextual search** | ✅ | ❌ | ❌ |
| **Diversity reranking** | ✅ | ❌ | ❌ |
| **Incremental re-indexing** | ✅ | ❌ | ❌ |
| **File watcher (opt-in auto-update)** | ✅ | ❌ | ❌ |
| **Code-aware chunking** | ✅ (TS/JS/Py/Go/Rust/Java/Bash/C/C++/QML) | ❌ | ❌ |
| **Symbol/config/heading lookup** | ✅ | ❌ | ❌ |
| **Local embeddings (zero API)** | ✅ | ❌ | ✅ (qmd) |
| **Index quality diagnostics** | ✅ | ❌ | ❌ |
| **Metadata filters in search** | ✅ | ❌ | ❌ |
| **Progress reporting + stuck indexing diagnostics** | ✅ | partial | ❌ |
| Cross-session persistence | ✅ | ✅ | ✅ |
| Pi extension native | ✅ | N/A | ✅ |
| Context injection per turn (opt-in) | ✅ | ❌ | ✅ |
| Structured search result formatting | ✅ | N/A | ❌ |
| Custom tool TUI renderers | ❌ | N/A | ❌ |
| RPC mode support | ✅ | N/A | N/A |

TUI rendering currently uses Pi's stable default tool rendering plus targeted result formatting. A fuller custom renderer is intentionally not enabled yet because custom renderers must be width-safe across terminal sizes and Pi TUI modes.

## Research-Backed Retrieval

`pi-knowledge` turns retrieval research into product behavior that agents can actually use:

- **RAG-native project memory**: follows the Retrieval-Augmented Generation pattern from Lewis et al. 2020: keep source truth outside the model, retrieve it at answer time, and inject only relevant context.
- **Dense semantic recall**: uses multilingual dense embeddings in the spirit of Dense Passage Retrieval (Karpukhin et al. 2020), so conceptual queries can find code/docs even when wording differs.
- **Contextual Retrieval without remote chunk rewriting**: applies Anthropic's Contextual Retrieval insight locally by embedding file path, file type, Markdown breadcrumbs, and AST-derived code structure such as symbols, scope, parent symbol, and signatures with each chunk. This improves standalone chunk meaning without sending private source chunks to an LLM for context generation.
- **Hybrid retrieval with diagnosable scores**: combines lexical BM25 anchors and vectors with normalized weighted score fusion. RRF (Cormack et al. 2009) remains the baseline reference, but weighted fusion is used by default because project dogfood showed RRF compressed scores too much for ranking diagnostics.
- **MMR-style diversity**: uses Maximal Marginal Relevance ideas (Goldstein and Carbonell 1998), file interleaving, vector redundancy checks, and bounded adaptive-window overlap collapse so repeated README or same-file chunks do not dominate top results. Code KBs with AST metadata can also use same-parent/sibling structure during adaptive expansion.
- **Intent-aware and self-correcting agent UX**: mode selection (`auto`, `fast`, `semantic`, `semantic_hybrid`, `hybrid`, `adaptive`, `deep`), ranking diagnostics, and `knowledge_doctor` turn retrieval failures into concrete next actions instead of silent bad answers.
- **Confidence gating**: low-evidence hybrid matches can return zero results instead of unrelated chunks, reducing false confidence when the KB does not contain the answer.

This is intentionally not a heavy ColBERT-style late-interaction index yet (Khattab and Zaharia 2020). The current product chooses lightweight local embeddings, BM25, query-aware ranking, optional cross-encoder reranking, streamed vector scans, and health diagnostics for commercial usefulness with low setup cost.

Project dogfood drove fixes for score compression, repeated same-file results,
garbage-query false positives, small-module discoverability, source-versus-test
ranking, indexing stability, and auto-mode false positives. Existing KBs should
be rebuilt or updated after upgrades that change indexing text.

## Quick Start

### Install

For Pi:

```bash
pi install npm:pi-knowledge
```

For OMP:

```bash
omp plugin install npm:pi-knowledge
```

On minimal Ubuntu or Debian systems, install native build tools first if OMP
must compile `better-sqlite3`:

```bash
sudo apt-get update
sudo apt-get install -y build-essential python3
omp plugin install npm:pi-knowledge
```

For Claude Code, Codex, Cursor, VS Code Copilot, or another MCP client, install the command globally and follow [docs/mcp-clients.md](docs/mcp-clients.md):

```bash
npm install -g pi-knowledge
```

npm 12 requires explicit approval for native/runtime dependency install scripts; the MCP guide provides the reviewed allow-list and verification steps.

For a local checkout, install dependencies and build before registration:

```bash
cd /path/to/pi-knowledge
npm ci
npm run typecheck
npm test
npm run build

# Register with the host you use:
pi install ./
omp plugin link "$(pwd)"
```

Use either the npm package or the local checkout for a host, not both. Check
Pi with `pi list` and OMP with `omp plugin list --json` when switching sources.

### Index and search

Ask the agent:

```text
Index my project docs at ./docs as "Project Docs".
Search my knowledge bases for "authentication flow".
```

The agent receives guidance to use `knowledge_symbol_search` and
`knowledge_search` when knowledge bases are available. Automatic behavior is
opt-in. Set one or both variables before starting Pi or OMP:

```bash
export PI_KNOWLEDGE_AUTO_INJECT=true # retrieve context before every model call
export PI_KNOWLEDGE_WATCH=true       # update directory KBs after file changes
```

The Pi/OMP extension and every MCP transport automatically ensure the selected profile daemon and leave it running when the client exits. Explicit daemon and MCP entry points are also available:

```bash
pi-knowledge-daemon status
pi-knowledge-daemon start --profile research
pi-knowledge-mcp                         # stdio; indexed search/symbol/show only
pi-knowledge-mcp --allow-root "$PWD" --allow-write
PI_KNOWLEDGE_MCP_HTTP_TOKEN="$(openssl rand -hex 32)" \
  pi-knowledge-mcp --transport http      # http://127.0.0.1:3210/mcp
```

HTTP mode is loopback-only and requires the bearer token. See [MCP Client Setup](docs/mcp-clients.md) for standard client configuration, capability flags, token handling, profiles, and lifecycle.

Most users should not set a profile. Advanced users can set `PI_KNOWLEDGE_PROFILE=research` or pass `--profile research` to isolate the database, vectors, daemon, watchers, and coverage snapshot.

Per-turn injection adds retrieval work and prompt context to every model call.
File watching applies only to directory-backed knowledge bases.

## Upgrade

### npm-installed package

Update only pi-knowledge in Pi:

```bash
pi update npm:pi-knowledge
pi list
```

Use `pi update --extensions` instead when every installed Pi extension should
be updated.

Update only pi-knowledge in OMP:

```bash
omp plugin upgrade pi-knowledge
omp plugin list --json
omp plugin doctor
```

Bare `omp plugin upgrade` and `omp update --plugins --check` report marketplace
plugin status; they do not confirm that this npm plugin was upgraded.

Install the unversioned Pi source (`npm:pi-knowledge`) to follow the npm
`latest` tag. Pi preserves explicitly versioned sources such as
`npm:pi-knowledge@<version>`. To remove a pin:

1. Run `pi list`.
2. Pass the exact pinned source shown there to `pi remove`.
3. Run `pi install npm:pi-knowledge`.


For a globally installed standalone MCP command:

```bash
npm install -g pi-knowledge
```

With npm 12, repeat the reviewed `--allow-scripts` list from [docs/mcp-clients.md](docs/mcp-clients.md). Restart persistent HTTP adapters and reconnect stdio clients after upgrading. A compatible client safely replaces an older profile daemon when the package/build protocol requires it; Pi/OMP session shutdown and MCP client shutdown do not stop the shared daemon.
### Local checkout

A linked checkout is updated from Git, not from the npm registry. Finish,
commit, or stash local edits before pulling. Exit Pi and OMP processes that use
the checkout before replacing dependencies or build output.

```bash
cd /path/to/pi-knowledge
git status --short
git pull --ff-only  # only when the checkout is clean and follows a remote branch
npm ci
npm run typecheck
npm test
npm run build
```

When actively developing local changes, skip `git pull --ff-only` and build the
current tree. `extension.js` prefers `dist/index.js`, so source edits are
inactive until the build succeeds. The local registration only needs to be
repeated when its path or host settings change.

Pi and OMP load extension modules once per process. Start a new host process
after a successful registry upgrade or local build. Then use `pi list` to
confirm Pi's selected source, or `omp plugin list --json` to confirm OMP's
installed version and path.

After releases that change indexing text, run `knowledge_doctor` and follow its
suggested reindex action. Source-backed knowledge bases can normally use
`knowledge_update`; rebuild only when diagnostics or release notes require it.

## Tools

| Tool | Description |
|------|-------------|
| `knowledge_plan` | Inspect an indexing source before writing a KB; reports scannable counts, suggested exclusions, and technical skips |
| `knowledge_add` | Index files, directories, URLs, PDFs, DOCX, or inline text |
| `knowledge_search` | Fast, semantic, lexical-anchored hybrid, deep, or adaptive search across one or all knowledge bases; supports file-type and path filters |
| `knowledge_symbol_search` | Lightweight exact or substring lookup for code symbols, route-like handlers, Markdown headings, config keys, and env vars; fall back to `knowledge_search` for methods or uncommon syntax |
| `knowledge_remove` | Remove a knowledge base by name or ID after `confirm: true` |
| `knowledge_update` | Incrementally re-index changed files in a source-backed file, directory, or URL knowledge base |
| `knowledge_show` | List all knowledge bases with stats |
| `knowledge_status` | Show engine status with health diagnostics (stale, orphans, coverage) |
| `knowledge_doctor` | Diagnose health score, skipped files, stuck jobs, stale data, and recommended fixes |
| `knowledge_configure` | Persist runtime prerequisites such as a Windows `node.exe` path for the isolated runtime worker |
| `knowledge_clear` | Remove all knowledge bases after `confirm: true` |
| `knowledge_export` | Export a KB to shareable JSONL file |
| `knowledge_import` | Import a KB from JSONL (re-embeds content) |

### Search Modes

- `fast`: BM25 keyword search for exact symbols, commands, and identifiers.
- `semantic`: vector search for conceptual matches.
- `hybrid`: lexical-anchored BM25 + vector search with normalized weighted score fusion. It requires keyword evidence to avoid low-confidence semantic false positives.
- `semantic_hybrid`: vector search plus optional BM25 weighted fusion without the hybrid lexical-evidence gate; use explicitly for semantic/multilingual queries where lexical overlap is weak but fused scoring is still useful.
- `deep`: hybrid retrieval followed by cross-encoder reranking.
- `adaptive`: hybrid retrieval followed by query-time contextual window expansion around seed chunks. It keeps the matched seed, prefers nearby/query-relevant neighboring chunks, and collapses overlapping windows from the same file.
- `auto`: selects a primary mode from the query shape and retries alternate modes when results are empty or weak.
- `code`, `config`, `errors`, `docs`, `decision`: intent aliases for agents. `code`, `config`, and `errors` bias toward exact lexical/symbol evidence; `docs` and `decision` keep the intended source type explicit.

Search profiles tune result count, snippet length, hybrid strictness, candidate breadth, adaptive context, and deep rerank breadth. `profile: "auto"` selects a runtime profile from query shape, mode, and KB source type; explicit tool parameters still win over profile defaults. Use `profile: "low_token"` for slow local models that need fewer, stricter, longer results in one call; use `precision` for identifiers/errors, `recall` for broad discovery, `long_context` for prose/specs, and `balanced` for compatibility.

Mode selection contract:

- Start with `hybrid` for most project questions that contain useful lexical anchors.
- Use `fast` for exact symbols, filenames, commands, error codes, API names, config keys, or quoted strings.
- Use `semantic` when the query is conceptual and exact terms may differ from indexed wording; use `semantic_hybrid` when weak lexical overlap should not block vector-backed fused results.
- Use `adaptive` when the answer needs nearby code, neighboring documentation sections, AST-related sibling methods where indexed, or enough context to make a safe edit.
- Use `deep` for high-stakes answers, ambiguous top results, or final verification when slower reranking is acceptable.
- If results are empty, follow the returned classified cause and action. `auto` records its attempted modes; do not retry a mode already listed.

Search results use balanced diversity reranking by default so near-duplicate chunks from the same file do not dominate the top results. Diversity scoring considers lexical overlap, same-file line proximity, overlapping adaptive windows, available embedding-vector similarity, file-level interleaving, and a small KB trust multiplier that favors ready file/directory sources over stale, URL, or imported text sources. In `adaptive` mode, code chunks with AST metadata can prefer same-parent/sibling chunks inside the same bounded file window; this is metadata-driven context expansion, not caller/callee analysis. Use `diversity: "off"` only when raw ranking order is needed for diagnostics. Agents can request search diagnostics to inspect mode fallback, selected profile, applied search tuning, ranking coverage, path/source/test boosts, adjusted scores, and indexed-only provenance such as chunk id, chunk hash, indexed timestamp, persisted stale flag, match reason, and adaptive `source_chunk_ids` where available.

Zero-result responses are self-classifying. `knowledge_search` distinguishes missing or unavailable KBs, KBs with no indexed chunks, embedding incompatibility, retrieval misses, score-threshold rejection, lexical-evidence rejection, metadata filtering, empty reranker output, and out-of-range pages. `knowledge_symbol_search` distinguishes missing symbol metadata, exact-name misses, symbol filters, unavailable KBs, and pagination. Both return concise two-line guidance plus a structured `details.miss` object; classification uses request and search-pipeline facts without running a source diagnostics scan.

`limit` must be an integer from 1 to 50. `offset` must be a non-negative integer, and `offset + limit` cannot exceed the bounded 800-candidate search window. Each selected KB may contribute candidates up to the profile-derived retrieval limit, but merged candidates are globally ranked and capped before deep reranking, adaptive expansion, or diversity work. Diagnostics expose per-KB retrieval breadth, retrieved, score-threshold-passed, eligibility-passed, metadata-passed, and diversity counts plus whether the global pool was truncated.

For best search quality, rebuild or update existing knowledge bases after upgrading. New indexes use contextual retrieval units: embeddings and FTS include file path, file type, Markdown heading breadcrumbs, and AST-derived code structure such as symbol names, scopes, parent symbols, and signatures while returned results keep the original chunk text readable. Before embedding, the complete contextual input is checked against the active provider budget; only oversized chunks are split again along structural boundaries.
Symbol/config/heading metadata and embedding-safe chunk boundaries are rebuilt during `knowledge_update`. `knowledge_doctor` reports `reindex_for_embedding_budget` for older KBs: file, directory, and URL sources can use `knowledge_update`; imported or inline-text sources should be re-imported or re-added from the original source.

## Embedding Configuration

Local embeddings are the default and require no API key:

```bash
PI_KNOWLEDGE_EMBEDDING=local:multilingual-e5-small
```

OpenAI or OpenAI-compatible embedding APIs can be selected with `PI_KNOWLEDGE_EMBEDDING`:

```bash
export PI_KNOWLEDGE_EMBEDDING=openai:text-embedding-3-small
export OPENAI_API_KEY=...
```

For self-hosted OpenAI-compatible servers, set either `PI_KNOWLEDGE_EMBEDDING_BASE_URL` or `OPENAI_BASE_URL` to the API root that contains `/embeddings`:

```bash
export PI_KNOWLEDGE_EMBEDDING=openai:Qwen3-Embedding-8B
export PI_KNOWLEDGE_EMBEDDING_BASE_URL=http://127.0.0.1:8080/v1
# Set PI_KNOWLEDGE_EMBEDDING_API_KEY or OPENAI_API_KEY only if your endpoint requires bearer auth.
```

Embedding input instructions must match the selected model. `PI_KNOWLEDGE_EMBEDDING_PREFIXES` accepts:

| Value | Query/document input | Intended use |
|-------|----------------------|--------------|
| `on` or `e5` | `query: ` / `passage: ` | Default local `multilingual-e5-small`; byte-compatible with existing indexes |
| `off` or `none` | Raw text | Models explicitly evaluated without instructions |
| `jina` or `jina-code` | Published Jina Code task prompts | `jinaai/jina-code-embeddings-1.5b` through an OpenAI-compatible endpoint |
| `custom` | Exact configured query/document instructions | Other instructed embedding models |

Jina Code example:

```bash
export PI_KNOWLEDGE_EMBEDDING=openai:jinaai/jina-code-embeddings-1.5b
export PI_KNOWLEDGE_EMBEDDING_BASE_URL=http://127.0.0.1:8080/v1
export PI_KNOWLEDGE_EMBEDDING_PREFIXES=jina-code
export PI_KNOWLEDGE_EMBEDDING_TASK=nl2code
```

The Jina preset controls input text only. The embedding server must independently implement the model's required last-token pooling and vector normalization. For custom instructions, set `PI_KNOWLEDGE_EMBEDDING_PREFIXES=custom` plus both `PI_KNOWLEDGE_EMBEDDING_QUERY_INSTRUCTION` and `PI_KNOWLEDGE_EMBEDDING_DOCUMENT_INSTRUCTION`; values are concatenated verbatim, so include delimiters such as a trailing newline.

API embedding failures are surfaced by default so configuration and context-window problems are visible. HTTP status, network, timeout, and cancellation categories remain structured across daemon and MCP boundaries; consumers can import `ProviderError` from `pi-knowledge` and read `status`, `code`, `provider`, `operation`, or `kind` directly without parsing the unchanged message text. `knowledge_status` and `knowledge_doctor` use the same safe provider facts to distinguish a retryable outage from a request/configuration rejection. A failed update keeps its previously published generation searchable. This is diagnostic guidance only: requests are not retried automatically. To explicitly allow query-time local fallback after API failures, set `PI_KNOWLEDGE_EMBEDDING_API_FALLBACK=local`; indexing/import/update document batches still fail instead of creating mixed-provider vector files. Local fallback is rejected during configuration when `jina-code` or `custom` instructions are selected because the local E5 model cannot reproduce those inputs. Inputs are never silently truncated.

OpenAI-compatible API vectors are validated and L2-normalized by the client before query use or persistence, so cosine-style dot products do not depend on a provider-specific vector magnitude. This normalization policy is part of the embedding signature. KBs created with an older API signature must run `knowledge_update`; `knowledge_doctor` reports `rebuild_vectors` when the active provider no longer matches stored vector semantics.

OpenAI-compatible embedding inputs use a 20000-character complete-input safety cap by default. Indexing splits oversized chunks before HTTP requests; direct oversized query/document calls fail explicitly. Adjust the cap with `PI_KNOWLEDGE_EMBEDDING_MAX_CHARS` when the remote model has a different context window. Changing the cap changes embedding compatibility and requires `knowledge_update`.

For self-hosted servers with smaller request limits, set `PI_KNOWLEDGE_EMBEDDING_BATCH_SIZE` to the maximum number of chunk inputs the server accepts per embedding request.

Stored KB metadata includes the embedding model, vector dimension, and a non-secret embedding signature containing the exact instruction strategy/task/hash. If the current query embedding is incompatible with a KB's stored vectors, or if an older KB has no signature metadata, `knowledge_search` skips vector retrieval for that KB and reports the specific mismatch; `knowledge_status` shows indexed versus active model/decoration and includes mismatches in aggregate health. Run `knowledge_update` after changing embedding providers, models, tasks, or instructions.

## Configuration

Full configuration details are in [docs/configuration.md](docs/configuration.md).

| Area | Environment variables |
|------|-----------------------|
| Profile and storage | `PI_KNOWLEDGE_PROFILE`, `PI_KNOWLEDGE_PROFILE_ROOT`, `PI_KNOWLEDGE_DIR`, `OMP_KNOWLEDGE_DIR`, `PI_CODING_AGENT_DIR`, `OMP_CODING_AGENT_DIR` |
| Runtime worker and model cache | `PI_KNOWLEDGE_MODEL_CACHE_DIR`, `PI_KNOWLEDGE_NODE_PATH`, `PI_KNOWLEDGE_RUNTIME_DIR` |
| Embedding provider | `PI_KNOWLEDGE_EMBEDDING`, `PI_KNOWLEDGE_EMBEDDING_API_KEY`, `OPENAI_API_KEY`, `PI_KNOWLEDGE_EMBEDDING_BASE_URL`, `OPENAI_BASE_URL`, `PI_KNOWLEDGE_EMBEDDING_PREFIXES`, `PI_KNOWLEDGE_EMBEDDING_TASK`, `PI_KNOWLEDGE_EMBEDDING_QUERY_INSTRUCTION`, `PI_KNOWLEDGE_EMBEDDING_DOCUMENT_INSTRUCTION`, `PI_KNOWLEDGE_EMBEDDING_MAX_CHARS`, `PI_KNOWLEDGE_EMBEDDING_BATCH_SIZE`, `PI_KNOWLEDGE_EMBEDDING_API_FALLBACK` |
| MCP HTTP | `PI_KNOWLEDGE_MCP_HTTP_TOKEN` |
| Reranker provider | `PI_KNOWLEDGE_RERANKER`, `PI_KNOWLEDGE_RERANKER_REVISION`, `PI_KNOWLEDGE_RERANKER_DTYPE`, `PI_KNOWLEDGE_RERANKER_REMOTE_HOST`, `PI_KNOWLEDGE_RERANKER_REMOTE_PATH_TEMPLATE`, `PI_KNOWLEDGE_RERANKER_RAW_LOGITS`, `PI_KNOWLEDGE_RERANKER_API_ENDPOINT`, `PI_KNOWLEDGE_RERANKER_API_BASE_URL`, `PI_KNOWLEDGE_RERANKER_API_KEY`, `PI_KNOWLEDGE_RERANKER_API_FORMAT`, `PI_KNOWLEDGE_RERANKER_API_TIMEOUT_MS`, `PI_KNOWLEDGE_RERANKER_MAX_DOC_CHARS`, `PI_KNOWLEDGE_RERANKER_API_RESULTS_PATH`, `PI_KNOWLEDGE_RERANKER_API_INDEX_FIELD`, `PI_KNOWLEDGE_RERANKER_API_SCORE_FIELD`, `PI_KNOWLEDGE_RERANKER_API_SCORE_DIRECTION` |
| Native lifecycle | `PI_KNOWLEDGE_ENABLE_NATIVE_IDLE_DISPOSE`, `PI_KNOWLEDGE_EMBEDDING_IDLE_MS` |
| Runtime features | `PI_KNOWLEDGE_WATCH`, `PI_KNOWLEDGE_AUTO_INJECT`, `PI_KNOWLEDGE_STALE_INDEXING_MS`, `PI_KNOWLEDGE_SCAN_TIMEOUT_MS`, `PI_KNOWLEDGE_OFFLINE`, `PI_KNOWLEDGE_SEARCH_PROFILE`, `PI_KNOWLEDGE_SEARCH_DEFAULT_LIMIT`, `PI_KNOWLEDGE_SNIPPET_MAX_LENGTH`, `PI_KNOWLEDGE_MIN_HYBRID_SCORE`, `PI_KNOWLEDGE_SEARCH_CANDIDATE_MIN`, `PI_KNOWLEDGE_SEARCH_CANDIDATE_MULTIPLIER`, `PI_KNOWLEDGE_ADAPTIVE_CONTEXT_LINES`, `PI_KNOWLEDGE_ADAPTIVE_MAX_CHARS`, `PI_KNOWLEDGE_ADAPTIVE_NEIGHBOR_TARGET`, `PI_KNOWLEDGE_DEEP_RERANK_CANDIDATES`, `PI_KNOWLEDGE_DEEP_RERANK_TOPK_MULTIPLIER` |
| Release fixtures | `PI_KNOWLEDGE_E2E_PDF`, `PI_KNOWLEDGE_E2E_DOCX` |

For Hugging Face Text Embeddings Inference rerankers, use `PI_KNOWLEDGE_RERANKER=api:<model>`, `PI_KNOWLEDGE_RERANKER_API_FORMAT=tei`, and `PI_KNOWLEDGE_RERANKER_API_ENDPOINT=http://127.0.0.1:8080/rerank`; TEI exposes OpenAI-compatible embeddings under `/v1`, but reranking uses `/rerank`.

## Pi and OMP Support

`pi-knowledge` supports Pi and [OMP](https://omp.sh/) through the packaged `extension.js` entry shim. The maintained Pi range is `0.35.0` through `1.10.0`, covering every loadable unified-extension release. Release validation checks every published version in that range across the `@mariozechner/pi-coding-agent` and `@earendil-works/pi-coding-agent` package scopes. Published Pi `0.70.3` cannot load any extension because its package imports a missing `src/utils/paths.js`; the matrix verifies and reports that upstream defect instead of claiming compatibility. The adapter preserves Pi `0.35.0`–`0.38.x` append-only prompts, Pi `0.39.0+` single-string prompts, both tool execution argument orders split at `0.51.0`, and current cancellation/progress/context behavior.

The maintained OMP compatibility range is `16.1.16` through `19.7.1`; release validation exercises both endpoints. The extension keeps the `pi.extensions` manifest accepted by that range, uses plain JSON Schema accepted by OMP, and preserves OMP's sectioned `string[]` system prompt.

Default session startup stays cold: the extension connects to the selected profile daemon only when a knowledge tool or opt-in auto-injection first needs it. `PI_KNOWLEDGE_WATCH=true` intentionally connects at session start to enable daemon-owned watchers. Each host extension factory owns only its client cache and in-flight startup guard; subagent or session shutdown invalidates that local state immediately without waiting on daemon startup and never stops the shared daemon. The host process never opens SQLite, vectors, model workers, or watchers.

The default profile atomically adopts one existing legacy Pi/OMP knowledge directory or creates `~/.pi-knowledge/profiles/default`. `~/.pi-knowledge/profiles.json` keeps that choice stable across Pi, OMP, CLI, and MCP. Explicit `PI_KNOWLEDGE_DIR` / `OMP_KNOWLEDGE_DIR` overrides apply only to the default profile. Named profiles are isolated under `~/.pi-knowledge/profiles/<name>`.

Compatibility coverage includes packaged entry loading, plain JSON tool schemas, tool registration and cancellation, prompt hooks, session lifecycle, native SQLite dependency resolution in the daemon, trusted Node 22+ startup, scoped Windows owner+DACL hardening without SACL privileges, Windows-safe worker transport, and parser stdio isolation. `knowledge_configure` persists an explicit trusted Node path when a packaged host cannot launch the daemon directly.

## Large Project Indexing

Indexing is designed as a stable long-running operation, not a quick background trick. `knowledge_add`, `knowledge_update`, and `knowledge_import` scan directories incrementally, embed and store chunks in hard-capped batches, stream vector files to disk, and report progress with file/chunk counts, chunks/sec, skipped file counts, elapsed time, and file ETA where available. Directory indexing starts with a metadata-only planning scan so large repositories can show total scannable files and skipped counts before expensive embedding starts.
Directory scans have no wall-clock timeout by default; entry-count, total-byte, depth, file-size, access, and cancellation bounds remain enforced. Operators who set `PI_KNOWLEDGE_SCAN_TIMEOUT_MS` to a positive integer opt into a limit for the whole traversal pass: caller work such as extraction, chunking, embedding, and storage performed between yielded files also consumes that elapsed budget. Timeout errors report completed entry/file counts. Invalid values fail daemon startup instead of recurring in watcher or diagnostics work. Set `0` for the default unbounded-duration policy and restart the selected profile daemon after changing it.

Directory indexing separates technical skips from user-confirmable suggestions. `knowledge_plan` inspects a source without writing a KB, so agents can show scannable files, suggested exclusions, and technical skips before asking the user to confirm scope. Unsupported binary/non-text files, oversized files, unreadable files, inaccessible paths, and documents that cannot be extracted are skipped for stability. Text files that may be private or low-signal, such as `.env`, credential-named files, generated reports, lockfiles, vendor text, build output text, and runtime/cache text, are suggested exclusions by default rather than permanent blocks. Agents should explain the privacy and search-precision tradeoff, ask the user when the choice is ambiguous, and then use `include_suggested_text` or focused `include_paths` when the user confirms those text files belong in the KB. Ordinary project configuration files such as `settings.json` or `appsettings.json` remain indexable because they often describe real system behavior.

Indexing progress is persisted in SQLite, not only printed as transient tool updates. `knowledge_status` shows the current or last indexing operation, phase, last progress message, last progress age, processed file/chunk counts, skipped count, and add/remove/unchanged counts. It also reports the in-memory active mutation owner with its operation, target, start time, and correlation ID, so a busy write identifies the operation that actually holds serialization instead of blaming the new request. `knowledge_doctor` exposes the same owner metadata, while `pi-knowledge-daemon status` returns it through the lightweight handshake without rescanning sources. Mutation ownership is released before a failed operation reaches its caller; an unsettled operation remains locked rather than being unsafely expired. A source-backed update keeps the last published `ready`/`stale` generation searchable while new chunks, symbols, and vectors are staged. Publication switches to an immutable vector generation and reconciles SQLite metadata in one transaction; failures retain the previous generation and successful-index timestamps while status/doctor expose the failed job.

Update and diagnostics paths are streaming-oriented: changed chunks and symbols use SQLite staging tables, new vectors are streamed to temporary/generation files, and final vector rebuilds iterate SQLite rows instead of loading the whole KB. Search avoids loading a full KB vector file or all chunk IDs into memory. Semantic and hybrid modes scan vectors from disk and retain only the top candidate vectors needed for ranking/diversity. `knowledge_status` reports stale files, orphaned chunks, coverage, skipped files, failed updates using the previous generation, and indexing jobs that appear stuck after interruption. `knowledge_doctor` summarizes the same signals as a health score with concrete actions. Only KBs without a valid published generation remain `indexing`/`error` and are skipped by search.

## Architecture

[DESIGN.md](https://github.com/nczz/pi-knowledge/blob/main/DESIGN.md) is the
historical technical design. For current behavior contracts, prefer this
README, the repository's
[AGENTS.md](https://github.com/nczz/pi-knowledge/blob/main/AGENTS.md),
[docs/configuration.md](docs/configuration.md), and the source-only
[ADR and pitfall notes](https://github.com/nczz/pi-knowledge/tree/main/docs).
The npm package includes the user-facing configuration and offline-mode guides;
the repository retains the broader design history.

## Data Storage

Storage is profile-scoped and never placed inside an indexed project:

```
<profile-storage>/
├── knowledge.db      ← SQLite metadata, chunks, FTS, symbols, and job state
├── vectors/          ← Embedding vectors per KB
├── models/           ← Local model cache
├── config.json       ← Profile runtime configuration
├── coverage.json     ← Advisory atomic profile scope/status snapshot
└── .runtime/         ← Private daemon ownership and manifest state
```

- **Default**: stable mapping recorded in `~/.pi-knowledge/profiles.json`
- **Named profiles**: `~/.pi-knowledge/profiles/<name>` unless `PI_KNOWLEDGE_PROFILE_ROOT` overrides the root
- **Backup**: stop the profile daemon, then copy the profile storage directory
- **Reset**: use confirmed `knowledge_clear`; do not delete live daemon files
- **Project safety**: indexed directories remain read-only
- **Coverage snapshot**: `coverage.json` contains absolute source paths and is sensitive, advisory point-in-time state; consumers must handle absence, staleness, and unknown schema versions
- **Updates**: schema migrations run automatically, but index-time behavior changes are reported by `knowledge_doctor` rather than silently rebuilding vectors at startup
- **Symbol and chunk-policy indexes**: `knowledge.db` stores lightweight symbol/config/heading metadata plus an embedding input policy version. File, directory, and URL KBs with retained source paths can rebuild them with `knowledge_update`; imported portable KBs and inline text KBs should be re-imported or re-added because they intentionally do not store an active local source manifest.

## Development

```bash
npm install
npm test          # Unit tests
npm run test:e2e # Smoke integration tests; PDF/DOCX cases skip unless fixture env vars are set
PI_KNOWLEDGE_E2E_PDF=/path/to/file.pdf PI_KNOWLEDGE_E2E_DOCX=/path/to/file.docx npm run test:e2e
npm run bench     # Indexing/search benchmarks
node --experimental-strip-types -e "import('./index.ts')" # Startup-light source import smoke
```

PDF/DOCX fixtures should be real local files outside the repository. Do not commit private fixture files, extracted fixture text, snapshots, or machine-specific fixture paths. A release-grade e2e pass requires both fixture env vars; a run with skipped PDF/DOCX cases is only a smoke pass.

## Release

Before publishing, update `package.json`, `package-lock.json`, and `CHANGELOG.md`, then run:

```bash
npm run check
npm run typecheck
npm test
npm run build
npm run test:e2e
PI_KNOWLEDGE_E2E_PDF=/path/to/file.pdf PI_KNOWLEDGE_E2E_DOCX=/path/to/file.docx npm run test:e2e
node -e "import('./extension.js')"
node --experimental-strip-types -e "import('./index.ts')"
npm pack --dry-run
pi -e ./extension.js
omp -e ./extension.js
git push origin main
gh release create vX.Y.Z --title "vX.Y.Z" --notes-file /path/to/release-notes.md
npm publish
```

Report any skipped or unverified gate explicitly. Do not describe smoke e2e as complete release-grade coverage.

## License

MIT
