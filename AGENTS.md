# Development Rules

## Code Style

- TypeScript strict mode, no `any` unless absolutely necessary
- ESM only (`"type": "module"`)
- Biome for formatting (tab indent, 120 line width) and linting
- No inline imports by default. Dynamic imports are allowed only for optional/heavy runtime paths that should not load at extension startup (for example model, parser, PDF/DOCX, or filesystem helpers inside rarely used tools).
- Use erasable TypeScript syntax (Node strip-only compatible)
- Avoid non-null assertions. Prefer explicit checks with actionable errors.
- Keep root `index.ts` startup-light: importing it with Node strip-only must not require Pi virtual modules beyond type-only imports.

## Commands

- `npm run check` — biome lint + format (run after every code change)
- `npm test` — unit tests
- `npm run test:e2e` — integration tests (requires Pi + model API key)
- Never run tests unless asked or after creating/modifying test files
- Before release or commit readiness, also run:
  - `node --experimental-strip-types -e "import('./index.ts')"`
  - `npm pack --dry-run`
  - `pi -e ./index.ts` or a one-shot `pi -e ./index.ts -p ...` dogfood
- PDF/DOCX e2e fixtures must be supplied via `PI_KNOWLEDGE_E2E_PDF` and `PI_KNOWLEDGE_E2E_DOCX`. Do not commit private fixture files or extracted fixture content.
- Treat plain `npm run test:e2e` as a smoke gate only when PDF/DOCX fixture env vars are unset. Release-grade e2e must run with both fixture env vars and report whether tests were skipped.
- External fixtures may live outside the repo, such as `~/Downloads`, but never persist fixture paths, extracted text, or private document content in tests, snapshots, docs, or commits. Report only non-sensitive summaries such as pass/fail and chunk counts.

## Commit Convention

- Format: `feat|fix|docs|refactor|test: <description>`
- One logical change per commit
- Stage only files changed in this session
- Commit readiness requires a clean explanation of which gates were run, which were skipped, and why.

## Review Contract

- Findings must distinguish blocking bugs, non-blocking risks, and documentation-only issues.
- Each conclusion must identify its verification level: static read, unit test, e2e smoke, release-grade e2e with external fixtures, Pi dogfood, or external dependency not verified.
- Do not call skipped tests a full pass. If a gate succeeds with skipped cases, say exactly which coverage did not run.
- Comments and docs must describe verified behavior. Compatibility shims should document the minimum contract they implement, not unverified host internals.
- Async lifecycle review (mandatory for any code with timers, event handlers, or dispose/shutdown):
  1. List every independent caller of the async function.
  2. Determine whether callers can overlap (timer + shutdown event, repeated tool calls, failed retries, same tick, etc.).
  3. Identify the guard state that prevents re-entry, double-dispose, duplicate timers, or stale callback work.
  4. Verify guard state is updated before any `await` that could yield to another lifecycle caller.
  5. Verify dispose/cleanup is idempotent: concurrent or repeated calls must not double-free resources or close already-closed handles.
  6. Verify reload/recreate paths wait for in-flight cleanup before constructing replacement resources.
  7. Treat lifecycle-only format diffs as behavior-sensitive; they still require this analysis before approval.

## Documentation Alignment

- Behavior contract changes belong in `AGENTS.md`.
- Contributor workflow changes belong in `CONTRIBUTING.md`.
- User-visible capability or install/development changes belong in `README.md`.
- Repeated bugs, runtime traps, or review learnings belong in `docs/known-pitfalls.md`.
- Architecture or dependency decisions belong in `docs/technical-decisions.md` or the relevant spec under `docs/`.
- Release or publish process changes must be reflected in the release checklist before the release commit.

## Testing

- Unit tests in `test/unit/` — no external deps, no network, fast
- E2E tests in `test/e2e/` — requires Pi runtime, may need API keys
- Benchmarks in `test/bench/` — performance regression tests
- Test file naming: `<module>.test.ts`

## Dependencies

- Pin exact versions in package.json
- Current approved production deps are exactly the pinned entries in `package.json`. Do not add new production deps without approval.
- Pi virtual modules (`@earendil-works/pi-*`, `typebox`) are provided by Pi at runtime, but this package should not require them as runtime imports from `index.ts` unless they are also declared or guarded. Type-only imports are acceptable.
- Add deps only when the user approves
- npm 12 dependency install-script approvals must remain version-pinned in `package.json`. Dependency upgrades must review the changed script source, update the exact approval pin, run `npm install-scripts ls`, and document any global-install allow-list change.

## Extension Development

- Entry point: `index.ts` (default export ExtensionFactory)
- Test with: `pi -e ./index.ts` (direct load, no install needed)
- Install locally: `pi install ./` (from project root)
- All tools must handle `signal?.aborted` for cancellation
- All tools must use `onUpdate` for progress reporting during long operations
- Production Pi/OMP, CLI, and MCP paths must access knowledge state through the selected profile daemon. They must not construct a fallback `KnowledgeEngine`, open profile SQLite/vector files, or own profile watchers.
- Profile selection is default-first: tools keep zero-config `default`; named profiles are selected only through `PI_KNOWLEDGE_PROFILE` or process CLI and isolate storage, runtime, watchers, daemon, and coverage output.
- One canonical profile storage directory has one daemon owner. Singleton takeover must fail closed for live/unverifiable owners or foreign endpoints; authenticated shutdown must remain reachable across package/build replacement.
- Default extension `session_start` and `before_agent_start` must remain profile/daemon-free. Tools and opt-in auto-injection lazily ensure the selected daemon; only `PI_KNOWLEDGE_WATCH=true` eagerly ensures it at session start. Maintained Pi compatibility spans the complete loadable unified-extension history from `0.35.0` through `1.10.0`: preserve the `systemPromptAppend` hook used by `0.35.0`–`0.38.x`, the single-string `systemPrompt` hook used from `0.39.0`, and both tool `execute` argument orders split at `0.51.0`. Published Pi `0.70.3` is excluded because its package imports a missing `src/utils/paths.js` before extension loading. OMP's ordered `string[]` prompt sections must remain intact. Client cache and in-flight startup state are extension-factory/session-local so one subagent shutdown cannot release another session; shutdown invalidates local state synchronously within OMP's bounded handler and must not stop the daemon. Watcher enable is monotonic in the daemon. Compatibility-sensitive releases must run the checked-in Pi boundary matrix and the full published-version matrix.
- The standalone MCP adapter exposes only indexed search/symbol/show data by default. Local source access, network access, mutation, and admin operations require distinct launch capabilities; live status/doctor diagnostics require admin because they rescan retained sources. Host approval metadata and destructive `confirm` fields are not authorization.
- MCP stdio and Streamable HTTP must use the same transport-independent protocol/capability core and public tool definitions. Stdio remains the default one-client transport; HTTP is an additional shared local-agent surface and must not change Pi/OMP extension hooks or daemon ownership.
- MCP HTTP must remain loopback-only (`127.0.0.1`, `::1`, or `localhost`), require a strong bearer token from `PI_KNOWLEDGE_MCP_HTTP_TOKEN`, validate supplied origins exactly, bound request/body/output/session/concurrency state, and never log credentials. Remote bind, TLS termination, browser CORS, and OAuth are out of scope until explicitly designed and fixture-tested.
- MCP protocol compatibility is a behavior contract: retain legacy `2025-11-25`, `2025-06-18`, and `2025-03-26` initialization/session behavior plus modern `2026-07-28` discovery, required request metadata, mirrored HTTP headers, typed completion results, required private caching hints on cacheable complete results, request-scoped SSE progress, and cancellation. Transport shutdown must stop admission, abort active work, drain with a bound, and remain idempotent without stopping the profile daemon.
- `<profile-storage>/coverage.json` is daemon-owned, versioned, atomic, owner-only advisory state. Reconcile it at daemon startup and after successful add/update/remove/clear/import; snapshot failure must not roll back the mutation and must be visible in daemon status.
- Source types are a behavior contract: directories/files/text/URLs must remain updateable or intentionally documented as one-shot. If adding a source type, cover add + update + status/diagnostics.
- URL indexing must preserve lightweight HTML structure before chunking: headings, block/paragraph boundaries, list items, table rows/cells, and common/numeric entities. Keep the default path dependency-free and non-rendering; do not add a browser, Docling, OCR, or layout runtime without explicit approval and fixture-backed retrieval evidence. Document the best-effort limits for malformed HTML and SPAs.
- Embedded PDF/DOCX parsers must run in the isolated Node worker with piped stdio so third-party output cannot reach the shared Pi/OMP TUI. Configure PDF.js through its supported API to emit errors only, never filter specific warning text or temporarily replace global console methods, keep fatal extraction failures observable, and destroy explicit PDF document proxies in `finally`.
- Long-running indexing paths (`knowledge_add`, `knowledge_update`, `knowledge_import`) must prefer streaming directory scans, bounded embedding batches, incremental DB writes, streamed vector writes, cancellation checks before and after model calls, and useful progress updates over one-shot memory-heavy work.
- Long-running indexing paths must persist job state, not only emit transient `onUpdate` messages. `knowledge_status` must be able to report operation, phase, last progress time, last message, processed files/chunks, skipped count, and add/remove/unchanged counts after the current TUI update has disappeared.
- Directory scanners must not read all file contents into an array for production add/update/diagnostics paths. Binary detection must read only a fixed-size sample before deciding whether to skip or index a file.
- Asynchronous directory scans have no absolute wall-clock limit by default. `PI_KNOWLEDGE_SCAN_TIMEOUT_MS` may set an operator-owned traversal-pass limit; caller work between yielded files counts toward it, errors must report visited entries/yielded files, invalid values fail daemon startup, and `0` disables it. Keep entry-count, total-byte, depth, file-size, access, streaming, and cancellation bounds independent from elapsed time.
- Update paths must not hold all new chunks, all final chunks, or all new vectors in memory. Stage changed chunks/symbols and removals incrementally, stream a complete immutable vector generation, then atomically publish rows/vector pointer/metadata/counts/success timestamps in one SQLite transaction. A failed update with an existing consistent generation must keep that generation searchable and preserve `updated_at`/`indexed_at`; surface failure through persisted job state and clean unreferenced staging/generation artifacts.
- Source freshness is a per-file verified-read contract, not a KB publication-time inference. Persist size/mtime/ctime/device/inode only after a stable read, stage that state with updates, and publish it atomically with chunks/vectors. Extraction failures retain the previous verification state; files changed after their verified read remain stale even when the update publishes successfully. Legacy KBs without verification rows fall back conservatively to chunk timestamps until a successful source update.
- Query-time vector search must not load an entire KB vector file or all chunk IDs into a long-lived cache. Prefer streaming/ranged vector reads and keep only top candidate vectors needed by ranking/diversity.
- Search candidate work must be bounded across multiple KBs. Retrieve with a bounded per-KB limit, merge and rank globally, then cap the pool before deep reranking, adaptive expansion, or diversity. Public pagination must keep `limit` within 1-50 and `offset + limit` within the 800-candidate global window. Diversity must remain O(n²), preserve stable tie behavior, yield cooperatively during large CPU-bound passes, and observe cancellation.
- OpenAI-compatible embedding APIs must support a configurable base URL via `PI_KNOWLEDGE_EMBEDDING_BASE_URL` or `OPENAI_BASE_URL`. API failures must surface by default; local fallback is allowed only when explicitly requested with `PI_KNOWLEDGE_EMBEDDING_API_FALLBACK=local`. API embedding input must keep a configurable final safety cap via `PI_KNOWLEDGE_EMBEDDING_MAX_CHARS`.
- Embedding and reranker provider failures must preserve a shared structured contract (`provider`, `operation`, failure kind, optional HTTP status or safe network code) across daemon RPC and MCP boundaries without exposing credentials or response headers. HTTP/network/timeout/cancellation remain distinct; retryability is diagnostic guidance, not automatic retry behavior. Failed source-backed updates persist the minimal provider facts while keeping an existing published generation searchable.
- OpenAI-compatible embedding response vectors must be validated and L2-normalized before query use or persistence. The client normalization policy is part of the embedding signature; incompatible older API-backed KBs must be surfaced through `knowledge_doctor` and rebuilt, never silently mixed.
- Every document chunk must be finalized against the complete embedding input, including provider prefix and contextual file/heading/code metadata, before hashing, vectorization, or persistence. Local limits must come from the embedding pipeline tokenizer in the existing model worker; API limits use the configured complete-input character cap. Oversized inputs must be structurally split or fail explicitly, never silently truncated. Keep safe chunks unchanged, apply the same policy to add/update/import/URL/inline paths, and expose outdated KBs through a lightweight `knowledge_doctor` action instead of automatic startup reindexing.
- Embedding input decoration is part of the vector-space contract. Keep E5 `on`/`off` signatures byte-compatible; Jina/custom strategies must sign task/instruction hashes without persisting raw instructions. Query, document, budget measurement, API request, search, update, status, and doctor must use the same resolved decoration and structured compatibility result. Reject ambiguous strategy/task/custom env combinations and reject local fallback when the local E5 model cannot reproduce the selected instructions.
- `knowledge_search` mode guidance is a behavior contract: `hybrid` default, `fast` exact symbols/files/errors/config, `semantic` conceptual wording, `adaptive` surrounding context for implementation, `deep` high-stakes or ambiguous verification, `auto` tool-owned selection/fallback. Intent aliases `code`, `config`, `errors`, `docs`, and `decision` must map to stable retrieval behavior and remain documented. Empty/weak results should trigger one mode retry before declaring no answer.
- `knowledge_search` profiles are a behavior contract: `auto` selects runtime tuning from query shape, mode, and KB source type; `balanced`, `low_token`, `precision`, `recall`, `long_context`, `code`, and `docs` tune default result count, snippet length, hybrid threshold, candidate breadth, adaptive context, and deep rerank breadth. Explicit tool parameters must override env vars, env vars must override profile defaults, and diagnostics must expose the applied tuning, per-KB retrieval breadth, retrieved/threshold-passed/eligibility-passed/metadata-passed/diversity counts, and global candidate truncation.
- `knowledge_symbol_search` is the exact lookup path for code symbols, Markdown headings, config keys, env vars, and route-like identifiers. Keep symbol metadata lightweight and derived from indexed source; do not introduce startup-heavy parser imports in root `index.ts`.
- `knowledge_search` diagnostics/provenance are a behavior contract. Results should expose selected profile/tuning, chunk id, chunk hash, indexed timestamp, persisted stale flag, and match reason. Query-time search must remain indexed-data-only; live source freshness belongs to capability-gated status/doctor diagnostics.
- Zero-result responses are a behavior contract. `knowledge_search` and `knowledge_symbol_search` must return an engine-owned structured miss reason/action plus concise agent-facing text. Classify only from request and pipeline facts, keep auto attempt summaries bounded, never infer source coverage from query text or KB roots, and never trigger a diagnostics/filesystem sweep to format a miss.
- Cross-KB ranking should keep a small trust multiplier so ready file/directory sources outrank stale, URL, or imported text sources when evidence is otherwise comparable. This multiplier must not overpower strong query relevance.
- `knowledge_doctor` is the product-level health check. Keep its health score, skipped-file transparency, stuck indexing detection, stale/orphan findings, concrete actions, and machine-readable action codes aligned with `knowledge_status` and docs.
- `knowledge_configure` persists local runtime prerequisites such as the model-worker Node executable path. It must validate Node 22+ before writing config, support Windows `node.exe` paths with spaces, and avoid relying on environment variables injected after OMP has already started.
- Windows path hardening must operate only on owner+DACL (`AccessControlSections.Owner | Access`) through typed `DirectoryInfo`/`FileInfo` APIs, preserve group/SACL data, avoid `Set-Acl` whole-descriptor persistence and `SeSecurityPrivilege`, write only when semantic checks fail, post-verify, fail closed, and combine private-path/ancestor checks in one PowerShell process where the callsite needs both.
- KB mutation paths must guard against overlapping writes. Manual update, watcher update, remove, clear, import/export, shutdown, and future rebuild paths must not close DB handles, delete KB rows, or replace vector files while an in-flight mutation for the same KB is active.
- Mutation ownership must use explicit operation tokens registered before work starts and released in `finally` before failure reaches the caller. Busy errors and watcher retry logic must use the typed owner state, not message parsing; `knowledge_status`, `knowledge_doctor`, and the lightweight daemon `ping`/CLI status path must expose the active operation, target, start time, and correlation ID. Never expire or force-release an unsettled mutation because that can overlap SQLite/vector writes.
- Directory indexing must remain guarded against generated/vendor/runtime artifacts by default. Binary bundles, `.app` bundles, and unsupported non-text artifacts are technical skips; generated/vendor/runtime text is a suggested exclusion that can be included after user confirmation. Do not globally exclude browser-domain source names such as `chromium`, `chrome`, `firefox`, `webkit`, or `browsers`.
- Text files must not be permanently blocked only because they look risky or low-signal. `.env`, private-key-looking text, credential/secret-named text, generated reports, lockfiles, vendor text, build output text, and runtime/cache text are suggested exclusions by default, but `knowledge_add` must allow confirmed inclusion through `include_suggested_text` or focused `include_paths`.
- Hard skips are reserved for technical limits: unsupported binary/non-text files, oversized files, unreadable files, inaccessible paths, and supported document types that fail extraction. Agent guidance for `knowledge_add` must tell agents to index project source/docs/config at a directory level, avoid per-file indexing loops, explain precision/privacy tradeoffs for suggested exclusions, and ask the user before including risky or low-signal text.
- `knowledge_plan` must remain a no-write scope inspection tool. Agents should use it before broad directory indexing or risky/private scope decisions, then call `knowledge_add` with the confirmed include/exclude options.
- Directory KB update behavior must preserve confirmed scope options. If `knowledge_add` included suggested-excluded text via `include_suggested_text`, `include_paths`, or `exclude_paths`, `knowledge_update` must reuse those persisted source options instead of silently dropping or adding files.
- Import/export must remain portable across machines. Do not export local absolute source paths as active update sources.
- Remove/clear are data-deletion operations, not only SQLite metadata deletion. They must delete KB vector files and must not run while add/update/import mutations are active or after engine shutdown has started.
- Public destructive tools (`knowledge_remove` and `knowledge_clear`) require explicit user confirmation and must be called with `confirm: true`.
- `knowledge_search` score semantics are "higher is better" after leaving search modules, including BM25 fast mode.
- `knowledge_status` diagnostics must handle directory, single-file, text, and URL KBs without false stale/orphan reports; surface stale legacy `indexing` state, stuck running jobs, and failed updates that retain the previous generation. `knowledge_search` must skip KBs without a consistent published generation, while a ready/stale KB undergoing or recovering from an update remains searchable through its previous generation.
- File watching must keep the polling fallback; native `fs.watch` can fail or stop under local resource limits.
- Local Transformers.js models must run in the isolated model worker, not in the Pi TUI process. Native idle-dispose is opt-in only because macOS arm64 `/quit` can abort with `mutex lock failed` after `onnxruntime-node` is loaded in the main process.

## File Organization

- `src/` — implementation modules (never import from test/)
- `test/` — test files only
- `docs/` — research, decisions, specifications
- `spike/` — throwaway validation code (not production)
- Root `index.ts` — extension entry point

## Language

- Code: English
- Comments: English
- Commit messages: English
- Documentation: 繁體中文 or English (match existing file)
- User-facing tool descriptions: English (Pi convention)
- Runtime environment variables and host compatibility behavior must be documented in `docs/configuration.md`; README should keep a concise user-facing summary. Pi/OMP compatibility changes must also update `docs/technical-decisions.md` or `docs/known-pitfalls.md` when they affect entry loading, native dependency resolution, storage paths, model-worker startup, or shutdown.
