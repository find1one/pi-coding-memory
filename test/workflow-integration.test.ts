import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkflowDiagnostics } from "../extensions/coding-memory/workflow/workflow-diagnostics.ts";
import type { ExtractionAttempt, ExtractionJob } from "../extensions/coding-memory/storage/extraction-store.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";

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
