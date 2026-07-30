import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import type { ExtractionTask } from "../extensions/coding-memory/domain/task-types.ts";
import {
	buildHistoryResultRecoveryDraft,
	resolveHistoryResultRecovery,
} from "../extensions/coding-memory/extraction/history-result-recovery.ts";
import { ExtractionRunner } from "../extensions/coding-memory/extraction/extraction-runner.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { buildWorkflowDiagnostics } from "../extensions/coding-memory/workflow/workflow-diagnostics.ts";
import type { ExtractionAttempt, ExtractionJob } from "../extensions/coding-memory/storage/extraction-store.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

const job: ExtractionJob = {
	id: "job", extractionKey: "key", sessionId: "s1", branchId: "main",
	startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
	mode: "automatic", contentFingerprint: "fp", pipelineVersion: "memory-v2", status: "failed",
	errorCategory: "llm-failed", errorMessage: "token=abcdefghijklmnopqrstuvwxyz123456",
	createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:01:00.000Z",
};

const attempt: ExtractionAttempt = {
	id: "attempt", jobId: "job", attemptNumber: 1, status: "interrupted",
	errorCategory: "cancelled", errorMessage: "Bearer abcdefghijklmnopqrstuvwxyz123456",
	startedAt: "2026-07-29T00:00:00.000Z", completedAt: "2026-07-29T00:01:00.000Z",
};

function capsule(id: string, status: SessionCapsule["status"], coverage: SessionCapsule["memoryCoverage"]): SessionCapsule {
	return {
		id, sessionId: "s1", branchId: "main", mode: "range", reason: coverage === "pending" ? "emergency" : "normal",
		sourceQuality: "raw", memoryCoverage: coverage, status,
		startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
		contentFingerprint: `fp-${id}`, pipelineVersion: "capsule-v1", inputEstimatedTokens: 10, outputEstimatedTokens: 2,
		requiresReview: coverage === "pending", createdAt: "2026-07-29T00:00:00.000Z",
		coverage: [], sources: [], ...(status === "failed" ? { errorCategory: "provider", errorMessage: "sk-abcdefghijklmnopqrstuvwxyz" } : {}),
	};
}

test("workflow diagnostics unify bounded task, extraction, Capsule, and fallback state", () => {
	const diagnostics = buildWorkflowDiagnostics({
		scheduler: {
			state: "shutting-down",
			tasks: Array.from({ length: 60 }, (_, index) => ({
				id: `task-${index}`, type: "extraction" as const, status: "queued" as const,
				mode: "automatic" as const, trigger: "periodic" as const,
				range: { sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e2", startSequence: 0, endSequence: 1 },
			})),
		},
		progress: { sessionId: "s1", branchId: "main", processedThroughEntryId: "e2", processedThroughSequence: 1, unprocessedTurnCount: 1, updatedAt: "2026-07-29T00:00:00.000Z" },
		latestJob: job,
		latestAttempts: Array.from({ length: 30 }, () => attempt),
		capsules: [capsule("healthy", "active", "complete"), capsule("failed", "failed", "complete"), capsule("pending", "active", "pending")],
		fallback: { code: "emergency-authorization-required", taskId: "task-1" },
		activeCount: 3,
		candidateCount: 2,
	});
	assert.equal(diagnostics.scheduler.state, "shutting-down");
	assert.equal(diagnostics.scheduler.tasks.length, 50);
	assert.equal(diagnostics.latestAttempts.length, 20);
	assert.deepEqual(diagnostics.capsules.map((item) => item.id), ["failed", "pending"]);
	assert.deepEqual(diagnostics.actionableReasons, ["extraction-failed", "attempt-interrupted", "capsule-failed", "emergency-memory-pending", "emergency-authorization-required"]);
	assert.doesNotMatch(JSON.stringify(diagnostics), /token=abcdefghijklmnopqrstuvwxyz|Bearer abcdefghijklmnopqrstuvwxyz|sk-abcdefghijklmnopqrstuvwxyz/u);
	assert.equal(Object.isFrozen(diagnostics), true);
	assert.equal(Object.isFrozen(diagnostics.scheduler.tasks), true);
});

function extractionBranch() {
	const entries: SessionEntry[] = [
		{ type: "message", id: "e1", parentId: null, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: "Nebula uses FastAPI. Prefer concise answers.", timestamp: 1 } },
		{ type: "message", id: "e2", parentId: "e1", timestamp: "2026-07-29T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "Understood." }], api: "test", provider: "test", model: "test", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 } as never },
	];
	return indexSessionBranch({ sessionId: "workflow-recovery", branchId: "root", entries });
}

test("automatic Ignore can be confirmed through Candidate acceptance without rewriting its source operation", async (t) => {
	const project = createTestMemoryStore();
	const global = createTestMemoryStore("global");
	const store = new ScopedMemoryStore({ project, global });
	const lock = new SerialMemoryMutationLock();
	const branch = extractionBranch();
	const runner = new ExtractionRunner({
		store,
		getBranch: () => branch,
		selectActiveMemories: () => store.listMemories("active"),
		extract: async () => ({ proposals: [
			{
				action: "create", type: "workflow", scope: "global", content: "Prefer concise answers",
				evidenceEntryIds: ["e1"], confidence: 0.98, rationale: "explicit preference",
			},
			{
				action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
				evidenceEntryIds: ["e1"], confidence: 0.95, rationale: "current project state",
			},
		], rejects: [] }),
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		pipelineVersion: "memory-v2",
		projectPath: "/workspace/example",
		candidateTtlDays: 7,
		mutationLock: lock,
	});
	t.after(() => { project.close(); global.close(); });
	const task: ExtractionTask = {
		id: "workflow-history-recovery", type: "extraction", status: "queued", mode: "automatic", trigger: "manual",
		range: { sessionId: branch.sessionId, branchId: branch.branchId, startEntryId: "e1", endEntryId: "e2", startSequence: 0, endSequence: 1 },
	};

	const extracted = await runner.run(task, new AbortController().signal);
	assert.equal(extracted.status, "committed");
	const history = store.getExtractionHistoryItem(extracted.jobId)!;
	assert.deepEqual(history.counts, { active: 0, candidate: 1, evidence: 0, ignored: 1, rejected: 0 });
	const ignored = history.results.find((result) => result.resultKind === "ignored")!;
	const sourceOperation = project.listExtractionOperations(history.job.id)
		.find((operation) => operation.operationId === ignored.operationId)!;
	assert.equal(sourceOperation.artifactId, undefined);
	assert.equal(sourceOperation.decisionCode, "project-state");

	let changeId = 0;
	let operationId = 0;
	const coordinator = new MemoryMutationCoordinator({
		store, lock,
		createChangeSetId: () => `workflow-change-${++changeId}`,
		createOperationId: () => `workflow-managed-${++operationId}`,
	});
	const source = resolveHistoryResultRecovery(store, history.job.id, ignored.operationId);
	const recovery = buildHistoryResultRecoveryDraft(source, {});
	const recoveryChange = coordinator.createDraft([{
		kind: "recover-history-result",
		jobId: recovery.jobId,
		operationId: recovery.operationId,
		proposalFingerprint: recovery.proposalFingerprint,
		content: recovery.content,
		type: recovery.type,
		scope: recovery.scope,
	}], "manual-ui");
	coordinator.requestConfirmation(recoveryChange.id, "manual-ui");
	assert.equal((await coordinator.commit(recoveryChange.id, { level: "normal", actor: "user" })).status, "committed");

	const recoveredCandidate = project.listPendingCandidates().find((candidate) => candidate.content === recovery.content)!;
	assert.equal(recoveredCandidate.extractionJobId, history.job.id);
	assert.equal(project.listMemories().some((memory) => memory.content === recoveredCandidate.content), false);
	assert.deepEqual(project.listExtractionOperations(history.job.id).find((operation) => operation.operationId === ignored.operationId), sourceOperation);

	const accept = coordinator.createDraft([{ kind: "accept-candidate", candidateId: recoveredCandidate.id }], "manual-ui");
	coordinator.requestConfirmation(accept.id, "manual-ui");
	assert.equal((await coordinator.commit(accept.id, { level: "normal", actor: "user" })).status, "committed");
	assert.equal(project.getMemoryCandidate(recoveredCandidate.id)?.status, "accepted");
	assert.equal(project.listActiveMemories().some((memory) => memory.content === recoveredCandidate.content), true);
	assert.deepEqual(project.listExtractionOperations(history.job.id).find((operation) => operation.operationId === ignored.operationId), sourceOperation);
});
