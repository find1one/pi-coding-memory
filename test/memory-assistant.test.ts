import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { createPiMemoryAssistant, MemoryAssistant } from "../extensions/coding-memory/management/memory-assistant.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { createMemoryToolRegistry } from "../extensions/coding-memory/management/memory-tools.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

function usage() {
	return {
		input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function response(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: usage(),
		stopReason,
		timestamp: Date.now(),
	};
}

function fixture(responses: AssistantMessage[]) {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	let operationId = 0;
	let changeSetId = 0;
	const coordinator = new MemoryMutationCoordinator({
		store,
		lock: new SerialMemoryMutationLock(),
		createOperationId: () => `assistant-operation-${++operationId}`,
		createChangeSetId: () => `assistant-change-${++changeSetId}`,
	});
	const contexts: Context[] = [];
	const registry = createMemoryToolRegistry({
		store,
		createDraft: (operations) => coordinator.createDraft(operations, "memory-llm"),
	});
	const assistant = new MemoryAssistant({
		registry,
		invoke: async (context) => {
			contexts.push(context);
			const next = responses.shift();
			if (!next) throw new Error("No fake response remaining");
			return next;
		},
	});
	return { project, store, coordinator, registry, assistant, contexts };
}

test("runs multiple read tools in private history and returns an immutable transcript", async (t) => {
	const value = fixture([
		response([
			{ type: "toolCall", id: "call-list", name: "list_memories", arguments: { status: "active" } },
			{ type: "toolCall", id: "call-jobs", name: "list_extraction_jobs", arguments: { limit: 5 } },
		], "toolUse"),
		response([{ type: "text", text: "没有找到认证相关记忆。" }]),
	]);
	t.after(() => value.project.close());

	const result = await value.assistant.send("找出所有认证相关记忆");

	assert.deepEqual(result, { status: "completed", text: "没有找到认证相关记忆。" });
	assert.equal(value.contexts.length, 2);
	assert.equal(value.contexts[0].messages.length, 1);
	assert.equal(value.contexts[1].messages.filter((message) => message.role === "toolResult").length, 2);
	assert.deepEqual(value.assistant.getTranscript(), [
		{ role: "user", text: "找出所有认证相关记忆" },
		{ role: "assistant", text: "没有找到认证相关记忆。" },
	]);
	assert.equal(Object.isFrozen(value.assistant.getTranscript()), true);
	assert.equal(Object.isFrozen(value.assistant.getTranscript()[0]), true);
	assert.equal(value.project.listMemoryChangeSets().length, 0);
	assert.doesNotMatch(value.contexts[0].systemPrompt ?? "", /raw sql|set cursor|skip entries|write file|activate capsule/iu);
	assert.deepEqual(value.contexts[0].tools?.map((tool) => tool.name), value.registry.tools.map((tool) => tool.name));
});

test("stops on the first mutation draft and never executes later mutation calls", async (t) => {
	const value = fixture([response([
		{ type: "text", text: "我会先准备变更供你确认。" },
		{ type: "toolCall", id: "call-edit", name: "edit_memory", arguments: {
			scope: "project", memoryId: "memory-target", content: "New",
		} },
		{ type: "toolCall", id: "call-delete", name: "delete_memory", arguments: {
			scope: "project", memoryId: "memory-target",
		} },
	], "toolUse")]);
	t.after(() => value.project.close());
	value.project.addMemory({
		type: "workflow", content: "Old", source: {},
	});
	const actual = value.project.listMemories()[0]!;
	assert.notEqual(actual.id, "memory-target");
	const assistant = new MemoryAssistant({
		registry: value.registry,
		invoke: async () => response([
			{ type: "text", text: "我会先准备变更供你确认。" },
			{ type: "toolCall", id: "call-edit", name: "edit_memory", arguments: {
				scope: "project", memoryId: actual.id, content: "New",
			} },
			{ type: "toolCall", id: "call-delete", name: "delete_memory", arguments: {
				scope: "project", memoryId: actual.id,
			} },
		], "toolUse"),
	});

	const result = await assistant.send("把这条改成新版，然后删除旧条目");

	assert.equal(result.status, "change-set");
	if (result.status !== "change-set") return;
	assert.equal(result.changeSet.id, "assistant-change-1");
	assert.equal(result.changeSet.riskLevel, "normal");
	assert.equal(value.project.getMemory(actual.id)?.content, "Old");
	assert.deepEqual(value.project.listMemoryChangeSets().map((item) => item.status), ["draft"]);
	assert.equal(value.project.listMemoryChangeSets()[0]?.operations[0]?.operationType, "edit-memory");
	assert.equal(assistant.getTranscript().at(-1)?.role, "change-set");
});

test("unknown tools return bounded errors and the model can recover", async (t) => {
	const value = fixture([
		response([{ type: "toolCall", id: "call-unknown", name: "raw_sql", arguments: { sql: "DELETE" } }], "toolUse"),
		response([{ type: "text", text: "这个操作不在允许范围内。" }]),
	]);
	t.after(() => value.project.close());

	const result = await value.assistant.send("直接执行 SQL");

	assert.deepEqual(result, { status: "completed", text: "这个操作不在允许范围内。" });
	const toolResult = value.contexts[1].messages.find((message) => message.role === "toolResult");
	assert.equal(toolResult?.role === "toolResult" ? toolResult.isError : false, true);
	assert.match(toolResult?.role === "toolResult" ? String(toolResult.content[0]?.type === "text" && toolResult.content[0].text) : "", /unknown-tool/iu);
	assert.equal(value.project.listMemoryChangeSets().length, 0);
});

test("enforces iteration, output, timeout, concurrency, and disposal limits", async (t) => {
	const looping = fixture([
		response([{ type: "toolCall", id: "call-1", name: "list_memories", arguments: {} }], "toolUse"),
		response([{ type: "toolCall", id: "call-2", name: "list_memories", arguments: {} }], "toolUse"),
	]);
	t.after(() => looping.project.close());
	const limited = new MemoryAssistant({
		registry: looping.registry,
		limits: { maxIterations: 2 },
		invoke: async (context, signal) => looping.contexts.length === 0
			? (looping.contexts.push(context), response([{ type: "toolCall", id: "call-a", name: "list_memories", arguments: {} }], "toolUse"))
			: response([{ type: "toolCall", id: "call-b", name: "list_memories", arguments: {} }], "toolUse"),
	});
	assert.deepEqual(await limited.send("循环"), {
		status: "failed", error: { code: "iteration-limit", message: "Memory Assistant reached its iteration limit" },
	});

	const output = new MemoryAssistant({
		registry: looping.registry,
		limits: { maxOutputCharacters: 4 },
		invoke: async () => response([{ type: "text", text: "12345" }]),
	});
	assert.equal((await output.send("输出")).status, "failed");
	const largeMemory = looping.project.addMemory({ type: "workflow", content: "x".repeat(200), source: {} });
	assert.ok(largeMemory.id);
	const toolBudget = new MemoryAssistant({
		registry: looping.registry,
		limits: { maxToolResultCharacters: 20 },
		invoke: async () => response([{ type: "toolCall", id: "large-result", name: "list_memories", arguments: {} }], "toolUse"),
	});
	const toolLimited = await toolBudget.send("读取");
	assert.equal(toolLimited.status, "failed");
	if (toolLimited.status === "failed") assert.equal(toolLimited.error.code, "tool-result-limit");

	const timeout = new MemoryAssistant({
		registry: looping.registry,
		limits: { timeoutMs: 10 },
		invoke: async (_context, signal) => {
			await new Promise<never>((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
		},
	});
	const timedOut = await timeout.send("超时");
	assert.equal(timedOut.status, "failed");
	if (timedOut.status === "failed") assert.equal(timedOut.error.code, "timeout");

	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const pending = new MemoryAssistant({
		registry: looping.registry,
		limits: { timeoutMs: 10_000 },
		invoke: async (_context, signal) => {
			await Promise.race([
				blocked,
				new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
			]);
			return response([{ type: "text", text: "done" }]);
		},
	});
	const inFlight = pending.send("等待");
	await assert.rejects(pending.send("并发"), /already processing/iu);
	pending.dispose();
	assert.equal((await inFlight).status, "failed");
	assert.deepEqual(pending.getTranscript(), []);
	await assert.rejects(pending.send("复用"), /disposed/iu);
	release();
});

test("direct Pi adapter uses model auth without provider caching or Session APIs", async (t) => {
	const value = fixture([]);
	t.after(() => value.project.close());
	let completionOptions: Record<string, unknown> | undefined;
	const ctx = {
		model: { provider: "test-provider", id: "test-model" },
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: { test: "yes" }, env: {} }),
		},
	} as never;
	const assistant = createPiMemoryAssistant(ctx, value.registry, {
		complete: (async (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
			completionOptions = options;
			return response([{ type: "text", text: "Ready" }]);
		}) as never,
	});

	assert.deepEqual(await assistant.send("status"), { status: "completed", text: "Ready" });
	assert.equal(completionOptions?.cacheRetention, "none");
	assert.equal(completionOptions?.reasoningEffort, "low");
	assert.equal(completionOptions?.apiKey, "test-key");
	assert.equal("sessionManager" in (ctx as object), false);

	const unavailable = createPiMemoryAssistant({ model: undefined, modelRegistry: {} } as never, value.registry, {
		complete: (async () => response([{ type: "text", text: "never" }])) as never,
	});
	const failed = await unavailable.send("status");
	assert.equal(failed.status, "failed");
	if (failed.status === "failed") assert.match(failed.error.message, /No model is selected/u);
});
