import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionOperationCommit } from "../extensions/coding-memory/storage/extraction-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

function generatedJob(store: ReturnType<typeof createTestMemoryStore>, suffix: string) {
	const job = store.claimExtractionJob({
		sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e3",
		startSequence: 0, endSequence: 3, mode: "automatic",
		contentFingerprint: `content-${suffix}`, pipelineVersion: "memory-v2",
	}).job;
	const attempt = store.startExtractionAttempt(job.id, { provider: "test", model: "test" });
	store.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
	return store.saveGeneratedExtractionProposals(job.id, []);
}

const progress: ExtractionProgress = {
	sessionId: "s1", branchId: "main", processedThroughEntryId: "e3",
	processedThroughSequence: 3, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
};

function operation(index: number, type: ExtractionOperationCommit["operationType"], kind: ExtractionOperationCommit["resultKind"], artifactId?: string): ExtractionOperationCommit {
	return {
		operationId: `op-${index}`, proposalIndex: index, proposalFingerprint: `fp-${index}`,
		operationType: type, resultKind: kind, artifactId, evidenceEntryIds: ["e1", "e3"],
	};
}

function pendingEmergency(store: ReturnType<typeof createTestMemoryStore>, id: string, branchId = "main", endSequence = 3) {
	const ids = Array.from({ length: endSequence + 1 }, (_, index) => `e${index}`);
	return store.createCapsule({
		id, sessionId: "s1", branchId, mode: endSequence === 0 ? "entry" : "range",
		reason: "emergency", sourceQuality: "raw", memoryCoverage: "pending",
		startEntryId: ids[0], endEntryId: ids.at(-1)!, startSequence: 0, endSequence,
		content: JSON.stringify({ goal: "Recover", currentState: "Pending", decisions: [], constraints: [], verification: [], openItems: [], sourceEntryIds: [ids[0]] }),
		contentFingerprint: `fp-${id}`, pipelineVersion: "capsule-v1",
		inputEstimatedTokens: 100, outputEstimatedTokens: 20, requiresReview: true,
		coverage: ids.map((entryId, sequence) => ({ entryId, sequence })),
		sources: [{ kind: "direct-entry", entryId: ids[0], sequence: 0 }],
	});
}

test("atomic Extraction commit writes Active, Candidate, Evidence, Progress, and Job", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const target = store.addMemory({ type: "workflow", content: "Run tests", source: { sessionId: "old", entryId: "old" } });
	const job = generatedJob(store, "all-effects");
	const operations = [
		operation(0, "create", "active", "mem-op-0"),
		operation(1, "reinforce", "evidence", target.id),
		operation(2, "create", "candidate", "cand-op-2"),
	];
	store.commitExtractionResult({
		jobId: job.id,
		progress,
		operations,
		effects: [
			{
				kind: "active-create", artifactId: "mem-op-0",
				operation: { action: "create", type: "technical_constraint", scope: "project", content: "Use pnpm", evidenceEntryIds: ["e1"], confidence: 0.9, rationale: "explicit" },
				sourceSessionId: "s1", sourceEntryId: "e1",
			},
			{
				kind: "evidence-add", artifactId: target.id,
				operation: { action: "reinforce", targetMemoryId: target.id, evidenceEntryIds: ["e3"], rationale: "verified" },
				sourceSessionId: "s1",
			},
			{
				kind: "candidate-add", artifactId: "cand-op-2",
				operation: { action: "create", type: "general", scope: "project", content: "Remember context", evidenceEntryIds: ["e1"], confidence: 0.8, rationale: "manual" },
				preview: { type: "general", scope: "project", content: "Remember context" },
				sourceSessionId: "s1", expiresAt: "2026-08-29T00:00:00.000Z",
				evidence: [{ entryId: "e1", excerpt: "request" }],
			},
		],
	});
	assert.equal(store.getMemory("mem-op-0")?.content, "Use pnpm");
	assert.equal(store.getMemoryCandidate("cand-op-2")?.extractionJobId, job.id);
	assert.deepEqual(store.listMemoryEvidenceOccurrences(target.id).map((item) => item.sourceEntryId), ["e3"]);
	assert.equal(store.getExtractionProgress("s1", "main")?.processedThroughSequence, 3);
	assert.equal(store.getExtractionJob(job.id)?.status, "committed");
	assert.equal(store.commitExtractionResult({ jobId: job.id, progress, operations, effects: [] }).status, "committed");
	assert.equal(store.listMemories().length, 2);
});

test("fault after Extraction effects rolls back every artifact and cursor", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const job = generatedJob(store, "fault");
	assert.throws(() => store.commitExtractionResult({
		jobId: job.id,
		progress,
		operations: [operation(0, "create", "active", "mem-fault")],
		effects: [{
			kind: "active-create", artifactId: "mem-fault",
			operation: { action: "create", type: "workflow", scope: "project", content: "Run tests", evidenceEntryIds: ["e1"], confidence: 0.9, rationale: "verified" },
			sourceSessionId: "s1", sourceEntryId: "e1",
		}],
		beforeCommitStep: (step) => { if (step === "effects") throw new Error("fault-effects"); },
	}), /fault-effects/u);
	assert.equal(store.getMemory("mem-fault"), undefined);
	assert.equal(store.getExtractionProgress("s1", "main"), undefined);
	assert.equal(store.getExtractionJob(job.id)?.status, "generated");
});

test("Extraction commit recovers only covered Emergency Capsules in the same transaction", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	pendingEmergency(store, "covered");
	pendingEmergency(store, "later", "main", 5);
	pendingEmergency(store, "other", "other", 3);
	const job = generatedJob(store, "emergency-recovery");
	assert.throws(() => store.commitExtractionResult({
		jobId: job.id, progress, operations: [], effects: [],
		beforeCommitStep: (step) => { if (step === "effects") throw new Error("fault-after-recovery"); },
	}), /fault-after-recovery/u);
	assert.equal(store.getCapsule("covered")?.memoryCoverage, "pending");
	assert.equal(store.listCapsuleActivationAudit("covered").length, 0);

	store.commitExtractionResult({ jobId: job.id, progress, operations: [], effects: [] });
	assert.equal(store.getCapsule("covered")?.memoryCoverage, "complete");
	assert.equal(store.getCapsule("covered")?.recoveredAt, "2026-07-29T00:00:00.000Z");
	assert.equal(store.getCapsule("later")?.memoryCoverage, "pending");
	assert.equal(store.getCapsule("other")?.memoryCoverage, "pending");
	assert.equal(store.listCapsuleActivationAudit("covered").filter((item) => item.eventType === "recovered").length, 1);
	store.commitExtractionResult({ jobId: job.id, progress, operations: [], effects: [] });
	assert.equal(store.listCapsuleActivationAudit("covered").filter((item) => item.eventType === "recovered").length, 1);
});
