# Coding Memory Extension

Review-first long-term memory for Pi with answer-linked suggestions, explicit user confirmation, an interactive terminal manager, project/global scope, deterministic SQLite retrieval, and visible injection audits.

The same model response that answers the user also emits a hidden, versioned sidecar containing one to three atomic answer summaries. The extension removes that sidecar from the finalized answer, maps each summary to its source response, and stores it temporarily in a project-local pending queue. Pending summaries are never retrieved or injected until the user accepts them.

## Run

Requirements:

- Node.js 22.19 or newer with `node:sqlite`
- A trusted Pi project
- SQLite with FTS5 and the trigram tokenizer

From the Package repository root, use Pi's temporary loader while developing:

```bash
pi -e ./extensions/coding-memory
```

This development command is temporary. Public users should install a tagged release as documented in the Package root README:

```bash
pi install git:github.com/find1one/pi-coding-memory@v0.1.0
```

After installation, a normal `pi` startup loads the extension automatically. For a project-only installation, use `pi install -l` from the project root.

## Use the manager

Inside Pi, run:

```text
/memory
```

This opens a Markdown-rendered interactive manager grouped into **current project** and **global** memory. The footer always shows the keys available on the current page.

```text
# Memory

## 最近回答 · 待确认 1

> ✦ [项目] 项目统一使用 SQLite 保存记忆

## 当前项目 · 2

> 📌 项目统一使用 pnpm
  ●  提交前运行完整测试

## 全局 · 1

  ●  回复默认使用中文

Enter 查看 · A 最近回答 · / 搜索 · F 筛选 · T 摘要 · ? 帮助 · Esc 关闭
```

Common controls:

- `Up`/`Down` or `j`/`k`: move the selection
- `Enter`: inspect or perform the selected action
- `Esc`: go back or close
- `A`: select one or more suggestions from recent answers, or enter a memory manually
- `R`: optional shortcut to the first pending suggestion
- `T`: toggle answer-linked suggestion capture without leaving the manager
- `/`: search memory content
- `F`: filter by scope or status
- `?`: open conceptual help

Candidates and formal memories share the same arrow-key sequence. `Enter` on a candidate opens a persistent Markdown review page with scope, rationale, confidence, source time, and a redacted source excerpt. From a formal-memory detail page you can edit, pin, disable, supersede, move, or delete directly. Deleting a candidate and permanently deleting a memory both ask for confirmation.

If a project/global operation fails after only one SQLite database changes, the manager shows a **恢复** row before ordinary candidates. `Enter` opens the recorded steps and both record IDs; **自动恢复** inspects the current state and either completes the source-side marker or removes the unfinished destination copy. The operation is idempotent and remains visible until it resolves.

## Answer-linked suggestions

Answer capture is enabled by default for trusted projects. `before_agent_start` adds a compact protocol to the current system prompt. On every successful non-empty final response, the model appends a `<pi-memory-candidates>` JSON suffix containing one to three independently understandable summaries. The model does not judge whether they are worth remembering; the user makes that decision in `/memory`.

Pi allows an extension to replace a finalized message but not an in-progress `message_update`. The suffix can therefore appear briefly at the end of streaming output before it disappears. The cleaned answer is what Pi persists. This accepted limitation avoids a normal second model request.

The proposed content then passes through local validation without a relevance gate:

- likely credentials and secrets are redacted while the candidate remains visible;
- exact pending fingerprints merge into one logical candidate with an expandable list of answer sources;
- near-duplicates remain visible with related-memory content and similarity metadata;
- conflicts may be proposed as a visible supersession rather than overwriting history;
- source occurrences expire after seven days and the pending queue keeps the 20 most recent logical candidates;
- accepting or deleting a candidate immediately removes it from the pending list;
- every candidate must be individually accepted, edited, moved, or deleted.

Pressing `A` opens a newest-first multi-select list. `Space` marks suggestions and `Enter` starts a review queue. Even when several suggestions are selected, each one must be saved to the current project or global scope individually. If no suggestions exist, `A` opens manual entry directly.

Commands:

```text
/memory auto
/memory auto on
/memory auto off
/memory extract
```

When the main answer omits or damages its sidecar, the extension automatically runs the same no-gate structured extractor once for that response. Successful background capture is silent; failures remain visible in `/memory` and emit one warning. `/memory extract` remains an explicit recovery command for the latest settled turn. Turning answer capture off disables automatic sidecars and fallback but not manual memory management, retrieval, or review of existing candidates.

## Scope

- **Current project** memory is available only from the current project. This is the default when adding a memory.
- **Global** memory is available from every trusted project that loads the extension.
- Advanced branch-scoped project memory remains available through `--branch` commands.

Retrieval combines eligible project and global memories under one shared project-level token budget. Press `B` in the manager to choose **轻量** (2,000), **普通** (4,000, default), or **长架构** (6,000) tokens.

## Help

Use `?` in the manager or run:

```text
/memory help
```

The main help page explains scope, recall, pinned state, disabled state, and common actions. Raw command grammar is kept in its advanced section.

## Advanced commands

The original command workflow remains supported. Commands target project memory unless `--global` is present.

```text
/memory add [--global|--branch] <type> <content>
/memory list [--global] [active|disabled|superseded|all]
/memory show [--global] <id>
/memory edit [--global] <id> <content>
/memory pin|unpin [--global] <id>
/memory disable|enable [--global] <id>
/memory supersede [--global|--branch] <id> <type> <content>
/memory delete [--global] <id>
/memory keywords [--global] <id> <comma-separated-keywords>
/memory auto on|off
/memory extract
```

`--global` and `--branch` cannot be combined. ID-based commands never search the other scope implicitly.

Internal types are:

- `general`
- `architecture_decision`
- `technical_constraint`
- `failure`
- `project_state`
- `workflow`

Interactive additions use `general`; ordinary users do not need to choose a type or manage keywords.

Examples:

```text
/memory add technical_constraint Do not change the public API
/memory add --global general Reply in Chinese by default
/memory add --branch project_state The migration is blocked by issue 42
/memory keywords mem_123 public API,compatibility
```

## Retrieval and injection

Active memories are restricted by scope and, for branch-scoped project records, the current Git branch. Pinned memories rank first. Other memories are recalled through explicit keyword matching and SQLite FTS5 trigram search, which supports continuous English and Chinese text.

Each model call gets at most the selected 2,000, 4,000, or 6,000 estimated tokens of complete memories. Individual records are never truncated. Memory context is added ephemerally through Pi's `context` event, so old copies do not accumulate in session history.

Every non-empty injection writes:

- an immutable project SQLite audit containing memory snapshots, scope, scores, reasons, order, and token estimates;
- a Pi custom entry showing the same information when expanded in the TUI.

## Storage and privacy

Project memory and its injection audits:

```text
<project>/.pi/memory/memory.sqlite3
```

Global memory:

```text
~/.pi/agent/memory/memory.sqlite3
```

The configured Pi agent directory is used when it differs from `~/.pi/agent`.

SQLite uses WAL mode, foreign keys, a three-second busy timeout, and schema migrations through `PRAGMA user_version`. Existing schema-v1 through schema-v5 databases migrate automatically to v6 without discarding records or audits. Schema v6 stores repeated answer occurrences under one logical pending candidate and records unresolved cross-database recovery operations.

Normal automatic capture uses the already-running Pi model response and does not make a second provider request. The extension stores approved memory, pending candidates, exact source-answer mappings, redacted source excerpts, capture/fallback diagnostics, review outcomes, and shortened prompt excerpts for injection audits. Rejected, overflowed, and expired candidate bodies are deleted while a content-free review audit remains. It does not edit `.gitignore`.

Do not commit either database if it contains secrets or private project history. Decide explicitly whether the project `.pi/memory/` directory should be private, ignored, or version-controlled.

## Limitations

- Node-only; runtimes without `node:sqlite` are unsupported.
- No embeddings, vector database, knowledge graph, or remote synchronization.
- Secret detection is defense in depth, not a guarantee; do not paste credentials into conversations or memories.
- A model may omit, truncate, or malform the sidecar. The extension hides the reserved suffix and automatically attempts one fallback extraction; this never invalidates the human answer. `/memory extract` remains available as explicit recovery.
- The sidecar may be briefly visible during streaming because Pi only permits replacement of the finalized assistant message.
- FTS trigram queries require at least three Unicode characters. Shorter concepts need an explicit keyword, exact substring search in the manager, or a pinned memory.
- Git branch detection failure disables branch-scoped recall but leaves project-wide and global memories available.
