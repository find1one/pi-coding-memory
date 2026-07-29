#!/bin/sh
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
smoke_root=$(mktemp -d "${TMPDIR:-/tmp}/pi-coding-memory-smoke.XXXXXX")
cleanup() {
	status=$?
	trap - EXIT HUP INT TERM
	rm -rf "$smoke_root"
	exit "$status"
}
trap cleanup EXIT HUP INT TERM

project_dir="$smoke_root/project"
agent_dir="$smoke_root/agent"
session_dir="$smoke_root/sessions"
mkdir -p "$project_dir" "$agent_dir" "$session_dir"

output_file="$smoke_root/output.txt"
if (
	cd "$project_dir"
	PI_CODING_AGENT_DIR="$agent_dir" \
	PI_CODING_AGENT_SESSION_DIR="$session_dir" \
	PI_OFFLINE=1 \
	"$repo_root/node_modules/.bin/pi" \
		--approve --offline --no-session --no-tools \
		-e "$repo_root/extensions/coding-memory" \
		-p "/memory help"
) >"$output_file" 2>&1; then
	:
else
	status=$?
	sed -n '1,120p' "$output_file" >&2
	exit "$status"
fi

test -f "$project_dir/.pi/memory/memory.sqlite3"
test -f "$agent_dir/memory/memory.sqlite3"
printf '%s\n' "pi-memory smoke: startup, /memory help dispatch, SQLite initialization, and clean exit passed"
