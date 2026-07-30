import assert from "node:assert/strict";
import test from "node:test";
import {
	buildHistoryResultRecoveryDraft,
	resolveHistoryResultRecovery,
} from "../extensions/coding-memory/extraction/history-result-recovery.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { selectMemories } from "../extensions/coding-memory/retrieval.ts";
import { createHistoryResultFixture, memoryFixture } from "./helpers.ts";

test("pinned memories sort before higher-scoring unpinned memories", () => {
	const pinned = memoryFixture({ id: "mem-pinned", pinned: true, content: "Pinned rule", keywords: [] });
	const keyword = memoryFixture({ id: "mem-keyword", content: "Use pnpm", keywords: ["pnpm"] });
	const result = selectMemories({ memories: [keyword, pinned], ftsMatches: [], prompt: "pnpm" });
	assert.deepEqual(result.items.map((item) => item.memory.id), ["mem-pinned", "mem-keyword"]);
});

test("memories without a recall reason are excluded", () => {
	const result = selectMemories({
		memories: [memoryFixture({ keywords: [], pinned: false })],
		ftsMatches: [],
		prompt: "unrelated prompt",
	});
	assert.deepEqual(result.items, []);
	assert.equal(result.candidateCount, 0);
});

test("token budget omits oversized candidates", () => {
	const compact = memoryFixture({ id: "mem-compact", pinned: true, content: "short" });
	const oversized = memoryFixture({ id: "mem-large", pinned: true, content: "x".repeat(500) });
	const result = selectMemories({ memories: [compact, oversized], ftsMatches: [], prompt: "", tokenBudget: 50 });
	assert.deepEqual(result.items.map((item) => item.memory.id), [compact.id]);
	assert.equal(result.omittedCount, 1);
});

test("equal candidates use updated time and id as deterministic tie-breakers", () => {
	const older = memoryFixture({ id: "mem-z", pinned: true, updatedAt: "2026-07-28T00:00:00.000Z" });
	const newerB = memoryFixture({ id: "mem-b", pinned: true, updatedAt: "2026-07-29T00:00:00.000Z" });
	const newerA = memoryFixture({ id: "mem-a", pinned: true, updatedAt: "2026-07-29T00:00:00.000Z" });
	const result = selectMemories({ memories: [older, newerB, newerA], ftsMatches: [], prompt: "" });
	assert.deepEqual(result.items.map((item) => item.memory.id), ["mem-a", "mem-b", "mem-z"]);
});

test("recovered history stays outside Retrieval until its Candidate is accepted", async (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	const coordinator = new MemoryMutationCoordinator({ store: value.store, lock: new SerialMemoryMutationLock() });
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const recovery = buildHistoryResultRecoveryDraft(source, {});
	const draft = coordinator.createDraft([{
		kind: "recover-history-result",
		jobId: recovery.jobId,
		operationId: recovery.operationId,
		proposalFingerprint: recovery.proposalFingerprint,
		content: recovery.content,
		type: recovery.type,
		scope: recovery.scope,
	}], "manual-ui");
	coordinator.requestConfirmation(draft.id, "manual-ui");
	assert.equal((await coordinator.commit(draft.id, { level: "normal", actor: "user" })).status, "committed");
	assert.equal(value.project.listActiveMemories().length, 0);
	assert.deepEqual(selectMemories({
		memories: value.project.listActiveMemories(),
		ftsMatches: value.project.searchFts("Nebula FastAPI"),
		prompt: "Nebula FastAPI",
	}).items, []);

	const candidate = value.project.listPendingCandidates()[0]!;
	const acceptance = coordinator.createDraft([{ kind: "accept-candidate", candidateId: candidate.id }], "manual-ui");
	coordinator.requestConfirmation(acceptance.id, "manual-ui");
	assert.equal((await coordinator.commit(acceptance.id, { level: "normal", actor: "user" })).status, "committed");
	const selected = selectMemories({
		memories: value.project.listActiveMemories(),
		ftsMatches: value.project.searchFts("Nebula FastAPI"),
		prompt: "Nebula FastAPI",
	});
	assert.equal(selected.items.some((item) => item.memory.content === "Nebula uses FastAPI"), true);
});
