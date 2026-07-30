# Memory Management System Final Acceptance

> Date: 2026-07-30
> Release state: PASS — ready for a tag/push/publication decision
> Design: Memory Management System §13.2–13.3
> Pre-release implementation HEAD: `54319da3767ebe47d13f979ffe15fcdc581fe05d`

This record contains only synthetic counts, command outcomes, test names, and Git hashes. It contains no raw Session, raw Memory Assistant chat, raw LLM response, credential, or temporary database content.

## 1. Repository and history baseline

Before release-record changes, both repositories were clean:

- inner repository: `/Users/zhangwentao/Docs/Personal/AgentProj/pi-coding-memory`, HEAD `54319da`;
- outer design repository: `/Users/zhangwentao/Docs/Personal/AgentProj`, HEAD `6c18497`;
- the outer `.gitignore` owns `pi-coding-memory/` as a nested-repository boundary, and `git ls-files pi-coding-memory` returns no inner source.

The 30 inner commits after baseline `5838eb4` are continuous and reviewable by stage:

| Stage | Commit range | Outcome |
|---|---|---|
| 1 · Extraction Core | `43ebcab`–`e2c067b` | typed operations, Policy, atomic Extraction, Skip, periodic lifecycle, Sidecar removal, scope/cursor hardening |
| 2 · Memory Management LLM | `677116e`–`254a0e7` | schema, typed tools, serialized/confirmed ChangeSets, UI routing, lineage, conversational management |
| 3 · Normal Capsule | `684c6bb`–`043836e` | storage, safe range policy, barrier generation, reversible Context Composer |
| 4 · Reliability / Emergency | `64408dc`–`c1648c5` | retry/split, hard pressure, authorized Emergency, shutdown/recovery hardening |
| 5 · Hardening | `89b76dc`–`54319da` | property tests, migration/performance/Pi smoke, transitional cleanup and product docs |

History was inspected only; it was not rebased or rewritten.

## 2. Independent v6 → v10 database rehearsal

The checked-in `test/fixtures/schema-v6-populated.sql` was materialized into a real temporary `memory-v6.sqlite3`, copied to a separate upgrade target, upgraded exactly once by production `MemoryStore`, closed, and reopened through an independent read-only `DatabaseSync` connection.

Observed precondition:

```text
schema=6 memories=2 candidates=2 occurrences=2 reviews=1
```

Observed production upgrade:

```text
schema=10 active=active disabled=disabled
pending=[cand-pending] acceptedMemory=mem-active fts=[mem-active]
```

Observed independent read-only audit:

```text
schema=10 foreign_key_check=0
memories=2 candidates=2 occurrences=2 reviews=1
invented lineage rows=[]
```

The zero-count set was `extraction_progress`, `extraction_jobs`, `extraction_attempts`, `memory_operations`, `memory_evidence_occurrences`, `memory_change_sets`, `memory_change_operations`, `memory_management_audit`, `session_capsules`, `capsule_coverage`, `capsule_sources`, and `capsule_activation_audit`. A second production reopen remained schema v10 and returned `mem-active` plus `mem-disabled`. The temporary directory was then removed.

Repeatable automated equivalent:

```text
node --experimental-strip-types --test test/migration-rehearsal.test.ts
1/1 passed
```

## 3. Design §13.2 strong-property evidence

| Strong property | Executable evidence |
|---|---|
| Cursor is monotonic and never crosses unresolved work | `random-workflow.property.test.ts`; `extraction-progress.test.ts`; `index-extraction-lifecycle.test.ts` gap/Skip cases |
| manual-review never auto-writes Active Memory | `memory-policy.test.ts`; `extraction-runner.test.ts`; lifecycle manual-current case |
| Emergency Capsule never advances Cursor | `capsule-runner.test.ts`; `index-capsule-lifecycle.test.ts`; fixed-seed property workflow |
| Normal Capsule never covers after Cursor | `capsule-policy.test.ts`; `capsule-runner.test.ts`; fixed-seed property workflow |
| committed Extraction side effects occur once | `extraction-store.test.ts`; `extraction-result-commit.test.ts`; `extraction-runner.test.ts` replay cases |
| Candidate never participates in Retrieval | `retrieval-baseline.test.ts`; `migration-rehearsal.test.ts`; fixed-seed durable workflow |
| Context Composition does not change raw Session | `context-composer.test.ts`; `index-capsule-lifecycle.test.ts`; fixed-seed property workflow |

The two fixed-seed property suites preserve their replay seed and executed prefix on failure. The Stage 5 property record covers nine fixed seeds, 36 durable-workflow steps per seed, and all 12 event classes.

## 4. Design §13.3 acceptance matrix

| Acceptance criterion | Evidence | Result |
|---|---|---|
| Sidecar protocol and old per-answer fallback are removed | lifecycle test registers no Sidecar handlers; static scan finds no old write symbol; old tag appears only as literal-text absence coverage/product explanation | PASS |
| Every five normal user turns trigger one batch | `trigger-rules.test.ts` periodic boundary; `index-extraction-lifecycle.test.ts` one five-turn pipeline | PASS |
| Capsule guarantees the Memory processing boundary first | `workflow-controller.test.ts`; `capsule-runner.test.ts`; Capsule lifecycle shared barrier flow | PASS |
| Automatic and manual ranges use different authority | `memory-policy.test.ts`; manual lifecycle creates Candidate-only; runner overlap upgrade test | PASS |
| One Cursor explains processing progress | `extraction-progress.test.ts`; manager workflow diagnostics; range/gap/Skip lifecycle tests | PASS |
| Entry/Range Capsule is auditable, recoverable, and does not mutate history | `capsule-store.test.ts`; `context-composer.test.ts`; Capsule lifecycle deactivate/raw recovery | PASS |
| Emergency Capsule is explicit, visible, and later processable | context-pressure/runner authorization tests; interactive approve/reject lifecycle; later Extraction recovery | PASS |
| `/memory` provides conversational query and ChangeSet management | `memory-assistant.test.ts`; `memory-tools.test.ts`; `mutation-coordinator.test.ts`; lifecycle chat confirmation | PASS |
| Active Memory, Candidate, Capsule, and Injection are traceable | `artifact-lineage.test.ts`; Candidate occurrence/Evidence tests; Capsule sources/activation audit; injection snapshot tests | PASS |
| Unit, transaction, integration, and real Pi smoke pass | final gate commands in §5 | PASS |

Static cleanup classification:

- `memory_extraction_runs` remains only in v1–v8 migration DDL/foreign keys and two deprecated read-only audit queries;
- there is no current `INSERT INTO` or `UPDATE memory_extraction_runs` statement;
- old run write methods, Scoped wrappers, public generation mode, and answer-capture exports have zero TypeScript references;
- the old protocol tag remains only in an explicit literal-text lifecycle test and product documentation explaining that it is ordinary text;
- `WorkflowFallbackDiagnostic` is current bounded Workflow/Capsule blocking diagnostics, not the deleted per-answer extraction fallback.

## 5. Final release gate

| Gate | Result |
|---|---|
| Focused acceptance suites | PASS · 136/136 |
| `npm test` | PASS · 255/255 |
| `./scripts/pi-memory-smoke.sh` | PASS · startup, help/config/list dispatch, restart persistence, both SQLite stores, secret-free clean exit |
| `npm pack --dry-run --json --cache /private/tmp/pi-coding-memory-release-npm-cache` | PASS · `pi-coding-memory@0.1.0`, 38 entries, 116,340-byte tarball / 528,174 bytes unpacked |
| `git diff --check` | PASS |
| Markdown local links | PASS · README, extension README, release notes and acceptance record |
| stale symbol / legacy SQL write / secret-output scans | PASS · zero old public symbols, zero current legacy table writes; smoke sentinel scan clean |
| inner/outer nested worktree scope | PASS · inner pending set was README + two release records; outer clean and ignores all inner source |

The default user-level npm cache was not modified: its pre-existing root-owned files caused `EPERM`, so the identical dry-run used an isolated `/private/tmp` cache. The successful manifest contains `LICENSE`, `README.md`, `package.json`, and all 35 runtime TypeScript files under `extensions/coding-memory`; it excludes tests, fixtures, release evidence, temporary databases, environment files, and generated archives.

The final full-run performance diagnostics were range ratio 1.13 and Context Composer ratio 1.00, both below the 3.6 sub-quadratic bound. The focused release gate ran after the release content change; the full suite and real Pi smoke contain no network-model dependency.

## 6. Release decision

PASS. The repository is ready for a separate human decision to tag, push, and publish `pi-coding-memory@0.1.0`. Those external actions were not requested or performed here.

No acceptance item was waived. A future failure of any gate blocks release until the defect is fixed and the complete affected gate is rerun; it cannot be reclassified as a future optimization.
