import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateToVersionTen } from "../extensions/coding-memory/storage/migrations.ts";

function names(db: DatabaseSync, type: "table" | "index"): string[] {
	return (db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all(type) as Array<{ name: string }>)
		.map((row) => row.name);
}

function versionNineFixture(db: DatabaseSync): void {
	db.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE memory_change_sets (id TEXT PRIMARY KEY, summary TEXT NOT NULL);
		CREATE TABLE memory_management_audit (id TEXT PRIMARY KEY, change_set_id TEXT NOT NULL, summary TEXT NOT NULL);
		INSERT INTO memory_change_sets VALUES ('change-1', 'keep me');
		INSERT INTO memory_management_audit VALUES ('audit-1', 'change-1', 'kept');
		PRAGMA user_version = 9;
	`);
}

const capsuleColumns = `(
	id, session_id, branch_id, mode, reason, source_quality, memory_coverage, status,
	start_entry_id, end_entry_id, start_sequence, end_sequence, content, content_fingerprint,
	pipeline_version, model_provider, model_id, input_estimated_tokens, output_estimated_tokens,
	requires_review, created_at, activated_at, deactivated_at, recovered_at, error_category, error_message
)`;

function insertCapsule(db: DatabaseSync, overrides: Partial<Record<string, unknown>> = {}): void {
	const value = {
		id: "capsule-1", session: "session-1", branch: "root", mode: "range", reason: "normal",
		quality: "raw", coverage: "complete", status: "generated", startEntry: "entry-1", endEntry: "entry-3",
		startSequence: 0, endSequence: 2, content: "summary", fingerprint: "sha256:content",
		pipeline: "capsule-v1", provider: "test", model: "test", inputTokens: 100, outputTokens: 20,
		requiresReview: 0, createdAt: "2026-07-29T00:00:00.000Z", activatedAt: null,
		deactivatedAt: null, recoveredAt: null, errorCategory: null, errorMessage: null,
		...overrides,
	};
	db.prepare(`INSERT INTO session_capsules ${capsuleColumns} VALUES (
		?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
	)`).run(
		value.id, value.session, value.branch, value.mode, value.reason, value.quality, value.coverage, value.status,
		value.startEntry, value.endEntry, value.startSequence, value.endSequence, value.content, value.fingerprint,
		value.pipeline, value.provider, value.model, value.inputTokens, value.outputTokens, value.requiresReview,
		value.createdAt, value.activatedAt, value.deactivatedAt, value.recoveredAt, value.errorCategory, value.errorMessage,
	);
}

test("schema v10 adds Capsule tables without changing populated v9 data", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionNineFixture(db);
	const before = db.prepare("SELECT * FROM memory_change_sets").all().map((row) => ({ ...row }));

	migrateToVersionTen(db);

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 10);
	assert.deepEqual(names(db, "table").filter((name) => name.includes("capsule")), [
		"capsule_activation_audit", "capsule_coverage", "capsule_sources", "session_capsules",
	]);
	assert.deepEqual(db.prepare("SELECT * FROM memory_change_sets").all().map((row) => ({ ...row })), before);
	for (const index of [
		"session_capsules_active_range", "session_capsules_fingerprint", "capsule_sources_capsule",
		"capsule_coverage_capsule_sequence", "capsule_activation_audit_capsule",
	]) assert.ok(names(db, "index").includes(index), index);
	assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("schema v10 migration rolls back every object before version commit", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionNineFixture(db);
	const beforeTables = names(db, "table");
	const beforeIndexes = names(db, "index");

	assert.throws(() => migrateToVersionTen(db, () => { throw new Error("fault-before-v10"); }), /fault-before-v10/u);

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 9);
	assert.deepEqual(names(db, "table"), beforeTables);
	assert.deepEqual(names(db, "index"), beforeIndexes);
	assert.deepEqual(db.prepare("SELECT * FROM memory_management_audit").all().map((row) => ({ ...row })), [
		{ id: "audit-1", change_set_id: "change-1", summary: "kept" },
	]);
});

test("session Capsule constraints enforce range, lifecycle, and safety dimensions", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionNineFixture(db);
	migrateToVersionTen(db);
	for (const overrides of [
		{ mode: "batch" }, { reason: "automatic" }, { quality: "derived" }, { coverage: "processed" },
		{ status: "running" }, { startSequence: -1 }, { endSequence: -1 }, { inputTokens: -1 },
		{ mode: "entry", endEntry: "entry-2" }, { mode: "entry", endSequence: 1 },
		{ mode: "range", endEntry: "entry-1", endSequence: 0 },
		{ reason: "normal", coverage: "pending" }, { reason: "normal", requiresReview: 1 },
		{ reason: "emergency", coverage: "pending", requiresReview: 0 },
		{ status: "generated", content: " " },
		{ status: "failed", content: "summary", errorCategory: "provider", errorMessage: "redacted" },
		{ status: "active", activatedAt: null },
		{ status: "inactive", activatedAt: "2026-07-29T00:01:00.000Z", deactivatedAt: null },
	] as Array<Partial<Record<string, unknown>>>) {
		assert.throws(() => insertCapsule(db, { id: `invalid-${JSON.stringify(overrides)}`, ...overrides }), /constraint/iu);
	}
	insertCapsule(db);
	insertCapsule(db, {
		id: "capsule-failed", status: "failed", content: null, errorCategory: "provider", errorMessage: "redacted",
		fingerprint: "sha256:failed",
	});
	assert.equal((db.prepare("SELECT count(*) AS count FROM session_capsules").get() as { count: number }).count, 2);
});

test("Capsule source, coverage, and activation audit constraints reject invalid lineage", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionNineFixture(db);
	migrateToVersionTen(db);
	insertCapsule(db);
	insertCapsule(db, { id: "capsule-parent", fingerprint: "sha256:parent" });
	const source = db.prepare(`
		INSERT INTO capsule_sources (
			capsule_id, source_index, source_kind, entry_id, entry_sequence, source_capsule_id
		) VALUES (?, ?, ?, ?, ?, ?)
	`);
	source.run("capsule-1", 0, "direct-entry", "entry-1", 0, null);
	source.run("capsule-1", 1, "included-capsule", null, null, "capsule-parent");
	assert.throws(() => source.run("capsule-1", 2, "direct-entry", null, null, "capsule-parent"), /constraint/iu);
	assert.throws(() => source.run("capsule-1", 3, "included-capsule", "entry-1", 0, null), /constraint/iu);
	assert.throws(() => source.run("capsule-1", 4, "included-capsule", null, null, "missing"), /foreign key/iu);
	assert.throws(() => source.run("capsule-1", 0, "effective-entry", "entry-2", 1, null), /unique/iu);

	const coverage = db.prepare(`
		INSERT INTO capsule_coverage (capsule_id, coverage_index, entry_id, entry_sequence)
		VALUES (?, ?, ?, ?)
	`);
	coverage.run("capsule-1", 0, "entry-1", 0);
	assert.throws(() => coverage.run("capsule-1", 1, "entry-1", 1), /unique/iu);
	assert.throws(() => coverage.run("capsule-1", 1, "entry-2", 0), /unique/iu);
	assert.throws(() => coverage.run("missing", 1, "entry-2", 1), /foreign key/iu);

	const audit = db.prepare(`
		INSERT INTO capsule_activation_audit (
			id, capsule_id, event_type, actor, related_capsule_id, summary, created_at
		) VALUES (?, ?, ?, ?, ?, ?, '2026-07-29T00:00:00.000Z')
	`);
	audit.run("audit-1", "capsule-1", "activated", "system", null, "activated");
	assert.throws(() => audit.run("audit-event", "capsule-1", "deleted", "system", null, "bad"), /constraint/iu);
	assert.throws(() => audit.run("audit-actor", "capsule-1", "deactivated", "agent", null, "bad"), /constraint/iu);
	assert.throws(() => audit.run("audit-orphan", "missing", "activated", "user", null, "bad"), /foreign key/iu);
});
