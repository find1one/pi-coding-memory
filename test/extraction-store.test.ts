import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import {
	buildExtractionKey,
	ExtractionStore,
	type ExtractionJobIdentity,
	type ExtractionOperationCommit,
} from "../extensions/coding-memory/storage/extraction-store.ts";
import { migrateToVersionSeven } from "../extensions/coding-memory/storage/migrations.ts";

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 6");
	migrateToVersionSeven(db);
	db.exec("ALTER TABLE memory_operations ADD COLUMN decision_code TEXT; PRAGMA user_version = 11");
	let sequence = 0;
	const store = new ExtractionStore(db, {
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createId: (prefix) => `${prefix}_${++sequence}`,
	});
	return { db, store };
}

const identity: ExtractionJobIdentity = {
	sessionId: "session-1",
	branchId: "branch-1",
	startEntryId: "entry-1",
	endEntryId: "entry-5",
	startSequence: 1,
	endSequence: 5,
	mode: "automatic",
	contentFingerprint: "content-sha256",
	pipelineVersion: "memory-v2",
};

function progress(sequence = 5): ExtractionProgress {
	return {
		sessionId: "session-1",
		branchId: "branch-1",
		processedThroughEntryId: `entry-${sequence}`,
		processedThroughSequence: sequence,
		unprocessedTurnCount: 0,
		updatedAt: "2026-07-29T00:00:00.000Z",
	};
}

function operation(suffix = "1"): ExtractionOperationCommit {
	return {
		operationId: `operation-${suffix}`,
		proposalIndex: 0,
		proposalFingerprint: `proposal-${suffix}`,
		operationType: "create",
		resultKind: "active",
		artifactId: `memory-${suffix}`,
		evidenceEntryIds: ["entry-1", "entry-5"],
	};
}

function generatedJob(store: ExtractionStore, suffix: string) {
	const claimed = store.claimJob({ ...identity, contentFingerprint: `content-${suffix}` }).job;
	const attempt = store.startAttempt(claimed.id, { provider: "test", model: "test" });
	store.finishAttempt(attempt.id, { status: "llm-succeeded" });
	return store.saveGeneratedProposals(claimed.id, [{ action: "create", content: `value-${suffix}` }]);
}

test("extraction keys include every logical identity field", () => {
	const original = buildExtractionKey(identity);
	assert.equal(buildExtractionKey({ ...identity }), original);
	for (const change of [
		{ sessionId: "session-2" }, { branchId: "branch-2" }, { startEntryId: "entry-0" },
		{ endEntryId: "entry-6" }, { startSequence: 0 }, { endSequence: 6 },
		{ mode: "manual-review" as const }, { contentFingerprint: "other" }, { pipelineVersion: "memory-v3" },
	]) assert.notEqual(buildExtractionKey({ ...identity, ...change }), original);
});

test("claiming the same logical job is idempotent", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const first = store.claimJob(identity);
	const second = store.claimJob(identity);
	assert.equal(first.created, true);
	assert.equal(second.created, false);
	assert.equal(second.job.id, first.job.id);
	const changed = store.claimJob({ ...identity, contentFingerprint: "changed" });
	assert.equal(changed.created, true);
	assert.notEqual(changed.job.id, first.job.id);
});

test("recent Session Jobs filter management work before applying the twenty row limit", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	for (let index = 0; index < 20; index += 1) {
		store.claimJob({
			...identity,
			startEntryId: `session-entry-${index}`,
			endEntryId: `session-entry-${index}`,
			startSequence: index,
			endSequence: index,
			contentFingerprint: `session-${index}`,
		});
	}
	for (let index = 0; index < 20; index += 1) {
		store.claimJob({
			...identity,
			branchId: "memory-management",
			startEntryId: `management-entry-${index}`,
			endEntryId: `management-entry-${index}`,
			startSequence: index,
			endSequence: index,
			contentFingerprint: `management-${index}`,
			pipelineVersion: "memory-management-v1",
		});
	}
	const jobs = store.listRecentSessionJobs(20);
	assert.equal(jobs.length, 20);
	assert.equal(jobs.every((job) => job.pipelineVersion === "memory-v2" && job.branchId !== "memory-management"), true);
	assert.equal(Object.isFrozen(jobs), true);
	assert.throws(() => store.listRecentSessionJobs(0), /between 1 and 20/u);
	assert.throws(() => store.listRecentSessionJobs(21), /between 1 and 20/u);
});

test("jobs store only JSON-safe normalized proposal arrays", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const job = store.claimJob(identity).job;
	const attempt = store.startAttempt(job.id);
	store.finishAttempt(attempt.id, { status: "llm-succeeded" });
	const generated = store.saveGeneratedProposals(job.id, [{ action: "ignore", evidenceEntryIds: ["entry-1"] }]);
	assert.equal(generated.status, "generated");
	assert.deepEqual(generated.normalizedProposals, [{ action: "ignore", evidenceEntryIds: ["entry-1"] }]);
	const other = store.claimJob({ ...identity, contentFingerprint: "other" }).job;
	const otherAttempt = store.startAttempt(other.id);
	store.finishAttempt(otherAttempt.id, { status: "llm-succeeded" });
	assert.throws(() => store.saveGeneratedProposals(other.id, [{ value: undefined }]), /JSON-safe/u);
	const columns = db.prepare("PRAGMA table_info(extraction_jobs)").all() as Array<{ name: string }>;
	assert.equal(columns.some((column) => ["raw_output", "trigger", "model_provider", "model_id"].includes(column.name)), false);
});

test("attempts retain retry history and provider metadata", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const job = store.claimJob(identity).job;
	const first = store.startAttempt(job.id, { provider: "anthropic", model: "claude" });
	store.finishAttempt(first.id, { status: "failed", errorCategory: "timeout", redactedError: "timed out" });
	const second = store.startAttempt(job.id, { provider: "openai", model: "gpt" });
	store.finishAttempt(second.id, { status: "llm-succeeded" });
	assert.deepEqual(store.listAttempts(job.id).map((attempt) => ({
		number: attempt.attemptNumber, status: attempt.status, provider: attempt.provider, model: attempt.model,
	})), [
		{ number: 1, status: "failed", provider: "anthropic", model: "claude" },
		{ number: 2, status: "llm-succeeded", provider: "openai", model: "gpt" },
	]);
	assert.throws(() => store.finishAttempt(first.id, { status: "interrupted", errorCategory: "shutdown", redactedError: "stopped" }), /Running/u);
	assert.throws(() => store.startAttempt(job.id), /llm-succeeded/u);
});

test("progress updates are monotonic and consistent at equal sequences", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	store.putProgress(progress(5));
	assert.equal(store.getProgress("session-1", "branch-1")?.processedThroughSequence, 5);
	store.putProgress({ ...progress(5), unprocessedTurnCount: 2 });
	assert.equal(store.getProgress("session-1", "branch-1")?.unprocessedTurnCount, 2);
	assert.throws(() => store.putProgress(progress(4)), /backward/u);
	assert.throws(() => store.putProgress({ ...progress(5), processedThroughEntryId: "different" }), /conflicts/u);
});

test("committing operations, effects, progress, and job is atomic at every fault point", (t) => {
	for (const step of ["operations", "effects", "progress", "job"] as const) {
		const { db, store } = fixture();
		const job = generatedJob(store, step);
		assert.throws(() => store.commitJob({
			jobId: job.id,
			progress: progress(5),
			operations: [operation(step)],
			applyEffects: () => undefined,
			beforeCommitStep: (current) => { if (current === step) throw new Error(`fault-${step}`); },
		}), new RegExp(`fault-${step}`, "u"));
		assert.equal(store.getJob(job.id)?.status, "generated");
		assert.equal(store.getProgress("session-1", "branch-1"), undefined);
		assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memory_operations").get() as { count: number }).count, 0);
		db.close();
	}
	t.assert.ok(true);
});

test("a job cannot commit progress for a different branch", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const job = generatedJob(store, "identity");
	assert.throws(() => store.commitJob({
		jobId: job.id,
		progress: { ...progress(5), branchId: "other-branch" },
		operations: [operation("identity")],
	}), /identity mismatch/u);
	assert.equal(store.getJob(job.id)?.status, "generated");
});

test("committed operations replay exactly once and conflicting replay fails", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const job = generatedJob(store, "commit");
	const op = operation("commit");
	const committed = store.commitJob({ jobId: job.id, progress: progress(5), operations: [op] });
	assert.equal(committed.status, "committed");
	assert.equal(store.commitJob({ jobId: job.id, progress: progress(5), operations: [op] }).id, job.id);
	assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memory_operations").get() as { count: number }).count, 1);
	assert.throws(() => store.commitJob({
		jobId: job.id,
		progress: progress(5),
		operations: [{ ...op, proposalFingerprint: "conflict" }],
	}), /Conflicting/u);
});

test("committed decision codes round-trip and participate in replay equality", (t) => {
	const { db, store } = fixture();
	t.after(() => db.close());
	const job = generatedJob(store, "decision");
	const ignored = {
		...operation("decision"),
		operationType: "ignore" as const,
		resultKind: "ignored" as const,
		artifactId: undefined,
		decisionCode: "project-state" as const,
	};
	store.commitJob({ jobId: job.id, progress: progress(5), operations: [ignored] });
	assert.equal(store.listOperations(job.id)[0]?.decisionCode, "project-state");
	assert.throws(
		() => store.commitJob({
			jobId: job.id,
			progress: progress(5),
			operations: [{ ...ignored, decisionCode: "llm-ignore" }],
		}),
		/Conflicting/u,
	);
});

test("new commits enforce decision-code result compatibility", (t) => {
	for (const [suffix, operationOverride, message] of [
		["active-code", { decisionCode: "llm-ignore" as const }, /cannot carry/u],
		["candidate-code", { resultKind: "candidate" as const, decisionCode: "llm-ignore" as const }, /cannot carry/u],
		["evidence-code", {
			operationType: "reinforce" as const, resultKind: "evidence" as const,
			decisionCode: "invalid-source" as const,
		}, /cannot carry/u],
		["ignored-missing", { operationType: "ignore" as const, resultKind: "ignored" as const, artifactId: undefined }, /Ignored operation requires/u],
		["ignored-rejected-code", {
			operationType: "ignore" as const, resultKind: "ignored" as const, artifactId: undefined,
			decisionCode: "invalid-operation" as const,
		}, /Ignored operation requires/u],
		["rejected-missing", { operationType: "ignore" as const, resultKind: "rejected" as const, artifactId: undefined }, /Rejected operation requires/u],
		["rejected-ignored-code", {
			operationType: "ignore" as const, resultKind: "rejected" as const, artifactId: undefined,
			decisionCode: "project-state" as const,
		}, /Rejected operation requires/u],
	] as const) {
		const { db, store } = fixture();
		const job = generatedJob(store, suffix);
		assert.throws(
			() => store.commitJob({
				jobId: job.id,
				progress: progress(5),
				operations: [{ ...operation(suffix), ...operationOverride }],
			}),
			message,
		);
		assert.equal(store.getJob(job.id)?.status, "generated");
		assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memory_operations").get() as { count: number }).count, 0);
		db.close();
	}
	t.assert.ok(true);
});

test("prepared typed operations commit atomically without an LLM Attempt or cursor progress", (t) => {
	for (const step of ["operations", "effects", "job"] as const) {
		const { db, store } = fixture();
		db.exec("CREATE TABLE prepared_effect_probe (value TEXT NOT NULL)");
		const preparedIdentity = {
			...identity,
			mode: "manual-review" as const,
			contentFingerprint: `prepared-${step}`,
			pipelineVersion: "memory-management-v1",
		};
		const preparedOperation = { ...operation(`prepared-${step}`), resultKind: "candidate" as const };
		assert.throws(() => store.commitPreparedJob({
			identity: preparedIdentity,
			normalizedProposals: [{ action: "create", content: "Prepared Candidate" }],
			operations: [preparedOperation],
			applyEffects: () => { db.prepare("INSERT INTO prepared_effect_probe (value) VALUES ('candidate')").run(); },
			beforeCommitStep: (current) => { if (current === step) throw new Error(`prepared-fault-${step}`); },
		}), new RegExp(`prepared-fault-${step}`, "u"));
		assert.equal(store.getJobByKey(buildExtractionKey(preparedIdentity)), undefined);
		assert.equal(store.getProgress("session-1", "branch-1"), undefined);
		assert.equal((db.prepare("SELECT COUNT(*) AS count FROM extraction_attempts").get() as { count: number }).count, 0);
		assert.equal((db.prepare("SELECT COUNT(*) AS count FROM memory_operations").get() as { count: number }).count, 0);
		assert.equal((db.prepare("SELECT COUNT(*) AS count FROM prepared_effect_probe").get() as { count: number }).count, 0);
		db.close();
	}

	const { db, store } = fixture();
	t.after(() => db.close());
	const preparedIdentity = {
		...identity,
		mode: "manual-review" as const,
		contentFingerprint: "prepared-success",
		pipelineVersion: "memory-management-v1",
	};
	const preparedOperation = { ...operation("prepared-success"), resultKind: "candidate" as const };
	const committed = store.commitPreparedJob({
		identity: preparedIdentity,
		normalizedProposals: [{ action: "create", content: "Prepared Candidate" }],
		operations: [preparedOperation],
	});
	assert.equal(committed.status, "committed");
	assert.deepEqual(store.listAttempts(committed.id), []);
	assert.equal(store.getProgress("session-1", "branch-1"), undefined);
	assert.equal(store.commitPreparedJob({
		identity: preparedIdentity,
		normalizedProposals: [{ action: "create", content: "Prepared Candidate" }],
		operations: [preparedOperation],
	}).id, committed.id);
	assert.throws(() => store.commitPreparedJob({
		identity: preparedIdentity,
		normalizedProposals: [{ action: "create", content: "Prepared Candidate" }],
		operations: [{ ...preparedOperation, proposalFingerprint: "conflict" }],
	}), /Conflicting/u);
	assert.throws(() => store.commitPreparedJob({
		identity: preparedIdentity,
		normalizedProposals: [{ action: "create", content: "Conflicting Candidate" }],
		operations: [preparedOperation],
	}), /Conflicting prepared/u);
});
