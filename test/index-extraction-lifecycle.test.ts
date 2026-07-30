import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { createCodingMemoryExtension } from "../extensions/coding-memory/index.ts";
import { showMemoryManager } from "../extensions/coding-memory/memory-manager.ts";
import { MemoryAssistant } from "../extensions/coding-memory/management/memory-assistant.ts";
import { MemoryMutationCoordinator, SerialMemoryMutationLock } from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { createHistoryResultFixture, createTestMemoryStore } from "./helpers.ts";

function assistant(id: string, parentId: string, text: string): SessionEntry {
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 },
	} as SessionEntry;
}

function harness(options: {
	selections?: string[];
	confirmations?: boolean[];
	strongConfirmations?: boolean[];
	customInputs?: string[][];
	editorInputs?: string[];
	captureRenders?: boolean;
} = {}) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const entries: SessionEntry[] = [];
	const notifications: string[] = [];
	const renders: string[] = [];
	const context = {
		cwd: "/workspace/example", hasUI: true, mode: "tui", model: { provider: "test", id: "test" },
		modelRegistry: {}, isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "s1", getLeafId: () => entries.at(-1)?.id ?? null,
			getBranch: () => [...entries], getEntries: () => [...entries],
		},
		ui: {
			notify: (message: string) => { notifications.push(message); },
			select: async () => options.selections?.shift(), confirm: async () => options.confirmations?.shift() ?? false,
			input: async (_title: string, placeholder: string) => options.strongConfirmations?.shift() === false ? "cancel" : placeholder,
			editor: async () => options.editorInputs?.shift(),
			setWorkingMessage: () => {}, setWorkingVisible: () => {},
			custom: async (factory: (...args: any[]) => any) => {
				let settled = false;
				let result: unknown;
				const component = await factory(
					{ requestRender: () => {} },
					{ fg: (_color: string, text: string) => text },
					{ matches: () => false },
					(value: unknown) => { settled = true; result = value; },
				);
				if (options.captureRenders) renders.push(component.render(120).join("\n"));
				for (const input of options.customInputs?.shift() ?? []) {
					component.handleInput(input);
					if (options.captureRenders) renders.push(component.render(120).join("\n"));
				}
				if (!settled) throw new Error("Test custom UI did not resolve");
				return result;
			},
		},
	};
	const pi = {
		on: (event: string, handler: (...args: any[]) => any) => { handlers.set(event, handler); },
		registerCommand: (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, options.handler),
		registerTool: () => {},
		registerEntryRenderer: () => {}, appendEntry: () => {},
		exec: async () => ({ code: 0, stdout: "main\n", stderr: "" }),
	};
	return { handlers, commands, entries, notifications, renders, context, pi };
}

test("Memory manager navigates home to Extraction history, Job detail, and Candidate then returns by Esc", async (t) => {
	initTheme("dark");
	const project = createTestMemoryStore();
	const app = harness({ captureRenders: true, customInputs: [["\n", "\n", "\n", "\x1b", "\x1b", "\x1b", "\x1b"]] });
	app.entries.push({
		type: "message", id: "u-history", parentId: null, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "user", content: "Remember to run tests", timestamp: 1 },
	});
	app.entries.push(assistant("a-history", "u-history", "I will remember"));
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => ({ proposals: [{
			action: "create", type: "workflow", scope: "project", content: "Run tests before release",
			evidenceEntryIds: ["u-history"], confidence: 0.9, rationale: "Explicit durable workflow",
		}], rejects: [] }),
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.("extract current", app.context);
	await app.commands.get("memory")?.("", app.context);

	assert.ok(app.renders.length > 0, JSON.stringify(app.notifications));
	assert.match(app.renders[0]!, /最近整理/u);
	assert.match(app.renders[1]!, /整理历史/u);
	assert.match(app.renders[2]!, /整理详情/u);
	assert.match(app.renders[3]!, /待确认记忆/u);
	assert.match(app.renders[4]!, /整理详情/u);
	assert.match(app.renders[5]!, /整理历史/u);
	assert.match(app.renders[6]!, /Memory/u);
	assert.equal(project.listPendingCandidates().length, 1);
});

test("Extraction history keeps the Job detail open when its Artifact was deleted", async (t) => {
	initTheme("dark");
	const project = createTestMemoryStore();
	const app = harness({ captureRenders: true, customInputs: [["\n", "\n", "\n", "\x1b", "\x1b", "\x1b"]] });
	app.entries.push({
		type: "message", id: "u-missing", parentId: null, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "user", content: "Remember missing artifact", timestamp: 1 },
	});
	app.entries.push(assistant("a-missing", "u-missing", "Acknowledged"));
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => ({ proposals: [{
			action: "create", type: "workflow", scope: "project", content: "Deleted candidate",
			evidenceEntryIds: ["u-missing"], confidence: 0.9, rationale: "Explicit request",
		}], rejects: [] }),
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.("extract current", app.context);
	project.rejectMemoryCandidate(project.listPendingCandidates()[0]!.id, "test deletion");
	await app.commands.get("memory")?.("", app.context);

	assert.match(app.renders[2]!, /Artifact 已不存在/u);
	assert.match(app.renders[3]!, /整理详情/u);
	assert.equal(app.notifications.includes("Artifact 已不存在"), true);
});

test("ignored Extraction results open the safe recovery page without exposing evidence", async (t) => {
	initTheme("dark");
	const project = createTestMemoryStore();
	const app = harness({ captureRenders: true, customInputs: [["\n", "\n", "\n", "\x1b", "\x1b", "\x1b"]] });
	app.entries.push({
		type: "message", id: "u-ignore", parentId: null, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "user", content: "A transient detail", timestamp: 1 },
	});
	app.entries.push(assistant("a-ignore", "u-ignore", "Not durable"));
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => ({ proposals: [{
			action: "ignore", reason: "Transient conversation detail", evidenceEntryIds: ["u-ignore"],
		}], rejects: [] }),
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.("extract current", app.context);
	await app.commands.get("memory")?.("", app.context);

	assert.match(app.renders[2]!, /Ignored/u);
	assert.match(app.renders[3]!, /整理结果 · Ignored/u);
	assert.match(app.renders[3]!, /Operation.*proposal 0/su);
	assert.match(app.renders[3]!, /基于此内容新建 Candidate/u);
	assert.doesNotMatch(app.renders[3]!, /Evidence Entry IDs|u-ignore/u);
	assert.equal(app.notifications.includes("Artifact 已不存在"), false);
});

test("history result copy reports injected clipboard success and failure", async (t) => {
	initTheme("dark");
	for (const fails of [false, true]) {
		const value = createHistoryResultFixture({
			resultKind: "ignored",
			decisionCode: "project-state",
			proposal: {
				action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
				evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
			},
		});
		t.after(value.close);
		const app = harness({ customInputs: [["j", "\n"], ["\x1b", "\x1b", "\x1b", "\x1b"]] });
		const coordinator = new MemoryMutationCoordinator({ store: value.store, lock: new SerialMemoryMutationLock() });
		const copied: string[] = [];
		await showMemoryManager({
			store: value.store,
			coordinator,
			ctx: app.context as never,
			source: { sessionId: "manager-copy" },
			initialPage: "history-result",
			copyText: async (text) => {
				if (fails) throw new Error("clipboard unavailable");
				copied.push(text);
			},
		});
		assert.deepEqual(copied, fails ? [] : ["Nebula uses FastAPI"]);
		assert.equal(app.notifications.includes(fails ? "复制失败" : "已复制整理结果内容"), true);
	}
});

test("history recovery form cancellation creates no Candidate or ChangeSet", async (t) => {
	initTheme("dark");
	const value = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "invalid-source",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: "Rebuild this workflow",
			evidenceEntryIds: ["missing-entry"], confidence: 0.9, rationale: "source missing",
		},
	});
	t.after(value.close);
	const app = harness({ customInputs: [["\n"], ["\x1b", "\x1b", "\x1b", "\x1b"]] });
	app.context.ui.input = async () => undefined as never;
	const coordinator = new MemoryMutationCoordinator({ store: value.store, lock: new SerialMemoryMutationLock() });

	await showMemoryManager({
		store: value.store,
		coordinator,
		ctx: app.context as never,
		source: { sessionId: "manager-cancel" },
		initialPage: "history-result",
	});

	assert.equal(value.project.listPendingCandidates().length, 0);
	assert.equal(value.project.listMemoryChangeSets().length, 0);
});

test("history read failure is redacted and does not block the Memory manager", async (t) => {
	initTheme("dark");
	const project = createTestMemoryStore();
	project.listRecentSessionExtractionJobs = (() => {
		throw new Error("history unavailable sk-123456789012345678901234");
	}) as typeof project.listRecentSessionExtractionJobs;
	const app = harness({ captureRenders: true, customInputs: [["\x1b"]] });
	createCodingMemoryExtension({ createProjectStore: () => project, createGlobalStore: () => undefined })(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.("", app.context);

	assert.ok(app.renders.length > 0, JSON.stringify(app.notifications));
	assert.match(app.renders[0]!, /整理历史暂不可用/u);
	assert.match(app.renders[0]!, /REDACTED/u);
	assert.doesNotMatch(app.renders[0]!, /sk-123456789/u);
});

test("Memory Assistant chat leaves the main Session, cursor, and Extraction untouched and resets on reopen", async (t) => {
	const project = createTestMemoryStore();
	const app = harness({
		customInputs: [["c", "\n"], ["\x1b", "\x1b"], ["c", "\n"], ["\x1b", "\x1b"]],
		editorInputs: ["找出认证相关记忆", "再次查询"],
	});
	app.entries.push({
		type: "message", id: "u1", parentId: null, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "user", content: "main request", timestamp: 1 },
	});
	app.entries.push(assistant("a1", "u1", "main answer"));
	const assistants: MemoryAssistant[] = [];
	const firstInvocationMessageCounts: number[] = [];
	let extractionCalls = 0;
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => { extractionCalls += 1; return { proposals: [], rejects: [] }; },
		createMemoryAssistant: (_ctx, registry) => {
			const instance = new MemoryAssistant({
				registry,
				invoke: async (context) => {
					firstInvocationMessageCounts.push(context.messages.length);
					return {
						role: "assistant", content: [{ type: "text", text: "只读结果" }],
						api: "openai-responses", provider: "openai", model: "test", stopReason: "stop",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						timestamp: 1,
					};
				},
			});
			assistants.push(instance);
			return instance;
		},
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	const beforeIds = app.entries.map((entry) => entry.id);
	const beforeProgress = project.getExtractionProgress("s1", "root");

	await app.commands.get("memory")?.("", app.context);
	await app.commands.get("memory")?.("", app.context);

	assert.deepEqual(app.entries.map((entry) => entry.id), beforeIds);
	assert.deepEqual(project.getExtractionProgress("s1", "root"), beforeProgress);
	assert.equal(project.listRecentExtractionJobs().length, 0);
	assert.equal(project.listMemoryChangeSets().length, 0);
	assert.equal(extractionCalls, 0);
	assert.equal(assistants.length, 2);
	assert.deepEqual(firstInvocationMessageCounts, [1, 1]);
	assert.deepEqual(assistants[0].getTranscript(), []);
	assert.deepEqual(assistants[1].getTranscript(), []);
	await assert.rejects(assistants[0].send("disposed"), /disposed/iu);
});

test("session shutdown aborts an in-flight Memory Assistant before closing its Store", async () => {
	const project = createTestMemoryStore();
	const app = harness({ customInputs: [["c", "\n"]], editorInputs: ["等待模型"] });
	let started!: () => void;
	const began = new Promise<void>((resolve) => { started = resolve; });
	let observedAbort = false;
	let instance: MemoryAssistant | undefined;
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		createMemoryAssistant: (_ctx, registry) => {
			instance = new MemoryAssistant({
				registry,
				invoke: async (_context, signal) => {
					started();
					await new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => {
						observedAbort = true;
						reject(signal.reason);
					}, { once: true }));
				},
			});
			return instance;
		},
	})(app.pi as never);
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	const command = app.commands.get("memory")?.("", app.context);
	await began;

	await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	await command;

	assert.equal(observedAbort, true);
	assert.deepEqual(instance?.getTranscript(), []);
	await assert.rejects(instance!.send("disposed"), /disposed/iu);
});

test("chat mutation confirms and commits the assistant's existing draft exactly once", async (t) => {
	const project = createTestMemoryStore();
	const memory = project.addMemory({ type: "workflow", content: "Old workflow", source: {} });
	const app = harness({
		customInputs: [["c", "\n"], ["\x1b", "\x1b"]],
		editorInputs: ["更新这条工作流"],
		confirmations: [true],
	});
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		createMemoryAssistant: (_ctx, registry) => new MemoryAssistant({
			registry,
			invoke: async () => ({
				role: "assistant",
				content: [{
					type: "toolCall", id: "edit-call", name: "edit_memory",
					arguments: { scope: "project", memoryId: memory.id, content: "New workflow" },
				}],
				api: "openai-responses", provider: "openai", model: "test", stopReason: "toolUse",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: 1,
			}),
		}),
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);

	await app.commands.get("memory")?.("", app.context);

	assert.equal(project.getMemory(memory.id)?.content, "New workflow");
	assert.deepEqual(project.listMemoryChangeSets().map((change) => ({
		status: change.status,
		createdBy: change.createdBy,
		operationCount: change.operations.length,
	})), [{ status: "committed", createdBy: "memory-llm", operationCount: 1 }]);
});

test("mutation subcommands use reviewed ChangeSets and never bypass cancellation", async (t) => {
	const project = createTestMemoryStore();
	const app = harness({ confirmations: [true, false] });
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.("add workflow Remember this", app.context);
	const memory = project.listMemories()[0];
	assert.equal(memory?.content, "Remember this");
	assert.equal(project.listMemoryChangeSets()[0]?.status, "committed");
	await app.commands.get("memory")?.(`edit ${memory.id} Cancelled edit`, app.context);
	assert.equal(project.getMemory(memory.id)?.content, "Remember this");
	assert.deepEqual(new Set(project.listMemoryChangeSets().map((change) => change.status)), new Set(["committed", "rejected"]));
});

test("strong delete requires the typed phrase and non-interactive mutation is rejected", async (t) => {
	const project = createTestMemoryStore();
	const memory = project.addMemory({ type: "workflow", content: "Keep", source: {} });
	const app = harness({ strongConfirmations: [false, true] });
	createCodingMemoryExtension({ createProjectStore: () => project, createGlobalStore: () => undefined })(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	await app.commands.get("memory")?.(`delete ${memory.id}`, app.context);
	assert.equal(project.getMemory(memory.id)?.content, "Keep");
	await app.commands.get("memory")?.(`delete ${memory.id}`, app.context);
	assert.equal(project.getMemory(memory.id), undefined);

	const second = project.addMemory({ type: "workflow", content: "Second", source: {} });
	app.context.hasUI = false;
	app.context.mode = "print";
	await app.commands.get("memory")?.(`pin ${second.id}`, app.context);
	assert.equal(project.getMemory(second.id)?.pinned, false);
	assert.equal(project.listMemoryChangeSets().some((change) => change.status === "rejected"), true);
});

test("lifecycle uses one five-turn Extraction pipeline and registers no Sidecar handlers", async (t) => {
	const project = createTestMemoryStore();
	let llmCalls = 0;
	const app = harness();
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => { llmCalls += 1; return { proposals: [], rejects: [] }; },
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createTaskId: (() => { let id = 0; return () => `task-${++id}`; })(),
	})(app.pi as never);
	t.after(async () => {
		await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	});
	assert.equal(app.handlers.has("message_end"), false);
	assert.equal(app.handlers.has("agent_end"), false);
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	const promptResult = await app.handlers.get("before_agent_start")?.({
		type: "before_agent_start", prompt: "hello", systemPrompt: "base", systemPromptOptions: {},
	}, app.context);
	assert.equal(promptResult, undefined);
	for (let turn = 1; turn <= 5; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
		app.entries.push(assistant(`a${turn}`, `u${turn}`, turn === 5 ? "<pi-memory-candidates>literal</pi-memory-candidates>" : `answer ${turn}`));
		await app.handlers.get("agent_settled")?.({ type: "agent_settled" }, app.context);
		assert.equal(llmCalls, turn < 5 ? 0 : 1);
	}
	await app.handlers.get("agent_settled")?.({ type: "agent_settled" }, app.context);
	assert.equal(llmCalls, 1);
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 9);
});

test("reinitializing the same linear Session keeps the stable Progress identity", async () => {
	const project = createTestMemoryStore();
	const originalClose = project.close.bind(project);
	project.close = (() => {}) as typeof project.close;
	let llmCalls = 0;
	const app = harness();
	const dependencies = {
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => { llmCalls += 1; return { proposals: [], rejects: [] }; },
	};
	createCodingMemoryExtension(dependencies)(app.pi as never);
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	for (let turn = 1; turn <= 5; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
		app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
	}
	await app.handlers.get("agent_settled")?.({ type: "agent_settled" }, app.context);
	await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, app.context);
	createCodingMemoryExtension(dependencies)(app.pi as never);
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, app.context);
	await app.handlers.get("agent_settled")?.({ type: "agent_settled" }, app.context);
	assert.equal(llmCalls, 1);
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 9);
	await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	originalClose();
});

test("manual current extraction uses manual-review Policy and creates only Candidates", async (t) => {
	const project = createTestMemoryStore();
	const app = harness();
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => ({ proposals: [{
			action: "create", type: "technical_constraint", scope: "project", content: "Use npm",
			evidenceEntryIds: ["u1"], confidence: 0.99, rationale: "explicit",
		}], rejects: [] }),
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	app.entries.push({ type: "message", id: "u1", parentId: null, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: "Use npm", timestamp: 1 } });
	app.entries.push(assistant("a1", "u1", "Okay"));
	await app.commands.get("memory")?.("extract current", app.context);
	assert.equal(project.listMemories().length, 0);
	assert.equal(project.listPendingCandidates().length, 1);
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 1);
	assert.equal(app.notifications.at(-1), "整理完成：Candidate 1");
});

test("manual Extraction notification distinguishes empty and mixed typed results", async () => {
	for (const scenario of ["empty", "mixed"] as const) {
		const project = createTestMemoryStore();
		const app = harness();
		createCodingMemoryExtension({
			createProjectStore: () => project,
			createGlobalStore: () => undefined,
			extract: async () => scenario === "empty" ? { proposals: [], rejects: [] } : ({ proposals: [
				{
					action: "create", type: "workflow", scope: "project", content: "Run tests",
					evidenceEntryIds: ["u-notify"], confidence: 0.9, rationale: "durable",
				},
				{ action: "ignore", reason: "transient", evidenceEntryIds: ["u-notify"] },
				{
					action: "create", type: "general", scope: "project", content: "invalid source",
					evidenceEntryIds: ["missing-entry"], confidence: 0.8, rationale: "invalid",
				},
			], rejects: [] } as never),
		})(app.pi as never);
		await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
		app.entries.push({
			type: "message", id: "u-notify", parentId: null, timestamp: "2026-07-29T00:00:00.000Z",
			message: { role: "user", content: "notification source", timestamp: 1 },
		});
		app.entries.push(assistant("a-notify", "u-notify", "ack"));
		await app.commands.get("memory")?.("extract current", app.context);
		assert.equal(app.notifications.at(-1), scenario === "empty"
			? "整理完成：未发现适合长期保存的信息"
			: "整理完成：Candidate 1 · Ignored 1 · Rejected 1");
		await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	}
});

test("manual Extraction notification aggregates only committed split child Jobs", async (t) => {
	const project = createTestMemoryStore();
	const app = harness();
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async (_ctx, bundle) => {
			if (bundle.range.startEntryId === "u-split-1" && bundle.range.endEntryId === "a-split-4") {
				throw new Error("batch too large");
			}
			return { proposals: [{
				action: "create", type: "general", scope: "project",
				content: `Remember ${bundle.range.startEntryId}`,
				evidenceEntryIds: [bundle.range.startEntryId], confidence: 0.9, rationale: "split child",
			}], rejects: [] };
		},
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	for (let turn = 1; turn <= 4; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		const userId = `u-split-${turn}`;
		app.entries.push({
			type: "message", id: userId, parentId, timestamp: "2026-07-29T00:00:00.000Z",
			message: { role: "user", content: `split request ${turn}`, timestamp: 1 },
		});
		app.entries.push(assistant(`a-split-${turn}`, userId, `split answer ${turn}`));
	}
	await app.commands.get("memory")?.("extract all", app.context);
	assert.equal(app.notifications.at(-1), "整理完成：Candidate 2");
	assert.equal(project.listRecentSessionExtractionJobs().filter((item) => item.status === "committed").length, 2);
});

test("selected range can explicitly Skip a preceding gap without storing its content", async (t) => {
	const project = createTestMemoryStore();
	let calls = 0;
	const app = harness({ selections: ["Skip gap 并继续"], confirmations: [true] });
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => { calls += 1; return { proposals: [], rejects: [] }; },
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	for (let turn = 1; turn <= 3; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `private gap body ${turn}`, timestamp: 1 } });
		app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
	}
	await app.commands.get("memory")?.("extract range u3 a3", app.context);
	assert.equal(calls, 1);
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 5);
	const jobs = project.listRecentExtractionJobs();
	assert.deepEqual(new Set(jobs.map((job) => job.pipelineVersion)), new Set(["memory-skip-v1", "memory-v2"]));
	const skip = jobs.find((job) => job.pipelineVersion === "memory-skip-v1")!;
	assert.deepEqual(project.listExtractionAttempts(skip.id), []);
	assert.equal(JSON.stringify(project.listExtractionOperations(skip.id)).includes("private gap body"), false);
});

test("selected range can organize its gap before manual review", async (t) => {
	const project = createTestMemoryStore();
	let calls = 0;
	const app = harness({ selections: ["整理 gap 并继续"] });
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async () => { calls += 1; return { proposals: [], rejects: [] }; },
	})(app.pi as never);
	t.after(async () => app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context));
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	for (let turn = 1; turn <= 3; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
		app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
	}
	await app.commands.get("memory")?.("extract range u3 a3", app.context);
	assert.equal(calls, 2);
	assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 5);
	assert.deepEqual(new Set(project.listRecentExtractionJobs().map((job) => job.mode)), new Set(["automatic", "manual-review"]));
});

test("cancelled and non-interactive selected gaps perform no writes", async () => {
	for (const interactive of [true, false]) {
		const project = createTestMemoryStore();
		const app = harness({ selections: interactive ? ["取消"] : [] });
		app.context.hasUI = interactive;
		app.context.mode = interactive ? "tui" : "print";
		createCodingMemoryExtension({ createProjectStore: () => project, createGlobalStore: () => undefined })(app.pi as never);
		await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
		for (let turn = 1; turn <= 2; turn += 1) {
			const parentId = app.entries.at(-1)?.id ?? null;
			app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
			app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
		}
		await app.commands.get("memory")?.("extract range u2 a2", app.context);
		assert.equal(project.listRecentExtractionJobs().length, 0);
		assert.equal(project.getExtractionProgress("s1", "root"), undefined);
		await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	}
});

test("manual recent and all command scopes use the shared Runner", async () => {
	for (const command of ["extract recent 2", "extract all"]) {
		const project = createTestMemoryStore();
		let calls = 0;
		const app = harness();
		createCodingMemoryExtension({
			createProjectStore: () => project,
			createGlobalStore: () => undefined,
			extract: async () => { calls += 1; return { proposals: [], rejects: [] }; },
		})(app.pi as never);
		await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
		for (let turn = 1; turn <= 2; turn += 1) {
			const parentId = app.entries.at(-1)?.id ?? null;
			app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
			app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
		}
		await app.commands.get("memory")?.(command, app.context);
		assert.equal(calls, 1);
		assert.equal(project.listRecentExtractionJobs()[0]?.mode, "manual-review");
		assert.equal(project.getExtractionProgress("s1", "root")?.processedThroughSequence, 3);
		assert.equal(app.notifications.at(-1), "整理完成：未发现适合长期保存的信息");
		await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	}
});

test("shutdown aborts an in-flight lifecycle Extraction and closes the Store once", async () => {
	const project = createTestMemoryStore();
	let closeCount = 0;
	const originalClose = project.close.bind(project);
	project.close = (() => { closeCount += 1; originalClose(); }) as typeof project.close;
	let started!: () => void;
	const startedPromise = new Promise<void>((resolve) => { started = resolve; });
	let aborted = false;
	const app = harness();
	createCodingMemoryExtension({
		createProjectStore: () => project,
		createGlobalStore: () => undefined,
		extract: async (_ctx, _bundle, signal) => {
			started();
			await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => {
				aborted = true;
				reject(signal.reason);
			}, { once: true }));
			return { proposals: [], rejects: [] };
		},
	})(app.pi as never);
	await app.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, app.context);
	for (let turn = 1; turn <= 5; turn += 1) {
		const parentId = app.entries.at(-1)?.id ?? null;
		app.entries.push({ type: "message", id: `u${turn}`, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content: `request ${turn}`, timestamp: 1 } });
		app.entries.push(assistant(`a${turn}`, `u${turn}`, `answer ${turn}`));
	}
	const settled = app.handlers.get("agent_settled")?.({ type: "agent_settled" }, app.context);
	await startedPromise;
	await app.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, app.context);
	await settled;
	assert.equal(aborted, true);
	assert.equal(closeCount, 1);
});
