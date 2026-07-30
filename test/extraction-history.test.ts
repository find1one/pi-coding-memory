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

test("history derives in-progress, failed, skip, empty, and artifact outcomes", () => {
	assert.equal(history({ job: job({ status: "running", normalizedProposals: [{ action: "create", content: "hidden" }] }), operations: [] }).outcome, "in-progress");
	assert.equal(history({ job: job({ status: "failed", errorCategory: "timeout", errorMessage: "timed out" }), operations: [] }).outcome, "failed");
	assert.equal(history({ job: job({ pipelineVersion: "memory-skip-v1", normalizedProposals: [] }), operations: [operation(0, "ignored")] }).outcome, "skip");
	assert.equal(history({ job: job({ normalizedProposals: [] }), operations: [] }).outcome, "empty");
	assert.equal(history().outcome, "artifacts");
});

test("history degrades malformed or missing proposals without dumping arbitrary objects", () => {
	const item = history({
		job: job({ normalizedProposals: [{ nested: { secret: "must-not-render" } }] }),
		operations: [operation(0, "active", { artifactId: "memory-1" }), operation(9, "rejected")],
	});
	assert.deepEqual(item.results.map((result) => result.preview), ["无可显示预览", "无可显示预览"]);
	assert.equal(item.results.some((result) => result.preview.includes("must-not-render")), false);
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
		["project", true], ["global", true], ["global", false],
	]);
	assert.equal(scoped.getExtractionHistoryItem(claimed.id)?.job.id, claimed.id);
	assert.deepEqual({
		project: project.listMemories().length,
		global: global.listMemories().length,
		candidates: project.listPendingCandidates().length,
	}, before);
});
