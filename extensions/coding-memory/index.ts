import { resolve } from "node:path";
import { estimateTokens, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { composeCapsuleContext } from "./capsule/context-composer.ts";
import { extractCapsule, type CapsuleBundle, type CapsuleExtractionResult } from "./capsule/capsule-extractor.ts";
import {
	CapsuleRunner,
	type CapsuleContextPressureInput,
	type EmergencyAuthorizationRequest,
} from "./capsule/capsule-runner.ts";
import {
	advanceExtractionProgress,
	createExtractionProgress,
	reconcileExtractionProgress,
	type ExtractionProgress,
} from "./domain/extraction-progress.ts";
import { collectCompletedUserTurns, indexSessionBranch, resolveExtractionRange, type SessionBranchIndex } from "./domain/session-turns.ts";
import type { CapsuleTask, ExtractionTask, MemoryTask, SkipTask, TaskRangeRef } from "./domain/task-types.ts";
import { deriveTriggerIntent, type ManualExtractionScope } from "./domain/trigger-rules.ts";
import { ExtractionRunner } from "./extraction/extraction-runner.ts";
import {
	extractionCompletionMessage,
	summarizeExtractionHistory,
} from "./extraction/extraction-history.ts";
import { extractMemoryOperations, type ParsedMemoryOperations } from "./extraction/memory-extractor.ts";
import {
	createAuditEntryData,
	formatAuditEntry,
	formatInjectedContext,
	formatMemoryDetails,
	formatMemoryList,
	type InjectionAuditEntryData,
	promptExcerpt,
} from "./format.ts";
import { memoryHelpText, reviewAndCommitMemoryOperations, showMemoryManager } from "./memory-manager.ts";
import {
	capsuleDetailMarkdown,
	capsuleListMarkdown,
	capsuleRawRecoveryPreview,
	emergencyAuthorizationMarkdown,
} from "./memory-manager-markdown.ts";
import { ArtifactLineageService } from "./management/artifact-lineage.ts";
import { createPiMemoryAssistant, type MemoryAssistant } from "./management/memory-assistant.ts";
import { createMemoryToolRegistry } from "./management/memory-tools.ts";
import type { MemoryToolRegistry } from "./management/memory-tools.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
	type MemoryMutationLock,
} from "./management/mutation-coordinator.ts";
import {
	type AddMemoryInput,
	isMemoryStatus,
	isMemoryType,
	type MemoryScope,
	type MemorySource,
	MemoryStore,
} from "./memory-store.ts";
import { buildFtsQuery, type RetrievalSelection, selectMemories } from "./retrieval.ts";
import { ScopedMemoryStore } from "./scoped-memory-store.ts";
import { MemoryTaskScheduler, type ScheduledTaskResult, type SchedulerTaskControl } from "./workflow/task-scheduler.ts";
import type { WorkflowFallbackDiagnostic } from "./workflow/workflow-diagnostics.ts";
import { tasksFromIntent } from "./workflow/workflow-controller.ts";

const AUDIT_ENTRY_TYPE = "coding-memory-injection";
const PIPELINE_VERSION = "memory-v2";
const CAPSULE_PIPELINE_VERSION = "capsule-v1";

export interface CodingMemoryRuntimeDependencies {
	readonly createProjectStore?: (cwd: string) => MemoryStore;
	readonly createGlobalStore?: () => MemoryStore | undefined;
	readonly extract?: (
		ctx: ExtensionContext,
		bundle: Parameters<typeof extractMemoryOperations>[1],
		signal: AbortSignal,
	) => Promise<ParsedMemoryOperations>;
	readonly now?: () => Date;
	readonly createTaskId?: () => string;
	readonly createMutationLock?: () => MemoryMutationLock;
	readonly createMemoryAssistant?: (ctx: ExtensionCommandContext, registry: MemoryToolRegistry) => MemoryAssistant;
	readonly extractCapsule?: (
		ctx: ExtensionContext,
		bundle: CapsuleBundle,
		signal: AbortSignal,
	) => Promise<CapsuleExtractionResult>;
}

interface RuntimeState {
	readonly store: ScopedMemoryStore;
	readonly sessionId: string;
	readonly piBranchId: string;
	readonly runner: ExtractionRunner;
	readonly capsuleRunner: CapsuleRunner;
	readonly scheduler: MemoryTaskScheduler;
	readonly mutationLock: MemoryMutationLock;
	readonly coordinator: MemoryMutationCoordinator;
	activeAssistant?: MemoryAssistant;
	ctx: ExtensionContext;
	gitBranch?: string;
	selection?: RetrievalSelection;
	promptExcerpt?: string;
	readonly pressureByTaskId: Map<string, CapsuleContextPressureInput>;
	readonly emergencyByTaskId: Map<string, EmergencyAuthorizationRequest>;
	workflowFallback?: WorkflowFallbackDiagnostic;
	accepting: boolean;
	closed: boolean;
}

interface ParsedScopeFlags {
	branchScoped: boolean;
	scope: MemoryScope;
	rest: string;
}

function takeToken(value: string): { token: string; rest: string } {
	const trimmed = value.trim();
	const separator = trimmed.search(/\s/u);
	if (separator === -1) return { token: trimmed, rest: "" };
	return { token: trimmed.slice(0, separator), rest: trimmed.slice(separator).trim() };
}

function parseScopeFlags(value: string): ParsedScopeFlags {
	let rest = value.trim();
	let branchScoped = false;
	let scope: MemoryScope = "project";
	while (rest.startsWith("--")) {
		const part = takeToken(rest);
		if (part.token === "--branch") branchScoped = true;
		else if (part.token === "--global") scope = "global";
		else break;
		rest = part.rest;
	}
	if (branchScoped && scope === "global") throw new Error("--global and --branch cannot be used together");
	return { branchScoped, scope, rest };
}

function sourceFromContext(ctx: ExtensionContext): MemorySource {
	return { sessionId: ctx.sessionManager.getSessionId(), entryId: ctx.sessionManager.getLeafId() ?? undefined };
}

function helpText(): string {
	return [
		"Memory 保存希望 Agent 在以后的对话中继续使用的信息。",
		"",
		"输入 /memory 打开可交互管理台。系统每五个真实用户回合自动批量整理一次。",
		"项目记忆只在当前项目生效；全局记忆在所有项目生效。",
		"",
		"高级命令：",
		"/memory add [--global|--branch] <type> <content>",
		"/memory list [--global] [active|disabled|superseded|all]",
		"/memory show|edit|pin|unpin|disable|enable|delete [--global] ...",
		"/memory supersede [--global|--branch] <id> <type> <content>",
		"/memory keywords [--global] <id> <comma-separated-keywords>",
		"/memory auto on|off",
		"/memory extract [current|recent <count>|all|range <startEntryId> <endEntryId>]",
		"/memory capsule <startEntryId> <endEntryId>",
		"/memory capsules [active|inactive|failed|all]",
		"/memory capsule-show|capsule-deactivate <capsuleId>",
	].join("\n");
}

function parseManualScope(value: string): ManualExtractionScope {
	const action = takeToken(value);
	if (!action.token || action.token === "current") {
		if (action.rest) throw new Error("Usage: /memory extract current");
		return { type: "current-turn" };
	}
	if (action.token === "all") {
		if (action.rest) throw new Error("Usage: /memory extract all");
		return { type: "all-unprocessed" };
	}
	if (action.token === "recent") {
		const count = Number(action.rest);
		if (!Number.isInteger(count) || count <= 0) throw new Error("Usage: /memory extract recent <positive-count>");
		return { type: "recent-turns", count };
	}
	if (action.token === "range") {
		const start = takeToken(action.rest);
		const end = takeToken(start.rest);
		if (!start.token || !end.token || end.rest) {
			throw new Error("Usage: /memory extract range <startEntryId> <endEntryId>");
		}
		return { type: "selected-range", startEntryId: start.token, endEntryId: end.token };
	}
	throw new Error(`Unknown extraction scope: ${action.token}`);
}

function rangeRef(range: ReturnType<typeof resolveExtractionRange>): TaskRangeRef {
	return Object.freeze({
		sessionId: range.sessionId,
		branchId: range.branchId,
		startEntryId: range.startEntryId,
		endEntryId: range.endEntryId,
		startSequence: range.startSequence,
		endSequence: range.endSequence,
	});
}

export function createCodingMemoryExtension(dependencies: CodingMemoryRuntimeDependencies = {}) {
	const now = dependencies.now ?? (() => new Date());
	let idSequence = 0;
	const createTaskId = dependencies.createTaskId ?? (() => `memory-task-${++idSequence}`);
	return function codingMemoryExtension(pi: ExtensionAPI): void {
		let runtime: RuntimeState | undefined;
		let disabledReason: string | undefined;

		const currentGitBranch = async (cwd: string): Promise<string | undefined> => {
			try {
				const result = await pi.exec("git", ["branch", "--show-current"], { cwd, timeout: 2000 });
				return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
			} catch {
				return undefined;
			}
		};

		const branchForState = (state: RuntimeState): SessionBranchIndex => indexSessionBranch({
			sessionId: state.sessionId,
			branchId: state.piBranchId,
			entries: state.ctx.sessionManager.getBranch(),
		});

		const progressFor = (state: RuntimeState, branch: SessionBranchIndex): ExtractionProgress => {
			const current = state.store.getExtractionProgress(branch.sessionId, branch.branchId) ??
				createExtractionProgress(branch.sessionId, branch.branchId, now().toISOString());
			return reconcileExtractionProgress(current, collectCompletedUserTurns(branch), now().toISOString());
		};

		const executeTask = async (task: MemoryTask, control: SchedulerTaskControl): Promise<ScheduledTaskResult> => {
			const state = runtime;
			if (!state || state.closed) return { taskId: task.id, status: "cancelled" };
			if (task.type === "extraction") return state.runner.runScheduled(task, control);
			if (task.type === "capsule") {
				const pressure = state.pressureByTaskId.get(task.id);
				if (!pressure) return state.capsuleRunner.runScheduled(task, control);
				state.pressureByTaskId.delete(task.id);
				const result = await state.capsuleRunner.runForContextPressure(task, control.signal, pressure, control);
				if (result.authorizationRequest) state.emergencyByTaskId.set(task.id, result.authorizationRequest);
				state.workflowFallback = result.code ? { code: result.code, taskId: task.id } : undefined;
				if (result.status === "completed" || result.status === "completed-without-change") {
					return { taskId: task.id, status: "completed", ...(result.code ? { code: result.code } : {}) };
				}
				return {
					taskId: task.id,
					status: result.status === "cancelled" ? "cancelled" : "failed",
					...(result.code ? { code: result.code } : {}),
				};
			}
			if (task.type === "skip") {
				if (!task.confirmedByUser) return { taskId: task.id, status: "failed", code: "skip-not-confirmed" };
				const branch = branchForState(state);
				const range = resolveExtractionRange(branch, {
					type: "selected-range", startEntryId: task.range.startEntryId, endEntryId: task.range.endEntryId,
				});
				const progress = progressFor(state, branch);
				const advanced = advanceExtractionProgress({
					progress, range, allTurns: collectCompletedUserTurns(branch), outcome: "skip-confirmed",
					updatedAt: now().toISOString(),
				});
				control.enterCommitGate();
				try {
					state.store.commitConfirmedSkip({ identity: task.range, progress: advanced });
				} finally {
					control.leaveCommitGate();
				}
				return { taskId: task.id, status: "completed" };
			}
			return { taskId: task.id, status: "failed", code: "unsupported-task" };
		};

		const closeRuntime = async (): Promise<void> => {
			const state = runtime;
			runtime = undefined;
			if (!state || state.closed) return;
			state.accepting = false;
			state.activeAssistant?.dispose();
			state.activeAssistant = undefined;
			await state.scheduler.shutdown();
			state.closed = true;
			state.store.close();
		};

		const initialize = async (ctx: ExtensionContext): Promise<void> => {
			await closeRuntime();
			disabledReason = undefined;
			if (!ctx.isProjectTrusted()) {
				disabledReason = "Coding memory is disabled because this project is not trusted.";
				ctx.ui.notify(disabledReason, "warning");
				return;
			}
			try {
				const projectStore = dependencies.createProjectStore?.(ctx.cwd) ?? new MemoryStore(ctx.cwd, {
					databasePath: resolve(ctx.cwd, CONFIG_DIR_NAME, "memory", "memory.sqlite3"), scope: "project",
				});
				let globalStore: MemoryStore | undefined;
				let globalError: string | undefined;
				try {
					if (dependencies.createGlobalStore) globalStore = dependencies.createGlobalStore();
					else {
						const agentDir = getAgentDir();
						globalStore = new MemoryStore(agentDir, { databasePath: resolve(agentDir, "memory", "memory.sqlite3"), scope: "global" });
					}
				} catch (error) {
					globalError = error instanceof Error ? error.message : String(error);
				}
				const store = new ScopedMemoryStore({ project: projectStore, global: globalStore, globalError });
				const mutationLock = dependencies.createMutationLock?.() ?? new SerialMemoryMutationLock();
				const coordinator = new MemoryMutationCoordinator({ store, lock: mutationLock });
				let state!: RuntimeState;
				const runner = new ExtractionRunner({
					store,
					getBranch: () => branchForState(state),
					selectActiveMemories: () => store.listActiveMemories(state.gitBranch),
					extract: (bundle, signal) => {
						const timed = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
						return dependencies.extract
							? dependencies.extract(state.ctx, bundle, timed)
							: extractMemoryOperations(state.ctx, bundle, timed);
					},
					now,
					pipelineVersion: PIPELINE_VERSION,
					projectPath: ctx.cwd,
					candidateTtlDays: store.getCandidateTtlDays(),
					mutationLock,
				});
				const capsuleRunner = new CapsuleRunner({
					store: projectStore,
					getBranch: () => branchForState(state),
					getProgress: () => progressFor(state, branchForState(state)),
					extract: (bundle, signal) => {
						const timed = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
						return dependencies.extractCapsule
							? dependencies.extractCapsule(state.ctx, bundle, timed)
							: extractCapsule(state.ctx, bundle, timed);
					},
					pipelineVersion: CAPSULE_PIPELINE_VERSION,
					mutationLock,
				});
				const scheduler = new MemoryTaskScheduler(executeTask);
				state = {
					store, sessionId: ctx.sessionManager.getSessionId(),
					piBranchId: "root",
					runner, capsuleRunner, scheduler, mutationLock, coordinator, ctx,
					pressureByTaskId: new Map(), emergencyByTaskId: new Map(),
					gitBranch: await currentGitBranch(ctx.cwd), accepting: true, closed: false,
				};
				runtime = state;
			} catch (error) {
				disabledReason = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Coding memory disabled: ${disabledReason}`, "error");
			}
		};

		const requireRuntime = (): RuntimeState => {
			if (!runtime || !runtime.accepting) throw new Error(disabledReason ?? "Coding memory is not initialized");
			return runtime;
		};

		const enqueueTasks = async (state: RuntimeState, tasks: readonly MemoryTask[]): Promise<readonly ScheduledTaskResult[]> => {
			if (!state.accepting) throw new Error("Memory workflow is shutting down");
			return Promise.all(tasks.map((task) => state.scheduler.enqueue(task)));
		};

		const requestCapsule = async (
			state: RuntimeState,
			ctx: ExtensionContext,
			startEntryId: string,
			endEntryId: string,
			reason: "agent" | "context-pressure" | "manual",
			pressure?: CapsuleContextPressureInput,
		): Promise<readonly ScheduledTaskResult[]> => {
			state.ctx = ctx;
			const branch = branchForState(state);
			const progress = progressFor(state, branch);
			const intent = deriveTriggerIntent({
				event: { type: "capsule-request", startEntryId, endEntryId, reason },
				progress,
				turns: collectCompletedUserTurns(branch),
			});
			if (!intent) return [];
			const tasks = tasksFromIntent({ intent, branch, progress, factory: { createId: createTaskId } }).tasks;
			if (pressure) {
				for (const task of tasks) if (task.type === "capsule") state.pressureByTaskId.set(task.id, pressure);
			}
			return enqueueTasks(state, tasks);
		};

		const runManualExtraction = async (state: RuntimeState, ctx: ExtensionCommandContext, scope: ManualExtractionScope): Promise<void> => {
			state.ctx = ctx;
			const branch = branchForState(state);
			let progress = progressFor(state, branch);
			if (scope.type === "selected-range") {
				const selected = resolveExtractionRange(branch, scope);
				const pending = collectCompletedUserTurns(branch).filter((turn) => turn.endSequence > progress.processedThroughSequence);
				const gap = pending.filter((turn) => turn.endSequence < selected.startSequence);
				if (gap.length > 0) {
					if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("Selected range has an unprocessed gap and requires interactive confirmation");
					const choice = await ctx.ui.select("所选范围前还有未整理回合", ["整理 gap 并继续", "Skip gap 并继续", "取消"]);
					if (!choice || choice === "取消") return;
					const lastGap = gap.at(-1)!;
					if (choice === "整理 gap 并继续") {
						const intent = deriveTriggerIntent({
							event: { type: "agent-settled" }, progress,
							turns: gap.length >= 5 ? gap : collectCompletedUserTurns(branch),
						});
						const automaticIntent = intent?.type === "periodic-extraction" && intent.throughSequence <= lastGap.endSequence
							? intent
							: { type: "periodic-extraction" as const, throughEntryId: lastGap.endEntryId, throughSequence: lastGap.endSequence };
						await enqueueTasks(state, tasksFromIntent({ intent: automaticIntent, branch, progress, factory: { createId: createTaskId } }).tasks);
					} else {
						const confirmed = await ctx.ui.confirm("确认 Skip gap？", "Skip 只记录范围标识并连续推进 cursor，不保存消息正文，也不会提取这些回合。");
						if (!confirmed) return;
						const firstGap = gap[0]!;
						const skipRange = resolveExtractionRange(branch, { type: "selected-range", startEntryId: firstGap.startEntryId, endEntryId: lastGap.endEntryId });
						const skipTask: SkipTask = { id: createTaskId(), type: "skip", status: "queued", range: rangeRef(skipRange), confirmedByUser: true };
						await enqueueTasks(state, [skipTask]);
					}
					progress = progressFor(state, branch);
				}
			}
			const intent = deriveTriggerIntent({ event: { type: "manual-memory", scope }, progress, turns: collectCompletedUserTurns(branch) });
			if (!intent) return;
			const results = await enqueueTasks(state, tasksFromIntent({ intent, branch, progress, factory: { createId: createTaskId } }).tasks);
			const failed = results.find((result) => result.status !== "completed");
			if (failed) {
				ctx.ui.notify(`Memory 整理失败：${failed.code ?? failed.status}`, "warning");
				return;
			}
			const committedJobIds = [...new Set(results.flatMap((result) => result.committedJobIds ?? []))];
			const history = committedJobIds.flatMap((jobId) => {
				const item = state.store.getExtractionHistoryItem(jobId);
				return item ? [item] : [];
			});
			const operationCount = new Set(
				history.flatMap((item) => item.results.map((result) => result.operationId)),
			).size;
			ctx.ui.notify(
				extractionCompletionMessage(summarizeExtractionHistory(history), operationCount),
				"info",
			);
		};

		const branchForMemory = (state: RuntimeState, branchScoped: boolean): string | undefined => {
			if (!branchScoped) return undefined;
			if (!state.gitBranch) throw new Error("Cannot create branch-scoped memory because the current Git branch is unavailable");
			return state.gitBranch;
		};

		const parseNewMemory = (value: string, state: RuntimeState, ctx: ExtensionContext): { scope: MemoryScope; input: Omit<AddMemoryInput, "supersedesId"> } => {
			const { branchScoped, scope, rest } = parseScopeFlags(value);
			const typePart = takeToken(rest);
			if (!isMemoryType(typePart.token)) throw new Error(`Invalid memory type: ${typePart.token || "(missing)"}`);
			if (!typePart.rest) throw new Error("Memory content is required");
			return { scope, input: { type: typePart.token, content: typePart.rest, branch: branchForMemory(state, branchScoped), source: sourceFromContext(ctx) } };
		};

		const runCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
			try {
				const state = requireRuntime();
				state.ctx = ctx;
				state.gitBranch = await currentGitBranch(ctx.cwd);
				const actionPart = takeToken(args);
				const action = actionPart.token;
				if (!action) {
					if (ctx.mode !== "tui") ctx.ui.notify(helpText(), "info");
					else {
						const createAssistant = ctx.model ? () => {
							const lineage = new ArtifactLineageService(state.store);
							const registry = createMemoryToolRegistry({
								store: state.store,
								createDraft: (operations) => state.coordinator.createDraft(operations, "memory-llm"),
								lineage,
							});
							const assistant = dependencies.createMemoryAssistant?.(ctx, registry) ??
								createPiMemoryAssistant(ctx, registry);
							state.activeAssistant = assistant;
							return assistant;
						} : undefined;
						try {
							await showMemoryManager({
								store: state.store, coordinator: state.coordinator, ctx, source: sourceFromContext(ctx),
								workflowIdentity: { sessionId: state.sessionId, branchId: state.piBranchId },
								workflowScheduler: () => state.scheduler.lifecycleSnapshot(),
								workflowFallback: () => state.workflowFallback,
								createAssistant,
							});
						} finally {
							state.activeAssistant?.dispose();
							state.activeAssistant = undefined;
						}
					}
					return;
				}
				switch (action) {
					case "extract": await runManualExtraction(state, ctx, parseManualScope(actionPart.rest)); return;
					case "capsule": {
						const start = takeToken(actionPart.rest);
						const end = takeToken(start.rest);
						if (!start.token || !end.token || end.rest) throw new Error("Usage: /memory capsule <startEntryId> <endEntryId>");
						const results = await requestCapsule(state, ctx, start.token, end.token, "manual");
						const failed = results.find((result) => result.status !== "completed");
						ctx.ui.notify(failed ? `Capsule 未生成：${failed.code ?? failed.status}` : "Capsule 已生成并激活", failed ? "warning" : "info");
						return;
					}
					case "capsules": {
						const status = actionPart.rest.trim() || "all";
						if (!(["active", "inactive", "failed", "all"] as const).includes(status as never)) {
							throw new Error("Usage: /memory capsules [active|inactive|failed|all]");
						}
						ctx.ui.notify(capsuleListMarkdown(state.store.project.listCapsules(status === "all" ? {} : { status: status as "active" | "inactive" | "failed" })), "info");
						return;
					}
					case "capsule-show": {
						const capsule = state.store.project.getCapsule(actionPart.rest.trim());
						if (!capsule) throw new Error(`Capsule not found: ${actionPart.rest.trim() || "(missing)"}`);
						ctx.ui.notify(capsuleDetailMarkdown(capsule), "info");
						return;
					}
					case "capsule-deactivate": {
						const id = actionPart.rest.trim();
						const capsule = state.store.project.getCapsule(id);
						if (!capsule) throw new Error(`Capsule not found: ${id || "(missing)"}`);
						if (capsule.status !== "active") throw new Error(`Capsule is not active: ${id}`);
						if (!ctx.hasUI || !await ctx.ui.confirm("停用 Capsule 并恢复原始上下文？", capsuleRawRecoveryPreview(capsule))) return;
						await state.mutationLock.runExclusive(() => state.store.project.deactivateCapsule(id, "user", "Restore raw Session context"));
						ctx.ui.notify(`Capsule ${id} 已停用；下次请求恢复原始上下文`, "info");
						return;
					}
					case "auto": {
						const value = actionPart.rest.trim();
						if (!value) ctx.ui.notify(`五回合自动整理当前为：${state.store.isAutoExtractEnabled() ? "开启" : "关闭"}`, "info");
						else {
							if (value !== "on" && value !== "off") throw new Error("Usage: /memory auto on|off");
							state.store.setAutoExtractEnabled(value === "on");
							ctx.ui.notify(`Memory 五回合自动整理已${value === "on" ? "开启" : "关闭"}`, "info");
						}
						return;
					}
					case "help": ctx.ui.notify(memoryHelpText(), "info"); return;
					case "add": {
						const parsed = parseNewMemory(actionPart.rest, state, ctx);
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "create-memory", scope: parsed.scope, ...parsed.input }],
						});
						const memory = result?.status === "committed" ? result.results?.[0] as { id?: string } : undefined;
						if (memory?.id) ctx.ui.notify(`Added ${memory.id}`, "info"); return;
					}
					case "list": {
						const parsed = parseScopeFlags(actionPart.rest);
						const status = parsed.rest || "active";
						if (status !== "all" && !isMemoryStatus(status)) throw new Error(`Invalid memory status: ${status}`);
						ctx.ui.notify(formatMemoryList(state.store.listMemories(status === "all" ? undefined : status).filter((memory) => memory.scope === parsed.scope)), "info"); return;
					}
					case "show": {
						const parsed = parseScopeFlags(actionPart.rest); const memory = state.store.getMemory(parsed.scope, parsed.rest);
						if (!memory) throw new Error(`Memory not found in ${parsed.scope}: ${parsed.rest || "(missing)"}`);
						ctx.ui.notify(formatMemoryDetails(memory), "info"); return;
					}
					case "edit": {
						const parsed = parseScopeFlags(actionPart.rest); const id = takeToken(parsed.rest);
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "edit-memory", scope: parsed.scope, memoryId: id.token, content: id.rest }],
						});
						if (result?.status === "committed") ctx.ui.notify(`Updated ${id.token}`, "info"); return;
					}
					case "pin": case "unpin": {
						const parsed = parseScopeFlags(actionPart.rest);
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "set-pinned", scope: parsed.scope, memoryId: parsed.rest, pinned: action === "pin" }],
						});
						if (result?.status === "committed") ctx.ui.notify(`${parsed.rest} ${action === "pin" ? "pinned" : "unpinned"}`, "info"); return;
					}
					case "disable": case "enable": {
						const parsed = parseScopeFlags(actionPart.rest); const status = action === "enable" ? "active" : "disabled";
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "set-status", scope: parsed.scope, memoryId: parsed.rest, status }],
						});
						if (result?.status === "committed") ctx.ui.notify(`${parsed.rest} is now ${status}`, "info"); return;
					}
					case "supersede": {
						const parsed = parseScopeFlags(actionPart.rest); const id = takeToken(parsed.rest);
						const next = parseNewMemory(`${parsed.scope === "global" ? "--global " : parsed.branchScoped ? "--branch " : ""}${id.rest}`, state, ctx);
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "supersede-memory", scope: parsed.scope, memoryId: id.token, replacement: next.input }],
						});
						if (result?.status === "committed") ctx.ui.notify(`Superseded ${id.token}`, "info"); return;
					}
					case "delete": {
						const parsed = parseScopeFlags(actionPart.rest);
						if (!state.store.getMemory(parsed.scope, parsed.rest)) throw new Error(`Memory not found in ${parsed.scope}: ${parsed.rest || "(missing)"}`);
						await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "delete-memory", scope: parsed.scope, memoryId: parsed.rest }],
						});
						return;
					}
					case "keywords": {
						const parsed = parseScopeFlags(actionPart.rest); const id = takeToken(parsed.rest);
						const keywords = id.rest.split(",");
						const result = await reviewAndCommitMemoryOperations({
							coordinator: state.coordinator, ctx,
							operations: [{ kind: "set-keywords", scope: parsed.scope, memoryId: id.token, keywords }],
						});
						if (result?.status === "committed") ctx.ui.notify(`Updated keywords for ${id.token}`, "info"); return;
					}
					default: throw new Error(`Unknown memory action: ${action}. Run /memory to open the manager.`);
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		};

		pi.registerEntryRenderer<InjectionAuditEntryData>(AUDIT_ENTRY_TYPE, (entry, { expanded }, theme) => new Text(
			theme.fg("muted", entry.data ? formatAuditEntry(entry.data, expanded) : "Invalid memory injection audit"), 0, 0,
		));
		pi.registerTool({
			name: "memory_capsule",
			label: "Memory Capsule",
			description: "Compress a safe processed range of the current Session without changing raw history.",
			promptSnippet: "Create a reversible Session Capsule for a completed range.",
			parameters: Type.Object({
				startEntryId: Type.String({ minLength: 1, maxLength: 200 }),
				endEntryId: Type.String({ minLength: 1, maxLength: 200 }),
			}, { additionalProperties: false }),
			executionMode: "sequential",
			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				const state = requireRuntime();
				const results = await requestCapsule(state, ctx, params.startEntryId, params.endEntryId, "agent");
				const result = results.at(-1) ?? { taskId: "none", status: "failed" as const, code: "no-task" };
				return {
					content: [{ type: "text", text: JSON.stringify({ status: result.status, code: result.code, taskId: result.taskId }) }],
					details: { results },
					isError: result.status !== "completed",
				};
			},
		});
		pi.registerCommand("memory", { description: "Open the interactive project/global memory manager", handler: runCommand });
		pi.on("session_start", async (_event, ctx) => initialize(ctx));
		pi.on("session_shutdown", async () => closeRuntime());
		pi.on("session_before_compact", async (_event, ctx) => {
			const state = runtime;
			if (!state?.accepting) return;
			try {
				const branch = branchForState(state);
				const turns = collectCompletedUserTurns(branch);
				const firstTurn = turns[0];
				const lastTurn = turns.at(-1);
				const usage = ctx.getContextUsage?.();
				if (!firstTurn || !lastTurn || !usage || usage.tokens === null) return;
				const reserve = Math.min(
					Math.max(1_024, ctx.model?.maxTokens ?? 4_096),
					Math.max(1, Math.floor(usage.contextWindow * 0.25)),
				);
				const pressure: CapsuleContextPressureInput = {
					estimatedContextTokens: usage.tokens,
					contextWindowTokens: usage.contextWindow,
					nextCallReserveTokens: reserve,
					estimationErrorRatio: 0.1,
					softThresholdRatio: 0.75,
					hardThresholdRatio: 0.9,
					estimateMessageTokens: estimateTokens,
				};
				const results = await requestCapsule(
					state, ctx, firstTurn.startEntryId, lastTurn.endEntryId, "context-pressure", pressure,
				);
				const authorizationResult = results.find((result) => result.code === "emergency-authorization-required");
				const authorization = authorizationResult
					? state.emergencyByTaskId.get(authorizationResult.taskId)
					: undefined;
				if (!authorization) return;
				state.emergencyByTaskId.delete(authorization.taskId);
				const warning = emergencyAuthorizationMarkdown(authorization);
				if (!ctx.hasUI) {
					state.workflowFallback = { code: "emergency-authorization-required", taskId: authorization.taskId };
					state.capsuleRunner.discardEmergencyAuthorization(authorization.id);
					ctx.ui.notify(`Emergency Capsule authorization required; current call stopped.\n${warning}`, "error");
					ctx.abort();
					return;
				}
				const confirmed = await ctx.ui.confirm("一次性授权 Emergency Capsule？", warning);
				if (!confirmed) {
					state.workflowFallback = { code: "emergency-authorization-declined", taskId: authorization.taskId };
					state.capsuleRunner.discardEmergencyAuthorization(authorization.id);
					ctx.ui.notify("Emergency Capsule 未授权；当前调用已停止。", "warning");
					ctx.abort();
					return;
				}
				const emergencyTask: CapsuleTask = {
					id: authorization.taskId,
					type: "capsule",
					status: "waiting-for-confirmation",
					reason: "context-pressure",
					range: authorization.range,
				};
				const emergency = await state.capsuleRunner.runEmergency(
					emergencyTask, authorization.id, AbortSignal.timeout(45_000),
				);
				if (emergency.status === "completed") {
					state.workflowFallback = undefined;
					ctx.ui.notify(`Emergency Capsule ${emergency.capsuleId} 已激活；Memory coverage 仍待补提取。`, "warning");
				} else {
					state.workflowFallback = { code: emergency.code ?? emergency.status, taskId: authorization.taskId };
					ctx.ui.notify(`Emergency Capsule 失败：${emergency.code ?? emergency.status}；当前调用已停止。`, "error");
					ctx.abort();
				}
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`Context-pressure Capsule unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		});

		pi.on("before_agent_start", async (event, ctx) => {
			const state = runtime;
			if (!state) return;
			state.ctx = ctx;
			try {
				state.gitBranch = await currentGitBranch(ctx.cwd);
				const memories = state.store.listActiveMemories(state.gitBranch);
				const ftsQuery = buildFtsQuery(event.prompt);
				const selection = selectMemories({ memories, ftsMatches: ftsQuery ? state.store.searchFts(ftsQuery) : [], prompt: event.prompt, tokenBudget: state.store.getMemoryTokenBudget() });
				state.selection = selection.items.length > 0 ? selection : undefined;
				state.promptExcerpt = state.selection ? promptExcerpt(event.prompt) : undefined;
			} catch (error) {
				state.selection = undefined;
				state.promptExcerpt = undefined;
				if (ctx.hasUI) ctx.ui.notify(`Memory retrieval unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		});

		pi.on("agent_settled", async (_event, ctx) => {
			const state = runtime;
			if (!state?.accepting || !state.store.isAutoExtractEnabled()) return;
			state.ctx = ctx;
			try {
				const branch = branchForState(state);
				const turns = collectCompletedUserTurns(branch);
				const progress = progressFor(state, branch);
				state.store.putExtractionProgress(progress);
				const intent = deriveTriggerIntent({ event: { type: "agent-settled" }, progress, turns });
				if (!intent) return;
				await enqueueTasks(state, tasksFromIntent({ intent, branch, progress, factory: { createId: createTaskId } }).tasks);
			} catch (error) {
				if (state.accepting && ctx.hasUI) ctx.ui.notify(`Memory 自动整理失败：${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		});

		pi.on("context", async (event, ctx) => {
			const state = runtime;
			if (!state) return;
			let messages: readonly AgentMessage[] = event.messages;
			try {
				const branch = branchForState(state);
				const activeCapsules = state.store.project.listActiveCapsules(branch.sessionId, branch.branchId);
				if (activeCapsules.length > 0) messages = composeCapsuleContext({ branch, messages, activeCapsules });
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`Capsule context unavailable; using raw Session: ${error instanceof Error ? error.message : String(error)}`, "warning");
				messages = event.messages;
			}
			if (!state.selection || state.promptExcerpt === undefined) {
				return messages === event.messages ? undefined : { messages: [...messages] };
			}
			const selection = state.selection;
			let injectionId: string | undefined;
			try {
				injectionId = state.store.writeInjectionAudit({
					sessionId: state.sessionId, sessionEntryId: ctx.sessionManager.getLeafId() ?? undefined,
					promptExcerpt: state.promptExcerpt, tokenBudget: selection.tokenBudget,
					estimatedTokens: selection.estimatedTokens, candidateCount: selection.candidateCount,
					omittedCount: selection.omittedCount, items: selection.items.map((item, position) => ({ ...item, position })),
				});
				pi.appendEntry(AUDIT_ENTRY_TYPE, createAuditEntryData(injectionId, selection));
				const memoryMessage: AgentMessage = { role: "custom", customType: "coding-memory-context", content: formatInjectedContext(selection), display: false, details: { injectionId }, timestamp: Date.now() };
				return { messages: [...messages, memoryMessage] };
			} catch (error) {
				if (injectionId) try { state.store.deleteInjectionAudit(injectionId); } catch { /* Preserve original error. */ }
				ctx.ui.notify(`Memory injection cancelled: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		});
	};
}

export default createCodingMemoryExtension();
