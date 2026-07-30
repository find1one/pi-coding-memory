import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createCodingMemoryExtension } from "../extensions/coding-memory/index.ts";
import type { CapsuleSummary } from "../extensions/coding-memory/capsule/capsule-extractor.ts";
import { createTestMemoryStore } from "./helpers.ts";

function message(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
	if (role === "user") return { type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role, content: text, timestamp: 1 } };
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role, content: [{ type: "text", text }], api: "test", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
		},
	} as SessionEntry;
}

function harness(options: {
	readonly usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	readonly confirmations?: boolean[];
	readonly hasUI?: boolean;
} = {}) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const tools: Array<Record<string, any>> = [];
	const appended: unknown[] = [];
	const notifications: string[] = [];
	let aborted = false;
	const entries = [
		message("u1", null, "user", "one"), message("a1", "u1", "assistant", "answer one"),
		message("u2", "a1", "user", "two"), message("a2", "u2", "assistant", "answer two"),
		message("u3", "a2", "user", "three"), message("a3", "u3", "assistant", "answer three"),
	];
	const context = {
		cwd: "/workspace/example", hasUI: options.hasUI ?? true, mode: options.hasUI === false ? "print" : "tui", model: { provider: "test", id: "test", maxTokens: 1_024 },
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key", headers: {}, env: {} }) },
		isProjectTrusted: () => true,
		getContextUsage: () => options.usage ?? ({ tokens: 6_000, contextWindow: 10_000, percent: 60 }),
		abort: () => { aborted = true; },
		sessionManager: {
			getSessionId: () => "s1", getLeafId: () => entries.at(-1)?.id ?? null,
			getBranch: () => [...entries], getEntries: () => [...entries],
		},
		ui: {
			notify: (text: string) => { notifications.push(text); },
			confirm: async () => options.confirmations?.shift() ?? true, select: async () => undefined, input: async () => undefined,
		},
	};
	const pi = {
		on: (event: string, handler: (...args: any[]) => any) => { handlers.set(event, handler); },
		registerCommand: (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, options.handler),
		registerTool: (tool: Record<string, any>) => { tools.push(tool); },
		registerEntryRenderer: () => {}, appendEntry: (...args: unknown[]) => { appended.push(args); },
		exec: async () => ({ code: 0, stdout: "main\n", stderr: "" }),
	};
	const messages = () => entries.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as AgentMessage);
	return { handlers, commands, tools, appended, notifications, entries, context, pi, messages, get aborted() { return aborted; } };
}

const summary: CapsuleSummary = {
	goal: "Finish work", currentState: "Two turns done", decisions: ["Use Capsules"], constraints: ["Keep raw"],
	verification: ["Tests pass"], openItems: ["Third turn"], sourceEntryIds: ["u1", "a2"],
};

function activateFixtureCapsule(store: ReturnType<typeof createTestMemoryStore>) {
	store.createCapsule({
		id: "cap-1", sessionId: "s1", branchId: "root", mode: "range", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", startEntryId: "u1", endEntryId: "a2",
		startSequence: 0, endSequence: 3, content: JSON.stringify(summary), contentFingerprint: "fingerprint",
		pipelineVersion: "capsule-v1", inputEstimatedTokens: 100, outputEstimatedTokens: 20, requiresReview: false,
		coverage: ["u1", "a1", "u2", "a2"].map((entryId, sequence) => ({ entryId, sequence })),
		sources: [{ kind: "direct-entry", entryId: "u1", sequence: 0 }, { kind: "direct-entry", entryId: "a2", sequence: 3 }],
	});
	store.activateCapsule("cap-1", "system", "active fixture");
}

test("context lifecycle composes active Capsule without mutating Session and deactivation restores raw", async (t) => {
	const project = createTestMemoryStore();
	activateFixtureCapsule(project);
	const app = harness();
	createCodingMemoryExtension({ createProjectStore: () => project, createGlobalStore: () => undefined })(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	const before = structuredClone(app.entries);
	const rawMessages = app.messages();
	const composed = await app.handlers.get("context")?.({ type: "context", messages: rawMessages }, app.context);
	assert.equal(composed.messages.length, 3);
	assert.equal(composed.messages[0].role, "custom");
	assert.deepEqual(app.entries, before);
	assert.equal(app.appended.length, 0);
	project.deactivateCapsule("cap-1", "user", "restore raw");
	assert.equal(await app.handlers.get("context")?.({ type: "context", messages: app.messages() }, app.context), undefined);
});

test("Capsule and Retrieval failures degrade independently", async (t) => {
	const project = createTestMemoryStore();
	activateFixtureCapsule(project);
	const originalList = project.listActiveMemories.bind(project);
	(project as unknown as { listActiveMemories: () => never }).listActiveMemories = () => { throw new Error("retrieval failed"); };
	const app = harness();
	createCodingMemoryExtension({ createProjectStore: () => project, createGlobalStore: () => undefined })(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await assert.doesNotReject(app.handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "hello", systemPrompt: "base", systemPromptOptions: {} }, app.context));
	const capsuleOnly = await app.handlers.get("context")?.({ type: "context", messages: app.messages() }, app.context);
	assert.equal(capsuleOnly.messages[0].role, "custom");
	assert.match(app.notifications.join("\n"), /retrieval unavailable/iu);

	(project as unknown as { listActiveMemories: typeof originalList }).listActiveMemories = originalList;
	project.addMemory({ type: "workflow", content: "Always run verification", source: {} });
	await app.handlers.get("before_agent_start")?.({ type: "before_agent_start", prompt: "run verification", systemPrompt: "base", systemPromptOptions: {} }, app.context);
	const damaged = project.getCapsule("cap-1")!;
	(project as unknown as { listActiveCapsules: () => unknown[] }).listActiveCapsules = () => [{ ...damaged, content: "not-json" }];
	const rawPlusMemory = await app.handlers.get("context")?.({ type: "context", messages: app.messages() }, app.context);
	assert.equal(rawPlusMemory.messages.length, 7);
	assert.deepEqual(rawPlusMemory.messages.slice(0, 6), app.messages());
	assert.equal(rawPlusMemory.messages[6].customType, "coding-memory-context");
});

test("agent tool, manual command, and context pressure share the Capsule workflow", async (t) => {
	const project = createTestMemoryStore();
	const app = harness();
	let memoryExtractions = 0;
	let capsuleExtractions = 0;
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		createTaskId: (() => { let id = 0; return () => `task-${++id}`; })(),
		extract: async () => { memoryExtractions += 1; return { proposals: [], rejects: [] }; },
		extractCapsule: async () => {
			capsuleExtractions += 1;
			return { summary, modelProvider: "test", modelId: "test", inputEstimatedTokens: 100, outputEstimatedTokens: 20 };
		},
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	const tool = app.tools.find((item) => item.name === "memory_capsule");
	assert.ok(tool);
	assert.equal(tool.parameters.additionalProperties, false);
	assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["endEntryId", "startEntryId"]);
	const result = await tool.execute("call-1", { startEntryId: "u1", endEntryId: "a2" }, AbortSignal.timeout(1_000), undefined, app.context);
	assert.equal(result.isError, false);
	assert.match(result.content[0].text, /"status":"completed"/u);
	assert.deepEqual([memoryExtractions, capsuleExtractions], [1, 1]);
	assert.equal(project.listActiveCapsules("s1", "root").length, 1);

	await app.commands.get("memory")?.("capsule u1 a2", app.context);
	assert.equal(capsuleExtractions, 1);
	await app.commands.get("memory")?.("capsules active", app.context);
	await app.commands.get("memory")?.(`capsule-show ${project.listActiveCapsules("s1", "root")[0].id}`, app.context);
	assert.match(app.notifications.join("\n"), /Session Capsules.*Sources/su);
	await app.commands.get("memory")?.(`capsule-deactivate ${project.listActiveCapsules("s1", "root")[0].id}`, app.context);
	assert.equal(project.listActiveCapsules("s1", "root").length, 0);
	assert.match(app.notifications.join("\n"), /恢复.*原始上下文/su);

	await app.handlers.get("session_before_compact")?.({ type: "session_before_compact" }, app.context);
	assert.equal(project.listActiveCapsules("s1", "root").length, 1);
	assert.equal(capsuleExtractions, 2);
});

test("hard overflow creates Emergency only after one explicit interactive authorization", async (t) => {
	const project = createTestMemoryStore();
	project.putExtractionProgress({
		sessionId: "s1", branchId: "root", processedThroughEntryId: "a2", processedThroughSequence: 3,
		unprocessedTurnCount: 1, updatedAt: "2026-07-29T00:00:00.000Z",
	});
	const app = harness({ usage: { tokens: 9_000, contextWindow: 10_000, percent: 90 }, confirmations: [true] });
	let capsuleExtractions = 0;
	createCodingMemoryExtension({
		createProjectStore: () => project, createGlobalStore: () => undefined,
		createTaskId: (() => { let id = 0; return () => `pressure-${++id}`; })(),
		extract: async () => { throw new Error("provider unavailable"); },
		extractCapsule: async () => {
			capsuleExtractions += 1;
			return { summary, modelProvider: "test", modelId: "test", inputEstimatedTokens: 100, outputEstimatedTokens: 20 };
		},
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.handlers.get("session_before_compact")?.({ type: "session_before_compact" }, app.context);
	const active = project.listActiveCapsules("s1", "root");
	assert.equal(active.length, 1);
	assert.deepEqual({ reason: active[0].reason, coverage: active[0].memoryCoverage, review: active[0].requiresReview }, {
		reason: "emergency", coverage: "pending", review: true,
	});
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 3);
	assert.equal(capsuleExtractions, 2);
	assert.match(app.notifications.join("\n"), /Emergency Capsule.*已激活.*待补提取/su);
	assert.equal(app.aborted, false);
});

test("non-interactive hard overflow stops without creating Emergency", async (t) => {
	const project = createTestMemoryStore();
	project.putExtractionProgress({
		sessionId: "s1", branchId: "root", processedThroughEntryId: "a2", processedThroughSequence: 3,
		unprocessedTurnCount: 1, updatedAt: "2026-07-29T00:00:00.000Z",
	});
	const app = harness({ usage: { tokens: 9_000, contextWindow: 10_000, percent: 90 }, hasUI: false });
	let capsuleExtractions = 0;
	createCodingMemoryExtension({
		createProjectStore: () => project, createGlobalStore: () => undefined,
		extract: async () => { throw new Error("provider unavailable"); },
		extractCapsule: async () => {
			capsuleExtractions += 1;
			return { summary, modelProvider: "test", modelId: "test", inputEstimatedTokens: 100, outputEstimatedTokens: 20 };
		},
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.handlers.get("session_before_compact")?.({ type: "session_before_compact" }, app.context);
	assert.equal(project.listCapsules().some((capsule) => capsule.reason === "emergency"), false);
	assert.equal(capsuleExtractions, 1);
	assert.equal(app.aborted, true);
	assert.match(app.notifications.join("\n"), /authorization required.*current call stopped.*Memory 尚未完成范围/su);
});
