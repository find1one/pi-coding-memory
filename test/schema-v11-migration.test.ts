import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateToVersionEleven } from "../extensions/coding-memory/storage/migrations.ts";

function versionTenOperationFixture(db: DatabaseSync): void {
	db.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE memory_operations (
			operation_id TEXT PRIMARY KEY,
			result_kind TEXT NOT NULL
		);
		INSERT INTO memory_operations VALUES
			('active-1', 'active'),
			('ignored-1', 'ignored'),
			('rejected-1', 'rejected');
		PRAGMA user_version = 10;
	`);
}

test("schema v11 adds nullable decision codes without inventing legacy reasons", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionTenOperationFixture(db);

	migrateToVersionEleven(db);

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 11);
	const columns = db.prepare("PRAGMA table_info(memory_operations)").all() as Array<{ name: string }>;
	assert.equal(columns.some((column) => column.name === "decision_code"), true);
	assert.deepEqual(
		db.prepare("SELECT operation_id, decision_code FROM memory_operations ORDER BY operation_id").all()
			.map((row) => ({ ...row })),
		[
			{ operation_id: "active-1", decision_code: null },
			{ operation_id: "ignored-1", decision_code: null },
			{ operation_id: "rejected-1", decision_code: null },
		],
	);
});

test("schema v11 migration rolls back the column and version together", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionTenOperationFixture(db);
	assert.throws(
		() => migrateToVersionEleven(db, () => { throw new Error("fault-before-v11"); }),
		/fault-before-v11/u,
	);
	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 10);
	assert.equal(
		(db.prepare("PRAGMA table_info(memory_operations)").all() as Array<{ name: string }>)
			.some((column) => column.name === "decision_code"),
		false,
	);
});

test("schema v11 migration is idempotent after the first successful upgrade", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	versionTenOperationFixture(db);
	migrateToVersionEleven(db);
	const firstColumns = db.prepare("PRAGMA table_info(memory_operations)").all().map((row) => ({ ...row }));

	migrateToVersionEleven(db, () => { throw new Error("must-not-run"); });

	assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 11);
	assert.deepEqual(db.prepare("PRAGMA table_info(memory_operations)").all().map((row) => ({ ...row })), firstColumns);
});
