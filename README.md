# Pi Coding Memory

Review-first long-term memory extension for [Pi](https://github.com/earendil-works/pi). It stores accepted memories in SQLite, recalls relevant project and global context, and provides the `/memory` manager.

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

Inside Pi, run `/memory` to review suggestions, save memories, search, filter, and control automatic extraction. Project data is stored at `.pi/memory/memory.sqlite3`; global data is stored at `~/.pi/agent/memory/memory.sqlite3`.

## Development

Use Pi's temporary loader while developing locally:

```bash
pi -e ./extensions/coding-memory
```

The `-e` command is only for development. Public users should install a tagged package as described above.

## License and attribution

This Package is derived from the Pi extension example implementation and is distributed under the [MIT License](LICENSE). Pi is available at [earendil-works/pi](https://github.com/earendil-works/pi).
