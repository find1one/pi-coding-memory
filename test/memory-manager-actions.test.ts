import assert from "node:assert/strict";
import test from "node:test";
import {
	reviewAndCommitMemoryChangeSet,
	reviewAndCommitMemoryOperations,
} from "../extensions/coding-memory/memory-manager.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

function fixture(options: { confirm?: boolean; strong?: boolean; hasUI?: boolean } = {}) {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	let operationId = 0;
	let changeSetId = 0;
	const coordinator = new MemoryMutationCoordinator({
		store,
		lock: new SerialMemoryMutationLock(),
		createOperationId: () => `manager-operation-${++operationId}`,
		createChangeSetId: () => `manager-change-${++changeSetId}`,
	});
	const confirmations: string[] = [];
	const notifications: string[] = [];
	const ctx = {
		hasUI: options.hasUI ?? true,
		ui: {
			confirm: async (title: string, body: string) => { confirmations.push(`${title}\n${body}`); return options.confirm ?? true; },
			input: async (title: string, placeholder: string) => {
				confirmations.push(`${title}\n${placeholder}`);
				return options.strong === false ? "cancel" : placeholder;
			},
			notify: (message: string) => { notifications.push(message); },
		},
	};
	return { project, store, coordinator, ctx, confirmations, notifications };
}

test("normal manager review presents a preview and commits once", async (t) => {
	const value = fixture();
	t.after(() => value.project.close());
	const memory = value.project.addMemory({ type: "workflow", content: "Old", source: {} });
	const result = await reviewAndCommitMemoryOperations({
		coordinator: value.coordinator,
		ctx: value.ctx as never,
		operations: [{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "New" }],
	});
	assert.equal(result?.status, "committed");
	assert.equal(value.project.getMemory(memory.id)?.content, "New");
	assert.equal(value.confirmations.length, 1);
	assert.match(value.confirmations[0], /Edit memory/iu);
	assert.match(value.confirmations[0], /Old/u);
	assert.match(value.confirmations[0], /New/u);
});

test("strong manager review requires typing the exact ChangeSet phrase", async (t) => {
	const value = fixture();
	t.after(() => value.project.close());
	const memory = value.project.addMemory({ type: "workflow", content: "Delete", source: {} });
	const result = await reviewAndCommitMemoryOperations({
		coordinator: value.coordinator,
		ctx: value.ctx as never,
		operations: [{ kind: "delete-memory", scope: "project", memoryId: memory.id }],
	});
	assert.equal(result?.status, "committed");
	assert.equal(value.project.getMemory(memory.id), undefined);
	assert.match(value.confirmations[0], /CONFIRM manager-change-1/u);
});

test("cancel and non-interactive review reject the ChangeSet without target mutation", async (t) => {
	for (const options of [{ confirm: false }, { hasUI: false }]) {
		const value = fixture(options);
		const memory = value.project.addMemory({ type: "workflow", content: "Old", source: {} });
		if (options.hasUI === false) {
			await assert.rejects(reviewAndCommitMemoryOperations({
				coordinator: value.coordinator,
				ctx: value.ctx as never,
				operations: [{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "New" }],
			}), /interactive confirmation/iu);
		} else {
			assert.equal(await reviewAndCommitMemoryOperations({
				coordinator: value.coordinator,
				ctx: value.ctx as never,
				operations: [{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "New" }],
			}), undefined);
		}
		assert.equal(value.project.getMemory(memory.id)?.content, "Old");
		assert.deepEqual(value.project.listMemoryChangeSets().map((change) => change.status), ["rejected"]);
		value.project.close();
	}
});

test("reviews an existing assistant draft without creating a duplicate ChangeSet", async (t) => {
	const value = fixture();
	t.after(() => value.project.close());
	const memory = value.project.addMemory({ type: "workflow", content: "Old", source: {} });
	const draft = value.coordinator.createDraft([
		{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "New" },
	], "memory-llm");

	const result = await reviewAndCommitMemoryChangeSet({
		coordinator: value.coordinator,
		ctx: value.ctx as never,
		changeSet: draft,
	});

	assert.equal(result?.status, "committed");
	assert.equal(value.project.getMemory(memory.id)?.content, "New");
	assert.deepEqual(value.project.listMemoryChangeSets().map((item) => item.id), [draft.id]);
	assert.match(value.confirmations[0], /目标数量: 1/u);
	assert.match(value.confirmations[0], /Scope: project/u);
});

test("existing strong draft shows irreversible scope details and rejects a wrong phrase", async (t) => {
	const value = fixture({ strong: false });
	t.after(() => value.project.close());
	const memory = value.project.addMemory({ type: "workflow", content: "Delete", source: {} });
	const draft = value.coordinator.createDraft([
		{ kind: "delete-memory", scope: "project", memoryId: memory.id },
	], "memory-llm");

	const result = await reviewAndCommitMemoryChangeSet({
		coordinator: value.coordinator,
		ctx: value.ctx as never,
		changeSet: draft,
	});

	assert.equal(result, undefined);
	assert.equal(value.project.getMemory(memory.id)?.content, "Delete");
	assert.equal(value.project.getMemoryChangeSet(draft.id)?.status, "rejected");
	assert.match(value.confirmations[0], /不可逆影响/u);
	assert.match(value.confirmations[0], /CONFIRM manager-change-1/u);
});

test("existing assistant draft becomes stale when its target changes before confirmation", async (t) => {
	const value = fixture();
	t.after(() => value.project.close());
	const memory = value.project.addMemory({ type: "workflow", content: "Old", source: {} });
	const draft = value.coordinator.createDraft([
		{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "Assistant edit" },
	], "memory-llm");
	value.project.editMemory(memory.id, "Concurrent edit");

	const result = await reviewAndCommitMemoryChangeSet({
		coordinator: value.coordinator,
		ctx: value.ctx as never,
		changeSet: draft,
	});

	assert.equal(result?.status, "stale");
	assert.equal(value.project.getMemory(memory.id)?.content, "Concurrent edit");
	assert.equal(value.project.getMemoryChangeSet(draft.id)?.status, "stale");
	assert.match(value.notifications[0], /旧预览已失效/u);
});
