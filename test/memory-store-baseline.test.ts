import assert from "node:assert/strict";
import test from "node:test";
import { candidateFingerprint } from "../extensions/coding-memory/candidate-consolidator.ts";
import { createTestMemoryStore } from "./helpers.ts";

function startRun(store: ReturnType<typeof createTestMemoryStore>, fingerprint: string) {
	return store.startExtractionRun({
		sessionId: "session-1",
		sourceEntryId: "entry-1",
		turnFingerprint: fingerprint,
		gateScore: 2,
		gateReasons: ["baseline"],
		status: "running",
	});
}

test("fresh stores migrate to schema v7", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	assert.equal(store.getSchemaVersion(), 7);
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

test("duplicate extraction fingerprints are ignored", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	assert.ok(startRun(store, "fingerprint-1"));
	assert.equal(startRun(store, "fingerprint-1"), undefined);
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

test("accepting a project candidate creates active memory and closes the candidate", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const run = startRun(store, "fingerprint-1");
	assert.ok(run);
	const fingerprint = candidateFingerprint("project", "technical_constraint", "Use pnpm");
	const [candidate] = store.insertMemoryCandidates(run.id, [{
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
	const firstRun = startRun(store, "fingerprint-1");
	const secondRun = startRun(store, "fingerprint-2");
	assert.ok(firstRun);
	assert.ok(secondRun);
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
	store.insertMemoryCandidates(firstRun.id, [{ ...base, sourceEntryId: "entry-1" }]);
	store.insertMemoryCandidates(secondRun.id, [{ ...base, sourceEntryId: "entry-2" }]);
	const pending = store.listPendingCandidates();
	assert.equal(pending.length, 1);
	assert.deepEqual(pending[0].occurrences.map((item) => item.sourceEntryId), ["entry-2", "entry-1"]);
});
