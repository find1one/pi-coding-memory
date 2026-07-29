import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionAttempt, ExtractionJob } from "../extensions/coding-memory/storage/extraction-store.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";
import { buildManagerRows, managerFooter, type MemoryWorkflowDiagnostics, visibleMemoryAssistantTranscript } from "../extensions/coding-memory/memory-manager-model.ts";
import {
	capsuleDetailMarkdown,
	capsuleListMarkdown,
	capsuleRawRecoveryPreview,
	extractionDiagnosticMarkdown,
	managerListMarkdown,
	memoryAssistantMarkdown,
} from "../extensions/coding-memory/memory-manager-markdown.ts";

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

test("manager exposes a bounded recoverable Memory Assistant chat page", () => {
	const transcript = Array.from({ length: 15 }, (_value, index) => ({
		role: index % 2 === 0 ? "user" as const : "assistant" as const,
		text: `message-${index}`,
	}));
	assert.equal(visibleMemoryAssistantTranscript(transcript).length, 12);
	const markdown = memoryAssistantMarkdown({ transcript, available: true, working: true });
	assert.doesNotMatch(markdown, /message-0/u);
	assert.match(markdown, /message\\-14/u);
	assert.match(markdown, /当前管理窗口内/u);
	assert.match(markdown, /正在处理/u);
	assert.match(managerFooter(100)[0], /C 对话/u);
	const unavailable = memoryAssistantMarkdown({ transcript: [], available: false });
	assert.match(unavailable, /没有可用模型/u);
	assert.match(unavailable, /Esc.*列表式管理/u);
});

test("Capsule manager markdown exposes state, lineage, and reversible raw recovery", () => {
	const capsule: SessionCapsule = {
		id: "cap-1", sessionId: "s1", branchId: "b1", mode: "range", reason: "normal",
		sourceQuality: "summary-derived", memoryCoverage: "complete", status: "active",
		startEntryId: "e1", endEntryId: "e3", startSequence: 1, endSequence: 3,
		content: "SAFE_SUMMARY", contentFingerprint: "fingerprint", pipelineVersion: "capsule-v1",
		modelProvider: "test", modelId: "model", inputEstimatedTokens: 120, outputEstimatedTokens: 24,
		requiresReview: false, createdAt: "2026-07-29T00:00:00.000Z",
		coverage: [{ entryId: "e1", sequence: 1 }, { entryId: "e2", sequence: 2 }, { entryId: "e3", sequence: 3 }],
		sources: [{ kind: "direct-entry", entryId: "e1", sequence: 1 }, { kind: "included-capsule", capsuleId: "old-cap" }],
	};
	const list = capsuleListMarkdown([capsule]);
	assert.match(list, /cap\\-1.*active.*summary-derived/iu);
	assert.doesNotMatch(list, /SAFE_SUMMARY/u);
	const detail = capsuleDetailMarkdown(capsule);
	assert.match(detail, /e1.*e3.*3.*120.*24/su);
	assert.match(detail, /direct-entry.*e1.*included-capsule.*old\\-cap/su);
	assert.match(detail, /停用.*恢复原始上下文/u);
	const preview = capsuleRawRecoveryPreview(capsule);
	assert.match(preview, /3 条.*e1.*e3.*不会删除/su);
	const emergency: SessionCapsule = {
		...capsule, id: "emergency-1", reason: "emergency", sourceQuality: "raw",
		memoryCoverage: "pending", requiresReview: true, recoveredAt: undefined,
	};
	assert.match(capsuleListMarkdown([emergency]), /EMERGENCY.*memory-pending.*review-required/su);
	assert.match(capsuleDetailMarkdown(emergency), /emergency.*Memory coverage：.*pending.*需要复核：.*是/su);
	const recovered = { ...emergency, memoryCoverage: "complete" as const, recoveredAt: "2026-07-29T01:00:00.000Z" };
	assert.match(capsuleListMarkdown([recovered]), /EMERGENCY.*recovered/su);
	assert.match(capsuleDetailMarkdown(recovered), /补提取完成/u);
});
