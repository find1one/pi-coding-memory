# Pi Coding Memory

Evidence-backed long-term memory extension for [Pi](https://github.com/earendil-works/pi). It batches five real user turns through one recoverable extraction pipeline, automatically activates only low-risk project memories, keeps ambiguous or high-impact changes as reviewable Candidates, recalls relevant context, and provides the `/memory` manager.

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

Inside Pi, run `/memory` to inspect workflow progress and diagnostics, review Candidates, save memories, search, filter, and control five-turn automatic extraction. Use `/memory extract current`, `recent <count>`, `all`, or `range <start> <end>` for manual review; manual mutations always become Candidates. A selected range cannot jump the extraction cursor silently: Pi asks whether to organize the preceding gap, explicitly Skip it with a content-free audit, or cancel.

There is no per-answer Sidecar. Ordinary assistant text is never rewritten or parsed as a memory protocol. Project data is stored at `.pi/memory/memory.sqlite3`; global data is stored at `~/.pi/agent/memory/memory.sqlite3`.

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

## License and attribution

This Package is derived from the Pi extension example implementation and is distributed under the [MIT License](LICENSE). Pi is available at [earendil-works/pi](https://github.com/earendil-works/pi).
