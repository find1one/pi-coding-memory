import assert from "node:assert/strict";
import test from "node:test";
import {
	buildExtractionHistoryItem,
	extractionCompletionMessage,
	summarizeExtractionHistory,
	type ExtractionHistoryItem,
} from "../extensions/coding-memory/extraction/extraction-history.ts";
import type {
	ExtractionAttempt,
	ExtractionJob,
	ExtractionOperationCommit,
} from "../extensions/coding-memory/storage/extraction-store.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

const timestamp = "2026-07-30T02:26:22.610Z";

function job(overrides: Partial<ExtractionJob> = {}): ExtractionJob {
	return {
		id: "job-1",
		extractionKey: "key-1",
		sessionId: "session-1",
		branchId: "main",
		startEntryId: "entry-2",
		endEntryId: "entry-72",
		startSequence: 2,
		endSequence: 72,
		mode: "manual-review",
		contentFingerprint: "fingerprint",
		pipelineVersion: "memory-v2",
		status: "committed",
		createdAt: timestamp,
		updatedAt: timestamp,
		committedAt: timestamp,
		...overrides,
	};
}

function attempt(overrides: Partial<ExtractionAttempt> = {}): ExtractionAttempt {
	return {
		id: "attempt-1",
		jobId: "job-1",
		attemptNumber: 1,
		status: "llm-succeeded",
		startedAt: timestamp,
		completedAt: timestamp,
		...overrides,
	};
}

function operation(
	proposalIndex: number,
	resultKind: ExtractionOperationCommit["resultKind"],
	overrides: Partial<ExtractionOperationCommit> = {},
): ExtractionOperationCommit {
	return {
		operationId: `operation-${proposalIndex}`,
		proposalIndex,
		proposalFingerprint: `proposal-${proposalIndex}`,
		operationType: resultKind === "evidence" ? "reinforce" : resultKind === "ignored" || resultKind === "rejected" ? "ignore" : "create",
		resultKind,
		evidenceEntryIds: [`entry-${proposalIndex}`],
		...overrides,
	};
}

function history(input: {
	job?: ExtractionJob;
	operations?: readonly ExtractionOperationCommit[];
	available?: boolean;
} = {}): ExtractionHistoryItem {
	return buildExtractionHistoryItem({
		job: input.job ?? job({
			normalizedProposals: [
				{ action: "create", type: "workflow", scope: "project", content: "Run focused tests", evidenceEntryIds: ["entry-0"], confidence: 0.9, rationale: "Repeated" },
			],
		}),
		attempts: [attempt()],
		operations: input.operations ?? [operation(0, "active", { artifactId: "memory-1" })],
		resolveArtifact: (current) => current.artifactId
			? { kind: current.resultKind === "candidate" ? "candidate" : "memory", scope: "project", available: input.available ?? true }
			: undefined,
	});
}

test("history maps all typed result kinds to redacted bounded immutable previews", () => {
	const secret = "sk-123456789012345678901234";
	const proposals = [
		{ action: "create", type: "workflow", scope: "project", content: `保留 ${secret} 😀${"长".repeat(130)}`, evidenceEntryIds: ["entry-0"], confidence: 0.9, rationale: "durable" },
		{ action: "create", type: "general", scope: "global", content: "global preference", evidenceEntryIds: ["entry-1"], confidence: 0.7, rationale: "durable" },
		{ action: "reinforce", targetMemoryId: "memory-existing", evidenceEntryIds: ["entry-2"], rationale: "reinforced evidence" },
		{ action: "ignore", reason: "not durable", evidenceEntryIds: ["entry-3"] },
		{ action: "supersede", targetMemoryId: "memory-old", content: "replacement", evidenceEntryIds: ["entry-4"], rationale: "new fact" },
	];
	const item = buildExtractionHistoryItem({
		job: job({ normalizedProposals: proposals }),
		attempts: [attempt()],
		operations: [
			operation(0, "active", { artifactId: "memory-1" }),
			operation(1, "candidate", { artifactId: "candidate-1" }),
			operation(2, "evidence", { artifactId: "memory-existing", operationType: "reinforce" }),
			operation(3, "ignored"),
			operation(4, "rejected"),
		],
		resolveArtifact: (current) => current.artifactId
			? { kind: current.resultKind === "candidate" ? "candidate" : "memory", scope: current.proposalIndex === 1 ? "global" : "project", available: current.proposalIndex !== 2 }
			: undefined,
	});

	assert.deepEqual(item.counts, { active: 1, candidate: 1, evidence: 1, ignored: 1, rejected: 1 });
	assert.equal(item.outcome, "artifacts");
	assert.equal([...item.results[0]!.preview].length <= 120, true);
	assert.equal(item.results[0]!.preview.includes(secret), false);
	assert.equal(item.results[0]!.preview.includes("[REDACTED:openai_key]"), true);
	assert.deepEqual(item.results.map((result) => result.artifactKind), ["memory", "candidate", "memory", undefined, undefined]);
	assert.deepEqual(item.results.map((result) => result.artifactAvailable), [true, true, false, false, false]);
	assert.equal(item.results[3]!.preview, "not durable");
	assert.equal(item.results[4]!.preview, "replacement");
	assert.equal(Object.isFrozen(item), true);
	assert.equal(Object.isFrozen(item.results), true);
	assert.equal(Object.isFrozen(item.results[0]), true);
	assert.equal(Object.isFrozen(item.results[0]!.evidenceEntryIds), true);
});

test("history exposes exact decisions and only safe recovery proposal fields", () => {
	const item = buildExtractionHistoryItem({
		job: job({ normalizedProposals: [
			{
				action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
				evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
			},
			{
				action: "create", type: "workflow", scope: "project", content: "Run tests",
				evidenceEntryIds: ["missing"], confidence: 0.9, rationale: "invalid source",
			},
		] }),
		attempts: [attempt()],
		operations: [
			operation(0, "ignored", { decisionCode: "project-state" }),
			operation(1, "rejected", { decisionCode: "invalid-source" }),
		],
		resolveArtifact: () => undefined,
	});

	assert.deepEqual(item.results.map((result) => result.decisionCode), ["project-state", "invalid-source"]);
	assert.deepEqual(item.results.map((result) => result.proposalFingerprint), ["proposal-0", "proposal-1"]);
	assert.deepEqual(item.results.map((result) => result.recoverability), ["direct-candidate", "rebuild-candidate"]);
	assert.deepEqual(item.results.map((result) => result.copyable), [true, true]);
	assert.deepEqual(item.results[0]!.proposal, {
		action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
		confidence: 0.9, rationale: "state",
	});
	assert.equal("evidenceEntryIds" in (item.results[1]!.proposal ?? {}), false);
	assert.equal("targetMemoryId" in (item.results[1]!.proposal ?? {}), false);
	assert.equal(Object.isFrozen(item.results[0]!.proposal), true);
});

test("history withholds secret-bearing proposals even when a stored decision code is inconsistent", () => {
	const secret = "sk-123456789012345678901234";
	const item = buildExtractionHistoryItem({
		job: job({ normalizedProposals: [
			{
				action: "supersede", targetMemoryId: secret, content: `Replacement ${secret}`,
				evidenceEntryIds: ["entry-0"], rationale: `because ${secret}`,
			},
			{
				action: "create", type: "workflow", scope: "project", content: `Never expose ${secret}`,
				evidenceEntryIds: ["entry-1"], confidence: 0.8, rationale: "unsafe",
			},
			{
				action: "create", type: "workflow", scope: "project", content: "Safe proposal with unsafe lineage",
				evidenceEntryIds: ["entry-2"], confidence: 0.8, rationale: "unsafe evidence id",
			},
		] }),
		attempts: [attempt()],
		operations: [
			operation(0, "rejected", { decisionCode: "target-not-found" }),
			operation(1, "rejected", { decisionCode: "secret-detected" }),
			operation(2, "rejected", { decisionCode: "invalid-source", evidenceEntryIds: [secret] }),
		],
		resolveArtifact: () => undefined,
	});

	for (const result of item.results) {
		assert.equal(result.proposal, undefined);
		assert.equal(result.preview, "内容因安全检测已隐藏");
		assert.equal(result.recoverability, "blank-candidate");
		assert.equal(result.copyable, false);
		assert.deepEqual(result.evidenceEntryIds, []);
	}
	assert.equal(JSON.stringify(item).includes(secret), false);
	assert.equal(item.job.normalizedProposals, undefined);
});

test("confirmed Skip history is never recoverable or copyable", (t) => {
	const project = createTestMemoryStore("project");
	t.after(() => project.close());
	const committed = project.commitConfirmedSkip({
		identity: {
			sessionId: "session-skip", branchId: "main", startEntryId: "entry-1", endEntryId: "entry-3",
			startSequence: 1, endSequence: 3,
		},
		progress: {
			sessionId: "session-skip", branchId: "main", processedThroughEntryId: "entry-3",
			processedThroughSequence: 3, unprocessedTurnCount: 0, updatedAt: timestamp,
		},
	});
	const scoped = new ScopedMemoryStore({ project });
	const result = scoped.getExtractionHistoryItem(committed.id)?.results[0];

	assert.equal(result?.decisionCode, "confirmed-skip");
	assert.equal(result?.recoverability, "none");
	assert.equal(result?.copyable, false);
	assert.equal(result?.proposal, undefined);
});

test("legacy ignored complete creates still rebuild while meaningful Ignore previews remain copyable", () => {
	const item = buildExtractionHistoryItem({
		job: job({ normalizedProposals: [
			{ action: "ignore", reason: "not durable", evidenceEntryIds: ["entry-0"] },
			{ action: "create", type: "workflow", scope: "project", content: "Legacy proposal", evidenceEntryIds: ["entry-1"], confidence: 0.7, rationale: "legacy" },
			{ action: "create", type: "project_state", scope: "project", content: "Legacy complete create", evidenceEntryIds: ["entry-2"], confidence: 0.8, rationale: "legacy state" },
			{ action: "create", type: "workflow", scope: "project", content: "Already active", evidenceEntryIds: ["entry-3"], confidence: 1, rationale: "active" },
		] }),
		attempts: [attempt()],
		operations: [
			operation(0, "ignored"), operation(1, "rejected"), operation(2, "ignored"),
			operation(3, "active", { artifactId: "memory-3" }),
		],
		resolveArtifact: () => undefined,
	});

	assert.deepEqual(item.results.map((result) => result.recoverability), [
		"rebuild-candidate", "rebuild-candidate", "rebuild-candidate", "none",
	]);
	assert.deepEqual(item.results.map((result) => result.copyable), [true, true, true, false]);
	assert.deepEqual(item.results[0]!.proposal, { action: "ignore", reason: "not durable" });
});

test("target-only rejected results never expose authority and require a blank Candidate", () => {
	const targetMemoryId = "memory-private-target";
	const item = buildExtractionHistoryItem({
		job: job({ normalizedProposals: [
			{ action: "reinforce", targetMemoryId, evidenceEntryIds: ["entry-0"] },
		] }),
		attempts: [attempt()],
		operations: [operation(0, "rejected", { decisionCode: "target-not-found" })],
		resolveArtifact: () => undefined,
	});
	const result = item.results[0]!;

	assert.deepEqual(result.proposal, { action: "reinforce" });
	assert.equal(result.preview, "无可显示预览");
	assert.equal(result.recoverability, "blank-candidate");
	assert.equal(result.copyable, false);
	assert.equal(JSON.stringify(result).includes(targetMemoryId), false);
});

test("history derives in-progress, failed, skip, empty, and artifact outcomes", () => {
	assert.equal(history({ job: job({ status: "running", normalizedProposals: [{ action: "create", content: "hidden" }] }), operations: [] }).outcome, "in-progress");
	assert.equal(history({ job: job({ status: "failed", errorCategory: "timeout", errorMessage: "timed out" }), operations: [] }).outcome, "failed");
	assert.equal(history({ job: job({ pipelineVersion: "memory-skip-v1", normalizedProposals: [] }), operations: [operation(0, "ignored")] }).outcome, "skip");
	assert.equal(history({ job: job({ normalizedProposals: [] }), operations: [] }).outcome, "empty");
	assert.equal(history().outcome, "artifacts");
});

test("history degrades malformed or missing proposals without dumping arbitrary objects", () => {
	const item = history({
		job: job({ normalizedProposals: [
			{ nested: { secret: "must-not-render" } },
			{ action: "delete", content: "malformed content must not render" },
		] }),
		operations: [
			operation(0, "active", { artifactId: "memory-1" }),
			operation(1, "rejected"),
			operation(9, "rejected"),
		],
	});
	assert.deepEqual(item.results.map((result) => result.preview), ["无可显示预览", "无可显示预览", "无可显示预览"]);
	assert.deepEqual(item.results.map((result) => result.recoverability), ["none", "blank-candidate", "blank-candidate"]);
	assert.deepEqual(item.results.map((result) => result.copyable), [false, false, false]);
	assert.equal(item.results.some((result) => result.preview.includes("must-not-render")), false);
	assert.equal(item.results.some((result) => result.preview.includes("malformed content")), false);
});

test("summaries deduplicate operation IDs and completion messages distinguish empty and mixed results", () => {
	const first = history();
	const duplicate = history({
		job: job({ id: "job-2" }),
		operations: [operation(0, "active", { artifactId: "memory-2" })],
	});
	const mixed = history({
		job: job({ id: "job-3", normalizedProposals: [
			{ action: "ignore", reason: "ephemeral", evidenceEntryIds: ["entry-0"] },
			{ action: "ignore", reason: "invalid", evidenceEntryIds: ["entry-1"] },
		] }),
		operations: [
			operation(10, "ignored", { operationId: "ignored-1", proposalIndex: 0 }),
			operation(11, "rejected", { operationId: "rejected-1", proposalIndex: 1 }),
		],
	});
	const counts = summarizeExtractionHistory([first, duplicate, mixed]);
	assert.deepEqual(counts, { active: 1, candidate: 0, evidence: 0, ignored: 1, rejected: 1 });
	assert.equal(extractionCompletionMessage(counts, 3), "整理完成：Active 1 · Ignored 1 · Rejected 1");
	assert.equal(extractionCompletionMessage({ active: 0, candidate: 0, evidence: 0, ignored: 0, rejected: 0 }, 0), "整理完成：未发现适合长期保存的信息");
	assert.equal(Object.isFrozen(counts), true);
});

test("Scoped Store builds history and resolves project, global, and missing artifacts without mutation", (t) => {
	const project = createTestMemoryStore("project");
	const global = createTestMemoryStore("global");
	t.after(() => { project.close(); global.close(); });
	const projectMemory = project.addMemory({ type: "workflow", content: "Project artifact", source: {} });
	const globalMemory = global.addMemory({ type: "general", content: "Global artifact", source: {} });
	const claimed = project.claimExtractionJob({
		sessionId: "session-history", branchId: "main", startEntryId: "entry-1", endEntryId: "entry-3",
		startSequence: 1, endSequence: 3, mode: "manual-review", contentFingerprint: "history", pipelineVersion: "memory-v2",
	}).job;
	const running = project.startExtractionAttempt(claimed.id);
	project.finishExtractionAttempt(running.id, { status: "llm-succeeded" });
	project.saveGeneratedExtractionProposals(claimed.id, [
		{ action: "create", type: "workflow", scope: "project", content: "Project artifact", evidenceEntryIds: ["entry-1"], confidence: 1, rationale: "durable" },
		{ action: "reinforce", targetMemoryId: globalMemory.id, evidenceEntryIds: ["entry-2"], rationale: "global evidence" },
		{ action: "create", type: "general", scope: "global", content: "Missing candidate", evidenceEntryIds: ["entry-3"], confidence: 0.8, rationale: "review" },
		{ action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI", evidenceEntryIds: ["entry-3"], confidence: 0.8, rationale: "state" },
	]);
	project.commitExtractionJob({
		jobId: claimed.id,
		progress: {
			sessionId: "session-history", branchId: "main", processedThroughEntryId: "entry-3",
			processedThroughSequence: 3, unprocessedTurnCount: 0, updatedAt: timestamp,
		},
		operations: [
			operation(0, "active", { operationId: "scoped-project", artifactId: projectMemory.id }),
			operation(1, "evidence", { operationId: "scoped-global", artifactId: globalMemory.id, operationType: "reinforce" }),
			operation(2, "candidate", { operationId: "scoped-missing", artifactId: "candidate-missing" }),
			operation(3, "ignored", { operationId: "scoped-ignored", decisionCode: "project-state" }),
		],
	});
	const scoped = new ScopedMemoryStore({ project, global });
	const before = {
		project: project.listMemories().length,
		global: global.listMemories().length,
		candidates: project.listPendingCandidates().length,
	};
	const items = scoped.listExtractionHistory();
	assert.equal(items.length, 1);
	assert.deepEqual(items[0]!.results.map((result) => [result.artifactScope, result.artifactAvailable]), [
		["project", true], ["global", true], ["global", false], [undefined, false],
	]);
	assert.deepEqual(items[0]!.results[3], {
		proposalIndex: 3,
		operationId: "scoped-ignored",
		proposalFingerprint: "proposal-3",
		resultKind: "ignored",
		operationType: "ignore",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			confidence: 0.8, rationale: "state",
		},
		recoverability: "direct-candidate",
		copyable: true,
		artifactAvailable: false,
		preview: "Nebula uses FastAPI",
		evidenceEntryIds: ["entry-3"],
	});
	assert.equal(scoped.getExtractionHistoryItem(claimed.id)?.job.id, claimed.id);
	assert.deepEqual({
		project: project.listMemories().length,
		global: global.listMemories().length,
		candidates: project.listPendingCandidates().length,
	}, before);
});
