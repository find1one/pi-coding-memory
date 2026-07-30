import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { migrateToVersionSeven } from "../extensions/coding-memory/storage/migrations.ts";

const V7_TABLES = ["extraction_attempts", "extraction_jobs", "extraction_progress", "memory_operations"];

function tableNames(db: DatabaseSync): string[] {
	return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
		.map((row) => row.name);
}

function createVersionSixFixture(path: string): void {
	const db = new DatabaseSync(path);
	db.exec(`
		CREATE TABLE memories (
			id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
			pinned INTEGER NOT NULL, repository_path TEXT NOT NULL, branch TEXT,
			source_session_id TEXT, source_entry_id TEXT, created_by TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, supersedes_id TEXT
		);
		CREATE TABLE memory_keywords (memory_id TEXT NOT NULL, keyword TEXT NOT NULL, PRIMARY KEY (memory_id, keyword));
		CREATE TABLE memory_extraction_runs (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_entry_id TEXT, turn_fingerprint TEXT NOT NULL UNIQUE,
			gate_score INTEGER NOT NULL, gate_reasons_json TEXT NOT NULL, status TEXT NOT NULL,
			model_provider TEXT, model_id TEXT, input_characters INTEGER NOT NULL, output_characters INTEGER NOT NULL,
			candidate_count INTEGER NOT NULL, error_message TEXT, created_at TEXT NOT NULL, completed_at TEXT,
			generation_mode TEXT NOT NULL, capture_status TEXT, source_response_timestamp INTEGER,
			source_response_fingerprint TEXT
		);
		CREATE TABLE memory_candidates (
			id TEXT PRIMARY KEY, extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id),
			proposed_type TEXT NOT NULL, proposed_scope TEXT NOT NULL, proposed_action TEXT NOT NULL,
			target_memory_id TEXT, content TEXT NOT NULL, normalized_fingerprint TEXT NOT NULL,
			confidence REAL NOT NULL, rationale TEXT NOT NULL, source_session_id TEXT NOT NULL,
			source_entry_id TEXT, source_excerpt TEXT NOT NULL, related_memory_id TEXT, similarity REAL,
			status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL,
			accepted_memory_id TEXT, generation_mode TEXT NOT NULL, source_response_timestamp INTEGER,
			source_response_fingerprint TEXT
		);
		CREATE INDEX memory_candidates_status_created ON memory_candidates(status, created_at);
		CREATE INDEX memory_candidates_fingerprint ON memory_candidates(normalized_fingerprint, status);
		CREATE INDEX memory_candidates_source_response ON memory_candidates(source_session_id, source_response_fingerprint);
		CREATE UNIQUE INDEX memory_candidates_pending_fingerprint
			ON memory_candidates(normalized_fingerprint) WHERE status = 'pending';
		CREATE TABLE memory_candidate_occurrences (
			id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL REFERENCES memory_candidates(id),
			extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id), source_session_id TEXT NOT NULL,
			source_entry_id TEXT, source_excerpt TEXT NOT NULL, source_response_timestamp INTEGER,
			source_response_fingerprint TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
		);
		CREATE INDEX memory_candidate_occurrences_candidate
			ON memory_candidate_occurrences(candidate_id, created_at DESC);
		CREATE TABLE memory_candidate_reviews (
			id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL,
			extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id), outcome TEXT NOT NULL,
			reason TEXT, accepted_memory_id TEXT, created_at TEXT NOT NULL
		);
		INSERT INTO memories VALUES (
			'mem-old', 'workflow', 'Run pnpm test', 'active', 0, '/workspace/example', NULL,
			'session-old', 'entry-old', 'user', '2026-07-28T00:00:00.000Z', '2026-07-28T00:00:00.000Z', NULL
		);
		INSERT INTO memory_extraction_runs VALUES (
			'ext-old', 'session-old', 'entry-old', 'old-fingerprint', 3, '["legacy"]', 'completed',
			'provider-old', 'model-old', 10, 20, 1, NULL, '2026-07-28T00:00:00.000Z',
			'2026-07-28T00:01:00.000Z', 'manual', NULL, NULL, NULL
		);
		PRAGMA user_version = 6;
	`);
	db.close();
}

test("fresh stores retain all schema v7 extraction tables after later migrations", (t) => {
	const store = new MemoryStore("/workspace/example", { databasePath: ":memory:" });
	t.after(() => store.close());
	assert.equal(store.getSchemaVersion(), 11);
});

test("a populated v6 database upgrades without inferring progress", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-memory-v7-"));
	const path = join(directory, "memory.sqlite3");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	createVersionSixFixture(path);
	const store = new MemoryStore("/workspace/example", { databasePath: path });
	assert.equal(store.getSchemaVersion(), 11);
	assert.equal(store.getMemory("mem-old")?.content, "Run pnpm test");
	assert.equal(store.getExtractionRun("ext-old")?.turnFingerprint, "old-fingerprint");
	store.close();
	const db = new DatabaseSync(path);
	assert.deepEqual(V7_TABLES.every((name) => tableNames(db).includes(name)), true);
	assert.equal((db.prepare("SELECT COUNT(*) AS count FROM extraction_progress").get() as { count: number }).count, 0);
	db.close();
});

test("v7 migration rolls back DDL and version when interrupted", () => {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA user_version = 6");
	assert.throws(() => migrateToVersionSeven(db, () => { throw new Error("fault-before-version"); }), /fault-before-version/u);
	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 6);
	assert.deepEqual(V7_TABLES.filter((name) => tableNames(db).includes(name)), []);
	db.close();
});
