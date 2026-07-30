# Pi Memory Management System

Evidence-backed long-term memory and reversible context management for [Pi](https://github.com/earendil-works/pi). It batches five real user turns through one recoverable Extraction pipeline, automatically activates only low-risk project memories, keeps ambiguous or high-impact changes as reviewable Candidates, composes Normal or explicitly authorized Emergency Capsules, and provides a conversational `/memory` manager backed by typed ChangeSets.

## Install

Requirements: Pi, Node.js 22.19 or newer, and a trusted Pi project.

Install globally from a tagged Git release:

```bash
pi install git:github.com/find1one/pi-coding-memory@v0.1.0
```

Restart Pi normally:

```bash
pi
```

Pi discovers the Package's declared extension automatically. Updating installed extensions:

```bash
pi update --extensions
```

For one project only, install with `-l` from that project's root:

```bash
pi install -l git:github.com/find1one/pi-coding-memory@v0.1.0
```

Trust the project when Pi asks; project-local resources run only after trust is granted.

## Use

Inside Pi, run `/memory` to inspect the extraction Cursor and diagnostics, review Candidates, save memories, search, filter, chat with Memory Assistant, and control five-turn automatic extraction. Extraction runs only after five complete real user turns, as a Capsule prerequisite, or for a user-selected manual range. Manual results always become Candidates. A selected range cannot jump the Cursor silently: Pi asks whether to organize the preceding gap, explicitly Skip it with a content-free audit, or cancel.

Only Active Memory participates in retrieval. Low-risk, well-supported project constraints, decisions, workflows, and failures may become Active automatically; global, conflicting, ambiguous, low-confidence, superseding, and manually extracted changes stay Candidate until reviewed. Memory Assistant cannot issue SQL or mutate the Cursor: it proposes typed operations, shows a ChangeSet preview, requires confirmation, and rejects stale previews.

Recent Extraction Job details make Ignored and Rejected results actionable: press Enter on either result to open its Result page. A complete Ignored `create` result can be restored as a prefilled Candidate; a Rejected result opens a rebuild form that does not inherit the original authority or Evidence. A `secret-detected` result hides its source, cannot be copied, and opens only a blank Candidate form. Recovery never creates Active Memory directly—the Candidate must still be accepted before Retrieval can use it. Schema v11 records exact decision codes for new results; migrated legacy rows keep the decision code empty and the UI shows a generic legacy reason.

Normal Capsules cover only a safe consecutive range through the Cursor. If the next request would still cross the hard context threshold, Pi can ask once for an Emergency Capsule; rejection stops the operation, approval does not advance the Cursor. Capsule composition is reversible and never rewrites the raw Session.

There is no per-answer Sidecar. Ordinary assistant text is never rewritten or parsed as a memory protocol. Project data is stored at `.pi/memory/memory.sqlite3`; global data is stored at `~/.pi/agent/memory/memory.sqlite3`. Stop Pi before copying a database and copy the SQLite database together with any `-wal` and `-shm` files; restore the same set while Pi is stopped. Secret detection is defense in depth, so credentials do not belong in Sessions or Memory.

## Development

Use Pi's temporary loader while developing locally:

```bash
pi -e ./extensions/coding-memory
```

Run tests and the isolated lifecycle smoke check with:

```bash
npm test
./scripts/pi-memory-smoke.sh
```

The `-e` command is only for development. Public users should install a tagged package as described above.

Release behavior changes and reproducible acceptance evidence are recorded in [RELEASE_NOTES.md](RELEASE_NOTES.md).

## License and attribution

This Package is derived from the Pi extension example implementation and is distributed under the [MIT License](LICENSE). Pi is available at [earendil-works/pi](https://github.com/earendil-works/pi).
