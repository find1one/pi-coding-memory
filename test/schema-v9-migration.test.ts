import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateToVersionNine } from "../extensions/coding-memory/storage/migrations.ts";

function names(db: DatabaseSync, type: "table" | "index"): string[] {
	return (db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all(type) as Array<{ name: string }>)
		.map((row) => row.name);
}

function createPopulatedVersionEightFixture(db: DatabaseSync): void {
	db.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE memory_candidates (id TEXT PRIMARY KEY, status TEXT NOT NULL);
		CREATE TABLE memory_candidate_reviews (
			id TEXT PRIMARY KEY,
			candidate_id TEXT NOT NULL,
			outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'expired')),
			reason TEXT,
			accepted_memory_id TEXT,
			created_at TEXT NOT NULL
		);
		INSERT INTO memory_candidates VALUES ('candidate-1', 'accepted');
		INSERT INTO memory_candidate_reviews VALUES (
			'review-1', 'candidate-1', 'accepted', 'kept', 'memory-1', '2026-07-29T00:00:00.000Z'
		);
		PRAGMA user_version = 8;
	`);
}

function insertChangeSet(db: DatabaseSync, overrides: Partial<{
	id: string;
	status: string;
	risk: string;
	creator: string;
}> = {}): void {
	db.prepare(`
		INSERT INTO memory_change_sets (
			id, status, risk_level, created_by, summary, created_at, updated_at
		) VALUES (?, ?, ?, ?, 'preview', '2026-07-29T00:00:00.000Z', '2026-07-29T00:00:00.000Z')
	`).run(
		overrides.id ?? "change-1",
		overrides.status ?? "draft",
		overrides.risk ?? "normal",
		overrides.creator ?? "memory-llm",
	);
}

test("schema v9 adds reviewed ChangeSets without changing Candidate review data", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	createPopulatedVersionEightFixture(db);
	const reviewSqlBefore = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_candidate_reviews'").get() as { sql: string }).sql;

	migrateToVersionNine(db);

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
	assert.deepEqual(
		names(db, "table").filter((name) => name.startsWith("memory_change") || name === "memory_management_audit"),
		["memory_change_operations", "memory_change_sets", "memory_management_audit"],
	);
	assert.deepEqual(db.prepare("SELECT * FROM memory_candidate_reviews").all().map((row) => ({ ...row })), [{
		id: "review-1",
		candidate_id: "candidate-1",
		outcome: "accepted",
		reason: "kept",
		accepted_memory_id: "memory-1",
		created_at: "2026-07-29T00:00:00.000Z",
	}]);
	assert.equal(
		(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_candidate_reviews'").get() as { sql: string }).sql,
		reviewSqlBefore,
	);
	assert.ok(names(db, "index").includes("memory_change_sets_status_updated"));
	assert.ok(names(db, "index").includes("memory_management_audit_change_set"));
});

test("schema v9 migration rolls back all objects before the version commit", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	createPopulatedVersionEightFixture(db);
	const beforeTables = names(db, "table");
	const beforeIndexes = names(db, "index");

	assert.throws(() => migrateToVersionNine(db, () => { throw new Error("fault-before-v9"); }), /fault-before-v9/u);

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 8);
	assert.deepEqual(names(db, "table"), beforeTables);
	assert.deepEqual(names(db, "index"), beforeIndexes);
});

test("schema v9 enforces lifecycle, JSON, ordering, and foreign-key constraints", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	createPopulatedVersionEightFixture(db);
	migrateToVersionNine(db);

	assert.throws(() => insertChangeSet(db, { status: "unknown" }), /constraint/iu);
	assert.throws(() => insertChangeSet(db, { risk: "dangerous" }), /constraint/iu);
	assert.throws(() => insertChangeSet(db, { creator: "assistant" }), /constraint/iu);
	insertChangeSet(db);
	const insertOperation = db.prepare(`
		INSERT INTO memory_change_operations (
			operation_id, change_set_id, operation_index, operation_type,
			typed_operation_json, before_hash, before_version,
			before_snapshot_json, after_preview_json
		) VALUES (?, ?, ?, 'edit', ?, 'hash-1', 3, ?, ?)
	`);
	insertOperation.run("operation-1", "change-1", 0, '{"kind":"edit"}', '{"content":"before"}', '{"content":"after"}');
	assert.throws(
		() => insertOperation.run("operation-1", "change-1", 1, '{"kind":"edit"}', null, '{"content":"after"}'),
		/unique constraint/iu,
	);
	assert.throws(
		() => insertOperation.run("operation-2", "change-1", 0, '{"kind":"edit"}', null, '{"content":"after"}'),
		/unique constraint/iu,
	);
	assert.throws(
		() => insertOperation.run("operation-bad-json", "change-1", 2, "[]", null, '{"content":"after"}'),
		/constraint/iu,
	);
	assert.throws(
		() => insertOperation.run("operation-orphan", "missing", 3, '{"kind":"edit"}', null, '{"content":"after"}'),
		/foreign key constraint/iu,
	);
	assert.throws(() => db.prepare(`
		INSERT INTO memory_management_audit (id, change_set_id, event_type, actor, summary, created_at)
		VALUES ('audit-orphan', 'missing', 'committed', 'user', 'confirmed', '2026-07-29T00:00:00.000Z')
	`).run(), /foreign key constraint/iu);
});
