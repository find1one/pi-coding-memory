import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CapsuleStore, type CreateCapsuleInput } from "../extensions/coding-memory/storage/capsule-store.ts";
import { migrateToVersionTen } from "../extensions/coding-memory/storage/migrations.ts";

const timestamp = "2026-07-29T12:00:00.000Z";

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 9");
	migrateToVersionTen(db);
	let id = 0;
	const store = new CapsuleStore(db, {
		now: () => new Date(timestamp),
		createId: (prefix) => `${prefix}-${++id}`,
	});
	return { db, store };
}

function input(overrides: Partial<CreateCapsuleInput> = {}): CreateCapsuleInput {
	return {
		id: "capsule-1",
		sessionId: "session-1",
		branchId: "root",
		mode: "range",
		reason: "normal",
		sourceQuality: "raw",
		memoryCoverage: "complete",
		startEntryId: "entry-1",
		endEntryId: "entry-3",
		startSequence: 0,
		endSequence: 2,
		content: "Goal: implement storage. State: tests pass.",
		contentFingerprint: "sha256:range-1",
		pipelineVersion: "capsule-v1",
		modelProvider: "test-provider",
		modelId: "test-model",
		inputEstimatedTokens: 120,
		outputEstimatedTokens: 24,
		requiresReview: false,
		coverage: [
			{ entryId: "entry-1", sequence: 0 },
			{ entryId: "entry-2", sequence: 1 },
			{ entryId: "entry-3", sequence: 2 },
		],
		sources: [
			{ kind: "direct-entry", entryId: "entry-1", sequence: 0 },
			{ kind: "effective-entry", entryId: "entry-3", sequence: 2 },
		],
		...overrides,
	};
}

test("atomically creates and reads a deeply immutable Capsule with exact coverage and sources", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());

	const capsule = store.createCapsule(input());

	assert.deepEqual(capsule, {
		id: "capsule-1", sessionId: "session-1", branchId: "root", mode: "range", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", status: "generated",
		startEntryId: "entry-1", endEntryId: "entry-3", startSequence: 0, endSequence: 2,
		content: "Goal: implement storage. State: tests pass.", contentFingerprint: "sha256:range-1",
		pipelineVersion: "capsule-v1", modelProvider: "test-provider", modelId: "test-model",
		inputEstimatedTokens: 120, outputEstimatedTokens: 24, requiresReview: false,
		createdAt: timestamp,
		coverage: [
			{ entryId: "entry-1", sequence: 0 }, { entryId: "entry-2", sequence: 1 }, { entryId: "entry-3", sequence: 2 },
		],
		sources: [
			{ kind: "direct-entry", entryId: "entry-1", sequence: 0 },
			{ kind: "effective-entry", entryId: "entry-3", sequence: 2 },
		],
	});
	assert.equal(Object.isFrozen(capsule), true);
	assert.equal(Object.isFrozen(capsule.coverage), true);
	assert.equal(Object.isFrozen(capsule.coverage[0]), true);
	assert.equal(Object.isFrozen(capsule.sources), true);
	assert.deepEqual(store.getCapsule("capsule-1"), capsule);
	assert.deepEqual(store.listCapsules(), [capsule]);
	assert.deepEqual(store.listActiveCapsules("session-1", "root"), []);
});

test("exact ID or fingerprint replay is idempotent while conflicting and partial writes fail", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const created = store.createCapsule(input());
	assert.deepEqual(store.createCapsule(input()), created);
	assert.deepEqual(store.createCapsule(input({ id: "capsule-replay" })), created);
	assert.throws(() => store.createCapsule(input({ content: "conflict" })), /conflicting/iu);
	assert.throws(() => store.createCapsule(input({ id: "capsule-2", contentFingerprint: "sha256:two", coverage: [
		{ entryId: "entry-1", sequence: 0 }, { entryId: "entry-3", sequence: 2 },
	] })), /continuous|coverage/iu);
	assert.throws(() => store.createCapsule(input({ id: "capsule-3", contentFingerprint: "sha256:three", sources: [
		{ kind: "direct-entry", entryId: "outside", sequence: 99 },
	] })), /source.*coverage/iu);
	assert.throws(() => store.createCapsule(input({ id: "capsule-4", contentFingerprint: "sha256:four", reason: "normal", memoryCoverage: "pending" })), /normal.*complete/iu);
	assert.throws(() => store.createCapsule(input({ id: "capsule-5", contentFingerprint: "sha256:five", inputEstimatedTokens: -1 })), /token/iu);
	assert.throws(() => store.createCapsule(input({ id: "capsule-fault", contentFingerprint: "sha256:fault", beforeCommitStep: (step) => {
		if (step === "sources") throw new Error("fault-sources");
	} })), /fault-sources/u);
	assert.equal(store.getCapsule("capsule-fault"), undefined);
	assert.equal((db.prepare("SELECT count(*) AS count FROM capsule_sources WHERE capsule_id = 'capsule-fault'").get() as { count: number }).count, 0);
	assert.equal(store.listCapsules().length, 1);
});

test("validates included and parent Capsule lineage before writing", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.createCapsule(input({ id: "capsule-parent", contentFingerprint: "sha256:parent" }));
	const nested = store.createCapsule(input({
		id: "capsule-nested", contentFingerprint: "sha256:nested",
		sources: [
			{ kind: "direct-entry", entryId: "entry-1", sequence: 0 },
			{ kind: "included-capsule", capsuleId: "capsule-parent" },
			{ kind: "parent-capsule", capsuleId: "capsule-parent" },
		],
	}));
	assert.deepEqual(nested.sources.slice(1), [
		{ kind: "included-capsule", capsuleId: "capsule-parent" },
		{ kind: "parent-capsule", capsuleId: "capsule-parent" },
	]);
	assert.throws(() => store.createCapsule(input({
		id: "capsule-self", contentFingerprint: "sha256:self",
		sources: [{ kind: "included-capsule", capsuleId: "capsule-self" }],
	})), /itself|self/iu);
	assert.throws(() => store.createCapsule(input({
		id: "capsule-missing", contentFingerprint: "sha256:missing",
		sources: [{ kind: "included-capsule", capsuleId: "missing" }],
	})), /source Capsule not found/iu);
	assert.throws(() => store.createCapsule(input({
		id: "capsule-two-parents", contentFingerprint: "sha256:two-parents",
		sources: [
			{ kind: "parent-capsule", capsuleId: "capsule-parent" },
			{ kind: "parent-capsule", capsuleId: "capsule-nested" },
		],
	})), /one parent/iu);
});

test("creation fault matrix leaves no partial Capsule, coverage, or sources", () => {
	for (const fault of ["capsule", "coverage", "sources"] as const) {
		const { db, store } = fixture();
		assert.throws(() => store.createCapsule(input({
			id: `fault-${fault}`,
			contentFingerprint: `sha256:fault-${fault}`,
			beforeCommitStep: (step) => { if (step === fault) throw new Error(`fault-${fault}`); },
		})), new RegExp(`fault-${fault}`, "u"));
		assert.equal((db.prepare("SELECT count(*) AS count FROM session_capsules").get() as { count: number }).count, 0);
		assert.equal((db.prepare("SELECT count(*) AS count FROM capsule_coverage").get() as { count: number }).count, 0);
		assert.equal((db.prepare("SELECT count(*) AS count FROM capsule_sources").get() as { count: number }).count, 0);
		db.close();
	}
});

test("activation replaces every overlapping Capsule atomically but preserves other ranges and branches", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.createCapsule(input({ id: "old-a", contentFingerprint: "sha256:old-a" }));
	store.activateCapsule("old-a", "system", "initial activation");
	store.createCapsule(input({
		id: "old-b", contentFingerprint: "sha256:old-b", startEntryId: "entry-5", endEntryId: "entry-6",
		startSequence: 4, endSequence: 5,
		coverage: [{ entryId: "entry-5", sequence: 4 }, { entryId: "entry-6", sequence: 5 }],
		sources: [{ kind: "direct-entry", entryId: "entry-5", sequence: 4 }],
	}));
	store.activateCapsule("old-b", "system", "non-overlap");
	store.createCapsule(input({ id: "other-branch", branchId: "feature", contentFingerprint: "sha256:branch" }));
	store.activateCapsule("other-branch", "system", "other branch");
	store.createCapsule(input({
		id: "replacement", contentFingerprint: "sha256:replacement", startEntryId: "entry-2", endEntryId: "entry-5",
		startSequence: 1, endSequence: 4,
		coverage: [
			{ entryId: "entry-2", sequence: 1 }, { entryId: "entry-3", sequence: 2 },
			{ entryId: "entry-4", sequence: 3 }, { entryId: "entry-5", sequence: 4 },
		],
		sources: [{ kind: "direct-entry", entryId: "entry-2", sequence: 1 }],
	}));

	const active = store.activateCapsule("replacement", "user", "replace overlap");

	assert.equal(active.status, "active");
	assert.equal(store.getCapsule("old-a")?.status, "inactive");
	assert.equal(store.getCapsule("old-b")?.status, "inactive");
	assert.equal(store.getCapsule("other-branch")?.status, "active");
	assert.deepEqual(store.listActiveCapsules("session-1", "root").map((item) => item.id), ["replacement"]);
	assert.deepEqual(store.listActivationAudit().map((item) => [item.capsuleId, item.eventType, item.relatedCapsuleId]), [
		["old-a", "activated", undefined], ["old-b", "activated", undefined],
		["other-branch", "activated", undefined], ["old-a", "deactivated", "replacement"],
		["old-b", "deactivated", "replacement"], ["replacement", "activated", "old-a"],
	]);
	assert.deepEqual(store.activateCapsule("replacement", "user", "replay"), active);
	assert.equal(store.listActivationAudit().length, 6);
});

test("activation faults roll back old and new lifecycle plus audit", (t) => {
	for (const fault of ["old-deactivate", "new-activate", "audit"] as const) {
		const { db, store } = fixture();
		store.createCapsule(input({ id: "old", contentFingerprint: `sha256:old-${fault}` }));
		store.activateCapsule("old", "system", "old active");
		store.createCapsule(input({ id: "next", contentFingerprint: `sha256:next-${fault}` }));
		const beforeAudit = store.listActivationAudit();
		assert.throws(() => store.activateCapsule("next", "system", "replace", (step) => {
			if (step === fault) throw new Error(`fault-${fault}`);
		}), new RegExp(`fault-${fault}`, "u"));
		assert.equal(store.getCapsule("old")?.status, "active");
		assert.equal(store.getCapsule("next")?.status, "generated");
		assert.deepEqual(store.listActivationAudit(), beforeAudit);
		db.close();
	}
});

test("deactivation, reactivation, failed records, and Emergency recovery are reversible and audited", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.createCapsule(input());
	store.activateCapsule("capsule-1", "system", "activate");
	const deactivated = store.deactivateCapsule("capsule-1", "user", "restore raw context");
	assert.equal(deactivated.status, "inactive");
	assert.equal(store.deactivateCapsule("capsule-1", "user", "replay").status, "inactive");
	assert.equal(store.listActivationAudit().filter((item) => item.eventType === "deactivated").length, 1);
	assert.equal(store.activateCapsule("capsule-1", "user", "reactivate").status, "active");

	const emergency = store.createCapsule(input({
		id: "emergency", reason: "emergency", memoryCoverage: "pending", requiresReview: true,
		contentFingerprint: "sha256:emergency",
	}));
	assert.equal(emergency.memoryCoverage, "pending");
	const recovered = store.markMemoryCoverageComplete("emergency", "system", "raw extraction caught up");
	assert.equal(recovered.memoryCoverage, "complete");
	assert.equal(recovered.recoveredAt, timestamp);
	assert.deepEqual(store.markMemoryCoverageComplete("emergency", "system", "replay"), recovered);
	assert.throws(() => store.markMemoryCoverageComplete("capsule-1", "system", "invalid"), /Emergency.*pending/iu);

	const failed = store.createFailedCapsule({
		...input({ id: "failed", contentFingerprint: "sha256:failed" }),
		errorCategory: "provider",
		errorMessage: "provider failed with sk-secret-secret-secret-secret-secret",
	});
	assert.equal(failed.status, "failed");
	assert.equal(failed.content, undefined);
	assert.doesNotMatch(failed.errorMessage ?? "", /sk-secret/u);
	assert.throws(() => store.activateCapsule("failed", "system", "invalid"), /failed/iu);
	assert.deepEqual(store.listActivationAudit().map((item) => item.eventType), [
		"activated", "deactivated", "activated", "recovered",
	]);
});
