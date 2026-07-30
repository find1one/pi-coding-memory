import assert from "node:assert/strict";
import test from "node:test";
import {
	buildCandidateSnapshot,
	buildMemorySnapshot,
	buildOperationPreview,
	classifyMemoryChangeRisk,
	normalizeOperationForCreator,
	parseMemoryManagementOperation,
	type MemoryManagementOperation,
} from "../extensions/coding-memory/management/memory-change-set.ts";
import type { MemoryCandidate, MemoryRecord } from "../extensions/coding-memory/memory-store.ts";

const source = { sessionId: "session-1", entryId: "entry-1" };

const validOperations: readonly MemoryManagementOperation[] = [
	{ kind: "create-memory", scope: "project", type: "workflow", content: "Run tests", source },
	{
		kind: "propose-candidate", scope: "project", type: "workflow", content: "Run tests",
		rationale: "User requested a lasting preference", source,
	},
	{ kind: "edit-memory", scope: "project", memoryId: "memory-1", content: "Run all tests" },
	{ kind: "set-pinned", scope: "project", memoryId: "memory-1", pinned: true },
	{ kind: "set-status", scope: "project", memoryId: "memory-1", status: "disabled" },
	{ kind: "move-memory", scope: "project", memoryId: "memory-1" },
	{ kind: "accept-candidate", candidateId: "candidate-1" },
	{ kind: "ignore-candidate", candidateId: "candidate-1", reason: "Not durable" },
	{
		kind: "supersede-memory", scope: "project", memoryId: "memory-1",
		replacement: { type: "workflow", content: "Run all tests", source },
	},
	{ kind: "delete-memory", scope: "project", memoryId: "memory-1" },
	{ kind: "deactivate-capsule", capsuleId: "capsule-1" },
	{ kind: "regenerate-capsule", capsuleId: "capsule-1" },
	{ kind: "set-keywords", scope: "project", memoryId: "memory-1", keywords: ["managed"] },
	{ kind: "edit-candidate", candidateId: "candidate-1", patch: { content: "Edited" } },
	{
		kind: "replace-memory", scope: "project", memoryId: "memory-1",
		replacementScope: "project", replacementMemoryId: "memory-2",
	},
	{
		kind: "recover-history-result", jobId: "job-1", operationId: "operation-1",
		proposalFingerprint: "proposal-fingerprint-1", content: "Nebula uses FastAPI",
		type: "architecture_decision", scope: "project",
	},
];

const memory: MemoryRecord = {
	id: "memory-1",
	type: "workflow",
	content: "Run tests",
	status: "active",
	pinned: false,
	repositoryPath: "/workspace/example",
	branch: "main",
	sourceSessionId: "session-1",
	sourceEntryId: "entry-1",
	createdBy: "user",
	createdAt: "2026-07-29T09:00:00.000Z",
	updatedAt: "2026-07-29T10:00:00.000Z",
	keywords: ["test", "workflow"],
	scope: "project",
};

const candidate: MemoryCandidate = {
	id: "candidate-1",
	extractionJobId: "job-1",
	proposedType: "workflow",
	proposedScope: "project",
	proposedAction: "create",
	content: "Run all tests",
	normalizedFingerprint: "fingerprint",
	confidence: 0.9,
	rationale: "Durable workflow",
	sourceSessionId: "session-1",
	sourceEntryId: "entry-1",
	sourceExcerpt: "Please remember",
	status: "pending",
	createdAt: "2026-07-29T09:30:00.000Z",
	updatedAt: "2026-07-29T10:01:00.000Z",
	expiresAt: "2026-08-05T10:01:00.000Z",
	occurrences: [],
};

test("parses the closed union of Memory management operations", () => {
	for (const operation of validOperations) assert.deepEqual(parseMemoryManagementOperation(operation), operation);
	assert.throws(() => parseMemoryManagementOperation({ ...validOperations[2], surprise: true }), /unexpected field/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "raw-sql", sql: "DELETE FROM memories" }), /unknown operation/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "edit-memory", scope: "project", memoryId: " ", content: "x" }), /memory id/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "create-memory", scope: "workspace", type: "workflow", content: "x", source }), /scope/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "create-memory", scope: "project", type: "secret", content: "x", source }), /memory type/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "set-status", scope: "project", memoryId: "memory-1", status: "superseded" }), /status/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "create-memory", scope: "project", type: "workflow", content: " ", source }), /content/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "create-memory", scope: "project", type: "workflow", content: "x", pinned: "yes", source }), /pinned/iu);
	assert.throws(() => parseMemoryManagementOperation({ kind: "edit-candidate", candidateId: "candidate-1", patch: {} }), /at least one field/iu);
});

test("artifact snapshots use stable canonical hashes and concurrency-relevant versions", () => {
	const first = buildMemorySnapshot(memory);
	const reordered = buildMemorySnapshot({ ...memory, keywords: ["workflow", "test"] });
	assert.equal(first.artifactKind, "memory");
	assert.equal(first.artifactId, memory.id);
	assert.equal(first.scope, "project");
	assert.equal(first.version, Date.parse(memory.updatedAt));
	assert.equal(first.hash, reordered.hash);
	assert.notEqual(first.hash, buildMemorySnapshot({ ...memory, pinned: true }).hash);
	assert.notEqual(first.hash, buildMemorySnapshot({ ...memory, content: "Changed" }).hash);
	assert.equal(Object.isFrozen(first.value), true);

	const candidateSnapshot = buildCandidateSnapshot(candidate);
	assert.equal(candidateSnapshot.artifactKind, "candidate");
	assert.equal(candidateSnapshot.version, Date.parse(candidate.updatedAt));
	assert.notEqual(candidateSnapshot.hash, buildCandidateSnapshot({
		...candidate,
		occurrences: [{
			id: "occurrence-1", candidateId: candidate.id, extractionJobId: "job-1",
			sourceSessionId: "session-1", sourceEntryId: "entry-2", sourceExcerpt: "Again",
			createdAt: candidate.updatedAt, expiresAt: candidate.expiresAt,
		}],
	}).hash);
	assert.throws(() => buildMemorySnapshot({ ...memory, updatedAt: "invalid" }), /timestamp|version/iu);
});

test("risk classification upgrades dangerous, global, Capsule, and bulk operations", () => {
	assert.equal(classifyMemoryChangeRisk([validOperations[2]], [buildMemorySnapshot(memory)]), "normal");
	assert.equal(classifyMemoryChangeRisk([validOperations[0]], []), "normal");
	assert.equal(classifyMemoryChangeRisk([{ ...validOperations[0], scope: "global" } as MemoryManagementOperation], []), "strong");
	for (const index of [5, 8, 9, 10, 11]) {
		assert.equal(classifyMemoryChangeRisk([validOperations[index]], []), "strong");
	}
	assert.equal(classifyMemoryChangeRisk([validOperations[2], validOperations[3]], [buildMemorySnapshot(memory)]), "strong");
	assert.equal(classifyMemoryChangeRisk([validOperations[6]], [buildCandidateSnapshot({ ...candidate, proposedScope: "global" })]), "strong");
});

test("Memory LLM creation becomes a Candidate proposal and previews stay structured", () => {
	const normalized = normalizeOperationForCreator(validOperations[0], "memory-llm");
	assert.deepEqual(normalized, {
		kind: "propose-candidate",
		scope: "project",
		type: "workflow",
		content: "Run tests",
		rationale: "Proposed from the memory management conversation",
		source,
	});
	assert.deepEqual(normalizeOperationForCreator(validOperations[0], "manual-ui"), validOperations[0]);
	const preview = buildOperationPreview(validOperations[2], buildMemorySnapshot(memory));
	assert.equal(preview.operationKind, "edit-memory");
	assert.match(preview.summary, /Edit.*memory-1/iu);
	assert.deepEqual(preview.before, buildMemorySnapshot(memory).value);
	assert.deepEqual(preview.after, { ...buildMemorySnapshot(memory).value, content: "Run all tests" });
	assert.equal(Object.isFrozen(preview.after), true);
});

test("recover-history-result is closed, Candidate-only, and normally risky in either scope", () => {
	const operation = parseMemoryManagementOperation({
		kind: "recover-history-result",
		jobId: "job-1",
		operationId: "op-1",
		proposalFingerprint: "fp-1",
		content: "Nebula uses FastAPI",
		type: "architecture_decision",
		scope: "project",
	});
	assert.equal(operation.kind, "recover-history-result");
	assert.throws(() => parseMemoryManagementOperation({ ...operation, evidenceEntryIds: ["entry-1"] }), /unexpected/iu);
	assert.throws(() => parseMemoryManagementOperation({ ...operation, targetMemoryId: "memory-1" }), /unexpected/iu);
	assert.throws(() => parseMemoryManagementOperation({ ...operation, confidence: 0.9 }), /unexpected/iu);
	const preview = buildOperationPreview(operation);
	assert.equal(preview.summary, "Recover Ignored/Rejected result as project Candidate");
	assert.deepEqual(preview.after, {
		content: "Nebula uses FastAPI",
		proposedScope: "project",
		proposedType: "architecture_decision",
		status: "pending",
	});
	assert.equal(classifyMemoryChangeRisk([operation], []), "normal");
	assert.equal(classifyMemoryChangeRisk([{ ...operation, scope: "global" }], []), "normal");
	assert.deepEqual(normalizeOperationForCreator(operation, "memory-llm"), operation);
});
