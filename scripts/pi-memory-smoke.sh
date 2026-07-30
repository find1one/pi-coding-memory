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

run_pi() {
	prompt=$1
	label=$2
	output_file="$smoke_root/$label.txt"
	if (
		cd "$project_dir"
		PI_CODING_AGENT_DIR="$agent_dir" \
		PI_CODING_AGENT_SESSION_DIR="$session_dir" \
		PI_OFFLINE=1 \
		"$repo_root/node_modules/.bin/pi" \
			--approve --offline --no-session --no-tools \
			-e "$repo_root/extensions/coding-memory" \
			-p "$prompt"
	) >"$output_file" 2>&1; then
		:
	else
		status=$?
		sed -n '1,120p' "$output_file" >&2
		exit "$status"
	fi
}

run_pi "/memory help" "help"
run_pi "/memory auto off" "auto-off"
run_pi "/memory auto" "auto-read-after-restart"
run_pi "/memory list all" "list"

test -f "$project_dir/.pi/memory/memory.sqlite3"
test -f "$agent_dir/memory/memory.sqlite3"
auto_setting=$(node -e '
	const { DatabaseSync } = require("node:sqlite");
	const db = new DatabaseSync(process.argv[1], { readOnly: true });
	const row = db.prepare("SELECT value FROM memory_settings WHERE key = ?").get("auto_extract");
	db.close();
	process.stdout.write(String(row && row.value));
' "$project_dir/.pi/memory/memory.sqlite3")
test "$auto_setting" = "false"
if grep -E -q "sk-[A-Za-z0-9]|Bearer [A-Za-z0-9]|raw management chat|raw LLM response" "$smoke_root"/*.txt; then
	printf '%s\n' "pi-memory smoke: sensitive output sentinel detected" >&2
	exit 1
fi
printf '%s\n' "pi-memory smoke: startup, help/config/list dispatch, restart persistence, SQLite initialization, and secret-free clean exit passed"
