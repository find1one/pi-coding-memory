import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { createTestMemoryStore } from "./helpers.ts";

const identity = {
	sessionId: "s1",
	branchId: "main",
	startEntryId: "e1",
	endEntryId: "e4",
	startSequence: 0,
	endSequence: 3,
};

const progress: ExtractionProgress = {
	sessionId: "s1",
	branchId: "main",
	processedThroughEntryId: "e4",
	processedThroughSequence: 3,
	unprocessedTurnCount: 1,
	updatedAt: "2026-07-29T00:00:00.000Z",
};

test("confirmed Skip commits a content-free idempotent Job and Operation without an Attempt", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const first = store.commitConfirmedSkip({ identity, progress });
	assert.equal(first.status, "committed");
	assert.equal(first.mode, "manual-review");
	assert.equal(first.pipelineVersion, "memory-skip-v1");
	assert.deepEqual(first.normalizedProposals, []);
	assert.deepEqual(store.listExtractionAttempts(first.id), []);
	assert.equal(store.listExtractionOperations(first.id)[0]?.decisionCode, "confirmed-skip");
	assert.equal(store.getExtractionProgress("s1", "main")?.processedThroughEntryId, "e4");
	const replay = store.commitConfirmedSkip({ identity, progress });
	assert.equal(replay.id, first.id);
	assert.equal(replay.status, "committed");
});

test("confirmed Skip rejects mismatched progress and rolls back its newly claimed Job", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	assert.throws(() => store.commitConfirmedSkip({
		identity,
		progress: { ...progress, branchId: "other" },
	}), /identity mismatch/u);
	assert.equal(store.getExtractionProgress("s1", "main"), undefined);
	assert.equal(store.listRecentExtractionJobs().length, 0);
});

test("confirmed Skip audit never stores caller message content", (t) => {
	const store = createTestMemoryStore();
	t.after(() => store.close());
	const secret = "user-body-must-not-be-stored";
	store.commitConfirmedSkip({ identity, progress });
	assert.equal(JSON.stringify(store.listRecentExtractionJobs()).includes(secret), false);
	assert.equal(JSON.stringify(store.listExtractionOperations()).includes(secret), false);
});
