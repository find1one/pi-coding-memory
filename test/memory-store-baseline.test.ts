import assert from "node:assert/strict";
import test from "node:test";
import { candidateFingerprint } from "../extensions/coding-memory/candidate-consolidator.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

function claimJob(store: ReturnType<typeof createTestMemoryStore>, fingerprint: string, entryId = "entry-1") {
	return store.claimExtractionJob({
		sessionId: "session-1",
		branchId: "main",
		startEntryId: entryId,
		endEntryId: entryId,
		startSequence: Number(entryId.split("-").at(-1)) || 0,
		endSequence: Number(entryId.split("-").at(-1)) || 0,
		mode: "manual-review",
		contentFingerprint: fingerprint,
		pipelineVersion: "memory-v2",
	}).job;
}

test("fresh stores migrate to the latest schema", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	assert.equal(store.getSchemaVersion(), 11);
});

test("active project memories are returned and disabled memories are excluded", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const active = store.addMemory({
		type: "technical_constraint",
		content: "Use pnpm for this repository",
		source: { sessionId: "session-1", entryId: "entry-1" },
	});
	const disabled = store.addMemory({
		type: "workflow",
		content: "Run the legacy deploy command",
		source: { sessionId: "session-1", entryId: "entry-2" },
	});
	store.setStatus(disabled.id, "disabled");
	assert.deepEqual(store.listActiveMemories().map((memory) => memory.id), [active.id]);
});

test("keywords are synchronized into full-text search", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const memory = store.addMemory({
		type: "workflow",
		content: "Run the repository verification command",
		source: { sessionId: "session-1", entryId: "entry-1" },
	});
	store.setKeywords(memory.id, ["pnpm-check"]);
	assert.deepEqual(store.searchFts('"pnpm"').map((match) => match.memoryId), [memory.id]);
});

test("duplicate typed extraction identities reuse one Job", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const first = claimJob(store, "fingerprint-1");
	assert.equal(claimJob(store, "fingerprint-1").id, first.id);
});

test("schema v7 extraction APIs share the MemoryStore database", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const claimed = store.claimExtractionJob({
		sessionId: "session-1",
		branchId: "branch-1",
		startEntryId: "entry-1",
		endEntryId: "entry-5",
		startSequence: 1,
		endSequence: 5,
		mode: "automatic",
		contentFingerprint: "content-fingerprint",
		pipelineVersion: "memory-v2",
	});
	assert.equal(claimed.created, true);
	assert.equal(store.getExtractionJob(claimed.job.id)?.extractionKey, claimed.job.extractionKey);
});

test("project MemoryStore delegates reversible Capsule persistence on the same database", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const created = store.createCapsule({
		id: "cap-baseline", sessionId: "s1", branchId: "b1", mode: "range", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", startEntryId: "e1", endEntryId: "e2",
		startSequence: 0, endSequence: 1, content: "summary", contentFingerprint: "fingerprint",
		pipelineVersion: "capsule-v1", inputEstimatedTokens: 10, outputEstimatedTokens: 2, requiresReview: false,
		coverage: [{ entryId: "e1", sequence: 0 }, { entryId: "e2", sequence: 1 }],
		sources: [{ kind: "direct-entry", entryId: "e1", sequence: 0 }],
	});
	assert.equal(store.getCapsule(created.id)?.status, "generated");
	assert.equal(store.activateCapsule(created.id, "system", "activate").status, "active");
	assert.deepEqual(store.listActiveCapsules("s1", "b1").map((item) => item.id), [created.id]);
	assert.equal(store.deactivateCapsule(created.id, "user", "restore raw").status, "inactive");
	assert.deepEqual(store.listCapsuleActivationAudit(created.id).map((item) => item.eventType), ["activated", "deactivated"]);
	const global = createTestMemoryStore("global");
	t.after(() => global.close());
	assert.throws(() => global.listCapsules(), /project.*Capsule/iu);
});

test("accepting a project candidate creates active memory and closes the candidate", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const job = claimJob(store, "fingerprint-1");
	const fingerprint = candidateFingerprint("project", "technical_constraint", "Use pnpm");
	const [candidate] = store.insertJobMemoryCandidates(job.id, [{
		proposedType: "technical_constraint",
		proposedScope: "project",
		proposedAction: "create",
		content: "Use pnpm",
		normalizedFingerprint: fingerprint,
		confidence: 0.9,
		rationale: "The user confirmed it",
		sourceSessionId: "session-1",
		sourceEntryId: "entry-1",
		sourceExcerpt: "Use pnpm",
		expiresAt: "2026-08-29T00:00:00.000Z",
	}]);
	const memory = store.acceptProjectMemoryCandidate(candidate.id);
	assert.equal(memory.status, "active");
	assert.equal(store.getMemoryCandidate(candidate.id)?.status, "accepted");
	assert.deepEqual(store.listPendingCandidates(), []);
});

test("repeated candidate evidence becomes an occurrence on one pending candidate", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const firstJob = claimJob(store, "fingerprint-1", "entry-1");
	const secondJob = claimJob(store, "fingerprint-2", "entry-2");
	const normalizedFingerprint = candidateFingerprint("project", "workflow", "Run pnpm test");
	const base = {
		proposedType: "workflow" as const,
		proposedScope: "project" as const,
		proposedAction: "create" as const,
		content: "Run pnpm test",
		normalizedFingerprint,
		confidence: 0.8,
		rationale: "Verified workflow",
		sourceSessionId: "session-1",
		sourceExcerpt: "Run pnpm test",
		expiresAt: "2026-08-29T00:00:00.000Z",
	};
	store.insertJobMemoryCandidates(firstJob.id, [{ ...base, sourceEntryId: "entry-1" }]);
	store.insertJobMemoryCandidates(secondJob.id, [{ ...base, sourceEntryId: "entry-2" }]);
	const pending = store.listPendingCandidates();
	assert.equal(pending.length, 1);
	assert.deepEqual(pending[0].occurrences.map((item) => item.sourceEntryId), ["entry-2", "entry-1"]);
});

test("accepting a reinforce Candidate adds idempotent Evidence without mutating Memory", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const target = store.addMemory({
		type: "workflow",
		content: "Run pnpm test",
		source: { sessionId: "session-old", entryId: "entry-old" },
	});
	const job = store.claimExtractionJob({
		sessionId: "session-1",
		branchId: "main",
		startEntryId: "entry-1",
		endEntryId: "entry-1",
		startSequence: 1,
		endSequence: 1,
		mode: "manual-review",
		contentFingerprint: "reinforce-source",
		pipelineVersion: "memory-v2",
	}).job;
	const [candidate] = store.insertJobMemoryCandidates(job.id, [{
		proposedType: target.type,
		proposedScope: target.scope,
		proposedAction: "reinforce",
		targetMemoryId: target.id,
		content: target.content,
		normalizedFingerprint: `reinforce:${target.scope}:${target.id}`,
		confidence: 1,
		rationale: "Verified again",
		sourceSessionId: "session-1",
		sourceEntryId: "entry-1",
		sourceExcerpt: "tests pass",
		expiresAt: "2026-08-29T00:00:00.000Z",
	}]);
	const secondJob = store.claimExtractionJob({
		sessionId: "session-1", branchId: "main", startEntryId: "entry-2", endEntryId: "entry-2",
		startSequence: 2, endSequence: 2, mode: "manual-review",
		contentFingerprint: "reinforce-source-2", pipelineVersion: "memory-v2",
	}).job;
	store.insertJobMemoryCandidates(secondJob.id, [{
		proposedType: target.type, proposedScope: target.scope, proposedAction: "reinforce",
		targetMemoryId: target.id, content: target.content,
		normalizedFingerprint: `reinforce:${target.scope}:${target.id}`,
		confidence: 1, rationale: "Verified once more", sourceSessionId: "session-1",
		sourceEntryId: "entry-2", sourceExcerpt: "tests pass again", expiresAt: "2026-08-29T00:00:00.000Z",
	}]);
	assert.equal(candidate.extractionRunId, undefined);
	assert.equal(store.getMemoryCandidate(candidate.id)?.extractionJobId, secondJob.id);
	const before = store.getMemory(target.id);
	const accepted = store.acceptProjectMemoryCandidate(candidate.id);
	assert.deepEqual(accepted, before);
	assert.deepEqual(store.getMemory(target.id), before);
	assert.equal(store.listMemories().length, 1);
	assert.equal(store.getMemoryCandidate(candidate.id)?.acceptedMemoryId, target.id);
	assert.deepEqual(new Set(store.listMemoryEvidenceOccurrences(target.id).map((item) => item.sourceEntryId)), new Set(["entry-1", "entry-2"]));
	store.addMemoryEvidenceOccurrence({
		memoryId: target.id,
		extractionJobId: job.id,
		sourceSessionId: "session-1",
		sourceEntryId: "entry-1",
	});
	assert.equal(store.listMemoryEvidenceOccurrences(target.id).length, 2);
});

test("reinforce Candidates require an active target in the same store", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const target = store.addMemory({ type: "workflow", content: "Run tests", source: { sessionId: "s", entryId: "e" } });
	store.setStatus(target.id, "disabled");
	const job = store.claimExtractionJob({
		sessionId: "s", branchId: "main", startEntryId: "e", endEntryId: "e",
		startSequence: 0, endSequence: 0, mode: "manual-review",
		contentFingerprint: "disabled-target", pipelineVersion: "memory-v2",
	}).job;
	assert.throws(() => store.insertJobMemoryCandidates(job.id, [{
		proposedType: "workflow", proposedScope: "project", proposedAction: "reinforce",
		targetMemoryId: target.id, content: target.content, normalizedFingerprint: `reinforce:${target.id}`,
		confidence: 1, rationale: "again", sourceSessionId: "s", sourceEntryId: "e",
		sourceExcerpt: "source", expiresAt: "2026-08-29T00:00:00.000Z",
	}]), /active target/u);
});

test("ScopedMemoryStore accepts global reinforce without creating a duplicate", (t) => {
	const project = createTestMemoryStore("project");
	const global = createTestMemoryStore("global");
	const scoped = new ScopedMemoryStore({ project, global });
	t.after(() => { project.close(); global.close(); });
	const target = global.addMemory({ type: "workflow", content: "Run all tests", source: { sessionId: "s0", entryId: "e0" } });
	const job = project.claimExtractionJob({
		sessionId: "s", branchId: "main", startEntryId: "e1", endEntryId: "e1",
		startSequence: 0, endSequence: 0, mode: "manual-review",
		contentFingerprint: "global-reinforce", pipelineVersion: "memory-v2",
	}).job;
	const [candidate] = scoped.insertJobMemoryCandidates(job.id, [{
		proposedType: target.type, proposedScope: "global", proposedAction: "reinforce",
		targetMemoryId: target.id, content: target.content, normalizedFingerprint: `reinforce:global:${target.id}`,
		confidence: 1, rationale: "confirmed", sourceSessionId: "s", sourceEntryId: "e1",
		sourceExcerpt: "verified", expiresAt: "2026-08-29T00:00:00.000Z",
	}]);
	assert.deepEqual(scoped.acceptMemoryCandidate(candidate.id), target);
	assert.equal(global.listMemories().length, 1);
	assert.equal(global.listMemoryEvidenceOccurrences(target.id).length, 1);
	assert.equal(project.getMemoryCandidate(candidate.id)?.status, "accepted");
});
