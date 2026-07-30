import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexSessionBranch, type SessionBranchIndex } from "../extensions/coding-memory/domain/session-turns.ts";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionTask } from "../extensions/coding-memory/domain/task-types.ts";
import { ExtractionRunner } from "../extensions/coding-memory/extraction/extraction-runner.ts";
import { MemoryExtractorOutputError } from "../extensions/coding-memory/extraction/memory-extractor.ts";
import type { EvidenceBundle } from "../extensions/coding-memory/extraction/evidence-bundle.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";
import {
	rebuildExtractionTasks,
	RecoveryTaskError,
	type SchedulerTaskControl,
} from "../extensions/coding-memory/workflow/task-scheduler.ts";

function assistant(id: string, parentId: string, text: string): SessionEntry {
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
		},
	} as SessionEntry;
}

function branch(turnCount = 4): SessionBranchIndex {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let turn = 1; turn <= turnCount; turn += 1) {
		const userId = `u${turn}`;
		entries.push({ type: "message", id: userId, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
		const answerId = `a${turn}`;
		entries.push(assistant(answerId, userId, `answer ${turn}`));
		parentId = answerId;
	}
	return indexSessionBranch({ sessionId: "s1", branchId: "main", entries });
}

function task(turnCount = 4): ExtractionTask {
	return {
		id: "root", type: "extraction", status: "queued", mode: "automatic", trigger: "periodic",
		range: { sessionId: "s1", branchId: "main", startEntryId: "u1", endEntryId: `a${turnCount}`, startSequence: 0, endSequence: turnCount * 2 - 1 },
	};
}

function fixture(extract: (bundle: EvidenceBundle, signal: AbortSignal) => Promise<{ proposals: []; rejects: [] }>, turnCount = 4) {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	const currentBranch = branch(turnCount);
	const runner = new ExtractionRunner({
		store, getBranch: () => currentBranch, selectActiveMemories: () => [], extract,
		now: () => new Date("2026-07-29T00:00:00.000Z"), pipelineVersion: "memory-v2",
		projectPath: "/workspace/example",
	});
	return { project, store, runner, branch: currentBranch };
}

function bundleRange(bundle: EvidenceBundle): string {
	return `${bundle.range.startEntryId}-${bundle.range.endEntryId}`;
}

test("transient failure retries once on the same Job and then commits", async (t) => {
	let calls = 0;
	const f = fixture(async () => {
		calls += 1;
		if (calls === 1) throw new Error("provider temporarily unavailable");
		return { proposals: [], rejects: [] };
	});
	t.after(() => f.project.close());
	const result = await f.runner.runWithRecovery(task(), AbortSignal.timeout(1_000));
	assert.equal(result.status, "committed");
	assert.equal(calls, 2);
	const jobs = f.project.listRecentExtractionJobs();
	assert.equal(jobs.length, 1);
	assert.deepEqual(result.committedJobIds, [jobs[0]!.id]);
	assert.equal(Object.isFrozen(result.committedJobIds), true);
	assert.equal(jobs[0].status, "committed");
	assert.deepEqual(f.project.listExtractionAttempts(jobs[0].id).map((attempt) => attempt.status), ["failed", "llm-succeeded"]);
	assert.equal(f.project.getExtractionProgress("s1", "main")?.processedThroughSequence, 7);
});

test("malformed output and abort are terminal and never consume the transient retry", async (t) => {
	let calls = 0;
	const invalid = fixture(async () => {
		calls += 1;
		throw new MemoryExtractorOutputError("malformed-json", "invalid output");
	});
	t.after(() => invalid.project.close());
	assert.equal((await invalid.runner.runWithRecovery(task(), AbortSignal.timeout(1_000))).status, "failed");
	assert.equal(calls, 1);
	assert.equal(invalid.project.listExtractionAttempts(invalid.project.listRecentExtractionJobs()[0].id).length, 1);
	const controller = new AbortController();
	controller.abort(new Error("stop"));
	assert.equal((await invalid.runner.runWithRecovery(task(), controller.signal)).status, "cancelled");
	assert.equal(calls, 1);
});

test("a four-turn batch failing twice splits into two committed whole-turn child Jobs", async (t) => {
	const observed: string[] = [];
	const f = fixture(async (bundle) => {
		const range = bundleRange(bundle);
		observed.push(range);
		if (range === "u1-a4") throw new Error("batch too large");
		return { proposals: [], rejects: [] };
	});
	t.after(() => f.project.close());
	const result = await f.runner.runWithRecovery(task(), AbortSignal.timeout(1_000));
	assert.equal(result.status, "committed");
	assert.deepEqual(observed, ["u1-a4", "u1-a4", "u1-a2", "u3-a4"]);
	assert.deepEqual(result.committedRanges.map((range) => [range.startEntryId, range.endEntryId]), [["u1", "a2"], ["u3", "a4"]]);
	assert.deepEqual(result.committedJobIds, f.project.listRecentExtractionJobs()
		.filter((job) => job.status === "committed")
		.sort((left, right) => left.startSequence - right.startSequence)
		.map((job) => job.id));
	assert.equal(f.project.getExtractionProgress("s1", "main")?.processedThroughEntryId, "a4");
	assert.deepEqual(f.project.listRecentExtractionJobs().map((job) => job.status).sort(), ["committed", "committed", "failed"]);
});

test("odd turn ranges split with the larger complete-turn side on the left", async (t) => {
	const observed: string[] = [];
	const f = fixture(async (bundle) => {
		const range = bundleRange(bundle);
		observed.push(range);
		if (range === "u1-a5") throw new Error("batch too large");
		return { proposals: [], rejects: [] };
	}, 5);
	t.after(() => f.project.close());
	assert.equal((await f.runner.runWithRecovery(task(5), AbortSignal.timeout(1_000))).status, "committed");
	assert.deepEqual(observed, ["u1-a5", "u1-a5", "u1-a3", "u4-a5"]);
});

test("successful left prefix remains committed when the suffix recursively fails", async (t) => {
	const observed: string[] = [];
	const f = fixture(async (bundle) => {
		const range = bundleRange(bundle);
		observed.push(range);
		if (range === "u1-a2") return { proposals: [], rejects: [] };
		throw new Error(`cannot extract ${range}`);
	});
	t.after(() => f.project.close());
	const result = await f.runner.runWithRecovery(task(), AbortSignal.timeout(1_000));
	assert.equal(result.status, "partial");
	assert.equal(result.code, "partial-extraction");
	assert.deepEqual(result.committedRanges.map((range) => [range.startEntryId, range.endEntryId]), [["u1", "a2"]]);
	assert.deepEqual(result.committedJobIds, f.project.listRecentExtractionJobs()
		.filter((job) => job.status === "committed")
		.map((job) => job.id));
	assert.deepEqual([result.failedRange?.startEntryId, result.failedRange?.endEntryId], ["u3", "a3"]);
	assert.equal(f.project.getExtractionProgress("s1", "main")?.processedThroughEntryId, "a2");
	assert.equal(observed.includes("u4-a4"), false);
});

test("scheduled partial recovery settles its Capsule barrier with an explicit code", async (t) => {
	const f = fixture(async (bundle) => {
		if (bundleRange(bundle) === "u1-a2") return { proposals: [], rejects: [] };
		throw new Error("suffix unavailable");
	});
	t.after(() => f.project.close());
	let commitDepth = 0;
	const control: SchedulerTaskControl = {
		signal: AbortSignal.timeout(1_000),
		candidateOnlyRanges: () => [],
		enterCommitGate: () => { commitDepth += 1; },
		leaveCommitGate: () => { commitDepth -= 1; },
	};
	const scheduled = await f.runner.runScheduled(task(), control);
	const committedIds = f.project.listRecentExtractionJobs().filter((job) => job.status === "committed").map((job) => job.id);
	assert.deepEqual(scheduled, {
		taskId: "root", status: "completed", code: "partial-extraction",
		committedJobIds: committedIds, operationCount: 0,
	});
	assert.equal(Object.isFrozen(scheduled.committedJobIds), true);
	assert.equal(commitDepth, 0);
	assert.equal(f.project.getExtractionProgress("s1", "main")?.processedThroughEntryId, "a2");
});

test("commit faults are terminal for recovery and do not call the LLM again", async (t) => {
	let calls = 0;
	const f = fixture(async () => { calls += 1; return { proposals: [], rejects: [] }; });
	t.after(() => f.project.close());
	const original = f.project.commitExtractionResult.bind(f.project);
	f.project.commitExtractionResult = (() => { throw new Error("commit-fault"); }) as typeof f.project.commitExtractionResult;
	const result = await f.runner.runWithRecovery(task(), AbortSignal.timeout(1_000));
	f.project.commitExtractionResult = original;
	assert.equal(result.status, "failed");
	assert.equal(result.code, "extraction-failed");
	assert.deepEqual(result.committedJobIds, []);
	assert.equal(calls, 1);
	assert.equal(f.project.getExtractionProgress("s1", "main"), undefined);
});

test("terminal left-prefix failure never invokes any right sibling or advances cursor", async (t) => {
	const observed: string[] = [];
	const f = fixture(async (bundle) => { observed.push(bundleRange(bundle)); throw new Error("always fails"); });
	t.after(() => f.project.close());
	const result = await f.runner.runWithRecovery(task(), AbortSignal.timeout(1_000));
	assert.equal(result.status, "failed");
	assert.equal(f.project.getExtractionProgress("s1", "main"), undefined);
	assert.equal(observed.includes("u3-a4"), false);
	assert.equal(observed.includes("u2-a2"), false);
	assert.deepEqual(observed, ["u1-a4", "u1-a4", "u1-a2", "u1-a2", "u1-a1", "u1-a1"]);
});

test("Store discovers bounded recoverable jobs for only one Session branch", async (t) => {
	const f = fixture(async () => ({ proposals: [], rejects: [] }));
	t.after(() => f.project.close());
	await f.runner.run(task(), AbortSignal.timeout(1_000));
	const identity = (id: string, start: number, end: number, branchId = "main") => ({
		sessionId: "s1", branchId, startEntryId: id, endEntryId: id,
		startSequence: start, endSequence: end, mode: "automatic" as const,
		contentFingerprint: `fp-${id}`, pipelineVersion: "memory-v2",
	});
	const pending = f.project.claimExtractionJob(identity("p", 8, 8)).job;
	const running = f.project.claimExtractionJob(identity("r", 9, 9)).job;
	f.project.startExtractionAttempt(running.id);
	const failed = f.project.claimExtractionJob(identity("f", 10, 10)).job;
	const failedAttempt = f.project.startExtractionAttempt(failed.id);
	f.project.finishExtractionAttempt(failedAttempt.id, { status: "failed", errorCategory: "llm-failed", redactedError: "failed" });
	const generated = f.project.claimExtractionJob(identity("g", 11, 11)).job;
	const generatedAttempt = f.project.startExtractionAttempt(generated.id);
	f.project.finishExtractionAttempt(generatedAttempt.id, { status: "llm-succeeded" });
	f.project.saveGeneratedExtractionProposals(generated.id, []);
	f.project.claimExtractionJob(identity("other", 12, 12, "other"));
	assert.deepEqual(
		f.project.listRecoverableExtractionJobs("s1", "main").map((job) => [job.id, job.status]),
		[[pending.id, "pending"], [running.id, "running"], [failed.id, "failed"], [generated.id, "generated"]],
	);
});

test("Scheduler reconstruction omits committed prefix, rejects cursor crossings, and merges overlaps", () => {
	const current = branch(4);
	const progress: ExtractionProgress = {
		sessionId: "s1", branchId: "main", processedThroughEntryId: "a1", processedThroughSequence: 1,
		unprocessedTurnCount: 3, updatedAt: "2026-07-29T00:00:00.000Z",
	};
	const job = (id: string, start: number, end: number, mode: "automatic" | "manual-review" = "automatic") => ({
		id, extractionKey: `key-${id}`, sessionId: "s1", branchId: "main",
		startEntryId: current.entries[start].entryId, endEntryId: current.entries[end].entryId,
		startSequence: start, endSequence: end, mode, contentFingerprint: `fp-${id}`, pipelineVersion: "memory-v2",
		status: "failed" as const, createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:00:00.000Z",
	});
	const tasks = rebuildExtractionTasks({
		branch: current, progress,
		jobs: [job("done", 0, 1), job("wide", 2, 5), job("overlap", 4, 7), job("manual", 6, 7, "manual-review")],
	});
	assert.deepEqual(tasks.map((item) => [item.id, item.mode, item.range.startSequence, item.range.endSequence]), [
		["recovery:wide", "automatic", 2, 7], ["recovery:manual", "manual-review", 6, 7],
	]);
	assert.throws(() => rebuildExtractionTasks({ branch: current, progress, jobs: [job("crossing", 0, 3)] }),
		(error: unknown) => error instanceof RecoveryTaskError && error.code === "cursor-crossing-job");
	assert.throws(() => rebuildExtractionTasks({ branch: current, progress, jobs: [{ ...job("stale", 2, 3), endEntryId: "missing" }] }),
		(error: unknown) => error instanceof RecoveryTaskError && error.code === "stale-job-range");
});
