# Extraction History Visualization Acceptance

> Date: 2026-07-30
> Result: PASS
> Design: `docs/superpowers/specs/2026-07-30-extraction-history-visualization-design.md`
> Implementation plan: `docs/superpowers/plans/2026-07-30-extraction-history-visualization.md`
> Pre-record implementation HEAD: `d82bf95`

This record contains only synthetic test descriptions, counts, command outcomes, file counts, and Git hashes. It contains no raw Session text, raw LLM response, Memory Assistant chat, credential, or user database content.

## 1. User-visible outcome

The original failure mode was a committed manual Extraction Job with zero `memory_operations`. The old UI reported only “Memory 整理已完成”, while the home page showed an unrelated pre-existing global Memory, so a valid empty result looked like lost Memory.

The implemented workflow now provides:

- a selectable “最近整理” row on the `/memory` home page;
- a stable, read-only list of the latest 20 Session Extraction Jobs;
- visible in-progress, committed-with-artifacts, committed-empty, failed, retry-Attempt, and confirmed-Skip states;
- Job details with mode, sequence range, time, Attempts, and Active/Candidate/Evidence/Ignored/Rejected counts;
- secret-redacted result previews bounded to 120 Unicode code points;
- Enter navigation from Active/Evidence results to Memory and from available pending Candidate results to Candidate review;
- inline expansion for ignored/rejected typed-operation metadata and Evidence Entry IDs, without Evidence bodies;
- safe “Artifact 已不存在” behavior when the referenced Artifact was deleted;
- explicit empty completion text: “整理完成：未发现适合长期保存的信息”.

Esc returns Artifact → Job detail → history → Memory home.

## 2. Architecture and compatibility

No schema migration was added. SQLite `user_version` remains 10.

The new `extraction/extraction-history.ts` module derives immutable display data from existing `extraction_jobs`, `extraction_attempts`, `memory_operations`, normalized proposals, Memories, and Candidates. The Store query excludes management-proposal Jobs before applying `LIMIT 20`, so management activity cannot displace Session history.

History reads do not write Jobs, Operations, Progress, Memories, Candidates, Capsules, or management records. A history-read error is secret-redacted, bounded to 160 code points, and does not prevent the rest of `/memory` from opening.

`ExtractionRecoveryResult` and `ScheduledTaskResult` now propagate frozen committed Job IDs and operation counts. Manual completion summaries read only those returned Job IDs, deduplicate operation IDs, and therefore do not absorb unrelated recent automatic work.

The implementation commits are independently reviewable:

| Commit | Deliverable |
|---|---|
| `d976f0d` | immutable Extraction History view model and privacy bounds |
| `4e8fc9b` | filtered Session Job query and Scoped Store Artifact resolution |
| `6c9f762` | retry/split/partial committed Job ID propagation |
| `409e979` | home/history/detail Markdown rendering |
| `34fdda5` | TUI navigation, Artifact return path, unavailable/error degradation |
| `d82bf95` | exact manual Extraction result notifications |

## 3. Executable evidence

Focused gate:

```text
node --experimental-strip-types --test \
  test/extraction-history.test.ts \
  test/extraction-store.test.ts \
  test/extraction-recovery.test.ts \
  test/task-scheduler.test.ts \
  test/memory-manager-workflow.test.ts \
  test/memory-manager-actions.test.ts \
  test/index-extraction-lifecycle.test.ts

PASS · 63/63 · 0 failed · 0 cancelled
```

This gate covers all five result kinds, all five history outcomes, Unicode truncation, secret redaction, malformed proposals, missing Artifacts, management-Job filtering, retry/split/partial propagation, 20-row rendering, duplicate diagnostic suppression, Enter/Esc TUI paths, empty/mixed/split notifications, and history-read degradation.

Full regression:

```text
npm test
PASS · 269/269 · 0 failed · 0 cancelled
```

Real Pi smoke:

```text
./scripts/pi-memory-smoke.sh
PASS · startup, help/config/list dispatch, restart persistence,
       SQLite initialization, and secret-free clean exit
```

Package dry-run:

```text
npm pack --dry-run --cache /private/tmp/pi-coding-memory-npm-cache
PASS · pi-coding-memory@0.1.0 · 39 files
       120.9 kB tarball · 549.6 kB unpacked
```

The package contains `extensions/coding-memory/extraction/extraction-history.ts`; it excludes tests, release evidence, outer design/plan files, temporary databases, and generated archives. The default user npm cache was not changed: its pre-existing root-owned files returned `EPERM`, so the successful dry-run used an isolated `/private/tmp` cache.

`git diff --check` passed before this record was written. The real smoke and full test suite have no network-model dependency.

## 4. Decision

PASS. Extraction results are now visible and explainable without persisting additional raw content, changing Extraction/Policy/Cursor behavior, or upgrading schema v10.
