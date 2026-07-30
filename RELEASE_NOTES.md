# Release Notes

## Unreleased — Memory Management System

This release replaces per-answer suggestion capture with an evidence-backed, recoverable Memory Management System. It is prepared for release but this document does not claim that a Git tag, package upload, push, or public release has occurred.

### User-visible changes

- Automatic Extraction batches five complete real user turns instead of inspecting every assistant answer.
- Extraction has exactly three triggers: the five-turn periodic boundary, a prerequisite barrier for a requested Capsule, and a user-selected `/memory extract` range.
- A monotonic per-Session-branch Cursor explains the consecutive processed prefix. A manual range cannot jump a gap without first organizing it, explicitly confirming a content-free Skip, or cancelling.
- Low-risk, well-supported project constraints, decisions, workflows, and failures may become Active automatically. Global, conflicting, ambiguous, low-confidence, superseding, and all manually extracted changes remain Candidates for review.
- Reinforcement adds immutable Evidence Occurrences instead of rewriting Memory content. Candidates never participate in Retrieval.
- `/memory` includes isolated Memory Assistant chat. Mutations use typed operations, immutable ChangeSet previews, normal/strong confirmation, stale-state detection, atomic same-store commits, and recoverable cross-store operations.
- Normal Capsules reversibly replace only a safe consecutive raw range in transient model context. Deactivating a Capsule restores the original Entries on the next request.
- Emergency Capsules require one-time interactive authorization, remain visibly `memory-pending`, and never advance the Extraction Cursor.
- Retry, whole-turn split, process-interruption recovery, bounded shutdown, unified diagnostics, and SQLite fault rollback are now part of the supported workflow.
- `/memory` now has a selectable recent-Extraction entry, a bounded history of the latest 20 Session Extraction Jobs, and per-Job Attempt/result details. Successful empty Jobs explicitly explain that the Memory LLM proposed nothing suitable for long-term storage.
- Extraction result previews are secret-redacted and limited to 120 Unicode code points. Enter opens an available Memory or pending Candidate Artifact; ignored/rejected results expand typed metadata without exposing raw Session or Evidence bodies, and missing Artifacts degrade safely.
- Enter on an Ignored or Rejected row now opens an actionable Result page. Ignored `create` results can become prefilled Candidates; Rejected results rebuild Candidates without inheriting original target authority or Evidence.
- A `secret-detected` Result hides its source, cannot be copied, and offers only a blank Candidate form. Every recovered result remains Candidate-only until separately accepted, so it cannot participate in Retrieval early.
- Manual Extraction completion notifications now report Active/Candidate/Evidence/Ignored/Rejected counts, or explicitly report an empty durable-memory result. Recovery splits are summarized from the exact committed child Job IDs rather than guessed from recent history.

### Removed behavior

- The answer Sidecar, hidden suffix parsing, finalized-message replacement, and per-answer fallback path are removed.
- Ordinary assistant text, including text that resembles an old protocol tag, is never parsed as Memory instructions.
- Historical `memory_extraction_runs` data remains readable only for v1–v6 migration/audit. Current production paths do not write it.

### Storage and compatibility

- Existing schema v1–v6 databases migrate forward through schema v11 without inventing Cursor, Job, ChangeSet, Evidence, Capsule lineage, or decision reasons for legacy operations.
- Schema v11 stores exact decision codes for new Ignored and Rejected operations. Legacy rows retain a nullable code and display a generic reason instead of an inferred historical decision.
- Current Extraction uses typed Job/Attempt/Operation/Progress records. Management-created Candidates use cursor-neutral `manual-review` Jobs without fake LLM Attempts.
- Project data remains at `<project>/.pi/memory/memory.sqlite3`; global data remains under the configured Pi agent directory at `memory/memory.sqlite3`.
- Stop Pi before a filesystem backup or restore. Copy `memory.sqlite3` together with any matching `memory.sqlite3-wal` and `memory.sqlite3-shm` files.

### Developer-facing removals

The old `startExtractionRun`, `restartExtractionRun`, `finishExtractionRun`, legacy run Candidate insertion, Scoped Store wrappers, and public generation/capture metadata are removed. Migration/audit callers may use the deprecated read-only legacy run accessors; new integrations must use typed Extraction Jobs and Operations.

### Privacy and non-goals

- Raw Pi Session Entries remain the source of truth and are never rewritten or deleted by the extension. Capsule text is not Extraction input.
- Raw Memory LLM responses and raw Memory Assistant chat are not persisted. Typed results and bounded audit records are persisted.
- Secret detection is defense in depth, not a guarantee. Do not place credentials in Sessions or Memory.
- This release does not add embeddings, a vector database, remote/cross-device sync, built-in encryption, automatic backup, or permanent Emergency authorization.

### Verification

The reproducible final acceptance record is [`docs/releases/2026-07-30-memory-management-system-acceptance.md`](docs/releases/2026-07-30-memory-management-system-acceptance.md). Extraction History visualization is verified in [`docs/releases/2026-07-30-extraction-history-visualization.md`](docs/releases/2026-07-30-extraction-history-visualization.md), and Ignored/Rejected result recovery is verified in [`docs/releases/2026-07-30-extraction-history-result-recovery.md`](docs/releases/2026-07-30-extraction-history-result-recovery.md).
