import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionTask, MemoryTask, TaskRangeRef } from "../extensions/coding-memory/domain/task-types.ts";
import { MemoryTaskScheduler, type SchedulerTaskControl } from "../extensions/coding-memory/workflow/task-scheduler.ts";

function range(start: number, end: number): TaskRangeRef {
	return { sessionId: "s1", branchId: "main", startEntryId: `e${start}`, endEntryId: `e${end}`, startSequence: start, endSequence: end };
}

function extraction(id: string, start: number, end: number, mode: ExtractionTask["mode"] = "automatic"): ExtractionTask {
	return { id, type: "extraction", status: "queued", range: range(start, end), mode, trigger: mode === "automatic" ? "periodic" : "manual" };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("scheduler executes strictly serially and duplicate IDs share one execution", async () => {
	const releases: Array<ReturnType<typeof deferred<void>>> = [];
	const started: string[] = [];
	const scheduler = new MemoryTaskScheduler(async (task) => {
		started.push(task.id);
		const release = deferred<void>();
		releases.push(release);
		await release.promise;
		return { taskId: task.id, status: "completed" };
	});
	const first = scheduler.enqueue(extraction("t1", 0, 1));
	const duplicate = scheduler.enqueue(extraction("t1", 0, 1));
	const second = scheduler.enqueue(extraction("t2", 2, 3));
	await Promise.resolve();
	assert.deepEqual(started, ["t1"]);
	releases[0].resolve();
	await first;
	await duplicate;
	await Promise.resolve();
	assert.deepEqual(started, ["t1", "t2"]);
	releases[1].resolve();
	await second;
	await scheduler.shutdown();
});

test("queued same-mode overlaps merge and manual overlap marks only its range Candidate-only", async () => {
	const blocker = deferred<void>();
	const observed: Array<{ task: MemoryTask; candidateOnly: readonly TaskRangeRef[] }> = [];
	const scheduler = new MemoryTaskScheduler(async (task, control) => {
		if (task.id === "block") await blocker.promise;
		observed.push({ task, candidateOnly: control.candidateOnlyRanges() });
		return { taskId: task.id, status: "completed" };
	});
	const running = scheduler.enqueue(extraction("block", 20, 21));
	const automaticA = scheduler.enqueue(extraction("auto-a", 0, 5));
	const automaticB = scheduler.enqueue(extraction("auto-b", 4, 9));
	const manual = scheduler.enqueue(extraction("manual", 4, 5, "manual-review"));
	blocker.resolve();
	await running;
	await Promise.all([automaticA, automaticB, manual]);
	const merged = observed.find((item) => item.task.id === "auto-a")!;
	assert.deepEqual([merged.task.range.startSequence, merged.task.range.endSequence], [0, 9]);
	assert.deepEqual(merged.candidateOnly.map((item) => [item.startSequence, item.endSequence]), [[4, 5]]);
	assert.equal(observed.some((item) => item.task.id === "auto-b" || item.task.id === "manual"), false);
});

test("manual overlap arriving during automatic execution upgrades the commit gate", async () => {
	const entered = deferred<void>();
	const proceed = deferred<void>();
	let control!: SchedulerTaskControl;
	const scheduler = new MemoryTaskScheduler(async (task, current) => {
		control = current;
		entered.resolve();
		await proceed.promise;
		return { taskId: task.id, status: "completed" };
	});
	const automatic = scheduler.enqueue(extraction("auto", 0, 9));
	await entered.promise;
	const manual = scheduler.enqueue(extraction("manual", 4, 5, "manual-review"));
	assert.deepEqual(control.candidateOnlyRanges().map((item) => [item.startSequence, item.endSequence]), [[4, 5]]);
	proceed.resolve();
	await automatic;
	await manual;
});

test("cancel and shutdown abort running work and cancel queued work", async () => {
	const started = deferred<void>();
	const scheduler = new MemoryTaskScheduler(async (task, control) => {
		started.resolve();
		await new Promise<void>((_resolve, reject) => control.signal.addEventListener("abort", () => reject(control.signal.reason), { once: true }));
		return { taskId: task.id, status: "completed" };
	});
	const running = scheduler.enqueue(extraction("running", 0, 1));
	const queued = scheduler.enqueue(extraction("queued", 2, 3));
	await started.promise;
	assert.equal(scheduler.cancel("queued"), true);
	assert.deepEqual(await queued, { taskId: "queued", status: "cancelled" });
	assert.equal(scheduler.cancel("running"), true);
	assert.equal((await running).status, "cancelled");
	await scheduler.shutdown();
	assert.deepEqual(scheduler.snapshot(), []);
});

test("shutdown does not interrupt a task after it enters the commit gate", async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	let aborted = false;
	const scheduler = new MemoryTaskScheduler(async (task, control) => {
		control.signal.addEventListener("abort", () => { aborted = true; });
		control.enterCommitGate();
		entered.resolve();
		await release.promise;
		control.leaveCommitGate();
		return { taskId: task.id, status: "completed" };
	});
	const running = scheduler.enqueue(extraction("committing", 0, 1));
	await entered.promise;
	const shutdown = scheduler.shutdown();
	await Promise.resolve();
	assert.equal(aborted, false);
	release.resolve();
	assert.equal((await running).status, "completed");
	await shutdown;
});

test("Capsule waits for its named barrier and then executes exactly once", async () => {
	const executed: string[] = [];
	const scheduler = new MemoryTaskScheduler(async (task) => {
		executed.push(task.id);
		return { taskId: task.id, status: "completed" };
	});
	const barrier = extraction("barrier", 0, 3);
	const capsule: MemoryTask = {
		id: "capsule", type: "capsule", status: "queued", range: range(0, 3), reason: "agent",
		waitingForExtractionTaskId: "barrier",
	};
	const barrierResult = scheduler.enqueue(barrier);
	const capsuleResult = scheduler.enqueue(capsule);
	assert.equal((await barrierResult).status, "completed");
	assert.deepEqual(await capsuleResult, { taskId: "capsule", status: "completed" });
	assert.deepEqual(executed, ["barrier", "capsule"]);
	await scheduler.shutdown();
});

test("Capsule without a barrier executes while missing or failed barriers fail closed", async () => {
	const executed: string[] = [];
	const scheduler = new MemoryTaskScheduler(async (task) => {
		executed.push(task.id);
		return { taskId: task.id, status: task.id.endsWith("failed-barrier") ? "failed" : "completed" };
	});
	const direct: MemoryTask = { id: "direct", type: "capsule", status: "queued", range: range(0, 1), reason: "manual" };
	assert.equal((await scheduler.enqueue(direct)).status, "completed");
	const missing: MemoryTask = {
		id: "missing", type: "capsule", status: "queued", range: range(0, 1), reason: "agent",
		waitingForExtractionTaskId: "never-enqueued",
	};
	assert.deepEqual(await scheduler.enqueue(missing), {
		taskId: "missing", status: "failed", code: "extraction-barrier-not-completed",
	});
	const failedBarrier = scheduler.enqueue(extraction("failed-barrier", 2, 3));
	const blocked: MemoryTask = {
		id: "blocked", type: "capsule", status: "queued", range: range(2, 3), reason: "agent",
		waitingForExtractionTaskId: "failed-barrier",
	};
	const blockedResult = scheduler.enqueue(blocked);
	assert.equal((await failedBarrier).status, "failed");
	assert.deepEqual(await blockedResult, {
		taskId: "blocked", status: "failed", code: "extraction-barrier-not-completed",
	});
	assert.deepEqual(executed, ["direct", "failed-barrier"]);
	const pressureBarrier = scheduler.enqueue(extraction("pressure-failed-barrier", 4, 5));
	const pressure: MemoryTask = {
		id: "pressure", type: "capsule", status: "queued", range: range(0, 5), reason: "context-pressure",
		waitingForExtractionTaskId: "pressure-failed-barrier",
	};
	const pressureResult = scheduler.enqueue(pressure);
	assert.equal((await pressureBarrier).status, "failed");
	assert.equal((await pressureResult).status, "completed");
	await scheduler.shutdown();
});
