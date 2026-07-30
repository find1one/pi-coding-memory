# Pi Coding Memory

Durable, reviewable project and global memory for [Pi](https://github.com/earendil-works/pi), with reversible context compression when a long Session approaches its limit. Pi Coding Memory turns bounded evidence from raw Session entries into typed Memory proposals, applies local policy before anything becomes retrievable, and gives you a `/memory` manager for inspection and control. Raw Session entries remain the source of truth.

## Status and requirements

Version `v0.1.0` is available as a remote Git tag and can be installed directly with Pi.

You need:

- Pi;
- Node.js 22.19 or newer; and
- a trusted Pi project, because project-local packages run only after trust is granted.

The extension is local-first and currently Node-only. See [Privacy and current limitations](#privacy-and-current-limitations) before using it with sensitive or shared projects.

## Quick start

Install the tagged version globally, then start Pi:

```bash
pi install git:github.com/find1one/pi-coding-memory@v0.1.0
pi
```

Pi discovers the package's declared extension automatically. Inside Pi, run `/memory` to open the manager.

To install only for the current project, run this from that project's root:

```bash
pi install -l git:github.com/find1one/pi-coding-memory@v0.1.0
```

To update installed extensions later:

```bash
pi update --extensions
```

For source development, use Pi's temporary loader instead of installing the package:

```bash
git clone https://github.com/find1one/pi-coding-memory.git
cd pi-coding-memory
pi -e ./extensions/coding-memory
```

The `-e` path loads this checkout for the current run; it is intended for development rather than a tagged user installation.

## What using it feels like

No memory markup or special prompt format is required. A typical first use looks like this:

1. Tell Pi a durable project constraint while doing normal work: “This repository uses Node.js 22.19 or newer, and dependency installs must use `--ignore-scripts`.”
2. Continue working. The first four unprocessed real user turns do not call the Memory LLM.
3. When the fifth turn settles, the extension evaluates one bounded Evidence Bundle containing the five complete turns, selected tool results, and relevant Active Memory.
4. Local policy decides what happens. A safe, supported project constraint may become Active; a manual, global, conflicting, ambiguous, low-confidence, superseding, or high-impact proposal becomes a Candidate.
5. Open `/memory` to inspect the latest Extraction, review Candidates, or search Active Memory.
6. On a later relevant task—such as “Set up the dependencies for this repository”—the Active project constraint can be retrieved within the configured token budget.

Candidate Memory is excluded from Retrieval until you accept it. Conversations with Memory Assistant, tool calls, retries, and continuations without a new user request do not count toward the five-turn boundary.

The system intentionally does not save every sentence. Policy can activate, queue, ignore, or reject a proposal depending on its evidence, scope, risk, and validity.

## How the workflow fits together

```mermaid
flowchart LR
    S["Raw Pi Session turns"] --> E["Evidence-backed Extraction"]
    E --> P{"Local policy"}
    P -->|"safe + supported project knowledge"| A["Active Memory"]
    P -->|"review required"| C["Candidate"]
    C -->|"user accepts"| A
    A --> R["Relevant retrieval into a later request"]
    S --> X["Reversible Capsule"]
    X --> R
```

Capsule text can replace a covered raw range only in the transient context sent to the model. It does not replace or rewrite raw Session storage, and it is never used as Extraction input.

## Using `/memory`

Run `/memory` without arguments for the interactive manager. It shows the per-branch Cursor, unprocessed-turn count, recent Extraction Jobs and diagnostics, pending Candidates, Active Memory, Capsules, and recoverable cross-store operations.

### Manager keys

| Key | Action |
|---|---|
| `↑`/`↓` or `j`/`k` | Move selection |
| `Enter` | Open or confirm |
| `Esc` | Return, clear filters, or close |
| `A` | Add Memory or select Candidates for review |
| `R` | Open the first pending Candidate |
| `C` | Open Memory Assistant |
| `T` | Toggle five-turn automatic Extraction |
| `B` | Select the 2,000 / 4,000 / 6,000-token Retrieval budget |
| `/` | Search |
| `F` | Filter |
| `?` | Open help |

Memory Assistant is isolated from the main Session and cannot issue SQL or mutate the Cursor. It proposes a closed set of typed operations; mutations show an immutable ChangeSet preview, require normal or strong confirmation, reject stale previews, and retain an audit record.

### Direct commands

Commands target project memory unless `--global` is present. `--global` and `--branch` cannot be combined.

```text
/memory extract [current|recent <count>|all|range <startEntryId> <endEntryId>]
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
/memory capsule <startEntryId> <endEntryId>
/memory capsules [active|inactive|failed|all]
/memory capsule-show|capsule-deactivate <id>
```

Memory types are `general`, `architecture_decision`, `technical_constraint`, `failure`, `project_state`, and `workflow`.

## Extraction and memory policy

Extraction has exactly three triggers:

1. the periodic boundary after five complete real user turns;
2. a prerequisite barrier before a requested Capsule; and
3. a range explicitly selected with `/memory extract`.

The Memory LLM can propose only typed `create`, `reinforce`, `supersede`, or `ignore` operations. Local validation and policy then decide the durable result:

- low-risk, well-supported project constraints, decisions, workflows, and failures may become Active immediately;
- global changes, supersedes, conflicts, ambiguity, low confidence, high-impact proposals, and all manual Extraction results remain Candidates;
- reinforcement adds an immutable Evidence Occurrence instead of rewriting Memory content;
- project-state narration and explicit ignores do not become Memory; and
- secret-bearing, malformed, or forged operations fail closed.

Job, Attempt, Operation, Artifact, and Progress changes commit atomically in the project SQLite database. Committed Extraction keys are replay-safe, generated Jobs resume without another LLM call, interrupted Attempts remain visible, and raw Memory LLM responses are not stored.

Each Session branch has a monotonic Cursor describing its consecutive processed prefix. A manually selected range cannot jump an unresolved gap: Pi offers to organize the gap, explicitly confirm a content-free Skip, or cancel. Skip stores no conversation body, and a non-interactive command cannot bypass its confirmation.

Recent Extraction history keeps Ignored and Rejected results actionable without making them retrievable. A supported Ignored `create` can be restored as a prefilled Candidate; a Rejected result opens a rebuild flow without inheriting its old target authority or Evidence. A `secret-detected` result hides its source and offers only a blank Candidate form. Every recovered result remains Candidate-only until separately accepted.

There is no per-answer Sidecar, hidden suffix parser, or finalized-answer rewriting. Ordinary assistant text is never interpreted as a memory protocol.

## Capsules and context pressure

A Normal Capsule waits for Extraction to cover a safe consecutive range through the Cursor. It stores an auditable summary and reversibly substitutes only that raw range in transient model context. Deactivating the Capsule restores the original entries on the next request.

If Normal Extraction and Capsule work still cannot keep the next request below the hard context threshold, Pi can request one-time interactive authorization for an Emergency Capsule. Rejection—or the absence of an interactive UI—stops the operation. Approval does not advance the Cursor: the Capsule remains visibly pending Memory coverage until later Extraction processes the raw source range.

Capsule creation and activation are replay-safe and audited. Raw Session entries are never rewritten or deleted.

## Retrieval, storage, and backup

Only Active Memory participates in Retrieval. Records are restricted by project/global scope and an optional Git branch. Pinned records rank first; other records need explicit keyword or SQLite FTS5 trigram matches. Selected records share a project-level 2,000, 4,000, or 6,000-token budget and are injected ephemerally through Pi's context event. Each non-empty injection creates immutable SQLite and Pi custom audit entries.

Storage locations are:

| Scope | Database |
|---|---|
| Project | `<project>/.pi/memory/memory.sqlite3` |
| Global | `~/.pi/agent/memory/memory.sqlite3` by default, or `memory/memory.sqlite3` under the configured Pi agent directory |

SQLite uses WAL mode, foreign keys, and a three-second busy timeout. For a filesystem backup or restore, stop Pi first and copy `memory.sqlite3` together with any matching `memory.sqlite3-wal` and `memory.sqlite3-shm` files. Restore the matching set while Pi remains stopped, then open `/memory` and inspect Workflow diagnostics.

Interrupted Jobs recover from raw Session entries. Retry and whole-turn splitting are bounded; atomic commit prevents partial artifacts or Cursor movement, and cross-store operations leave recoverable records when they cannot finish in one database transaction.

## Privacy and current limitations

Secret detection is defense in depth, not a guarantee. Do not place credentials in Sessions or Memory. Decide explicitly whether each project's `.pi/memory/` directory should be ignored or version-controlled; project Memory may contain private engineering context.

Raw Memory LLM responses and raw Memory Assistant conversations are not persisted, but typed results, bounded previews, evidence references, and audit records are. Raw Pi Session entries remain managed by Pi and are the source used for Extraction and recovery.

Current non-goals and limitations:

- no embeddings or vector database;
- no remote or cross-device sync;
- no built-in encryption or automatic backup;
- no permanent Emergency authorization; and
- Node.js and SQLite FTS5 with the trigram tokenizer are required.

## Development and verification

From a source checkout, load the extension temporarily and run its verification suite:

```bash
pi -e ./extensions/coding-memory
npm test
./scripts/pi-memory-smoke.sh
```

The smoke script creates isolated project, agent, and Session directories; loads the extension offline; invokes `/memory help`; verifies both SQLite stores and persisted configuration; and checks for a clean, secret-free exit.

Release behavior and reproducible evidence are recorded in:

- [Release notes](RELEASE_NOTES.md)
- [Memory Management System acceptance](docs/releases/2026-07-30-memory-management-system-acceptance.md)
- [Extraction History visualization acceptance](docs/releases/2026-07-30-extraction-history-visualization.md)
- [Ignored and Rejected result recovery acceptance](docs/releases/2026-07-30-extraction-history-result-recovery.md)

## License and attribution

This package is derived from Pi's extension example implementation and is distributed under the [MIT License](LICENSE). Pi is available at [earendil-works/pi](https://github.com/earendil-works/pi).
