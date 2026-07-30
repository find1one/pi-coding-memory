import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import type { ExtractionTask } from "../extensions/coding-memory/domain/task-types.ts";
import { ExtractionRunner } from "../extensions/coding-memory/extraction/extraction-runner.ts";
import { SerialMemoryMutationLock, type MemoryMutationLock } from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { extractionProposalFingerprint } from "../extensions/coding-memory/storage/extraction-store.ts";
import { MemoryTaskScheduler } from "../extensions/coding-memory/workflow/task-scheduler.ts";
import { createTestMemoryStore } from "./helpers.ts";

function branch() {
	const entries: SessionEntry[] = [
		{ type: "message", id: "e1", parentId: null, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: "Always run npm test", timestamp: 1 } },
		{ type: "message", id: "e2", parentId: "e1", timestamp: "2026-07-29T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "Running tests." }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 } as never },
		{ type: "message", id: "e3", parentId: "e2", timestamp: "2026-07-29T00:00:00.000Z", message: { role: "toolResult", toolCallId: "c1", toolName: "npm-test", content: [{ type: "text", text: "all tests pass" }], isError: false, timestamp: 1 } as never },
		{ type: "message", id: "e4", parentId: "e3", timestamp: "2026-07-29T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "Tests pass." }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 } as never },
	];
	return indexSessionBranch({ sessionId: "s1", branchId: "main", entries });
}

function task(mode: ExtractionTask["mode"] = "automatic"): ExtractionTask {
	return { id: `task-${mode}`, type: "extraction", status: "queued", mode, trigger: "manual", range: {
		sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
	} };
}

function fixture(
	extract: ConstructorParameters<typeof ExtractionRunner>[0]["extract"],
	mutationLock?: MemoryMutationLock,
) {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	const runner = new ExtractionRunner({
		store,
		getBranch: () => branch(),
		selectActiveMemories: () => store.listMemories("active"),
		extract,
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		pipelineVersion: "memory-v2",
		projectPath: "/workspace/example",
		candidateTtlDays: 7,
		mutationLock,
	});
	return { project, store, runner };
}

test("Extraction performs LLM work outside the shared lock and serializes its commit", async (t) => {
	const lock = new SerialMemoryMutationLock();
	let release!: () => void;
	let blocked!: () => void;
	const blockerEntered = new Promise<void>((resolve) => { blocked = resolve; });
	const blockerGate = new Promise<void>((resolve) => { release = resolve; });
	const blocker = lock.runExclusive(async () => { blocked(); await blockerGate; });
	await blockerEntered;
	let extracted!: () => void;
	const extractionFinished = new Promise<void>((resolve) => { extracted = resolve; });
	const { project, runner } = fixture(async () => {
		extracted();
		return { proposals: [{
			action: "create", type: "workflow", scope: "project", content: "Run tests",
			evidenceEntryIds: ["e1", "e3"], confidence: 0.99, rationale: "explicit and verified",
		}], rejects: [] };
	}, lock);
	t.after(() => project.close());
	const running = runner.run(task(), new AbortController().signal);
	await extractionFinished;
	await Promise.resolve();
	assert.equal(project.listMemories().length, 0);
	release();
	await blocker;
	assert.equal((await running).status, "committed");
	assert.equal(project.listMemories().length, 1);
});

test("Extraction cancelled while waiting for the shared lock never enters commit", async (t) => {
	const lock = new SerialMemoryMutationLock();
	let release!: () => void;
	let blocked!: () => void;
	const blockerEntered = new Promise<void>((resolve) => { blocked = resolve; });
	const blocker = lock.runExclusive(async () => {
		blocked();
		await new Promise<void>((resolve) => { release = resolve; });
	});
	await blockerEntered;
	let extracted!: () => void;
	const extractionFinished = new Promise<void>((resolve) => { extracted = resolve; });
	const { project, runner } = fixture(async () => {
		extracted();
		return { proposals: [{
			action: "create", type: "workflow", scope: "project", content: "Run tests",
			evidenceEntryIds: ["e1", "e3"], confidence: 0.99, rationale: "explicit and verified",
		}], rejects: [] };
	}, lock);
	t.after(() => project.close());
	const controller = new AbortController();
	const running = runner.run(task(), controller.signal);
	await extractionFinished;
	controller.abort(new Error("cancelled-before-commit-lock"));
	release();
	await blocker;
	await assert.rejects(running, /cancelled-before-commit-lock|aborted/iu);
	assert.equal(project.listMemories().length, 0);
	assert.equal(project.getExtractionProgress("s1", "main"), undefined);
});

test("first run commits Active Memory and progress; identical replay skips LLM and effects", async (t) => {
	let calls = 0;
	const { project, runner } = fixture(async () => {
		calls += 1;
		return { proposals: [{ action: "create", type: "workflow", scope: "project", content: "Always run npm test", evidenceEntryIds: ["e1", "e3"], confidence: 0.95, rationale: "explicit and verified" }], rejects: [] };
	});
	t.after(() => project.close());
	const first = await runner.run(task(), new AbortController().signal);
	assert.equal(first.status, "committed");
	assert.equal(first.reused, false);
	assert.equal(project.listMemories().at(0)?.content, "Always run npm test");
	assert.equal(project.getExtractionProgress("s1", "main")?.processedThroughSequence, 3);
	const replay = await runner.run({ ...task(), id: "replay" }, new AbortController().signal);
	assert.equal(replay.reused, true);
	assert.equal(calls, 1);
	assert.equal(project.listMemories().length, 1);
});

test("Extraction persists exact Policy decision codes for ignored and rejected results", async (t) => {
	const proposals = [
		{
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			evidenceEntryIds: ["e1"], confidence: 0.9, rationale: "current project state",
		},
		{
			action: "create", type: "workflow", scope: "project", content: "Run missing verification",
			evidenceEntryIds: ["missing"], confidence: 0.9, rationale: "invalid source",
		},
	] as const;
	const { project, runner } = fixture(async () => ({ proposals, rejects: [] }));
	t.after(() => project.close());
	const result = await runner.run(task(), new AbortController().signal);
	assert.equal(result.status, "committed");
	assert.deepEqual(project.listExtractionOperations(result.jobId).map((operation) => ({
		resultKind: operation.resultKind,
		decisionCode: operation.decisionCode,
		proposalFingerprint: operation.proposalFingerprint,
	})), [
		{ resultKind: "ignored", decisionCode: "project-state", proposalFingerprint: extractionProposalFingerprint(proposals[0]) },
		{ resultKind: "rejected", decisionCode: "invalid-source", proposalFingerprint: extractionProposalFingerprint(proposals[1]) },
	]);
});

test("manual review and candidate-only overlap create Candidates instead of Active Memory", async (t) => {
	for (const [mode, selected] of [["manual-review", undefined], ["automatic", new Set(["e1"])] ] as const) {
		const { project, runner } = fixture(async () => ({ proposals: [{ action: "create", type: "technical_constraint", scope: "project", content: "Use npm", evidenceEntryIds: ["e1"], confidence: 0.99, rationale: "explicit" }], rejects: [] }));
		t.after(() => project.close());
		const result = await runner.run(task(mode), new AbortController().signal, selected);
		assert.equal(result.status, "committed");
		assert.equal(project.listMemories().length, 0);
		assert.equal(project.listPendingCandidates().length, 1);
	}
});

test("Scheduler manual upgrade is read at the Runner commit gate", async (t) => {
	let release!: () => void;
	let started!: () => void;
	const startedPromise = new Promise<void>((resolve) => { started = resolve; });
	const releasePromise = new Promise<void>((resolve) => { release = resolve; });
	const { project, runner } = fixture(async () => {
		started();
		await releasePromise;
		return { proposals: [{ action: "create", type: "technical_constraint", scope: "project", content: "Use npm", evidenceEntryIds: ["e1"], confidence: 0.99, rationale: "explicit" }], rejects: [] };
	});
	t.after(() => project.close());
	const scheduler = new MemoryTaskScheduler(async (scheduled, control) => {
		assert.equal(scheduled.type, "extraction");
		return runner.runScheduled(scheduled as ExtractionTask, control);
	});
	const automatic = scheduler.enqueue(task("automatic"));
	await startedPromise;
	const manual = scheduler.enqueue({ ...task("manual-review"), id: "manual-upgrade" });
	release();
	assert.equal((await automatic).status, "completed");
	assert.equal((await manual).status, "completed");
	assert.equal(project.listMemories().length, 0);
	assert.equal(project.listPendingCandidates().length, 1);
	await scheduler.shutdown();
});

test("generated Job recovery commits without another LLM Attempt", async (t) => {
	let calls = 0;
	const { project, runner } = fixture(async () => {
		calls += 1;
		return { proposals: [], rejects: [] };
	});
	t.after(() => project.close());
	const original = project.commitExtractionResult.bind(project);
	project.commitExtractionResult = (() => { throw new Error("commit-fault"); }) as typeof project.commitExtractionResult;
	await assert.rejects(() => runner.run(task(), new AbortController().signal), /commit-fault/u);
	assert.equal(project.getExtractionProgress("s1", "main"), undefined);
	assert.equal(project.listExtractionAttempts(project.claimExtractionJob({
		sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
		mode: "automatic", contentFingerprint: ExtractionRunner.contentFingerprint(branch().entries), pipelineVersion: "memory-v2",
	}).job.id).length, 1);
	project.commitExtractionResult = original;
	const recovered = await runner.run(task(), new AbortController().signal);
	assert.equal(recovered.status, "committed");
	assert.equal(recovered.recovered, true);
	assert.equal(calls, 1);
});

test("restart interrupts an incomplete running Attempt before retrying", async (t) => {
	let calls = 0;
	const { project, runner } = fixture(async () => {
		calls += 1;
		return { proposals: [], rejects: [] };
	});
	t.after(() => project.close());
	const job = project.claimExtractionJob({
		sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
		mode: "automatic", contentFingerprint: ExtractionRunner.contentFingerprint(branch().entries), pipelineVersion: "memory-v2",
	}).job;
	project.startExtractionAttempt(job.id, { provider: "stale", model: "old" });
	const result = await runner.run(task(), new AbortController().signal);
	assert.equal(result.status, "committed");
	assert.equal(calls, 1);
	assert.deepEqual(project.listExtractionAttempts(job.id).map((attempt) => attempt.status), ["interrupted", "llm-succeeded"]);
});

test("interrupted LLM records Attempt failure and never advances progress", async (t) => {
	const { project, runner } = fixture(async (_bundle, signal) => {
		signal.throwIfAborted();
		throw new Error("token sk-test-secret");
	});
	t.after(() => project.close());
	const controller = new AbortController();
	controller.abort();
	const result = await runner.run(task(), controller.signal);
	assert.equal(result.status, "cancelled");
	assert.equal(project.getExtractionProgress("s1", "main"), undefined);
	const job = project.claimExtractionJob({
		sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3,
		mode: "automatic", contentFingerprint: ExtractionRunner.contentFingerprint(branch().entries), pipelineVersion: "memory-v2",
	}).job;
	assert.equal(job.status, "failed");
	assert.doesNotMatch(job.errorMessage ?? "", /sk-test-secret/u);
});
