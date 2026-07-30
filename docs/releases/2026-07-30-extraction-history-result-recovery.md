# Extraction History Result Recovery Acceptance

> Feature date: 2026-07-30
> Acceptance run: 2026-07-30
> Result: PASS for automated regression and isolated Pi smoke; manual TUI flow limited as recorded below
> Pre-documentation implementation HEAD: `37ff750`

This record contains synthetic fixture descriptions, test counts, command outcomes, and Git hashes. It contains no raw Session text, raw model response, credential, clipboard payload, or user database content.

## 1. User-visible behavior

The Extraction History Result page now provides these exact behaviors:

- Enter on an Ignored or Rejected Job result opens an actionable Result page.
- A complete Ignored `create` result with a current decision code can become a prefilled Candidate.
- A Rejected result rebuilds a Candidate only from explicitly confirmed safe content, type, and scope; original target authority and Evidence are not carried forward.
- A `secret-detected` result hides its source, cannot be copied, and opens only a blank Candidate form.
- Recovery creates a Candidate, never Active Memory. The Candidate must be accepted separately before Retrieval can inject it.
- Schema v11 stores exact decision codes for new Ignored and Rejected operations. Legacy rows remain nullable, show a generic reason, and use conservative recovery.

Confirmed Skip is neither copyable nor recoverable. Copy uses Pi's clipboard integration and only the bounded, redacted Result preview. Recovery is a confirmed `recover-history-result` ChangeSet, preserves the original Extraction Operation, and records the recovered Candidate separately.

## 2. Executable evidence

Full regression:

```text
npm test
PASS · 315/315 · 0 failed · 0 cancelled · 0 skipped · 0 todo
```

The suite includes a real Runner → Ignored result → confirmed recovery Candidate → confirmed acceptance workflow. It also covers exact decision-code families, source Operation immutability, Candidate-only Retrieval isolation, safe excerpts, populated v10→v11 migration with child tables, clipboard success/failure, form cancellation, secret-bearing source drift, rejected authority removal, and confirmed-Skip denial.

Isolated Pi smoke:

```text
./scripts/pi-memory-smoke.sh
PASS · exit 0 · startup, help/config/list dispatch, restart persistence,
       SQLite initialization, and secret-free clean exit
```

The smoke process uses temporary project, agent, and Session directories; loads the extension offline; runs `/memory help`, configuration, and list commands; initializes both SQLite databases, and exits without an incomplete Job. Fresh-store and migration tests in the 315-test suite verify schema v11 explicitly.

Static repository checks are recorded after the documentation edit:

```text
git diff --check
PASS · exit 0 · no output

git status --short
 M README.md
 M RELEASE_NOTES.md
 M extensions/coding-memory/README.md
?? docs/releases/2026-07-30-extraction-history-result-recovery.md
```

The status contains only the four intended documentation/release files.

## 3. Real Pi TUI acceptance limitation

The system Pi version command was first attempted inside the filesystem sandbox:

```text
/opt/homebrew/bin/pi --version
FAIL · Error: listen EPERM .../tsx-501/*.pipe
```

Pi's `tsx` launcher could not create its local IPC socket in that sandbox. A read-only retry outside the sandbox confirmed Pi `0.82.1`, but no system Pi TUI or real-model conversation was started. Therefore the requested end-to-end manual sequence—five live model turns, navigating the Result page, checking the macOS clipboard, recovering and accepting a Candidate, observing later Retrieval, and inspecting a live `secret-detected` fixture—was not completed and is not claimed as manual evidence.

The repository-local isolated smoke is still a real Pi 0.82.1 process. It proves extension startup, command dispatch, SQLite initialization, setting persistence across restart, and clean shutdown without requiring a model or interactive TUI. The remaining interaction and data-safety claims are supported by deterministic automated tests rather than a fabricated manual run.

The automated coverage verifies these behaviors at the indicated layers:

- TUI integration: home → History → Job → Result navigation and the corresponding return path;
- TUI integration: OS clipboard adapter success and failure behavior without unsafe fallback, plus form cancellation with no writes;
- result-page rendering and recovery-domain tests: direct Ignored recovery, Rejected rebuild, and the blank secret form;
- workflow and Retrieval tests: Candidate exclusion before acceptance and inclusion after acceptance;
- coordinator and workflow tests: immutable source Operation and separately audited recovery.

The OS clipboard's final external contents were not manually inspected. The lifecycle test injects Pi's clipboard adapter and verifies both the exact safe preview passed on success and the bounded “复制失败” path on adapter failure; the secret Result rendering test verifies that no copy action is offered.

## 4. Compatibility and safety

Schema v11 adds only a nullable `decision_code` column to `memory_operations`. A populated v10 rehearsal preserves counts and stable hashes across Memories, Candidates and occurrences, Jobs and Attempts, Operations, ChangeSets and management audit, Capsules, coverage, and sources; legacy Operation codes remain null.

Result recovery does not reinterpret the original Operation, grant it new authority, or make it Active. Source identity and proposal fingerprint are revalidated at the commit gate. Any stale, malformed, cross-family, oversized, or newly secret-bearing source fails closed without echoing the rejected content.
