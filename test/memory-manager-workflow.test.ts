import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionAttempt, ExtractionJob } from "../extensions/coding-memory/storage/extraction-store.ts";
import { buildManagerRows, type MemoryWorkflowDiagnostics } from "../extensions/coding-memory/memory-manager-model.ts";
import { extractionDiagnosticMarkdown, managerListMarkdown } from "../extensions/coding-memory/memory-manager-markdown.ts";

const progress: ExtractionProgress = {
	sessionId: "s1", branchId: "root", processedThroughEntryId: "e4", processedThroughSequence: 3,
	unprocessedTurnCount: 2, updatedAt: "2026-07-29T00:00:00.000Z",
};

const job: ExtractionJob = {
	id: "job-1", extractionKey: "key", sessionId: "s1", branchId: "root", startEntryId: "e1", endEntryId: "e4",
	startSequence: 0, endSequence: 3, mode: "automatic", contentFingerprint: "fp", pipelineVersion: "memory-v2",
	status: "failed", errorCategory: "llm-failed", errorMessage: "provider unavailable",
	createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:01:00.000Z",
};

const attempt: ExtractionAttempt = {
	id: "att-1", jobId: "job-1", attemptNumber: 1, status: "failed", errorCategory: "llm-failed",
	errorMessage: "provider unavailable", startedAt: "2026-07-29T00:00:00.000Z", completedAt: "2026-07-29T00:01:00.000Z",
};

const diagnostics: MemoryWorkflowDiagnostics = {
	progress, latestJob: job, latestAttempts: [attempt], activeCount: 4, candidateCount: 2,
};

test("workflow diagnostics create an actionable manager row for a failed Job", () => {
	const rows = buildManagerRows({ items: [], candidates: [], diagnostics, filter: "all", query: "" });
	assert.equal(rows[0]?.kind, "diagnostic");
	assert.equal(rows[0]?.key, "workflow:latest");
});

test("manager markdown reports Progress, Job, Attempt, Active, and Candidate state", () => {
	const list = managerListMarkdown({
		rows: [], selectedIndex: 0, projectCount: 4, globalCount: 0, pendingCount: 2,
		autoExtractionEnabled: true, tokenBudget: 2000, diagnostics, filter: "all", query: "", totalItemCount: 4,
	});
	assert.match(list, /五回合自动整理：.*开启/u);
	assert.match(list, /Cursor：.*e4.*sequence 3/u);
	assert.match(list, /待处理回合：.*2/u);
	assert.match(list, /Active：.*4.*Candidate：.*2/u);
	const detail = extractionDiagnosticMarkdown(diagnostics);
	assert.match(detail, /Job：.*failed/u);
	assert.match(detail, /Attempt：.*1/u);
	assert.match(detail, /provider unavailable/u);
	assert.doesNotMatch(detail, /随回答生成|回答摘要/u);
});
