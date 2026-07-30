import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionAttempt, ExtractionJob } from "../extensions/coding-memory/storage/extraction-store.ts";
import {
	buildExtractionHistoryItem,
	type ExtractionHistoryItem,
} from "../extensions/coding-memory/extraction/extraction-history.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";
import { buildManagerRows, managerFooter, type MemoryWorkflowDiagnostics, visibleMemoryAssistantTranscript } from "../extensions/coding-memory/memory-manager-model.ts";
import {
	capsuleDetailMarkdown,
	capsuleListMarkdown,
	capsuleRawRecoveryPreview,
	extractionDiagnosticMarkdown,
	extractionHistoryDetailMarkdown,
	extractionHistoryListMarkdown,
	extractionHistoryResultMarkdown,
	managerListMarkdown,
	memoryAssistantMarkdown,
} from "../extensions/coding-memory/memory-manager-markdown.ts";

function recoverableHistoryResult(overrides: Partial<ExtractionHistoryItem["results"][number]> = {}): ExtractionHistoryItem["results"][number] {
	return {
		proposalIndex: 4,
		operationId: "operation-recovery",
		proposalFingerprint: "proposal-recovery",
		resultKind: "ignored",
		operationType: "ignore",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			confidence: 0.9, rationale: "project state",
		},
		recoverability: "direct-candidate",
		copyable: true,
		artifactAvailable: false,
		preview: "Nebula uses FastAPI",
		evidenceEntryIds: ["entry-must-not-render"],
		...overrides,
	};
}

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

function historyItem(overrides: Partial<ExtractionJob> = {}): ExtractionHistoryItem {
	const currentJob: ExtractionJob = {
		...job,
		status: "committed",
		mode: "manual-review",
		errorCategory: undefined,
		errorMessage: undefined,
		normalizedProposals: [{
			action: "create", type: "workflow", scope: "project", content: "Run npm test before release",
			evidenceEntryIds: ["e1"], confidence: 0.9, rationale: "durable workflow",
		}],
		committedAt: "2026-07-29T00:01:00.000Z",
		...overrides,
	};
	return buildExtractionHistoryItem({
		job: currentJob,
		attempts: currentJob.status === "failed" ? [attempt] : [{ ...attempt, status: "llm-succeeded", errorCategory: undefined, errorMessage: undefined }],
		operations: currentJob.status === "committed" && currentJob.pipelineVersion !== "memory-skip-v1"
			? [{
				operationId: `operation-${currentJob.id}`, proposalIndex: 0, proposalFingerprint: "proposal",
				operationType: "create", resultKind: "active", artifactId: "memory-1", evidenceEntryIds: ["e1"],
			}]
			: currentJob.pipelineVersion === "memory-skip-v1"
				? [{
					operationId: `operation-${currentJob.id}`, proposalIndex: 0, proposalFingerprint: "skip",
					operationType: "ignore", resultKind: "ignored", evidenceEntryIds: [],
				}]
				: [],
		resolveArtifact: (operation) => operation.artifactId ? { kind: "memory", scope: "project", available: true } : undefined,
	});
}

test("workflow diagnostics create an actionable manager row for a failed Job", () => {
	const rows = buildManagerRows({ items: [], candidates: [], diagnostics, filter: "all", query: "" });
	assert.equal(rows[0]?.kind, "diagnostic");
	assert.equal(rows[0]?.key, "workflow:latest");
});

test("history replaces duplicate workflow diagnostics and appears as a selectable home row", () => {
	const latest = historyItem({ status: "failed", normalizedProposals: undefined });
	const rows = buildManagerRows({ items: [], candidates: [], diagnostics, history: [latest], filter: "all", query: "" });
	assert.equal(rows[0]?.kind, "history");
	assert.equal(rows[0]?.key, "workflow:history");
	assert.equal(rows.some((row) => row.kind === "diagnostic"), false);
	const markdown = managerListMarkdown({
		rows, selectedIndex: 0, projectCount: 0, globalCount: 0, pendingCount: 0,
		autoExtractionEnabled: true, tokenBudget: 2000, diagnostics, filter: "all", query: "", totalItemCount: 0,
	});
	assert.match(markdown, /最近整理/u);
	assert.match(markdown, /整理失败/u);
});

test("history list is bounded to twenty and detail explains artifacts, empty results, retries, and Skip", () => {
	const items = Array.from({ length: 21 }, (_value, index) => historyItem({
		id: `job-${index + 1}`, startSequence: index * 2, endSequence: index * 2 + 1,
	}));
	const list = extractionHistoryListMarkdown(items, 0);
	assert.match(list, /整理历史 · 最近 20 次/u);
	assert.match(list, /0 → 1/u);
	assert.doesNotMatch(list, /40 → 41/u);
	const detail = extractionHistoryDetailMarkdown(items[0]!, 0);
	assert.match(detail, /整理详情/u);
	assert.match(detail, /Active 1 · Candidate 0 · Evidence 0/u);
	assert.match(detail, /Run npm test before release/u);
	assert.match(detail, /Attempt 1.*llm\\-succeeded/u);

	const empty = buildExtractionHistoryItem({
		job: { ...job, status: "committed", normalizedProposals: [], committedAt: job.updatedAt },
		attempts: [{ ...attempt, status: "llm-succeeded", errorCategory: undefined, errorMessage: undefined }],
		operations: [], resolveArtifact: () => undefined,
	});
	assert.match(extractionHistoryDetailMarkdown(empty, 0), /Memory LLM 未提出适合长期保存的内容/u);
	const retried = buildExtractionHistoryItem({
		job: { ...job, status: "committed", normalizedProposals: [], committedAt: job.updatedAt },
		attempts: [attempt, { ...attempt, id: "att-2", attemptNumber: 2, status: "llm-succeeded", errorCategory: undefined, errorMessage: undefined }],
		operations: [], resolveArtifact: () => undefined,
	});
	const retryDetail = extractionHistoryDetailMarkdown(retried, 0);
	assert.match(retryDetail, /Attempt 1.*failed/u);
	assert.match(retryDetail, /Attempt 2.*llm\\-succeeded/u);
	const skipped = historyItem({ pipelineVersion: "memory-skip-v1", normalizedProposals: [] });
	assert.match(extractionHistoryListMarkdown([skipped], 0), /已确认跳过/u);
});

test("history result page renders safe recovery and copy actions", () => {
	const markdown = extractionHistoryResultMarkdown(recoverableHistoryResult(), 0);
	assert.match(markdown, /整理结果 · Ignored/u);
	assert.match(markdown, /Nebula uses FastAPI/u);
	assert.match(markdown, /原因：.*project-state/u);
	assert.match(markdown, /> \*\*转为 Candidate\*\*/u);
	assert.match(markdown, /复制内容/u);
	assert.match(markdown, /返回/u);
	assert.doesNotMatch(markdown, /Evidence Entry IDs|entry-must-not-render|target|authority/iu);
});

test("history result page renders legacy, rejected, and secret states without unsafe actions", () => {
	const legacy = extractionHistoryResultMarkdown(recoverableHistoryResult({
		resultKind: "rejected", decisionCode: undefined, recoverability: "rebuild-candidate",
	}), 0);
	assert.match(legacy, /整理结果 · Rejected/u);
	assert.match(legacy, /旧记录未保存精确原因/u);
	assert.match(legacy, /基于此内容新建 Candidate/u);

	const secret = extractionHistoryResultMarkdown(recoverableHistoryResult({
		resultKind: "rejected", decisionCode: "secret-detected", proposal: undefined,
		recoverability: "blank-candidate", copyable: false, preview: "内容因安全检测已隐藏",
	}), 0);
	assert.match(secret, /新建空白 Candidate/u);
	assert.doesNotMatch(secret, /复制内容|sk-/u);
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
