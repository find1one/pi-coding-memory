import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { migrateToVersionEight } from "../extensions/coding-memory/storage/migrations.ts";

function schemaSql(db: DatabaseSync, name: string): string {
	return (db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string }).sql;
}

function createPopulatedVersionSevenFixture(db: DatabaseSync): void {
	db.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE memories (id TEXT PRIMARY KEY, status TEXT NOT NULL);
		CREATE TABLE memory_extraction_runs (id TEXT PRIMARY KEY);
		CREATE TABLE extraction_jobs (id TEXT PRIMARY KEY);
		CREATE TABLE memory_candidates (
			id TEXT PRIMARY KEY,
			extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
			proposed_type TEXT NOT NULL,
			proposed_scope TEXT NOT NULL,
			proposed_action TEXT NOT NULL CHECK (proposed_action IN ('create', 'supersede')),
			target_memory_id TEXT,
			content TEXT NOT NULL,
			normalized_fingerprint TEXT NOT NULL,
			confidence REAL NOT NULL,
			rationale TEXT NOT NULL,
			source_session_id TEXT NOT NULL,
			source_entry_id TEXT,
			source_excerpt TEXT NOT NULL,
			related_memory_id TEXT,
			similarity REAL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			accepted_memory_id TEXT,
			generation_mode TEXT NOT NULL,
			source_response_timestamp INTEGER,
			source_response_fingerprint TEXT
		);
		CREATE INDEX memory_candidates_status_created ON memory_candidates(status, created_at);
		CREATE INDEX memory_candidates_fingerprint ON memory_candidates(normalized_fingerprint, status);
		CREATE INDEX memory_candidates_source_response ON memory_candidates(source_session_id, source_response_fingerprint);
		CREATE UNIQUE INDEX memory_candidates_pending_fingerprint
			ON memory_candidates(normalized_fingerprint) WHERE status = 'pending';
		CREATE TABLE memory_candidate_occurrences (
			id TEXT PRIMARY KEY,
			candidate_id TEXT NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
			extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
			source_session_id TEXT NOT NULL,
			source_entry_id TEXT,
			source_excerpt TEXT NOT NULL,
			source_response_timestamp INTEGER,
			source_response_fingerprint TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		);
		CREATE INDEX memory_candidate_occurrences_candidate
			ON memory_candidate_occurrences(candidate_id, created_at DESC);
		CREATE TABLE memory_candidate_reviews (
			id TEXT PRIMARY KEY,
			candidate_id TEXT NOT NULL,
			extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
			outcome TEXT NOT NULL,
			reason TEXT,
			accepted_memory_id TEXT,
			created_at TEXT NOT NULL
		);
		INSERT INTO memory_extraction_runs VALUES ('run-1');
		INSERT INTO memories VALUES ('mem-1', 'active');
		INSERT INTO memory_candidates VALUES (
			'cand-1', 'run-1', 'workflow', 'project', 'create', NULL, 'Run tests', 'fp-1', 0.9,
			'verified', 'session-1', 'entry-1', 'source', NULL, NULL, 'accepted',
			'2026-07-29T00:00:00.000Z', '2026-07-29T00:00:00.000Z', '2026-08-05T00:00:00.000Z',
			'mem-1', 'manual', NULL, NULL
		);
		INSERT INTO memory_candidate_occurrences VALUES (
			'occ-1', 'cand-1', 'run-1', 'session-1', 'entry-1', 'source', NULL, NULL,
			'2026-07-29T00:00:00.000Z', '2026-08-05T00:00:00.000Z'
		);
		INSERT INTO memory_candidate_reviews VALUES (
			'rev-1', 'cand-1', 'run-1', 'accepted', NULL, 'mem-1', '2026-07-29T00:00:00.000Z'
		);
		PRAGMA user_version = 7;
	`);
}

test("fresh stores create schema v8 Candidate lineage and Memory Evidence", (t) => {
	const store = new MemoryStore("/workspace/example", { databasePath: ":memory:" });
	t.after(() => store.close());
	assert.equal(store.getSchemaVersion(), 10);
	const db = (store as unknown as { db: DatabaseSync }).db;
	assert.match(schemaSql(db, "memory_candidates"), /'reinforce'/u);
	for (const table of ["memory_candidates", "memory_candidate_occurrences", "memory_candidate_reviews"]) {
		assert.match(schemaSql(db, table), /extraction_job_id/u);
		assert.match(schemaSql(db, table), /extraction_run_id/u);
	}
	assert.match(schemaSql(db, "memory_evidence_occurrences"), /UNIQUE\s*\(memory_id, extraction_job_id, source_entry_id\)/iu);
});

test("v8 migration preserves populated legacy Candidate lineage", () => {
	const db = new DatabaseSync(":memory:");
	createPopulatedVersionSevenFixture(db);
	migrateToVersionEight(db);
	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 8);
	assert.deepEqual(
		{ ...db.prepare("SELECT id, extraction_run_id, extraction_job_id, proposed_action FROM memory_candidates").get() },
		{ id: "cand-1", extraction_run_id: "run-1", extraction_job_id: null, proposed_action: "create" },
	);
	assert.deepEqual(
		{ ...db.prepare("SELECT id, extraction_run_id, extraction_job_id FROM memory_candidate_occurrences").get() },
		{ id: "occ-1", extraction_run_id: "run-1", extraction_job_id: null },
	);
	assert.deepEqual(
		{ ...db.prepare("SELECT id, extraction_run_id, extraction_job_id FROM memory_candidate_reviews").get() },
		{ id: "rev-1", extraction_run_id: "run-1", extraction_job_id: null },
	);
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	db.close();
});

test("v8 migration rolls back table rebuilds when interrupted", () => {
	const db = new DatabaseSync(":memory:");
	createPopulatedVersionSevenFixture(db);
	assert.throws(
		() => migrateToVersionEight(db, () => { throw new Error("fault-before-v8"); }),
		/fault-before-v8/u,
	);
	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 7);
	assert.doesNotMatch(schemaSql(db, "memory_candidates"), /reinforce|extraction_job_id/u);
	assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memory_candidates").get() as { count: number }).count, 1);
	db.close();
});
