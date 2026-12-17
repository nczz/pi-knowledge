# Pi Extension 開發 Quickstart

從零到 npm publish 的完整參考。基於 pi-knowledge 的實戰經驗。

---

## 1. 最小可用 Extension

### package.json

```json
{
  "name": "pi-my-extension",
  "version": "0.1.0",
  "type": "module",
  "main": "dist/index.js",
  "pi": { "extensions": ["./extension.js"] },
  "files": ["extension.js", "dist/", ".pi/", "README.md", "LICENSE"],
  "keywords": ["pi", "pi-extension"],
  "dependencies": {},
  "devDependencies": { "@types/node": "22.19.19" },
  "engines": { "node": ">=22.0.0" },
  "license": "MIT"
}
```

### index.ts

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  // Lifecycle
  pi.on("session_start", async (_event, ctx) => {
    // 初始化 (ctx.cwd = 當前工作目錄)
  });

  pi.on("session_shutdown", async () => {
    // 清理資源
  });

  // Tool
  pi.registerTool({
    name: "my_tool",
    label: "My Tool",
    description: "What this tool does (LLM reads this)",
    promptSnippet: "One-line for 'Available tools' section",
    promptGuidelines: ["When to use my_tool: ..."],
    parameters: Type.Object({
      input: Type.String({ description: "What to process" }),
    }),
    async execute(_id, params, signal, onUpdate) {
      if (signal?.aborted) throw new Error("Cancelled");
      onUpdate?.({ content: [{ type: "text", text: "Working..." }] });
      return { content: [{ type: "text", text: `Result: ${params.input}` }] };
    },
  });
}
```

> pi-knowledge 使用 `extension.js` 作為 package entry shim：已 build 時載入 `dist/index.js`，本地開發尚未 build 時 fallback 到 `index.ts`。`index.ts`只建立 selected profile daemon client；不直接開 DB/vector/watcher/model worker。請同時用 `node --experimental-strip-types -e "import('./index.ts')"`、`node -e "import('./extension.js')"` 和 `pi -e ./extension.js` 檢查載入行為。

### 測試

```bash
npm install
node -e "import('./extension.js')"  # startup dependency smoke test
pi -e ./extension.js            # 直接載入測試
pi -e ./extension.js -p "use my_tool with input hello"  # one-shot 測試
```

---

## 2. Pattern Cheatsheet

### Lifecycle Hooks

```typescript
// 可用 hooks (按執行順序):
pi.on("session_start", async (event, ctx) => {});      // 初始化
pi.on("before_agent_start", (event) => {});            // 修改 system prompt
pi.on("context", async (event) => {});                 // 修改 LLM messages
pi.on("session_shutdown", async () => {});             // 清理
```

### System Prompt 注入

```typescript
pi.on("before_agent_start", (event) => {
  const guidance = "Your custom instruction here";
  return {
    systemPrompt: Array.isArray(event.systemPrompt)
      ? [...event.systemPrompt, guidance] // OMP: preserve ordered sections
      : `${event.systemPrompt}\n\n${guidance}`, // Pi-compatible single-string hosts
  };
});
```

### Tool 完整模板

```typescript
pi.registerTool({
  name: "tool_name",          // LLM 呼叫的 tool name
  label: "Display Name",      // UI 顯示名稱
  description: "...",         // LLM 讀的描述（決定何時呼叫）
  promptSnippet: "...",       // system prompt "Available tools" 一行描述
  promptGuidelines: ["..."],  // system prompt "Guidelines" 條目
  parameters: Type.Object({
    required_param: Type.String({ description: "..." }),
    optional_param: Type.Optional(Type.Number({ description: "..." })),
    enum_param: Type.Optional(Type.Union([Type.Literal("a"), Type.Literal("b")])),
  }),

  // TUI 顯示 (可選)
  renderCall(args, theme) {
    return new Text(theme.fg("accent", `Tool: ${args.required_param}`), 0, 0);
  },
  renderResult(result, options, theme) {
    const text = result.content?.[0]?.text ?? "";
    return new Text(options.expanded ? text : text.slice(0, 200), 0, 0);
  },

  // 執行
  async execute(toolCallId, params, signal, onUpdate, ctx) {
    // 1. 檢查取消
    if (signal?.aborted) throw new Error("Cancelled");

    // 2. 回報進度
    onUpdate?.({ content: [{ type: "text", text: "Step 1..." }] });

    // 3. 做事
    const result = await doWork(params, signal);

    // 4. 回傳
    return {
      content: [{ type: "text", text: `Done: ${result}` }],
      // details: { ... },  // 給 renderResult 用的額外資料
    };
  },
});
```

### AbortSignal 傳遞

```typescript
// Tool execute 的 signal 必須傳遞到所有 async 操作:
async execute(_id, params, signal) {
  const data = await fetch(url, { signal });           // fetch 支援
  for (const item of items) {
    if (signal?.aborted) throw new Error("Cancelled"); // loop 中檢查
    await process(item);
  }
}
```

### Auto-Injection (context hook)

```typescript
pi.on("context", async (event) => {
  // 在 LLM 呼叫前注入額外 context
  const lastUser = [...event.messages].reverse().find(m => m.role === "user");
  if (!lastUser) return;
  // 搜尋相關資訊...
  const messages = event.messages as Array<{ role: string; content: string }>;
  messages.unshift({ role: "user", content: "[Context]\n..." });
});
```

### Pi Skill (.pi/skills/my-skill.md)

```markdown
---
name: my-skill
description: What this skill does
---

# Skill Title

Do this for: $ARGUMENTS

## Steps
1. Use my_tool with ...
2. Present results...
```

### Native Dependencies

```
✅ 可用: better-sqlite3, tree-sitter, onnxruntime-node
✅ jiti 載入 extension 後，native require() 可從 package node_modules解析
⚠️ npm 12 預設阻擋未核准的 dependency install scripts
```

「install command沒有 `--ignore-scripts`」不保證 native prebuild已下載。Repository必須用 exact-version `allowScripts`管理 reviewed scripts並執行 `npm install-scripts ls`；global install要用 install-time `--allow-scripts`。pi-knowledge的外部 MCP清單在 `docs/mcp-clients.md`。

tree-sitter core/grammar ABI必須以實際 pinned dependency與 parser smoke驗證，不能只靠 semver猜測相容。

### Runtime imports and virtual modules

Pi binary 會提供 virtual modules：

- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-tui`
- `@earendil-works/pi-ai`
- `typebox`

但這些不會自動出現在一般 Node / CI module resolution 中。商用品質要求：

- Package entry `extension.js` 應能被 `node -e "import('./extension.js')"` 載入；若專案有 build，必須優先驗證 `dist/` 路徑。
- Runtime import Pi virtual modules 時，要用 `pi -e ./extension.js` dogfood 驗證。
- Type-only imports from Pi packages are acceptable when they are erased by Node strip-only TypeScript.
- Heavy/optional dependencies 可用 dynamic import 延遲載入，但要在 AGENTS.md 記錄為例外。

### Memory 管理 (Lazy Load + Safe Shutdown)

一般 JS/檔案/DB 資源可以 idle dispose；native ML runtime 不能直接套用這個範例。`@huggingface/transformers` / `onnxruntime-node` 在 macOS arm64 已驗證 `/quit` 可能造成 `mutex lock failed` abort。local model 應在隔離 worker process 中執行，Pi TUI 主程序不要直接 import native ONNX backend。

```typescript
let resource: any = null;
let timer: ReturnType<typeof setTimeout> | null = null;

async function getResource() {
  if (resource) return resource;
  resource = await loadExpensiveThing();
  return resource;
}

function resetTimer() {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => dispose(), 30_000); // 30s idle
}

async function dispose() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (resource) { await resource.close(); resource = null; }
}

// 在 tool execute 中:
async execute() {
  const r = await getResource();
  resetTimer();
  return r.doWork();
}

// 在 session_shutdown 中:
pi.on("session_shutdown", async () => {
  await dispose();
});
```

對 ONNX/native model，優先使用 extension process外的 worker。若多個 host/client要共用資料，不要把 worker、DB或 watcher生命週期綁在 session：

```typescript
// pi-knowledge: extension only connects to the selected profile daemon.
pi.on("session_start", async () => {
  await ensureProfileDaemon();
});

pi.on("session_shutdown", async () => {
  releaseClientState(); // Do not stop the shared daemon or its worker/watchers.
});
```

只有真正由單一 extension session獨占的普通資源，才在該 session shutdown dispose。Shared daemon的 explicit stop必須自行處理 admission、active work、worker、DB、watcher與 ownership的 idempotent順序。

---

## 3. 發佈流程

### 開發測試

```bash
npm run build
node -e "import('./extension.js')" # packaged entry shim smoke test
pi -e ./extension.js              # 載入測試
pi install ./                      # 模擬 npm install (全域安裝)
pi remove ./my-extension       # 移除本地安裝
```

### npm 發佈

```bash
# 1. 確認 package.json
#    - "pi": { "extensions": ["./extension.js"] }
#    - "files": [...] 包含 extension.js + dist/，排除 test/docs/spike
#    - version 正確

# 2. Dry run
npm run typecheck
npm run build
npm pack --dry-run             # 確認只包含 production 檔案

# 3. Login + Publish
npm login
npm publish                    # 需要 OTP

# 4. 驗證
npm view my-extension version
pi install npm:my-extension    # 使用者安裝方式
```

### 版本管理

```bash
npm version patch              # bug fix: 0.1.0 → 0.1.1
npm version minor              # new feature: 0.1.x → 0.2.0
git tag v0.2.0
git push && git push origin v0.2.0
gh release create v0.2.0 --title "v0.2.0 — Title" --notes "..."
npm publish
```

---

## 4. 品質 Checklist

每次 commit 前確認:

- [ ] `npm test` 通過
- [ ] `npm run check` 通過（包含 Biome config 本身）
- [ ] `npm run typecheck` 通過
- [ ] `npm run build` 通過，且所有 package bins/worker build output已產生
- [ ] `node --experimental-strip-types -e "import('./index.ts')"` 與 `node -e "import('./extension.js')"` 通過
- [ ] `npm pack --dry-run` package contents 正確；實際從 packed artifact smoke package bins
- [ ] `pi -e ./extension.js -p "use my_tool"` dogfood 通過
- [ ] `npm run test:e2e` smoke 通過，且明確記錄 skipped cases
- [ ] 帶外部 `PI_KNOWLEDGE_E2E_PDF` / `PI_KNOWLEDGE_E2E_DOCX` 的 release-grade e2e 通過（若 extension 支援 PDF/DOCX）
- [ ] README、configuration、architecture與實作對齊（不 overclaim）
- [ ] CHANGELOG 更新
- [ ] 新 tool 有 promptSnippet + promptGuidelines
- [ ] 長操作支援 AbortSignal
- [ ] onUpdate 回報進度
- [ ] 每個資源的 owner與 dispose boundary明確；session shutdown不能停止 shared daemon
- [ ] 新 source type 覆蓋 add + update + status/diagnostics
- [ ] import/export 保持跨機器 portable，不依賴本機 absolute source path
- [ ] npm 12 `npm install-scripts ls`沒有未審查項目，`allowScripts`保持 exact-version pins
- [ ] 若提供 MCP，packed stdio/HTTP 都完成真實 list/call、auth/capability與 clean-shutdown smoke

### Release flow

1. Bump `package.json` and `package-lock.json`.
2. Update `CHANGELOG.md` with the release date and user-visible changes.
3. Run the full quality checklist above.
4. Commit with the project convention.
5. Push `main`.
6. Create the GitHub release tag with release notes, preferably via `gh release create vX.Y.Z --notes-file ...`.
7. Run `npm publish`.
8. Report commit SHA, tag, npm version, and every gate result. If PDF/DOCX fixture env vars were missing, call the e2e result smoke-only.

---

## 5. 常見陷阱

| 陷阱 | 解法 |
|------|------|
| tool 沒有被 LLM 呼叫 | 確認 description 清楚描述「何時用」+ promptGuidelines 指引 |
| native dep 載入失敗 | 檢查 npm 12 skipped scripts、exact `allowScripts` pins、prebuild/compile輸出與實際 parser/native smoke |
| TUI render crash | 不要提供未完整驗證的 custom renderer；先用 Pi 預設 renderer |
| Session state 遺失 | 持久狀態交給 profile daemon/filesystem，不只存在單一 session記憶體 |
| 多個 Pi/OMP/MCP client 衝突 | 每個 canonical profile只允許一個 daemon owner；client不得 fallback直接開 SQLite/vector |
| Exit 時 native crash | onnxruntime macOS bug；Pi TUI不 import native backend，shared daemon worker不由 session shutdown停止 |
| `process.env` 讀不到 | env var 在 process啟動前設定；engine-affecting設定由已啟動 daemon擁有，變更後依契約 restart |

---

## 6. 專案結構參考

```
my-extension/
├── extension.js          ← Package entry shim (dist first, source fallback)
├── index.ts              ← Extension source entry (ExtensionFactory default export)
├── dist/                 ← Build output included in npm package
├── src/                  ← 實作模組
├── test/unit/            ← vitest 測試
├── .pi/skills/           ← Pi Skills (隨 extension 一起分發)
├── docs/                 ← 設計文件 (不包含在 npm package)
├── README.md
├── CHANGELOG.md
├── LICENSE
└── AGENTS.md             ← 開發規則 (給 AI agent 看)
```

---

## 7. 可用的 Pi API

### ExtensionAPI (pi)

| Method | 用途 |
|--------|------|
| `pi.on(event, handler)` | 訂閱 lifecycle events |
| `pi.registerTool(def)` | 註冊 LLM tool |
| `pi.registerCommand(name, opts)` | 註冊 /command |
| `pi.registerShortcut(key, opts)` | 註冊快捷鍵 |
| `pi.sendMessage(msg, opts)` | 注入 custom message |
| `pi.sendUserMessage(text, opts)` | 注入 user message |
| `pi.exec(cmd, args, opts)` | 執行外部命令 |
| `pi.getActiveTools()` | 取得當前啟用的 tools |
| `pi.events` | Extension 間 event bus |

### ExtensionContext (ctx)

| Field | 用途 |
|-------|------|
| `ctx.ui` | 使用者互動 (notify, select, confirm) |
| `ctx.cwd` | 當前工作目錄 |
| `ctx.mode` | "tui" / "rpc" / "print" |
| `ctx.model` | 當前 LLM model |
| `ctx.signal` | AbortSignal (agent running 時) |
| `ctx.sessionManager` | 唯讀 session state |
| `ctx.modelRegistry` | Model + API key 管理 |
| `ctx.isIdle()` | Agent 是否 idle |
| `ctx.shutdown()` | 關閉 Pi |

### 可 import 的 packages

| Package | 用途 |
|---------|------|
| `@earendil-works/pi-coding-agent` | Extension types |
| `@earendil-works/pi-tui` | TUI components (Text, etc.) |
| `@earendil-works/pi-ai` | AI utilities |
| `typebox` | Tool parameter schemas |
