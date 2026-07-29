import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionTask } from "../extensions/coding-memory/domain/task-types.ts";
import { MemoryTaskScheduler } from "../extensions/coding-memory/workflow/task-scheduler.ts";

function task(id: string): ExtractionTask {
	return {
		id, type: "extraction", status: "queued", mode: "automatic", trigger: "periodic",
		range: { sessionId: "s1", branchId: "main", startEntryId: "e1", endEntryId: "e2", startSequence: 0, endSequence: 1 },
	};
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

test("shutdown synchronously closes admission, cancels queued work, and reaches closed", async () => {
	const started = deferred();
	const scheduler = new MemoryTaskScheduler(async (current, control) => {
		started.resolve();
		await new Promise<void>((_resolve, reject) => control.signal.addEventListener("abort", () => reject(control.signal.reason), { once: true }));
		return { taskId: current.id, status: "completed" };
	});
	assert.deepEqual(scheduler.lifecycleSnapshot(), { state: "accepting", tasks: [] });
	const running = scheduler.enqueue(task("running"));
	const queued = scheduler.enqueue({ ...task("queued"), id: "queued" });
	await started.promise;
	const shutdown = scheduler.shutdown();
	assert.equal(scheduler.lifecycleSnapshot().state, "shutting-down");
	assert.throws(() => scheduler.enqueue(task("late")), /shutting down/iu);
	assert.equal((await running).status, "cancelled");
	assert.equal((await queued).status, "cancelled");
	await shutdown;
	assert.deepEqual(scheduler.lifecycleSnapshot(), { state: "closed", tasks: [] });
	assert.equal(Object.isFrozen(scheduler.lifecycleSnapshot()), true);
});

test("repeated shutdown shares completion and waits for an entered commit gate", async () => {
	const entered = deferred();
	const release = deferred();
	let aborted = false;
	const scheduler = new MemoryTaskScheduler(async (current, control) => {
		control.signal.addEventListener("abort", () => { aborted = true; });
		control.enterCommitGate();
		entered.resolve();
		await release.promise;
		control.leaveCommitGate();
		return { taskId: current.id, status: "completed" };
	});
	const result = scheduler.enqueue(task("commit"));
	await entered.promise;
	const first = scheduler.shutdown();
	const second = scheduler.shutdown();
	assert.equal(first, second);
	assert.equal(aborted, false);
	assert.equal(scheduler.lifecycleSnapshot().state, "shutting-down");
	release.resolve();
	assert.equal((await result).status, "completed");
	await first;
	assert.equal(scheduler.lifecycleSnapshot().state, "closed");
});
