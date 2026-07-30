import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import { WorkflowControllerError, tasksFromIntent } from "../extensions/coding-memory/workflow/workflow-controller.ts";

function entries(): SessionEntry[] {
	const values: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let turn = 0; turn < 3; turn += 1) {
		const userId = `u${turn + 1}`;
		values.push({ type: "message", id: userId, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn + 1}`, timestamp: 1 } });
		const assistantId = `a${turn + 1}`;
		values.push({
			type: "message", id: assistantId, parentId: userId, timestamp: "2026-07-29T00:00:00.000Z",
			message: { role: "assistant", content: [{ type: "text", text: `answer ${turn + 1}` }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 },
		} as SessionEntry);
		parentId = assistantId;
	}
	return values;
}

function fixture(processedSequence = -1) {
	const branch = indexSessionBranch({ sessionId: "s1", branchId: "main", entries: entries() });
	const initial = createExtractionProgress("s1", "main", "2026-07-29T00:00:00.000Z");
	const progress = processedSequence < 0 ? initial : {
		...initial,
		processedThroughEntryId: branch.entries[processedSequence].entryId,
		processedThroughSequence: processedSequence,
	};
	let ids = 0;
	return { branch, progress, factory: { createId: () => `task-${++ids}` } };
}

test("periodic intent creates the consecutive automatic prefix through its boundary", () => {
	const input = fixture();
	const result = tasksFromIntent({
		...input,
		intent: { type: "periodic-extraction", throughEntryId: "a2", throughSequence: 3 },
	});
	assert.deepEqual(result.tasks, [{
		id: "task-1", type: "extraction", status: "queued", mode: "automatic", trigger: "periodic",
		range: { sessionId: "s1", branchId: "main", startEntryId: "u1", endEntryId: "a2", startSequence: 0, endSequence: 3 },
	}]);
});

test("manual scopes create manual-review tasks through the shared range resolver", () => {
	const input = fixture(1);
	for (const [scope, expected] of [
		[{ type: "all-unprocessed" as const }, [2, 5]],
		[{ type: "current-turn" as const }, [4, 5]],
		[{ type: "recent-turns" as const, count: 2 }, [2, 5]],
		[{ type: "selected-range" as const, startEntryId: "a2", endEntryId: "a2" }, [2, 3]],
	] as const) {
		const [task] = tasksFromIntent({ ...input, intent: { type: "manual-extraction", scope } }).tasks;
		assert.equal(task.type, "extraction");
		assert.equal(task.mode, "manual-review");
		assert.deepEqual([task.range.startSequence, task.range.endSequence], expected);
	}
});

test("Capsule below cursor needs no barrier and Capsule beyond cursor waits for automatic Extraction", () => {
	const covered = fixture(3);
	const [capsule] = tasksFromIntent({
		...covered,
		intent: { type: "capsule-request", startEntryId: "u1", endEntryId: "a2", reason: "agent" },
	}).tasks;
	assert.equal(capsule.type, "capsule");
	assert.equal(capsule.type === "capsule" && capsule.waitingForExtractionTaskId, undefined);

	const pending = fixture(1);
	const result = tasksFromIntent({
		...pending,
		intent: { type: "capsule-request", startEntryId: "u1", endEntryId: "a3", reason: "context-pressure" },
	});
	assert.equal(result.tasks[0].type, "extraction");
	assert.deepEqual([result.tasks[0].range.startSequence, result.tasks[0].range.endSequence], [2, 5]);
	assert.equal(result.tasks[1].type, "capsule");
	assert.equal(result.tasks[1].type === "capsule" && result.tasks[1].waitingForExtractionTaskId, "task-1");
	assert.deepEqual([result.tasks[1].range.startEntryId, result.tasks[1].range.endEntryId], ["u1", "a3"]);
});

test("controller rejects stale boundaries, reversed Capsule ranges, and identity mismatch", () => {
	const input = fixture(3);
	for (const action of [
		() => tasksFromIntent({ ...input, intent: { type: "periodic-extraction", throughEntryId: "a1", throughSequence: 1 } }),
		() => tasksFromIntent({ ...input, intent: { type: "capsule-request", startEntryId: "a3", endEntryId: "u1", reason: "manual" } }),
		() => tasksFromIntent({ ...input, progress: { ...input.progress, branchId: "other" }, intent: { type: "manual-extraction", scope: { type: "current-turn" } } }),
	]) assert.throws(action, (error: unknown) => error instanceof WorkflowControllerError);
});
