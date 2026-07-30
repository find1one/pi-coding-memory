# Coding Memory Extension

Coding Memory provides durable project/global memory for Pi through one evidence-backed, recoverable Extraction workflow. It reads raw entries from Pi's active Session branch; generated summaries or assistant-message suffixes are never treated as extraction input.

## How extraction works

Automatic extraction is enabled by default for trusted projects. Nothing calls the Memory LLM for the first four unprocessed real user turns. After the fifth turn settles, the extension sends one bounded Evidence Bundle containing all five complete turns, selected tool results and relevant Active Memory.

There are exactly three Extraction triggers: the five-turn periodic trigger, the barrier before a requested Capsule, and a range explicitly selected with `/memory extract`. Management chat, tool calls, retries and continuation without a new user request do not count as user turns.

The Memory LLM can return only typed `create`, `reinforce`, `supersede` or `ignore` operations. Local validation and Policy then decide the result:

- low-risk, well-supported project constraints, decisions, workflows and failures may become Active immediately;
- reinforcement adds immutable Evidence Occurrences without rewriting Memory content;
- global changes, supersedes, conflicts, ambiguity, low confidence and manual extraction become Candidates;
- project-state narration and explicit ignores do not become Memory;
- secret-bearing or forged operations fail closed.

Job, Operation, Artifact and Progress changes commit in one project SQLite transaction. A committed extraction key is replay-safe; a generated Job resumes without another LLM call; interrupted Attempts remain visible in diagnostics. Raw LLM responses are not stored.

There is no answer Sidecar, hidden suffix, finalized-message replacement or per-answer fallback. Text such as `<pi-memory-candidates>` in a normal answer remains ordinary text.

## Manager and manual extraction

Run `/memory` for the interactive manager. It shows:

- the current cursor and number of unprocessed real user turns;
- the latest Job and Attempt failure diagnostics;
- Active and Candidate counts;
- pending Candidates, project/global memories and cross-database recovery records.

The manager supports search, filtering, pin/disable/supersede/move/delete actions, a shared retrieval token budget, and Candidate review. `T` toggles five-turn automatic extraction; `B` selects 2,000, 4,000 or 6,000 injected tokens.

### Recover an Ignored or Rejected result

Open Recent Extraction, select a Job, then press Enter on an Ignored or Rejected row to open its actionable Result page. Safe displayed text can be copied through Pi's clipboard integration.

- A complete Ignored `create` result with a current decision code can become a prefilled Candidate.
- A Rejected result can only rebuild a Candidate after the user re-enters or confirms safe content, type, and scope. The new Candidate does not inherit the rejected operation's target authority or Evidence Entry IDs.
- A `secret-detected` result displays only a hidden-content notice, has no copy action, and opens only an empty Candidate form; no rejected source text is prefilled.
- Recovery creates a pending Candidate, never Active Memory. The user must separately accept that Candidate before it can participate in Retrieval.
- Confirmed Skip results cannot be copied or recovered. Returning through Candidate → Result → Job → History preserves the navigation path.

Schema v11 adds nullable decision codes to Extraction Operations. New Ignored and Rejected results store the exact local Policy or typed-operation validation decision. Rows migrated from older schemas do not receive an invented code, so their Result page shows a generic legacy reason and uses conservative recovery classification rather than direct restoration.

`C` opens Memory Assistant. Its conversation is isolated from the main Session and is not Extraction or Capsule input. The assistant emits only a closed set of typed operations. Mutations become immutable ChangeSets with previews, confirmation level, stale-state checks and audit; raw SQL, Cursor mutation and unrestricted Capsule mutation are unavailable.

Manual extraction uses the same pipeline and always applies `manual-review` Policy:

```text
/memory extract
/memory extract current
/memory extract recent <count>
/memory extract all
/memory extract range <startEntryId> <endEntryId>
```

When a selected range begins after the cursor, Pi offers exactly three choices: organize the preceding gap automatically, explicitly Skip it, or cancel. Skip requires confirmation, stores no conversation body, writes a content-free audit and advances only a consecutive complete-turn prefix. Non-interactive commands cannot bypass this confirmation.

## Capsules and context pressure

Normal Capsule generation waits for Extraction to cover the requested consecutive raw range, then stores an auditable summary and reversibly replaces only that range in the transient model context. Deactivation restores the original Entries on the next request. Capsule text is never an Extraction source.

When Normal Extraction/Capsule work still cannot keep the next request below the hard context threshold, Pi may request one-time interactive authorization for an Emergency Capsule. Declining or lacking an interactive UI fails closed. An Emergency Capsule records pending Memory coverage, never advances the Cursor, and remains reviewable.

## Other commands

Commands target project memory unless `--global` is present. `--global` and `--branch` cannot be combined.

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
```

Memory types are `general`, `architecture_decision`, `technical_constraint`, `failure`, `project_state` and `workflow`.

## Retrieval and storage

Active memories are restricted by project/global scope and optional Git branch. Pinned memories rank first; other memories require explicit keyword or SQLite FTS5 trigram matches. Complete records share one project-level token budget and are injected ephemerally through Pi's `context` event. Each non-empty injection creates an immutable SQLite snapshot audit and a Pi custom audit entry.

Project data lives at `<project>/.pi/memory/memory.sqlite3`; global data uses the configured Pi agent directory under `memory/memory.sqlite3`. SQLite enables WAL, foreign keys and a three-second busy timeout. Existing v1–v6 databases migrate through schema v11 without inventing extraction progress, typed Jobs, ChangeSets, Capsules, or decision reasons for legacy operations. Historical extraction-run tables remain read-only migration/audit compatibility data; current writes use typed Job/Attempt/Operation lineage.

Candidate evidence expires after seven days and the pending queue is bounded. Secret detection is defense in depth, not a guarantee: do not put credentials in conversations or memories, and decide explicitly whether `.pi/memory/` should be ignored or version-controlled.

For a filesystem backup, stop Pi first and copy `memory.sqlite3` together with any `memory.sqlite3-wal` and `memory.sqlite3-shm` files. Restore the matching set only while Pi is stopped, then run `/memory` and inspect Workflow diagnostics. Jobs interrupted by shutdown are recorded and retried from raw Session Entries; retry/split is bounded, generated Jobs resume without another LLM call, and atomic commit prevents partial artifacts or Cursor movement.

## Development

Requirements are Node.js 22.19 or newer, a trusted Pi project, SQLite FTS5 and the trigram tokenizer.

```bash
pi -e ./extensions/coding-memory
npm test
./scripts/pi-memory-smoke.sh
```

The smoke script uses a temporary project, agent directory and Session directory; it loads the extension offline, invokes `/memory help`, verifies output and exits cleanly.

Current limitations: Node-only, no embeddings/vector database, remote sync, built-in encryption or automatic cross-device backup. Emergency authorization is deliberately one-time rather than permanent.
