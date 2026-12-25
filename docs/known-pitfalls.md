# 已知的技術陷阱與經驗

開發中遇到的問題，避免未來重複踩坑。

## tree-sitter 版本相容性

```
✅ 可用/發布基準: tree-sitter@0.21.1 + peer-aligned supported grammars
✅ 舊可用但會警告: tree-sitter@0.25.1 + root runtime override + mixed grammar peers
✅ 舊基準: tree-sitter@0.22.4 + grammars@0.23.x (Node 22+/24 source build may fail)
❌ 失敗: tree-sitter@0.25.0 (Node 22+/24 source build still uses too old C++ standard)
❌ 失敗: tree-sitter@0.25.1 without root override (TypeScript/Java/Rust peer ranges lag)
❌ 失敗: tree-sitter@0.21.1 + grammar@0.25.0 (nodeTypeNamesById undefined)
```

Current parser baseline pins `tree-sitter@0.21.1`, `tree-sitter-bash@0.21.0`,
`tree-sitter-c@0.21.4`, `tree-sitter-cpp@0.23.2`, `tree-sitter-go@0.21.2`,
`tree-sitter-javascript@0.23.1`, `tree-sitter-python@0.21.0`, `tree-sitter-rust@0.21.0`,
`tree-sitter-qmljs@0.3.1`, and keeps `tree-sitter-typescript@0.23.2` /
`tree-sitter-java@0.23.5`. This is intentionally older than the latest runtime/grammar mix because
npm only applies overrides from the consumer root, not from an installed dependency package; a
published extension must therefore ship a dependency graph that is peer-clean without relying on
package-local overrides. If upgrading back to newer grammar packages, first verify both a clean
npm install from the packed tarball and the supported AST language smoke tests.

`.h` headers remain text by default. Header files are ambiguous between C and C++; use explicit
`.hpp`/`.hh`/`.hxx` for C++ AST indexing. Qt macro forms such as `Q_OBJECT`, `signals:`, and `slots:`
can produce tree-sitter errors and intentionally fall back to text chunks instead of partial AST claims.

QML support uses `tree-sitter-qmljs@0.3.1`; it extracts structural UI metadata only.
It is not a Qt semantic analyzer and does not infer runtime signal wiring or component instantiation beyond parsed file structure.

## PDF/DOCX — 已解決 (v0.2.0)

最終方案不用 pdf-parse。改用：
- **PDF**: `unpdf` (pure JS, `extractText(Uint8Array)`) ✅ 中文 PDF 實測通過
- **DOCX**: `mammoth` (pure JS, `extractRawText({path})`) ✅ 中文 DOCX 實測通過

pdf-parse v2.x 的 class-based API 過於複雜且 bundle 巨大，已棄用。

PDF.js 預設會把非致命 parser diagnostics 寫到 `console.warn`。Document extraction 若在 Pi/OMP extension
host 內執行，raw warning 可能直接到達 full-screen TUI 的 stdio。PDF/DOCX extraction 因此共用既有的
isolated Node worker；worker stdout/stderr 都是 pipe，第三方 parser output 不會直接寫入 host terminal。

PDF extraction 仍須透過 `getDocumentProxy` 明確使用 `VerbosityLevel.ERRORS` 對應的 verbosity，並在
`finally` destroy document proxy，形成 parser-level defense in depth。這項防護涵蓋所有 PDF.js warning
paths，不可比對特定 warning 文字，也不可暫時覆寫 process-global `console.warn`。真正的 extraction
exception 透過 worker response 正常回傳。OMP packaged host 若不是 Node，會使用與 local model 相同的
Node 22+ discovery、IPC 與 stdin/stdout JSONL fallback。

## PDF/DOCX e2e fixture gate

`npm run test:e2e` 在沒有 `PI_KNOWLEDGE_E2E_PDF` / `PI_KNOWLEDGE_E2E_DOCX` 時會 skip 真實文件抽取測試。這是為了避免把私有 PDF/DOCX fixtures 寫進 repo，但也代表 plain e2e 只能算 smoke pass。

商用品質或 release-grade 驗收必須帶外部 fixture env vars 跑過：

```bash
PI_KNOWLEDGE_E2E_PDF=/path/to/file.pdf PI_KNOWLEDGE_E2E_DOCX=/path/to/file.docx npm run test:e2e
```

不要把 fixture 檔案、抽取文字、snapshot 或本機絕對路徑 commit 進 repo。回報只寫 pass/fail、是否 skipped、chunk count 等非敏感摘要。

## Pi modelRegistry 不提供 API key

`ctx.modelRegistry` 只管 chat model auth。沒有 `getApiKey(provider)`。Extension 用 `process.env.OPENAI_API_KEY`。這是 Pi 的設計，不是 bug。

## OpenAI-compatible embedding 設定錯誤不能靜默降級

自架 embedding server（例如 llama-server 的 OpenAI-compatible `/v1/embeddings`）需要可設定 base URL。產品支援 `PI_KNOWLEDGE_EMBEDDING_BASE_URL`，也相容常見的 `OPENAI_BASE_URL`。兩者都應指向包含 `/embeddings` 的 API root，例如 `http://127.0.0.1:8080/v1`。

API embedding 失敗時，預設必須把 HTTP status 與短錯誤內容回報給使用者。不要靜默 fallback 到 local ONNX，否則 API key、base URL、model name、context window 等設定錯誤會被藏起來，使用者只會得到較慢或不同模型產生的 KB。只有使用者明確設定 `PI_KNOWLEDGE_EMBEDDING_API_FALLBACK=local` 時才允許 fallback，且必須輸出 warning。

即使 chunker 已避免產生巨大 Markdown/text chunk，API provider 仍應保留最後一道 input 長度保護，避免外部 OpenAI-compatible server 因 model context window 較小而回 400。預設 `PI_KNOWLEDGE_EMBEDDING_MAX_CHARS=20000`，使用不同 context window 的 self-hosted model 時可調整。這是 safety cap，不應取代 chunker 的 bounded chunk 修復。

## @huggingface/transformers 一站式

不要分開裝 onnxruntime-node + tokenizer。`@huggingface/transformers` 包含：WASM tokenizer + ONNX inference + model download + progress callback。

## BM25 CJK 注意事項

FTS5 query builder 的 term filter 不能用 `length > 1`（CJK 逐字分隔後每個字 1 char）。必須 `> 0`。

## BM25 score 方向

SQLite FTS5 的 `bm25()` 分數是「越小越相關」。`KnowledgeEngine.search()` 對所有 search modes 的最終排序語意是「score 越大越相關」，所以 BM25 module 必須在 SQL 層 `ORDER BY bm25(chunks_fts)`，但回傳 `-bm25(chunks_fts) as score`。否則 `mode: "fast"` 會被 engine 的全域排序反轉。

## Cross-KB candidates must be globally bounded before expensive ranking

只限制每個 KB 的 retrieval `topK` 不等於限制整次搜尋。當同時搜尋多個 KB 時，候選數會乘上 KB 數量；若 adaptive expansion 或 MMR diversity 直接吃合併後的全部候選，CPU、記憶體與取消延遲都會隨 KB 數增加。

正確順序是每個 KB 使用 bounded retrieval limit，合併後完成 query-aware ranking、confidence gate、排序與 metadata filter，再套用一次全域 candidate cap；deep rerank、adaptive expansion 與 diversity 只能處理這個 bounded pool。Public `limit` 必須在 1-50、`offset` 必須是非負整數，且 `offset + limit` 不得超過 800。Diagnostics 必須同時揭露 per-KB retrieval limit、retrieved/filtered/diversity counts 與 truncation，否則效能問題會被「結果只有十筆」掩蓋。

MMR 如果每一輪對每個未選候選重新掃過所有已選結果，會形成 O(n³)。保留每個候選目前最大的 redundancy，選出新結果後只更新一次剩餘候選，可維持相同的 max-redundancy 公式與 stable tie order，並降為 O(n²)。CPU-bound loop 仍要定期檢查 `AbortSignal`、在 bounded slice 後讓出 event loop；只在外層 async function 檢查取消不足以提供可接受的互動性。

## Zero-result classification must use pipeline stages

`retrieved_candidates > 0` 且 `filtered_candidates === 0` 不能直接宣稱所有候選都低於 threshold；lexical evidence gate 或 metadata filter 也可能清空結果。搜尋必須分別記錄 retrieval、threshold-passed、eligibility-passed、metadata-passed 與 final ranked counts，再由 engine 決定 miss reason。`auto` 必須保留各次嘗試的 bounded summary，不能只用最後一次 tuning 代表整個搜尋；若最後顯示的 miss 來自較早嘗試，`mode_used` 必須指向同一次嘗試。

`path_pattern` 比對的是 indexed chunk 的相對 `file_path`，不是 KB 的絕對 `source_path`。不能用兩個字串是否互含來宣稱 KB 沒有 coverage，也不能從 query 自由文字猜測目標路徑。完整 stale-file/coverage 判斷需要 diagnostics source scan；零結果 formatter 不得為了附註 freshness 同步執行 `diagnoseKB()`。

## URL source type 不能偷用 text

URL indexing 如果把 `source_type` 存成 `text`，`knowledge_update` 會走本機檔案存在性檢查，對 `https://...` 永遠失敗。URL 必須是正式 source type，並在 update 時重新 fetch。

## URL HTML 不可壓成單行純文字

直接移除所有 tags 再做 `\s+ → " "` 會消滅 heading、paragraph、list 與 table row 邊界。索引雖成功，heading breadcrumb、section-level chunk 與 line provenance 都不存在。輕量路徑應先把 HTML block semantics 正規化成 Markdown-like text，再交給 heading-aware chunker。

這個正規化器是 bounded best-effort，不宣稱完整 HTML parsing。它不執行 JavaScript、不載入 browser、不做 Readability/OCR/layout inference；遇到 SPA 或複雜 malformed HTML 時應保留限制說明，而不是加入預設重型 runtime。

## 單檔 diagnostics 路徑

Directory KB 的 chunk `file_path` 是相對路徑；single-file KB 的 chunk `file_path` 是絕對路徑。`knowledge_status` 做 stale 檢測時，只有 directory KB 可以 `join(source_path, relPath)`；single-file KB 必須直接 stat 該絕對路徑。

## Import/export portable contract

JSONL export 是分享格式，不是原機器 source manifest。不要把本機 absolute `source_path` 匯出後再匯入成 active source，否則另一台機器會出現不可更新或錯誤 diagnostics。Imported KB 應當視為 portable text source，必要時重新 add 原始資料來源。

Import/export 也必須維持 streaming 語意。不要用 `readFileSync(...).split("\n")` 或 `getChunksByKB().map(...).join("\n")` 重新引入全量 heap 放大；大型 KB 匯入匯出應逐行處理、以 bounded batch embedding/store，並支援 cancellation。

Export 必須寫到同目錄 temporary file，成功完成後才 rename 到使用者指定的 `outputPath`。取消或失敗只能刪 temporary file，不能刪除或截斷使用者既有 export 檔。Export 雖然是讀取操作，也要納入 engine lifecycle guard，避免和 remove/update/shutdown 交錯。

## Remove/clear data deletion contract

`knowledge_remove` 與 `knowledge_clear` 的使用者語意是刪除 KB 衍生資料，不只是刪 SQLite rows。Engine layer 必須在刪 DB row 的同時刪除 `vectors/<kb.id>.bin`，因為 storage layer 不知道 knowledge directory。失敗 cleanup 也要刪除 temp vector 和可能已 rename 的 vector file，避免 private embedding data 殘留在 `~/.pi/knowledge` 或 `~/.omp/knowledge`。

## File watcher fallback

`fs.watch(dir, { recursive: true })` 在 macOS/Node 環境中仍可能因 `EMFILE: too many open files` 或平台限制失效。`startWatcher` 必須保留 polling fallback；狀態顯示的 active watcher count 應計入 native watcher 或 poller。測試 watcher 時至少等待 `POLL_MS + DEBOUNCE_MS`。

Watcher snapshot 必須套用與 indexing scanner 一致的 suggested exclusions / include / exclude options。否則大型 repo 即使 indexing 排除了 `node_modules`、`.git`、`dist`、runtime cache，watcher 仍會每輪掃完整 tree 或因 ignored file 改動觸發 update。Initial baseline 期間的 native event 也必須先以 canonical root 正規化，再對前後 scannable snapshot 判斷 relevance；不能因為 baseline 尚未完成就把所有 event 無條件排成 update。

## SQLite iterator/update lifecycle

`better-sqlite3` 的 `.iterate()` 會讓 statement lifecycle 跟 JS iterator 消費方式綁在一起。Search、status、doctor 或 vector rebuild 如果中途 break、return、throw，後續同一 connection 的 write 可能遇到 `This database connection is busy executing a query`。Production paths 不應把 live SQLite iterator 傳入可能提前返回的 helper，也不應在 live `chunks` iterator 迴圈內寫 DB。改用 bounded `.all()` 分頁 generator，讓每批 query statement 在 yield 前已完成。

`knowledge_update` 還必須以 KB id 做 in-flight coalescing。Watcher 自動更新、手動 `knowledge_update`、重試與 shutdown 都可能重疊；guard state 必須在任何可 yield 的 work 前建立，dispose 必須等待 active update settle 後再關 DB。

所有 destructive/mutation paths 都要尊重同一個 lifecycle gate。`add`、`import`、`update`、`remove`、`clear` 不可在任一 KB mutation active 時交錯；`dispose()` 開始後必須在任何 await 前設 shutdown state，late tool wrapper 呼叫只能拒絕，不能再拿舊 engine reference 寫 DB 或 vector files。

`knowledge_update` cancellation 不能把原本 ready/stale KB 變成 error，也不能提前刪除可見 symbols。新增 chunks、臨時 vector files、replacement vector files 都必須可回滾；舊 chunks/symbols 只可在 replacement vector 成功建立後的 commit path 替換。

## Pi virtual modules vs Node import

Pi binary 會以 virtual modules 提供 `@earendil-works/pi-*` 和 `typebox`，但裸 Node / CI 不會。Package entry 應避免 runtime import 這些 module，或把它們列入 dependency。pi-knowledge 透過 `extension.js` shim 載入已 build 的 `dist/index.js`，並在本地未 build 時 fallback 到 source `index.ts`。至少要通過：

```bash
npm run build
node -e "import('./extension.js')"
```

這能提早發現 package entry、dist 或 startup 依賴問題。

## OMP Bun binary native dependency resolution

OMP plugin install validation runs in a Bun binary path that can statically resolve literal `import()` / `require()` targets before runtime guards run. Keep `extension.js` and root `index.ts` startup-light: do not statically import modules that pull native dependencies such as `better-sqlite3`.

Bun binary resolution may also fail to resolve hoisted dependencies from bare package specifiers. Optional runtime loaders should first try a non-literal dynamic import, then use `createRequire(import.meta.url)` with a non-literal package name so validation does not pre-resolve it. Native loaders may additionally need to walk parent directories for the installed package entry and load an absolute path.

On minimal Ubuntu/Debian servers, OMP's Bun-based npm install currently cannot use
`better-sqlite3` prebuilds and falls back to `node-gyp rebuild`. A failure like
`prebuild-install warn install 'better-sqlite3' is not yet supported in Bun` followed by
`gyp ERR! stack Error: not found: make` means the host is missing native build tools. Current
releases should not emit Tree-sitter peer override warnings during a clean npm install; if that
warning reappears, re-check the parser dependency graph before treating it as harmless. Install
`build-essential` and retry:

```bash
sudo apt-get update && sudo apt-get install -y build-essential python3
omp install npm:pi-knowledge@latest --force
```


## Windows OMP model-worker IPC

**症狀**: Windows 上用 OMP 執行 `knowledge_add`，第一次本地 embedding batch 可能回報 `child.send is not a function`、`Model worker is not connected`，或在 host 層噴出 `ENOENT: no such file or directory, uv_spawn 'node'`。

**原因**: OMP packaged host 或 Bun 相容層可能回傳沒有 Node IPC `.send()` 的 `child_process.fork()` child object；Windows 使用者也可能沒有把 Node 加到 `PATH`，或把含空白的 `node.exe` 路徑連同引號寫入環境變數。這不是索引來源內容、SQLite 或 KB 名稱問題，而是本地 model worker transport 啟動層的相容性問題。

**緩解/修復**:
- model worker client 必須先檢查 worker 檔案存在與 Node 22+ 可用，不可讓 missing Node 變成未捕捉的 `uv_spawn 'node'`。
- Windows Node discovery 應檢查 `PI_KNOWLEDGE_NODE_PATH`、持久化 `knowledge_configure` 設定、`NODE`、NVM symlink、Volta、常見 `Program Files\nodejs\node.exe`、`LOCALAPPDATA\Programs\nodejs\node.exe`、Codex `LOCALAPPDATA\OpenAI\Codex\runtimes\cua_node\*\bin\node.exe` 與 `PATH`；路徑外層引號要先剝掉。
- 優先使用 Node `fork()` IPC；若 `child.send` 不存在，關掉該 child 並自動 fallback 到 `spawn(node, ... --stdio)` 的 stdin/stdout JSONL protocol。
- stdio fallback 的 stdout 只能承載 framed JSON response；worker/stdout logging 必須 redirect 到 stderr，避免 transformers/ONNX log 污染 protocol。
- Windows/OMP 使用者若 worker startup 仍失敗，可設定 `PI_KNOWLEDGE_NODE_PATH` 指向完整 `node.exe`，或改用 OpenAI-compatible embedding provider。

## Biome 2 config schema

Biome 2 使用 `assist.actions.source.organizeImports` 和 `files.includes`；舊的 top-level `organizeImports` 與 `files.ignore` 會讓 `npm run check` 直接失敗。每次升級 Biome 後先跑 `npm run check` 確認 gate 本身可用。

## 開發品質方法論

1. 實作後切換嚴格 review 角色（找 overclaim、走捷徑、未驗證）
2. Dogfood（真實 Pi session，不只 unit test）
3. 修正到文件完全對齊事實才 commit
4. CHANGELOG + README + DESIGN.md 每次 commit 前檢查
5. 回報每個 gate 的驗證層級；skipped tests 不能宣稱完整通過
6. Code comments 只能描述已驗證行為，compatibility shim 要記錄 minimum contract，不要 overclaim host internals

## Contextual Retrieval 品質陷阱

Contextual Retrieval 不能只靠「把鄰近 chunk 多塞一點」解決。常見失敗模式:

- 只增加搜尋量，沒有改善 top results 的排序品質。
- README、評估報告、總覽文件因為包含大量關鍵詞而重複佔據 top results。
- 小模組或單檔 source（例如 `stt/stt.go`）被大型文件或測試檔壓過。
- 查詢沒有足夠證據時仍硬回傳 go.sum、README 或其他無關 chunk。
- `file_type` alias 或 metadata 標記錯誤，導致 `md`/`go` filter 測試失真。
- 生成的知識庫評估報告被再次索引，造成自引用污染。
- locale/i18n translation catalog 因為含有大量 UI 文案，在實作導向查詢中壓過真正的 source file。

修正時必須同時檢查四層:

1. index-time searchable text 是否包含 file path、file type、heading breadcrumbs、code symbols、scope、parent symbol 與 signature。
2. query normalization 是否處理 camelCase、punctuation、常見 typo、plural/stem 與 CJK token。
3. query-time ranking 是否區分 source/doc/test/setup intent，並提供 diagnostics。
4. confidence gate 是否能讓低證據查詢回傳 0 結果。

如果變更 index-time searchable text、metadata、file type detection 或 chunking，必須重建或 update 既有 KB 才能驗證真實效果。單純 ranking/query-time 變更可直接用現有 KB dogfood。

搜尋模式不能完全交給 agent 猜。工具提示、skill、README 與 AGENTS 必須一致說明:

- `hybrid`: 預設模式，適合有明確 lexical anchor 的多數專案問題；它不是 vector-only semantic recall，低 keyword evidence 會被 gate 掉。
- `fast`: 精確 symbol、檔名、指令、錯誤碼、API、config key、quoted string。
- `semantic`: 概念問題，使用者用語可能和文件/程式碼字面不同，或 `hybrid` 沒有 lexical match 但 KB 理論上應該有答案。
- `adaptive`: 需要鄰近脈絡、相關 section、準備改 code，或需要同檔案 AST parent/sibling context。它是 bounded metadata-driven expansion，不是 caller/callee graph。
- `deep`: 高風險答案、top results 模糊、或最後驗證。

如果結果空或明顯弱，但 KB 理論上應該有答案，agent 應該換 mode 重試一次；如果結果重複，先用 `diversity: "strong"` 或 `adaptive`，不要只提高 limit。

`auto` mode 是工具層 fallback，不是單純 prompt 建議。它必須回傳實際 `mode_used` 與 `retry_modes`，並避免 exact lookup 查不到後接受零 lexical evidence 的 semantic 假陽性。

`knowledge_symbol_search` 是 exact lookup 的第一層，不是完整 code graph。它應索引 lightweight、可重建的 metadata: AST-backed function/method/class/interface/type/variable、Markdown heading、config key、env var。不要為了 symbol lookup 在 root entry 或一般啟動路徑引入 LSP、tree-sitter 或大型 parser；tree-sitter 只能在 indexing/chunking 路徑 lazy-load。如果需要 caller/callee graph 或 rename 語意，應作為後續明確設計，而不是塞進 Pi/OMP 外掛的 startup path。

`knowledge_search` adaptive mode 可以用 AST metadata 偏好 same-parent/sibling chunks，但它仍只在 bounded same-file candidate window 內做 retrieval-time context selection。不要把這描述成 full code graph、caller/callee、reference search 或 rename-safe lookup。舊 KB 如果沒有 `scope` / `parent_symbol` / `symbol_kind` metadata，adaptive 會退回 line proximity + lexical coverage；需要 `knowledge_update` 或 rebuild 才有 AST-aware expansion。

`knowledge_search` 的 `path_pattern` 是 substring filter，不是 glob/LSP path query。Agent 若需要鎖定檔案或目錄，可以搭配 `file_type` 使用；若需要 code symbol 的 caller/callee 或 rename 語意，這不是此工具的責任。

搜尋 provenance 不能 overclaim。`stale=false` 只代表能取得來源 mtime 時來源沒有比 chunk `indexed_at` 更新，或 KB 本身不是 stale；它不是外部依賴、遠端 URL 或使用者語意正確性的保證。Agent 回答仍應用 file path、line range、match reason 和 diagnostics 判斷證據強度。

生成的 `docs/*knowledge-base*report*.md`、`docs/*evaluation-report*.md`、`docs/*eval-report*.md` 類文件預設不索引。這些文件是評估產物，不是來源真相；若被索引，會讓後續評估查到自己的結論。

locale/i18n/translation catalog 只應在查詢明確包含 translation、locale、language、i18n 等意圖時正常競爭排名。一般開發查詢應優先回傳 source、docs 或架構文件，避免 UI 文案檔用高詞頻污染 top results。

## Browser/vendor bundle indexing trap

專案內若含 Playwright、Chromium、Electron、BrowseForge、瀏覽器 profile/cache 或 `.app` bundle，目錄檔案數可能暴增，而且許多 `.pak`、`.asar`、locale bundle、snapshot 檔小於單檔大小上限，會讓索引器在 binary detection / scanning 階段大量耗 CPU 與 GC，甚至在 KB 建立後、chunk 寫入前長時間卡住。

另一個同類陷阱是 `knowledge-backup.jsonl`、export JSONL、壓縮過的單行資料檔，或 Markdown 內的巨大 code block / 單一長段落。若文字或 Markdown chunker 只按空行切分，單行 1MB JSONL 或大型 `.md` 段落會變成單一巨大 chunk，embedding 前的 text assembly 會造成 V8 large object allocation、GC 壓力，或超出外部 embedding server 的 context window。

預設 ignore 必須排除明確的 browser/runtime artifacts，例如 `.browser(s)/`、`ms-playwright`、`playwright-report`、`test-results`、`.app`、`.pak`、`.asar`、knowledge export JSONL 等產物。不要用 `chromium`、`chrome`、`firefox`、`webkit`、`browsers` 這類領域名稱做全域排除，否則會誤傷 Playwright、Chromium、Electron 或瀏覽器工具本身的 source tree。文字與 Markdown chunker 也必須對超大段落做硬切分，不能產生 MB 級 chunk。驗證大型專案索引卡住時，先比較:

```bash
find <project> -type f | wc -l
find <project> -maxdepth 4 \( -path '*/bin/*' -o -path '*/obj/*' -o -path '*/.playwright/*' -o -path '*/ms-playwright/*' -o -path '*/node_modules/*' \) -prune -o -type f -print | wc -l
```

如果差距很大，優先補 ignore 規則，而不是調整 embedding/ranking。

## Ambiguous config should not be hard-excluded

`settings.json`、`appsettings.json`、`.env`、credential/secret-named text、cloud/editor/runtime config 這類檔案可能是專案行為的關鍵知識，也可能含有環境或私人資訊。不要為了「避免敏感資料」而把文字檔做成無法覆蓋的產品層 hard block，否則會讓使用者明確想索引設定、或大型專案需要設定脈絡時建立不完整的 KB。

產品層 hard skip 只適合技術不可索引或會破壞穩定性的內容: unsupported binary/non-text、oversized、unreadable、inaccessible、無法抽取文字的文件。其他文字檔應是 suggested exclusion: 預設提醒並略過，但 agent 可在向使用者確認後用 `include_suggested_text` 或 focused `include_paths` 納入。這包含 `.env`、secret/credential-named text、private-key-looking text、generated report、lockfile、vendor text、build output text、runtime/cache text。普通 config 的取捨應放在 `knowledge_add` prompt guidance: agent 需要判斷它是專案知識還是 environment/private data；風險不明時先問使用者，而不是工具單方面永久阻擋。

## Large indexing must be bounded and observable

大型 codebase 建立 KB 是受支援的長任務；產品可以花時間完成，但不能因規模大而崩潰、靜默假死或留下看似健康的 partial KB。不能把「掃描完成、全部 chunk 放進陣列、全部 embedding、全部向量一次寫檔」當作可接受流程。這會在最糟情境產生三種問題:

- 使用者看不到目前卡在掃描、chunking、embedding、DB write 還是 vector write。
- V8 heap 同時持有大量 chunk text、embedding input、Float32 vectors 和最後 binary buffer。
- Pi 或 Node 中途被殺掉時，可能留下 `status = indexing` 的半成品，下一輪使用者只看到卡住或無結果。

穩定性要求:

- embedding 以固定 hard cap batch 執行，batch 前後都要檢查 cancellation signal。單一大檔產生大量 chunks 時也不能讓 batch 超過上限。
- directory add/update 開始前要做 metadata-only planning scan，先回報可索引檔案數、scannable bytes 與 skipped summary，讓使用者在 expensive embedding 前知道任務規模。
- directory scan 要串流處理檔案，不能先把全部檔案內容收進 `ScannedFile[]` 再開始 chunking。保留相容 helper 可以，但 production add/update/diagnostics path 必須吃 iterator。
- binary detection 只能讀固定大小 sample。不要用 `readFileSync` 讀完整檔案後再檢查前 512 bytes。
- chunks與symbols要分批寫入 update staging tables，liveness由 `indexing_jobs.updated_at`/`last_progress_at`表達；`knowledge_bases.updated_at`與 published counts只能在完整成功 publication時推進。
- vector file要 streaming append並在 header完成後 fsync；不要在索引路徑用單一巨大 `Buffer.alloc`。
- update不能建立`newChunks`、`chunksToAdd`、`finalChunks`這類大型全量陣列。新增 rows、刪除集合與symbols應進 staging tables，最終向量應寫不可變 generation file；單一 SQLite transaction再切換 active vector pointer並合併 rows。失敗保留舊 generation可搜尋，startup清理無引用 staging/temp/generation artifacts。
- chunk identity 不能只看 content。大型 codebase 常有重複模板、空函式、產生器輸出或同名設定片段；若 hash 不含 path/line/metadata，update 會把不同檔案的相同內容當同一個 chunk，刪除其中一個檔案時會留下 stale/orphan chunk。
- AST chunk identity 必須用 normalized metadata；如果直接 hash 原始 AST node text 或只 hash symbol 名稱，重複方法、同名 class 或 update 後移動的 code 會造成 stale chunk 或錯誤 vector reuse。
- progress 必須包含目前 phase、已處理量、elapsed 與 chunks/sec，能估算檔案總量時要回報 file ETA。大型檔案會讓 file ETA 偏樂觀，所以不能只顯示 files processed；同一檔案內 chunks 持續增加時，使用者也必須看得出仍有進展。
- progress 不能只靠 `onUpdate`。大型索引常跨越多個 prompt 或 TUI render；phase、last message、last progress time、processed counts、skipped、added/removed/unchanged 與 error/cancelled state 必須持久化，讓 `knowledge_status` 可以判斷正在進展還是真的卡死。
- progress 與 diagnostics 必須揭露 skipped file count/reasons/samples，否則使用者無法判斷是索引器漏掉還是安全排除。
- `knowledge_status`必須標示超過 stale threshold的 legacy `indexing` KB或 running job，也要標示 failed update仍使用上一個 published generation；後者可搜尋但需要修正錯誤後重試。
- `knowledge_search`必須跳過沒有一致 published generation的`indexing`和`error` KB；source-backed update若舊 generation仍完整，應維持`ready`/`stale`並繼續搜尋舊版。
- query-time semantic/hybrid search 不應把整個 KB vector file 或全部 chunk IDs 載入長駐 cache。大型 KB 搜尋要用 streaming/ranged read 掃描 top-K，只保留候選向量給 MMR/diversity。
- diagnostics 不能把所有 chunk content 或所有來源內容載入記憶體，也不應讀取完整來源檔案；只保留 stale/orphan/coverage 判斷需要的 file path、file type、size 和 indexed_at metadata。
- `knowledge_doctor` 必須把 status/diagnostics 收斂成 health score 與 concrete actions，避免使用者看見一堆統計但不知道下一步。


## 字元估算不能當成 embedding token 上限

`text.length / 3` 只適合第一階段控制一般 chunk 大小。繁體中文、emoji、符號密集程式碼與加入 file/heading/symbol context 後的完整輸入，可能遠高於估算值。本地 Transformers pipeline 若收到超過模型上限的文字，可能成功回傳向量但靜默忽略尾端；OpenAI-compatible client 若自行 `slice()` 也會把資料損失偽裝成成功。

穩定性要求:

- 使用 embedding pipeline 自己的 tokenizer 計算本地模型完整 prefixed input，不另載第二套模型或在 Pi 主程序載入 ONNX。
- tokenizer 計數透過既有 model worker 批次執行；候選 chunk 超限時才做結構化細分。
- 短 ASCII 完整輸入可用「每個 token 至少消耗一個 ASCII 字元，加模型特殊 tokens」的保守上界直接接受；其餘 multilingual input 才要求精確 tokenizer 計數。這避免正常 code/docs 為安全檢查支付不必要的 worker IPC。
- API provider 以設定的完整輸入字元 cap 做最後防線，超限必須細分或明確失敗，不得靜默截斷。
- add、update、URL、inline text 與 import 必須在 hash comparison、embedding、DB/vector write 前套用同一 finalizer。
- 舊 KB 不在啟動時自動重建。`knowledge_doctor` 只檢查 `embedding_input_policy` 版本；updateable source 執行 `knowledge_update`，inline/import 則由原始來源重建。
- 安全 chunk 保持原 identity；只有實際超限 chunk 才增加子 chunk 與向量，避免一般索引無條件膨脹。


## Embedding provider changes must not mix vector spaces

`PI_KNOWLEDGE_EMBEDDING` 影響 index-time document vectors 和 query-time vectors。若 add/update/import 的某些 batch 用 OpenAI-compatible API 成功、後續 batch 又因 fallback 改用 local model，同一個 KB vector file 會混入不同向量空間；搜尋時分數看似正常但語意完全不可靠。

穩定性要求:

- 每個 KB 必須持久化 embedding model label、vector dimension、以及不含 secret 的 embedding signature。signature 至少要反映 provider/model、API base URL hash、query/document prefix、pooling、normalize、API input cap 與 dimension。
- add/update/import 的 document embedding API failure 不得 silent fallback 到 local。使用者明確設定 fallback 也只能用於 query-time degradation，不能用於產生 KB vectors。
- `knowledge_update` 發現目前 embedding signature 與 KB metadata 不相容時，不能重用 unchanged chunk 的舊 vectors，必須完整重建 vectors。
- `knowledge_search` 在 semantic/hybrid vector retrieval 前要檢查 KB signature/dimension。相容才可讀 vector file；不相容時 hybrid 可退回 BM25-only 並明確 warning，semantic 不可拿錯向量空間硬搜。

OpenAI-compatible provider 不能假設服務端一定回傳 unit vectors。Dot product 只有在 query/document 都 L2-normalized 時才等同 cosine similarity；不同服務的向量 magnitude 會讓 ranking 和 diversity 權重失真。API response 必須拒絕 non-finite、zero-magnitude 與錯誤 vector count，並在 query 使用或 document persistence 前做 client-side L2 normalization。Normalization policy 必須寫進 embedding signature；舊 API KB 因 signature 不相容要由 `knowledge_doctor` 回報 `rebuild_vectors`，不能把未正規化舊向量和新 query 向量混用。

### Instruction strategy 也是向量空間的一部分

同一個 provider/model 若 query/document instructions、Jina task 或 whitespace 不同，產生的 vectors 也不可安全混用。不能只比 model name 或 dimension，也不能在 HTTP safety check 後重新組裝另一份 request input。

- Decoration registry 是 query、document、measurement、signature 的單一來源；API 完整輸入只建立一次。
- E5 `on`/`off` 維持既有 signature bytes；Jina/custom 使用 strategy、task 與 instruction hash。Signature/status 不得暴露 custom instruction 原文。
- Custom variables 搭配非 custom strategy 必須報錯，不能靜默忽略 typo。Jina task 搭配其他 strategy 亦同。
- Instruction 本身已達 API character cap 時應在 config resolution 失敗，不能等到 indexing 中途才出錯。
- Add/update/import 必須在把 KB 設為 `indexing` 或開啟 import stream 前完成 instruction config resolution；invalid env 不得留下假 running job、stuck KB 或未關閉的 file handle。
- Jina/custom query 不能在 API failure 後 fallback 到 local E5，因為 local worker 無法重現相同輸入合約。
- `knowledge_status` 的 aggregate health 必須包含 embedding mismatch/config error；不能同時列 warning 又顯示 `Health: ✓`。


### Provider status 不能只留在 call site

只在 embedding 或 reranker HTTP helper 上加 `status` property 不足以形成產品合約；production path 還會經過 profile daemon RPC、MCP tool response，indexing failure 也需要在目前 TUI progress 消失後由 status/doctor 解讀。

- 共用 failure facts 必須只包含 provider、operation、kind、HTTP status 或安全 network code；不可把 headers、API key、任意 response JSON 或 stack 序列化。
- Timeout 與 caller cancellation 必須分開。Reranker 自己的 deadline 是 retryable timeout；外部 AbortSignal 是 cancellation。
- Retryability 只提供 action guidance，不自動 retry mutation。
- Update provider failure 不得破壞既有 published generation；persisted failed job 是診斷狀態，不是把可搜尋 KB 降為 error。

## Persisted job completion does not prove mutation ownership was released

`indexing_jobs`是持久化的進度與失敗診斷；daemon mutation ownership是保護 SQLite/vector handles的 in-memory concurrency state。Failed job、沒有`status='running'` row、或daemon handshake ready都不能單獨證明沒有 active writer；應讀取 handshake／status回傳的`active_mutations`。

- Mutation owner必須是顯式 token，先於任何 work／`await`登記，並在 operation的`finally`依 token釋放；不要只存匿名 Promise並用新請求的描述產生 busy message。
- Busy error、watcher retry、status與doctor共用 typed owner state。不要以`message.includes(\"already running\")`分類，否則 unrelated provider/runtime error也可能形成 retry loop。
- Provider failure回到 caller前必須已釋放 owner，讓同 KB與跨 KB mutation無需重啟daemon即可繼續；回歸測試要同時驗證前一代仍可搜尋、staging未發布與後續寫入成功。
- 真正未 settle的 operation仍必須保持 locked並顯示 operation、target、start time與 correlation ID。不可用固定 lease或 job row狀態強制 unlock；那會把 availability問題變成 concurrent publication/data corruption。

## Cancellation boundaries must preserve unrelated work

Pi/OMP 使用者取消 tool call 時，取消只應影響該次請求，不能把共享資源或既有 KB 推進失敗狀態。

- OpenAI-compatible embedding 的 `AbortError` 必須 normalize 成產品層 `Cancelled`，否則 update/import 會把使用者取消誤判成 API failure，進而把原本 ready/stale KB 標成 `error`。
- model worker 是 embedding 與 reranking 的共享子程序。單一 rerank/search request 被取消時，不應直接 kill worker 並用普通 failure reject 其他 pending embedding requests；否則取消查詢會讓同時進行的 add/update/import 失敗。
- export 必須先寫 unique temp file，並在最後 rename/publish 前再次檢查 cancellation。最後一次 progress callback 也可能觸發 abort；不能因 loop 已結束就覆蓋使用者既有 output。
- PDF/DOCX 這類 heavy extraction path 在 add/update 都要共用同一套 extractor，並在讀檔、載入 parser、extract 前後檢查 cancellation。單檔與 directory scan 都必須走 extractor；update 不能把已支援的 document source 當 UTF-8 raw text 重新索引，也不能把 directory 裡的 PDF/DOCX 誤列為 binary technical skip。
- public tool wrapper 即使只是 show/list/symbol lookup，也要在 runtime initialization 前後觀察 AbortSignal。今天查詢很快不代表未來 symbol table 或 DB startup 一定便宜。


## 大型目錄不能用固定 wall-clock 時間判定失控

Directory scan的安全邊界應限制entry數、總bytes、深度、單檔大小、path access與pending work，並持續觀察`AbortSignal`。固定五分鐘之類的總經過時間會把仍持續進展的慢磁碟、Windows Defender掃描或大型repo誤判為失控，而且無法中斷已卡在底層filesystem call的單次`await`。

非同步directory scan預設不設wall-clock timeout。需要operator policy時使用`PI_KNOWLEDGE_SCAN_TIMEOUT_MS`；正整數限制generator建立到完成之間的整個traversal pass，因此caller在yield之間執行的extraction、chunking、embedding或storage也計入。Timeout錯誤要回報已走訪entries與已yield files；無效設定在daemon startup一次驗證並fail fast，不能讓watcher/diagnostics反覆失敗。`0`停用；planning、add/update、diagnostics與watcher共用同一語意。

## PowerShell `-Command`後不能假設trailing argv會進入`$args`

Windows PowerShell把`-Command`後的tokens當成command text；Node `execFileSync(..., [\"-Command\", script, path])`不會把`path`綁到`$args[0]`。Path可能成為額外expression污染stdout，而`$args[0]`仍是`$null`，導致ACL hardening在profile resolution階段失敗。

安全路徑應讓`-Command`後只保留script，並透過dedicated child environment variable或其他不需shell quoting的channel傳入path。不得把path直接插入PowerShell source，也不得為了相容性跳過ACL hardening。Windows hardening只能讀寫`Owner | Access` sections：用typed `DirectoryInfo`/`FileInfo`取得owner+DACL，必要時建立新的 owner+DACL descriptor並以`SetAccessControl`寫回，絕不載入或persist Group/Audit/SACL。這避免要求`SeSecurityPrivilege`並保留既有SACL/group資料。每次操作要先semantic check、只在需要時寫入、再post-verify；private path與ancestor trust應在同一PowerShell process完成。
stderr需pipe並以bounded訊息回報；包含空白、apostrophe與Unicode的路徑、既有protected directory、SACL fixture與重複hardening，必須在真實Windows PowerShell 5.1上驗證。讀取會被atomic replace的private runtime file時，先完成較慢的ACL驗證，再建立`lstat`／`open` identity window；反向順序會讓正常daemon manifest更新在ACL subprocess期間被誤判成path replacement。Shutdown刪除manifest／lock後，reader若收到錯誤只能在path已確認不存在時視為正常缺席；path仍存在的ACL或parse錯誤必須fail closed。

## OMP prompt sections與subagent lifecycle不能用module-global字串狀態

OMP `before_agent_start.systemPrompt`是有順序的`string[]`。`${event.systemPrompt}`會經JavaScript陣列字串化變成逗號分隔文字，破壞system prompt section boundary、provider caching與後續extension chaining。相容adapter必須保留輸入shape：OMP陣列追加一個section；只在Pi-compatible host傳入單一字串時回傳字串。

OMP的subagent可建立或重用extension runtime，ES module state則可能被多個factory共享。Daemon本身可以跨session共享，但client cache、in-flight ensure與shutdown generation不能放module scope，否則child shutdown會釋放parent state。這些guard必須在任何`await`前更新；shutdown只同步失效local state，不等待daemon startup，也不停止profile daemon。晚到的ensure只能settle，不能再寫回client或啟動watcher。

## Pi `before_agent_start`與tool `execute`有兩個正式歷史合約

Pi unified extensions從`0.35.0`開始，但早期版本不是現行API的子集合。`0.35.0`–`0.38.x`只接受`systemPromptAppend`，event沒有`systemPrompt`；直接做字串插值會產生`undefined`且guidance不會被host採用。`0.39.0`起才使用單一字串replacement。

Tool `execute`也在`0.51.0`交換參數順序：舊版為`(id, params, onUpdate, ctx, signal)`，新版為`(id, params, signal, onUpdate, ctx)`。只把兩邊都標成optional會靜默把callback當signal、把context當update，造成取消失效、progress消失或filesystem policy遺失。相容層應在註冊邊界依AbortSignal/callback/context shape正規化一次，工具內部只保留一種順序；測試必須用舊版正式loader實際傳入舊順序，不能只mock新版型別。Published Pi `0.70.3`本身會在extension loading前import未封裝的`src/utils/paths.js`，因此不能宣稱相容；full matrix應驗證這個精確upstream failure，而不是跳過或把host package defect算成extension regression。

## onnxruntime exit crash (macOS arm64)

**症狀**: Pi 結束時 `libc++abi: terminating due to uncaught exception of type std::__1::system_error: mutex lock failed: Invalid argument`

**原因**: [microsoft/onnxruntime#25038](https://github.com/microsoft/onnxruntime/issues/25038) — OrtEnv destructor 在 exit() 時 lock 已失效的 thread pool mutex。已在 macOS arm64 + `@huggingface/transformers@3.8.1` transitive `onnxruntime-node@1.21.0` 重現。

**影響**: Session 和 KB 資料通常已在 crash 前存檔完成，但 abort 會讓使用者誤判 session 不乾淨，必須當成品質問題處理。

**緩解**:

- 預設本地模型在隔離子程序中載入 transformers.js / `onnxruntime-node`，Pi TUI 主程序不得直接 import native ONNX backend。
- 預設不要在 Pi 互動 session 內 idle-dispose native ONNX pipelines。已驗證「Pi 主程序載入 native backend 後，`knowledge_search` 後 idle 超過 30 秒再 `/quit`」會噴 `mutex lock failed`。
- `PI_KNOWLEDGE_ENABLE_NATIVE_IDLE_DISPOSE=true` 只作為明確 opt-in 記憶體回收選項；商用品質預設必須偏向穩定退出。
- Pi/OMP `session_shutdown` 只釋放 daemon client state，不停止共享 daemon/model worker；任一 client都不能回收其他 client正在使用的 native runtime。
- Embedding/reranker dispose 仍必須是 idempotent。Daemon explicit shutdown或測試 dispose path可能重複呼叫；必須先清空 pipeline reference再 await native `dispose()`，避免同一個 ONNX session被 double-dispose。
- `PI_KNOWLEDGE_ENABLE_NATIVE_IDLE_DISPOSE` 目前只啟用 idle coordination timers，不保證立刻釋放 model-worker內的 native ONNX memory。若未來要 idle kill worker，必須先有 embedding/reranker共用的 active-run accounting，且不能與 daemon shutdown重複釋放。
- 不要在 extension 內提供未完整驗證的 custom TUI renderer。已驗證 tool result/warning 行寬超過 Pi TUI 寬度時會先觸發 `Rendered line ... exceeds terminal width`，接著因 native runtime teardown 出現同一個 `mutex lock failed` 二次崩潰。

**根本修復**: 等 Microsoft 修正 → 升級 onnxruntime。無法從 JS 端解決。

## Profile daemon ownership 不能退回 extension-local engine

Profile daemon 的目的不只是常駐效能，而是唯一 writer 與 lifecycle owner。Extension 或 MCP 在 daemon 無法連線時若自行建立 `KnowledgeEngine`，會重新引入 SQLite/vector 競寫、watcher 重複、shutdown close race，以及 `coverage.json` 多 writer。

- Singleton identity 必須來自 canonical storage path，不可只用可變 profile name。
- Live-but-unresponsive owner、foreign endpoint、PID identity 不明時 fail closed；heartbeat 不能授權 takeover。
- Authenticated shutdown 必須在 package/build 不相容時仍可達，讓新 client 能安全 retire 舊 daemon。
- RPC boundary 必須驗證 nested options、集合數量、字串與 response bounds；只限制外層 frame 不足以防止持久化膨脹。
- Session shutdown 不停止 daemon；daemon shutdown 才依序停止 admission/watchers、abort/drain、dispose engine、釋放 ownership。

## coverage.json 是 daemon 輸出，不是控制檔

`coverage.json` 可能含本機 absolute source path或 URL，應以 `0600` 視為敏感資料。Consumer只能把它當成 profile scope/status的 point-in-time handoff：

- 處理 absent、stale、unknown schema version與前一版完整檔案。
- 不依此檔判定 per-file freshness，也不修改它要求 daemon執行 mutation。
- Snapshot寫入失敗不能把已成功的 add/update/remove/clear/import回滾成失敗；錯誤另由 status/manifest回報，包含 watcher背景更新。
- 只有 profile daemon service可寫入，保持 startup reconcile與 mutation completion的單一順序。

## Streamable HTTP 不能因為綁 localhost 就省略授權

Loopback listener 仍可能被同機惡意程序或 DNS rebinding 觸及。`pi-knowledge-mcp --transport http` 必須同時保持以下邊界：

- 只接受 `127.0.0.1`、`::1`、`localhost`；不能用方便測試為理由開 `0.0.0.0`。
- bearer token 必須來自 `PI_KNOWLEDGE_MCP_HTTP_TOKEN`，不能進 argv、URL、log 或 error。Capability flags 是整個 endpoint 的 authority；不同 trust level 使用不同 port/token/process。
- supplied `Origin` 必須 exact match own origin 或 explicit allow-list。`--allow-origin` 只是 request validation，不等於實作 browser CORS；目前不提供 OPTIONS/preflight 或 browser-direct remote service。
- modern metadata 與 mirrored headers 要先於 tool execution驗證；legacy session ID 不能繞過 negotiated protocol version。
- SSE/client disconnect、DELETE、process signal與 repeated close可能重疊。Guard state要在任何 `await` 前停止 admission/標記 close；每個 active request只取消自己的 work，server close才取消全部 adapter requests；兩者都不能停止 profile daemon。
- Request body、single event、queued output、active request、legacy session、idle session與 shutdown drain都要有上限。只限制 Content-Length 不足以處理 chunked request。

## Kiro stdio process cleanup可能停止由adapter衍生的daemon

Kiro CLI 3.5 one-shot chat在退出時可能清理stdio MCP process tree。若該adapter剛好首次spawn profile daemon，Kiro的host cleanup可能連detached daemon一起停止；資料不受影響，下次client會重建daemon，但模型與watcher不會保持warm。

- 需要跨Kiro session常駐時，先從Kiro process tree外執行`pi-knowledge-daemon start [--profile <name>]`；實測Kiro退出後同一instance仍ready。
- 多個Kiro/ACP client共用時，優先使用獨立啟動的loopback HTTP adapter。
- 這是client host的descendant cleanup行為，不應把MCP adapter shutdown改成主動停止daemon；其他Pi/OMP/MCP client仍可能正在使用同一profile。
- Kiro CLI V3的modern `tools/list`嚴格驗證`2026-07-28` cacheable result。`ttlMs`與`cacheScope`缺失會在tool discovery階段直接拒絕server，必須保留對應protocol regression test。

## npm 12 install scripts 需要 version-pinned review

npm 12 預設阻擋 dependency lifecycle scripts。這個專案的 SQLite、ONNX、image/document transitive runtime與 tree-sitter grammars需要 install script下載 prebuild或編譯 native binding；靜默跳過後，package可能安裝成功但 daemon/MCP第一次載入 native module才失敗。

- Repository 使用 `package.json` 的 exact-version `allowScripts`，不得改成未 pin 的 name-only blanket approval。
- Dependency upgrade先讀新的 package script，再用 `npm install-scripts approve <name>`更新 exact pin；最後執行 `npm install-scripts ls`，不能把 pending/unused warning當成成功。
- Global install沒有 project `package.json`可寫，必須在 install command使用 `--allow-scripts=<reviewed names>`；完整名單放在 `docs/mcp-clients.md`。
- `npm install-scripts approve --all` 只適合已逐一審查目前完整 dependency tree的情境；release文件不能把它當一般使用者捷徑。

## stale detection 不能用單檔 chunk indexed_at 當 freshness boundary

`knowledge_update` 依 `content_hash` 重用 chunk：內容不變的檔案計為 `unchanged`，其 chunk 保留舊 `indexed_at`。若 diagnostics 用檔案 mtime 對單檔 max `chunk.indexed_at` 比較，`touch`/`chmod`/`git checkout`（mtime 變、內容不變）之後檔案會永遠被報 stale，任何成功 update 都無法清除。

- 正確 boundary 是 KB 發布時間戳（`knowledge_bases.indexed_at`）：成功的 update 會重掃整個 source 並驗證 content hash，發布時所有 indexed 檔案都已在該時刻驗證過。
- 僅從未發布的 KB（legacy/manual rows，`indexed_at = 0`）才退回單檔 chunk timestamp。
- 不要用「刷新 unchanged chunk 的 indexed_at」來修：`chunks_au` trigger 在任何 chunks row UPDATE 時重建 FTS index，對大 KB 是不可接受的 write amplification。
- Watcher 也治不了這個標記：watcher 觸發的 update 只推進 KB timestamp，不會推進 unchanged chunk 的 `indexed_at`，而比較對象正是後者，所以 false stale 永久残留。
- Regression test：`test/unit/engine.test.ts`「does not report stale files when an update re-verifies unchanged content after a touch」。
