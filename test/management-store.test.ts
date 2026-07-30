import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import {
	ManagementStore,
	type CreateMemoryChangeSetInput,
} from "../extensions/coding-memory/storage/management-store.ts";
import { migrateToVersionNine } from "../extensions/coding-memory/storage/migrations.ts";

const timestamp = "2026-07-29T10:00:00.000Z";

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 8");
	migrateToVersionNine(db);
	let nextId = 0;
	const store = new ManagementStore(db, {
		now: () => new Date(timestamp),
		createId: (prefix) => `${prefix}-${++nextId}`,
	});
	return { db, store };
}

function tickingFixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 8");
	migrateToVersionNine(db);
	let nextId = 0;
	let tick = 0;
	const store = new ManagementStore(db, {
		now: () => new Date(Date.parse(timestamp) + tick++ * 1_000),
		createId: (prefix) => `${prefix}-${++nextId}`,
	});
	return { db, store };
}

function input(overrides: Partial<CreateMemoryChangeSetInput> = {}): CreateMemoryChangeSetInput {
	return {
		id: "change-1",
		riskLevel: "strong",
		createdBy: "memory-llm",
		summary: "Replace an obsolete project preference",
		operations: [{
			operationId: "operation-1",
			operationType: "edit-memory",
			typedOperation: { memoryId: "memory-1", content: "new", nested: { enabled: true } },
			beforeHash: "sha256:before",
			beforeVersion: 4,
			beforeSnapshot: { content: "old", keywords: ["legacy"] },
			afterPreview: { content: "new", keywords: ["current"] },
		}],
		...overrides,
	};
}

test("creates and reads an immutable ordered draft ChangeSet", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const second = {
		operationId: "operation-2",
		operationType: "pin-memory",
		typedOperation: { memoryId: "memory-1", pinned: true },
		afterPreview: { pinned: true },
	};

	const created = store.createChangeSet(input({ operations: [...input().operations, second] }));

	assert.equal(created.id, "change-1");
	assert.equal(created.status, "draft");
	assert.equal(created.riskLevel, "strong");
	assert.equal(created.createdBy, "memory-llm");
	assert.equal(created.createdAt, timestamp);
	assert.equal(created.updatedAt, timestamp);
	assert.deepEqual(created.operations.map((operation) => operation.operationId), ["operation-1", "operation-2"]);
	assert.deepEqual(created.operations[0], {
		operationId: "operation-1",
		operationIndex: 0,
		operationType: "edit-memory",
		typedOperation: { content: "new", memoryId: "memory-1", nested: { enabled: true } },
		beforeHash: "sha256:before",
		beforeVersion: 4,
		beforeSnapshot: { content: "old", keywords: ["legacy"] },
		afterPreview: { content: "new", keywords: ["current"] },
	});
	assert.deepEqual(store.getChangeSet("change-1"), created);
	assert.deepEqual(store.listChangeSets(), [created]);
	assert.deepEqual(store.listChangeSets({ status: "awaiting-confirmation" }), []);
	assert.equal(Object.isFrozen(created), true);
	assert.equal(Object.isFrozen(created.operations), true);
	assert.equal(Object.isFrozen(created.operations[0].typedOperation.nested), true);
	assert.throws(() => {
		(created.operations[0].typedOperation.nested as { enabled: boolean }).enabled = false;
	}, /read only|Cannot assign/iu);
	assert.equal(
		((store.getChangeSet("change-1")!.operations[0].typedOperation.nested) as { enabled: boolean }).enabled,
		true,
	);
});

test("creates a generated ID and atomically rolls back operation failures", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	assert.equal(store.createChangeSet(input({ id: undefined })).id, "mcs-1");
	db.exec(`
		CREATE TEMP TRIGGER fail_second_management_operation
		BEFORE INSERT ON memory_change_operations
		WHEN NEW.operation_index = 1
		BEGIN
			SELECT RAISE(ABORT, 'fault-operation');
		END;
	`);
	assert.throws(() => store.createChangeSet(input({
		id: "change-fault",
		operations: [
			{ ...input().operations[0], operationId: "fault-1" },
			{ ...input().operations[0], operationId: "fault-2" },
		],
	})), /fault-operation/u);
	assert.equal(store.getChangeSet("change-fault"), undefined);
	assert.equal((db.prepare("SELECT count(*) AS count FROM memory_change_operations WHERE operation_id LIKE 'fault-%'").get() as { count: number }).count, 0);
});

test("validates structured ChangeSet input before writing", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const operation = input().operations[0];
	assert.throws(() => store.createChangeSet(input({ operations: [] })), /at least one operation/iu);
	assert.throws(() => store.createChangeSet(input({ summary: " " })), /summary/iu);
	assert.throws(() => store.createChangeSet(input({ summary: "x".repeat(2001) })), /summary/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{ ...operation, operationId: " " }] })), /operation id/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{ ...operation, operationType: " " }] })), /operation type/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{ ...operation, beforeVersion: -1 }] })), /before version/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{
		...operation,
		typedOperation: { value: Number.NaN },
	}] })), /finite|JSON-safe/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{
		...operation,
		afterPreview: [] as unknown as Record<string, unknown>,
	}] })), /object/iu);
	assert.throws(() => store.createChangeSet(input({ operations: [{
		...operation,
		typedOperation: { content: "x".repeat(100_001) },
	}] })), /storage limit/iu);
	assert.throws(() => store.listChangeSets({ limit: 0 }), /limit/iu);
	assert.equal((db.prepare("SELECT count(*) AS count FROM memory_change_sets").get() as { count: number }).count, 0);
});

test("exact creation replay is idempotent while conflicts and reused operation IDs fail", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const first = store.createChangeSet(input());
	const replay = store.createChangeSet(input({
		operations: [{
			...input().operations[0],
			typedOperation: { nested: { enabled: true }, content: "new", memoryId: "memory-1" },
		}],
	}));
	assert.deepEqual(replay, first);
	assert.equal((db.prepare("SELECT count(*) AS count FROM memory_change_sets").get() as { count: number }).count, 1);
	assert.equal((db.prepare("SELECT count(*) AS count FROM memory_change_operations").get() as { count: number }).count, 1);
	assert.throws(() => store.createChangeSet(input({ summary: "conflicting summary" })), /conflicting/iu);
	assert.throws(() => store.createChangeSet(input({ id: "change-2" })), /operation.*already|unique|conflict/iu);
	assert.equal(store.getChangeSet("change-2"), undefined);
});

test("legal compare-and-set transitions append summary-only audit and lifecycle timestamps", (t) => {
	const { db, store } = tickingFixture();
	t.after(() => db.close());
	store.createChangeSet(input());
	const awaiting = store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "draft",
		status: "awaiting-confirmation",
		actor: "memory-llm",
		summary: "Presented a strong-confirmation preview",
	});
	assert.equal(awaiting.updatedAt, "2026-07-29T10:00:01.000Z");
	assert.equal(awaiting.confirmedAt, undefined);
	assert.equal(awaiting.completedAt, undefined);

	const committed = store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "awaiting-confirmation",
		status: "committed",
		actor: "user",
		summary: "User strongly confirmed; mutation committed",
	});
	assert.equal(committed.confirmedAt, "2026-07-29T10:00:02.000Z");
	assert.equal(committed.completedAt, "2026-07-29T10:00:02.000Z");
	assert.deepEqual(store.listAudit("change-1").map((entry) => ({
		eventType: entry.eventType,
		actor: entry.actor,
		summary: entry.summary,
	})), [
		{
			eventType: "committed",
			actor: "user",
			summary: "User strongly confirmed; mutation committed",
		},
		{
			eventType: "awaiting-confirmation",
			actor: "memory-llm",
			summary: "Presented a strong-confirmation preview",
		},
	]);
	const columns = (db.prepare("PRAGMA table_info(memory_management_audit)").all() as Array<{ name: string }>).map((row) => row.name);
	assert.deepEqual(columns, ["id", "change_set_id", "event_type", "actor", "summary", "created_at"]);
});

test("transition replay is idempotent only for the same audit payload", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.createChangeSet(input());
	const transition = {
		id: "change-1",
		expectedStatus: "draft" as const,
		status: "awaiting-confirmation" as const,
		actor: "memory-llm" as const,
		summary: "Preview presented",
	};
	const first = store.transitionChangeSet(transition);
	assert.deepEqual(store.transitionChangeSet(transition), first);
	assert.equal(store.listAudit("change-1").length, 1);
	assert.throws(() => store.transitionChangeSet({ ...transition, summary: "Different preview" }), /conflicting|status/iu);
	assert.equal(store.listAudit("change-1").length, 1);
});

test("stale expectations, illegal transitions, and invalid audit input are atomic", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.createChangeSet(input());
	assert.throws(() => store.transitionChangeSet({
		id: "missing",
		expectedStatus: "draft",
		status: "rejected",
		actor: "user",
		summary: "No",
	}), /not found/iu);
	assert.throws(() => store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "draft",
		status: "committed",
		actor: "user",
		summary: "Skipped confirmation",
	}), /illegal/iu);
	assert.throws(() => store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "awaiting-confirmation",
		status: "rejected",
		actor: "user",
		summary: "Stale caller",
	}), /expected.*draft|status/iu);
	assert.throws(() => store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "draft",
		status: "rejected",
		actor: "user",
		summary: " ",
	}), /summary/iu);
	assert.equal(store.getChangeSet("change-1")?.status, "draft");
	assert.equal(store.listAudit("change-1").length, 0);
	assert.throws(() => store.listAudit(undefined, 101), /limit/iu);

	store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "draft",
		status: "rejected",
		actor: "user",
		summary: "Rejected after review",
	});
	assert.equal(store.getChangeSet("change-1")?.completedAt, timestamp);
	assert.throws(() => store.transitionChangeSet({
		id: "change-1",
		expectedStatus: "rejected",
		status: "awaiting-confirmation",
		actor: "user",
		summary: "Try to reopen",
	}), /illegal|terminal/iu);
	assert.equal(store.listAudit("change-1").length, 1);
});

test("MemoryStore migrates through v10 and delegates ChangeSet persistence on its connection", (t) => {
	let nextId = 0;
	const store = new MemoryStore("/tmp/management-store-delegate", {
		databasePath: ":memory:",
		now: () => new Date(timestamp),
		createId: (prefix) => `${prefix}-${++nextId}`,
	});
	t.after(() => store.close());
	assert.equal(store.getSchemaVersion(), 10);
	const created = store.createMemoryChangeSet(input({ id: undefined }));
	assert.equal(created.id, "mcs-1");
	assert.deepEqual(store.getMemoryChangeSet(created.id), created);
	store.transitionMemoryChangeSet({
		id: created.id,
		expectedStatus: "draft",
		status: "awaiting-confirmation",
		actor: "memory-llm",
		summary: "Preview presented",
	});
	assert.equal(store.listMemoryChangeSets({ status: "awaiting-confirmation" }).length, 1);
	assert.equal(store.listMemoryManagementAudit(created.id).length, 1);
});

test("MemoryStore rejects newer schemas and closes management access", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-memory-v11-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const databasePath = join(directory, "memory.sqlite3");
	const newer = new DatabaseSync(databasePath);
	newer.exec("PRAGMA user_version = 11");
	newer.close();
	assert.throws(
		() => new MemoryStore("/workspace/example", { databasePath }),
		/newer than supported schema 10/iu,
	);

	const store = new MemoryStore("/workspace/example", { databasePath: ":memory:" });
	store.close();
	assert.throws(() => store.listMemoryChangeSets(), /closed|database/iu);
});
