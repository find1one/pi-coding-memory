import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryMutationCoordinator, SerialMemoryMutationLock } from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { migrateToVersionEleven } from "../extensions/coding-memory/storage/migrations.ts";
import { extractionProposalFingerprint } from "../extensions/coding-memory/storage/extraction-store.ts";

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

const REHEARSAL_TABLES = [
	"memories", "memory_candidates", "memory_candidate_occurrences",
	"extraction_jobs", "extraction_attempts", "memory_operations",
	"memory_change_sets", "memory_change_operations", "memory_management_audit",
	"session_capsules", "capsule_sources", "capsule_coverage",
] as const;

function stableTableHash(db: DatabaseSync, table: string, columns?: readonly string[]): string {
	const selected = columns?.map((column) => `"${column}"`).join(", ") ?? "*";
	const rows = db.prepare(`SELECT ${selected} FROM "${table}"`).all()
		.map((row) => JSON.stringify({ ...row })).sort();
	return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

test("populated v10 rehearsal preserves artifact counts and hashes through v11", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-memory-schema-v11-rehearsal-"));
	const databasePath = join(directory, "memory.sqlite3");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const store = new MemoryStore("/workspace/example", {
		databasePath,
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createId: (() => { let id = 0; return (prefix: string) => `${prefix}_rehearsal_${++id}`; })(),
	});
	const scoped = new ScopedMemoryStore({ project: store });
	const memory = store.addMemory({ type: "workflow", content: "Run rehearsal tests", source: {} });
	store.createManagedMemoryCandidate({
		operationId: "rehearsal-candidate-operation",
		proposedType: "workflow", proposedScope: "project", content: "Review release notes",
		rationale: "migration rehearsal", source: { sessionId: "rehearsal-session", entryId: "candidate-entry" },
	});
	const job = store.claimExtractionJob({
		sessionId: "rehearsal-session", branchId: "root", startEntryId: "entry-1", endEntryId: "entry-1",
		startSequence: 0, endSequence: 0, mode: "automatic", contentFingerprint: "rehearsal-fingerprint", pipelineVersion: "memory-v2",
	}).job;
	const proposal = {
		action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
		evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "project state",
	};
	const attempt = store.startExtractionAttempt(job.id);
	store.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
	store.saveGeneratedExtractionProposals(job.id, [proposal]);
	store.commitExtractionJob({
		jobId: job.id,
		progress: { sessionId: "rehearsal-session", branchId: "root", processedThroughEntryId: "entry-1", processedThroughSequence: 0, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z" },
		operations: [{
			operationId: "rehearsal-ignore", proposalIndex: 0, proposalFingerprint: extractionProposalFingerprint(proposal),
			operationType: "ignore", resultKind: "ignored", decisionCode: "project-state", evidenceEntryIds: [],
		}],
	});
	const coordinator = new MemoryMutationCoordinator({ store: scoped, lock: new SerialMemoryMutationLock() });
	const changeSet = coordinator.createDraft([{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "Run all rehearsal tests" }], "manual-ui");
	coordinator.requestConfirmation(changeSet.id, "manual-ui");
	store.createCapsule({
		id: "rehearsal-capsule", sessionId: "rehearsal-session", branchId: "root", mode: "entry", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", startEntryId: "entry-1", endEntryId: "entry-1",
		startSequence: 0, endSequence: 0, content: "Rehearsal summary", contentFingerprint: "capsule-fingerprint",
		pipelineVersion: "capsule-v1", inputEstimatedTokens: 10, outputEstimatedTokens: 2, requiresReview: false,
		coverage: [{ entryId: "entry-1", sequence: 0 }], sources: [{ kind: "direct-entry", entryId: "entry-1", sequence: 0 }],
	});
	store.close();

	const legacy = new DatabaseSync(databasePath);
	legacy.exec("ALTER TABLE memory_operations DROP COLUMN decision_code; PRAGMA user_version = 10;");
	const operationColumns = (legacy.prepare("PRAGMA table_info(memory_operations)").all() as Array<{ name: string }>).map((column) => column.name);
	const before = Object.fromEntries(REHEARSAL_TABLES.map((table) => [table, {
		count: (legacy.prepare(`SELECT count(*) AS count FROM "${table}"`).get() as { count: number }).count,
		hash: stableTableHash(legacy, table),
	}]));
	for (const table of REHEARSAL_TABLES) assert.equal(before[table].count > 0, true, `${table} fixture must be populated`);

	migrateToVersionEleven(legacy);

	const after = Object.fromEntries(REHEARSAL_TABLES.map((table) => [table, {
		count: (legacy.prepare(`SELECT count(*) AS count FROM "${table}"`).get() as { count: number }).count,
		hash: stableTableHash(legacy, table, table === "memory_operations" ? operationColumns : undefined),
	}]));
	assert.deepEqual(after, before);
	assert.equal((legacy.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 11);
	assert.deepEqual({ ...legacy.prepare("SELECT operation_id, decision_code FROM memory_operations WHERE operation_id = 'rehearsal-ignore'").get() }, {
		operation_id: "rehearsal-ignore", decision_code: null,
	});
	assert.deepEqual(legacy.prepare("PRAGMA foreign_key_check").all(), []);
	legacy.close();
});
