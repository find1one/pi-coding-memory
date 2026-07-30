import assert from "node:assert/strict";
import test from "node:test";
import type {
	CapsuleTask,
	ExtractionTask,
	MemoryTask,
	SkipTask,
	TaskRangeRef,
} from "../extensions/coding-memory/domain/task-types.ts";
import { MEMORY_TASK_TYPES } from "../extensions/coding-memory/domain/task-types.ts";

const range: TaskRangeRef = {
	sessionId: "s1",
	branchId: "b1",
	startEntryId: "e1",
	endEntryId: "e3",
	startSequence: 1,
	endSequence: 3,
};

test("the task model contains only extraction, capsule, and skip discriminants", () => {
	const extraction: ExtractionTask = {
		id: "task-1",
		type: "extraction",
		status: "queued",
		range,
		mode: "automatic",
		trigger: "periodic",
	};
	const capsule: CapsuleTask = {
		id: "task-2",
		type: "capsule",
		status: "queued",
		range,
		reason: "context-pressure",
		waitingForExtractionTaskId: extraction.id,
	};
	const skip: SkipTask = {
		id: "task-3",
		type: "skip",
		status: "waiting-for-confirmation",
		range,
		confirmedByUser: false,
	};
	const tasks: MemoryTask[] = [extraction, capsule, skip];
	assert.deepEqual(MEMORY_TASK_TYPES, ["extraction", "capsule", "skip"]);
	assert.deepEqual(tasks.map((task) => task.type), ["extraction", "capsule", "skip"]);
	assert.equal(Object.hasOwn(capsule, "dependsOn"), false);
	assert.equal(capsule.waitingForExtractionTaskId, extraction.id);
});
