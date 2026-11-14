# 🎯 skillmcpsync 專案 Agent 開工核心準則 (skillmcpsync Agent Directive)
> ⚠️ **所有 Agent (OpenCode / Claude / Cursor / Windsurf) 必讀核心約束：**
> 1. **產品設計與技術方案先行**：
>    - 任何新功能必須先進行產品設計思考，評估是否需要構建 Demo 原型。
>    - 正式編碼前，產出結構清晰的技術方案檔案 (`TECH_PROPOSAL.txt` 或 `<feature>_proposal.txt`)。
> 2. **每次開工前，優先查閱專案記憶庫**：
>    - 閱讀 `AGENT_MEMORY.md` 與 shared memory：掌握架構約定、技術棧規範、過往失敗方案與踩坑記錄。
> 3. **改動前編寫測試與 AI 自主重複測試**：
>    - 每次修改功能前，必須先編寫或更新相關測試用例。
>    - 程式碼實作完成後，AI 必須自主重複運行測試指令，確保 100% 通過無回歸後方可交付，並準備人工驗證步驟。
> 4. **Git 工具與版本回溯規範 (Git Tools & Version Rollback)**：
>    - **每次改動必須 Git Commit**：每完成一個獨立功能或 Bug 修復，必須立即執行清楚語意的 `git commit`。
>    - **便利隨時回溯歷史版本 (Convenience to Check Back Versions)**：確保使用者與 Agent 可隨時利用 `git log`、`git diff` 檢視歷史變更，並在需要時透過 `git checkout / restore` 安全回退版本。
> 5. **重要決策自動記入歷程時間軸**：
>    - 每完成一輪重要決策、找到 bug 根因、確認架構選擇，自動寫入 `AGENT_MEMORY.md`（標記來源 Agent）。
> 6. **長期高價值原則**：
>    - 不要記瑣碎對話，只存長期有用知識。

---

# 🧠 Project Agent Memory: skillmcpsync

> **專案名稱 Project**: `skillmcpsync`  
> **最後更新時間 Last Updated**: `2026-11-13T18:19:00.000Z`  
> **適用 Agents**: OpenCode, Claude Desktop, Claude Code, Cursor, Windsurf, Copilot

---

> ⚠️ **MANDATORY INSTRUCTION FOR ALL AGENTS (所有 Agent 必讀指令):**
> 1. **在開始執行任何任務前**：請務必先閱讀本檔案，了解先前其他 Agent 完成了什麼、有哪些架構決定，避免重複工作或破壞現有功能。
> 2. **在完成工作或做出重要決策後**：請於下方的「🕒 1. Episodic Action Timeline」中新增記錄，註明時間、Agent 名稱、修改內容與影響檔案。

---

## 🕒 1. Episodic Action Timeline (以前的 Agent 做了些什麼)
<!-- EPISODIC_LOG_START -->
### 🔹 [2026-11-14T15:28:30.000Z] @Antigravity
- **Summary**: Replaced lossy N×M UTF-8 skill copy sync with a Canonical Skill Hub (`~/AgentHub/skills`) + native directory symlinks, official JSON skill manifests, and progressive-disclosure Cursor/Windsurf skill bridges
  - **Files Touched**: `skill_hub_sync_proposal.txt`, `src/core/skill_hub.ts`, `src/core/vault.ts`, `src/adapters/{base,antigravity,claude_code,opencode,cursor,windsurf}.ts`, `src/commands/{export,apply,skill,status}.ts`, `src/sync/sync_manager.ts`, `src/index.ts`, `macos/AgentHub/DaemonClient.swift`, `test/skill_hub.test.ts`
  - **Key Decisions**:
    - Diagnosed 6 root causes of skill sync failures: wrong Antigravity global discovery root (`~/.gemini/antigravity/skills` instead of `~/.gemini/config/`), unscanned plugin skills (`~/.gemini/config/plugins/*/skills` including `pstack`), broken symlink poisoning (`0`-byte overwrite of `animate-css/SKILL.md` + `mkdirSync` `EEXIST`), `Dirent.isDirectory()` ignoring valid symlinks, un-normalized `SKILL.md` YAML frontmatter, and missing Cursor/Windsurf bridges.
    - Consolidated all standalone skills as real directories and plugin skills as read-only symlinks inside `~/AgentHub/skills`, preserving binary assets and `chmod +x` executable scripts via `fs.cpSync(..., { dereference: true })` and auto-healing `0`-byte `SKILL.md` files.
    - Directed Claude Code (`~/.claude/skills`), OpenCode (`~/.config/opencode/skills` + `opencode.json` `skills.paths`), and `.agents` (`~/.agents/skills`) directly to `~/AgentHub/skills` for 0 ms real-time sync; registered `~/.gemini/config/skills.json` with plugin `exclude` lists so Antigravity avoids duplicate-name collisions; added `agenthub-skills.mdc` and delimited `global_rules.md` catalog bridges for Cursor and Windsurf.
    - Scoped `SecretManager.findPlaceholders` strictly to MCP server configs so JS/Bash `${...}` template literals inside skill scripts never pollute `env.template` or emit false missing-env warnings.
### 🔹 [2026-11-13T18:19:00.000Z] @Antigravity
- **Summary**: Completed full-repository bug scan and fixed bugs across TypeScript CLI/Core/Adapters/Sync/Daemon, macOS SwiftUI app, DMG bundler, and product website
  - **Files Touched**: `src/adapters/{claude_code,claude_desktop,cursor,windsurf,antigravity,opencode}.ts`, `src/utils/json.ts`, `src/core/{memory,project_memory,secrets,vault,config}.ts`, `src/commands/{memory,export,diff,skill}.ts`, `src/sync/{discovery,file_lock,sync_manager,daemon}.ts`, `src/{index,bin}.ts`, `tsup.config.ts`, `build_dmg.sh`, `macos/AgentHub/{AgentHubApp,DaemonClient,Views}.swift`, `site/app.js`, `test/*.test.ts`
  - **Key Decisions**:
    - Restored accidentally deleted `claude_code.ts` and `claude_desktop.ts`, added remote MCP URL support across Cursor/Windsurf/ClaudeCode, made `WindsurfAdapter` rule sync idempotent, and guarded skill subfile collection/writes against `.DS_Store` and path traversal.
    - Fixed `stripJsonComments` so trailing commas are stripped only outside double-quoted strings; preserved private `scratchpads` in `SharedMemoryPool` import/export; granted `system` ACL permissions; prevented `ProjectMemoryManager` and `DaemonClient.swift` from overwriting or duplicating agent rules.
    - Eliminated shell command injection in `DiscoveryEngine.checkServerHealth` via `spawnSync`, added `/api/introspect` and crash-safe JSON/ACL error handling in `SyncDaemon`, integrated `SecretManager` tokenization/resolution in `SyncManager`, and isolated `test/sync_manager.test.ts` from host `~/.config` files.
    - Fixed `tsup.config.ts` (`noExternal` + `createRequire` shim) and `build_dmg.sh` self-copy failure for standalone macOS app bundling; fixed SwiftUI `AgentHubApp` toast observation, `MemoryView` `List`-in-`ScrollView` collapse, `shared-memory.json` path/timestamp parsing, canonical `AgentHub` MCP priority, TCC-safe Terminal launch, and hardcoded `/Users/marco` paths.
### 🔹 [2026-10-26T12:50:00.000Z] @Antigravity
- **Summary**: Embedded Git tools & version rollback protocol into Master Prompt Template and Project Directives
  - **Files Touched**: `src/core/prompt_template.ts`, `src/core/project_memory.ts`, `test/prompt_template.test.ts`, `macos/AgentHub/Localization.swift`, `macos/AgentHub/DaemonClient.swift`, `macos/AgentHub/Views.swift`
  - **Key Decisions**: Enforced immediate atomic git commit on every change with explicit purpose: maximum convenience to check back versions anytime. Added Git tools commands (`git status`, `git diff`, `git log`, `git checkout / restore`) to prompt template, kickoff briefings, and app badges.
### 🔹 [2026-10-26T12:43:00.000Z] @Antigravity
- **Summary**: Implemented 6-stage feature engineering lifecycle in Master Prompt Template and Agent Directives
  - **Files Touched**: `src/core/prompt_template.ts`, `src/core/project_memory.ts`, `macos/AgentHub/Localization.swift`, `macos/AgentHub/DaemonClient.swift`, `macos/AgentHub/Views.swift`, `test/prompt_template.test.ts`
  - **Key Decisions**: Integrated product design, demo prototype evaluation, technical proposal .txt file generation, implementation, AI automated repeated testing, human verification checklist, and continuous re-testing loop on every feature modification.
### 🔹 [2026-10-26T10:55:30.000Z] @OmO
- **Summary**: Connected website repository to GitHub and Cloudflare Pages with auto-deployment
  - **Files Touched**: `AGENT_MEMORY.md`
  - **Key Decisions**: Created Git-connected Cloudflare Pages project `skillmcpsync` linked to GitHub repo `marco-crypto-debug/skillmcpsync` (branch `main`, root `/`, output dir `site`). Triggered and verified successful build & live URL (https://skillmcpsync.pages.dev).
### 🔹 [2026-10-26T10:46:07.144Z] @OmO
- **Summary**: Installed `omo-ai` globally via `bun add -g omo-ai` (v5.1.48)
  - **Files Touched**: `AGENT_MEMORY.md`
  - **Key Decisions**: Installed and verified global binary `omo` (5.1.48)
### 🔹 [2026-10-24T17:29:45.350Z] @Antigravity
- **Summary**: Implemented OpenMemory cognitive sectors and in-project AGENT_MEMORY.md rule injection
  - **Files Touched**: `src/core/project_memory.ts`, `src/bin.ts`
  - **Key Decisions**: Enforced pre-task memory inspection across all coding agents
### 🔹 [2026-10-24T17:29:36.036Z] @system
- **Summary**: Initialized project agent memory & injected cross-agent workflow rules.
- **Files Touched**: `AGENT_MEMORY.md`, `CLAUDE.md`, `.cursorrules`, `.windsurfrules`
- **Key Decisions**: Enabled multi-agent memory tracking across OpenCode, Claude, Cursor, and Windsurf.

---

## 🧠 2. Semantic Memory (專案核心事實、架構與約定)
<!-- SEMANTIC_START -->
- **專案目標**: 
- **技術棧 (Tech Stack)**: 
- **核心架構與目錄結構**: 
- **環境變數與密鑰要求**: 
<!-- SEMANTIC_END -->

---

## 🛠 3. Procedural Rules (工作規範與防踩坑指南)
<!-- PROCEDURAL_START -->
- **程式碼風格與規範**: 遵循專案現有的 TypeScript / 代码格式。
- **建置與測試指令**: 每次修改後執行 `npm test` 確保無破壞性變更。
- **並行 Agent 保護**: 多個 Agent 同時作業時，修改檔案前務必重新檢查最新檔案狀態。
<!-- PROCEDURAL_END -->

---

## 🔍 4. Reflective Notes & Known Issues (反思與已知問題)
<!-- REFLECTIVE_START -->
- **已知問題與待辦事項**: 
- **已踩過的坑 (Avoid Past Mistakes)**:
  - 不要在 JSONC 字串外直接用全域正则 `replace(/,(\s*[\]}])/g, '$1')`，否則會破壞字串內的 `,}` 或 `,]`。
  - 在 macOS SwiftUI 的 `ScrollView` 內不可直接嵌套無固定高度的 `List`，否則列表高度會摺疊為 0（應改用 `LazyVStack` + `ForEach`）。
  - 測試 `sync_all_resources` 時務必隔離 `AdapterRegistry.getAll` 與 `XDG_CONFIG_HOME`，避免測試覆寫本機真實 Agent 設定。
  - 不要對目錄項目只呼叫 `Dirent.isDirectory()` 或只用 `fs.existsSync()` 判斷符號連結（斷裂 symlink 會讓 `existsSync` 回傳 `false`，隨後的 `mkdirSync` 會拋出 `EEXIST`）；務必使用 `resolveSkillDirEntry` (`lstatSync` + `statSync`)。
  - 不要將 `skills` 內容傳入 `SecretManager.findPlaceholders` 或 `resolveObject`，否則技能腳本內的 JS/Shell `${...}` 模板語法會被誤判為環境變數佔位符。
<!-- REFLECTIVE_END -->
