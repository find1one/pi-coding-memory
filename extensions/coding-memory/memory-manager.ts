import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { copyToClipboard, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { redactLikelySecrets } from "./candidate-consolidator.ts";
import {
	candidateReviewMarkdown,
	extractionDiagnosticMarkdown,
	extractionHistoryDetailMarkdown,
	extractionHistoryListMarkdown,
	extractionHistoryResultActions,
	extractionHistoryResultMarkdown,
	managerListMarkdown,
	queuedCandidateReviewMarkdown,
	recentSuggestionPickerMarkdown,
	recoveryMarkdown,
	replacementPickerMarkdown,
	tokenBudgetMarkdown,
	memoryAssistantMarkdown,
} from "./memory-manager-markdown.ts";
import type { ExtractionHistoryResult } from "./extraction/extraction-history.ts";
import {
	buildManagerRows,
	candidateRowKey,
	MEMORY_FILTERS,
	type MemoryFilter,
	managerFooter,
	memoryRowKey,
	replacementMemoryOptions,
	resolveSelectedIndex,
	selectedKeyAfterRemoval,
	type MemoryWorkflowDiagnostics,
} from "./memory-manager-model.ts";
import {
	MEMORY_TYPES,
	type MemoryCandidate,
	type MemoryRecord,
	type MemoryRecoveryOperation,
	type MemoryScope,
	type MemorySource,
} from "./memory-store.ts";
import type { MemoryManagementOperation } from "./management/memory-change-set.ts";
import type { MemoryAssistant } from "./management/memory-assistant.ts";
import {
	type MemoryMutationCommitResult,
	MemoryMutationCoordinator,
} from "./management/mutation-coordinator.ts";
import {
	buildWorkflowDiagnostics,
	type WorkflowFallbackDiagnostic,
} from "./workflow/workflow-diagnostics.ts";
import type { SchedulerLifecycleSnapshot } from "./workflow/task-scheduler.ts";
import { buildFtsQuery, MEMORY_TOKEN_BUDGET_OPTIONS, type MemoryTokenBudget } from "./retrieval.ts";
import type { MemoryListItem, ScopedMemoryStore } from "./scoped-memory-store.ts";
import type { MemoryChangeSet } from "./storage/management-store.ts";

type ManagerPage =
	| "list"
	| "detail"
	| "candidate"
	| "picker"
	| "replacementPicker"
	| "budget"
	| "queue"
	| "diagnostic"
	| "recovery"
	| "filter"
	| "chat"
	| "help"
	| "history"
	| "history-detail"
	| "history-result";

interface ManagerState {
	page: ManagerPage;
	filter: MemoryFilter;
	query: string;
	selectedKey?: string;
	checkedCandidateIds: Set<string>;
	reviewQueue: string[];
	reviewIndex: number;
	reviewSaved: number;
	reviewSkipped: number;
	reviewFailed: number;
	pickerIndex: number;
	replacementFor?: MemoryRecord;
	replacementIndex: number;
	budgetIndex: number;
	historyIndex: number;
	historyResultIndex: number;
	historyResultActionIndex: number;
	selectedHistoryJobId?: string;
	expandedHistoryResultIndex?: number;
	detailReturnPage?: "list" | "history-detail" | "history-result";
}

type ManagerAction =
	| { type: "close" }
	| { type: "add" }
	| { type: "toggleAuto" }
	| { type: "setTokenBudget"; tokenBudget: MemoryTokenBudget }
	| { type: "search" }
	| { type: "chatPrompt" }
	| { type: "acceptCandidate"; candidate: MemoryCandidate; scope: MemoryScope; fromQueue: boolean }
	| { type: "editCandidate"; candidate: MemoryCandidate; fromQueue: boolean; acceptAfterEdit: boolean }
	| { type: "changeCandidateScope"; candidate: MemoryCandidate }
	| { type: "changeCandidateType"; candidate: MemoryCandidate }
	| { type: "ignoreCandidate"; candidate: MemoryCandidate; fromQueue: boolean }
	| { type: "retryRecovery"; recovery: MemoryRecoveryOperation }
	| { type: "copyHistoryResult"; result: ExtractionHistoryResult }
	| { type: "recoverHistoryResult"; result: ExtractionHistoryResult }
	| { type: "edit"; memory: MemoryRecord }
	| { type: "pin"; memory: MemoryRecord }
	| { type: "status"; memory: MemoryRecord }
	| { type: "replaceWithExisting"; memory: MemoryRecord; replacement: MemoryRecord }
	| { type: "move"; memory: MemoryRecord }
	| { type: "delete"; memory: MemoryRecord };

export interface MemoryManagerOptions {
	store: ScopedMemoryStore;
	coordinator: MemoryMutationCoordinator;
	ctx: ExtensionCommandContext;
	source: MemorySource;
	initialPage?: ManagerPage;
	workflowIdentity?: { sessionId: string; branchId: string };
	workflowScheduler?: () => SchedulerLifecycleSnapshot;
	workflowFallback?: () => WorkflowFallbackDiagnostic | undefined;
	createAssistant?: () => MemoryAssistant;
	copyText?: (text: string) => Promise<void>;
}

export async function reviewAndCommitMemoryOperations(input: {
	readonly coordinator: MemoryMutationCoordinator;
	readonly ctx: ExtensionCommandContext;
	readonly operations: readonly MemoryManagementOperation[];
}): Promise<MemoryMutationCommitResult | undefined> {
	const draft = input.coordinator.createDraft(input.operations, "manual-ui");
	return reviewAndCommitMemoryChangeSet({ coordinator: input.coordinator, ctx: input.ctx, changeSet: draft });
}

function changeSetReviewBody(changeSet: MemoryChangeSet): string {
	const preview = changeSet.operations.map((operation) => JSON.stringify(operation.afterPreview, null, 2)).join("\n\n");
	const scopes = [...new Set(changeSet.operations.flatMap((operation) => {
		const typed = operation.typedOperation;
		return typed.scope === "project" || typed.scope === "global" ? [typed.scope] : [];
	}))];
	const details = [
		`ChangeSet: ${changeSet.id}`,
		`目标数量: ${changeSet.operations.length}`,
		`Scope: ${scopes.length > 0 ? scopes.join(", ") : "project"}`,
	];
	if (changeSet.riskLevel === "strong") details.push("不可逆影响: 此操作可能永久删除、替代或跨范围移动数据。提交后不能自动撤销。");
	return `${details.join("\n")}\n\n${preview}`;
}

export async function reviewAndCommitMemoryChangeSet(input: {
	readonly coordinator: MemoryMutationCoordinator;
	readonly ctx: ExtensionCommandContext;
	readonly changeSet: MemoryChangeSet;
}): Promise<MemoryMutationCommitResult | undefined> {
	const draft = input.changeSet;
	if (draft.status !== "draft") throw new Error(`Memory ChangeSet is not a draft: ${draft.id}`);
	input.coordinator.requestConfirmation(draft.id, draft.createdBy);
	const preview = changeSetReviewBody(draft);
	if (!input.ctx.hasUI) {
		input.coordinator.reject(draft.id, "manual-ui", "Interactive confirmation was unavailable");
		throw new Error(`Memory mutation requires interactive confirmation. ChangeSet ${draft.id} was rejected.\n${preview}`);
	}
	let confirmed: boolean;
	if (draft.riskLevel === "strong") {
		const phrase = `CONFIRM ${draft.id}`;
		const typed = await input.ctx.ui.input(`强确认 · ${draft.summary}\n${preview}`, phrase);
		confirmed = typed?.trim() === phrase;
	} else {
		confirmed = await input.ctx.ui.confirm(draft.summary, preview);
	}
	if (!confirmed) {
		input.coordinator.reject(draft.id, "user", "User rejected the ChangeSet preview");
		return undefined;
	}
	const result = await input.coordinator.commit(draft.id, { level: draft.riskLevel, actor: "user" });
	if (result.status === "stale") input.ctx.ui.notify("Memory 已变化；旧预览已失效，请重新操作并确认。", "warning");
	else if (result.status === "failed") input.ctx.ui.notify("Memory 变更失败；未提交的同库变更已回滚。", "warning");
	return result;
}

const FILTERS = MEMORY_FILTERS;

const HELP_MARKDOWN = `# Memory 使用帮助

Memory 用来保存希望 Agent 在以后的对话中继续遵守的信息。

## 快捷键

- \`↑↓\` / \`j/k\` 移动 · \`Enter\` 打开或确认 · \`Esc\` 返回、清除条件或关闭
- \`A\` 添加或审核候选 · \`R\` 打开第一条待确认建议 · \`T\` 切换五回合自动整理
- \`B\` 切换记忆预算 · \`/\` 搜索 · \`F\` 筛选 · \`?\` 查看此帮助

系统只在三种条件下整理原始对话：每完成五个真实用户回合、Capsule 前置 barrier、或用户通过 \`/memory extract\` 手动指定范围。管理对话、工具调用、重试和 continuation 不计回合。

自动整理中，低风险且证据充分的项目约束、决策、流程和失败可成为 **Active**；全局、高影响、冲突、低置信度和全部手动整理结果进入 **Candidate**。Candidate 不会注入主 Agent。

每个 Session 分支用单调 **Cursor** 标记已连续处理范围。手动范围跨过 gap 时只能先自动整理 gap、明确确认 **Skip**，或取消；Skip 只写 content-free audit。

## 保存在哪里？

- **当前项目**：只在这个项目中生效
- **全局**：在所有项目中生效

## Agent 什么时候会使用？

Agent 会根据当前任务自动寻找相关记忆。固定记忆会被优先考虑，但所有记忆仍然共享上下文容量。

## 状态是什么意思？

- **已启用**：可以被 Agent 使用
- **已禁用**：内容仍然保留，但不会被使用
- **固定**：检索时拥有更高优先级
- **已替代**：旧版本作为历史保留，不再被使用

## 高级功能

> 按 \`Enter\` 展开高级命令

**Normal Capsule** 只覆盖 Cursor 内安全连续区间；预计硬溢出时才会请求一次性授权 **Emergency Capsule**，且 Emergency 不推进 Cursor。停用 Capsule 会恢复原始 Entry；系统从不改写或删除原始 Session。

与 Memory Assistant 对话产生的 mutation 先形成 typed **ChangeSet**，展示 preview 后才确认提交；高风险操作要求强确认，过期 preview 会标记 stale。

普通使用不需要记住命令语法。`;

const ADVANCED_HELP_MARKDOWN = `## 高级命令

\`/memory add [--global|--branch] <type> <content>\`

\`/memory list [--global] [active|disabled|superseded|all]\`

\`/memory show|edit|pin|unpin|disable|enable|delete [--global] ...\`

\`/memory supersede|keywords [--global] ...\`

\`/memory auto on|off\` · \`/memory extract [current|recent <count>|all|range <start> <end>]\`

\`/memory capsule <startEntryId> <endEntryId>\`

\`/memory capsules [active|inactive|failed|all]\` · \`/memory capsule-show|capsule-deactivate <id>\`

不带 \`--global\` 时，命令只操作当前项目。`;

function escapeMarkdown(value: string): string {
	return value.replaceAll("\\", "\\\\").replace(/([`*_{}[\]()#+.!|>-])/g, "\\$1");
}

function summary(content: string, maxLength = 72): string {
	const normalized = content.replace(/\s+/g, " ").trim();
	return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

function statusLabel(memory: MemoryRecord): string {
	if (memory.status === "disabled") return "已禁用";
	if (memory.status === "superseded") return "已替代";
	return "已启用";
}

function scopeLabel(scope: MemoryScope): string {
	return scope === "project" ? "当前项目" : "全局";
}

function formatDate(value?: string): string {
	if (!value) return "尚未使用";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function detailActions(memory: MemoryRecord, showAdvanced: boolean): string[] {
	if (memory.status === "superseded") return [showAdvanced ? "隐藏高级信息" : "查看高级信息", "删除", "返回列表"];
	return [
		"编辑内容",
		memory.pinned ? "取消固定" : "固定记忆",
		memory.status === "disabled" ? "重新启用" : "暂时禁用",
		"用新记忆替代",
		memory.scope === "project" ? "移动到全局" : "移动到当前项目",
		showAdvanced ? "隐藏高级信息" : "查看高级信息",
		"删除",
		"返回列表",
	];
}

function detailMarkdown(item: MemoryListItem | undefined, actionIndex: number, showAdvanced: boolean): string {
	if (!item) return "# Memory\n\n这条记忆已经不存在。按 `Esc` 返回列表。";
	const memory = item.memory;
	const title = escapeMarkdown(summary(memory.content, 42));
	const lines = [
		`# ${title}`,
		"",
		memory.content,
		"",
		`- **作用范围：** ${scopeLabel(memory.scope)}`,
		`- **状态：** ${statusLabel(memory)}`,
		`- **优先级：** ${memory.pinned ? "固定" : "普通"}`,
		`- **最近使用：** ${item.usedInSession ? "本轮会话" : formatDate(item.lastUsedAt)}`,
		`- **更新时间：** ${formatDate(memory.updatedAt)}`,
		"",
	];
	for (const [index, action] of detailActions(memory, showAdvanced).entries()) {
		lines.push(index === actionIndex ? `> **${action}**` : `- ${action}`);
	}
	if (showAdvanced) {
		lines.push(
			"",
			"## 高级信息",
			"",
			`- ID: \`${memory.id}\``,
			`- 内部类型: \`${memory.type}\``,
			`- Git 分支: ${memory.branch ? `\`${memory.branch}\`` : "所有分支"}`,
		);
	}
	return lines.join("\n");
}

function filterMarkdown(selectedIndex: number, current: MemoryFilter): string {
	const lines = ["# 筛选记忆", ""];
	for (const [index, filter] of FILTERS.entries()) {
		const label = `${filter.value === current ? "✓ " : ""}${filter.label}`;
		lines.push(index === selectedIndex ? `> **${label}**` : `- ${label}`);
	}
	return lines.join("\n");
}

async function promptForNewMemory(
	ctx: ExtensionCommandContext,
	coordinator: MemoryMutationCoordinator,
	source: MemorySource,
): Promise<MemoryRecord | undefined> {
	const content = await ctx.ui.editor("添加记忆 · 希望 Agent 以后记住什么？");
	if (!content?.trim()) return undefined;
	const choice = await ctx.ui.select("添加记忆 · 保存到哪里？", [
		"当前项目 · 已启用",
		"当前项目 · 固定",
		"全局 · 已启用",
		"全局 · 固定",
		"取消",
	]);
	if (!choice || choice === "取消") return undefined;
	const scope: MemoryScope = choice.startsWith("全局") ? "global" : "project";
	const result = await reviewAndCommitMemoryOperations({
		coordinator,
		ctx,
		operations: [{
			kind: "create-memory", scope, type: "general", content, source,
			pinned: choice.endsWith("固定"),
		}],
	});
	if (result?.status !== "committed") return undefined;
	const memory = result.results?.[0] as MemoryRecord | undefined;
	if (!memory) return undefined;
	ctx.ui.notify(`已保存到${scopeLabel(scope)}`, "info");
	return memory;
}

async function runAction(
	action: Exclude<
		ManagerAction,
		{
			type:
				| "close"
				| "add"
				| "search"
				| "chatPrompt"
				| "toggleAuto"
				| "setTokenBudget"
				| "acceptCandidate"
				| "editCandidate"
				| "changeCandidateScope"
				| "changeCandidateType"
				| "ignoreCandidate"
				| "retryRecovery";
		}
	>,
	options: MemoryManagerOptions,
): Promise<MemoryRecord | undefined> {
	const { coordinator, ctx } = options;
	const { memory } = action;
	switch (action.type) {
		case "edit": {
			const content = await ctx.ui.editor("编辑记忆", memory.content);
			if (content === undefined) return memory;
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{ kind: "edit-memory", scope: memory.scope, memoryId: memory.id, content }],
			});
			return result?.status === "committed" ? result.results?.[0] as MemoryRecord : memory;
		}
		case "pin": {
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{ kind: "set-pinned", scope: memory.scope, memoryId: memory.id, pinned: !memory.pinned }],
			});
			return result?.status === "committed" ? result.results?.[0] as MemoryRecord : memory;
		}
		case "status": {
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{
					kind: "set-status", scope: memory.scope, memoryId: memory.id,
					status: memory.status === "disabled" ? "active" : "disabled",
				}],
			});
			return result?.status === "committed" ? result.results?.[0] as MemoryRecord : memory;
		}
		case "replaceWithExisting": {
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{
					kind: "replace-memory", scope: memory.scope, memoryId: memory.id,
					replacementScope: action.replacement.scope, replacementMemoryId: action.replacement.id,
				}],
			});
			return result?.status === "committed" ? result.results?.[0] as MemoryRecord : memory;
		}
		case "move": {
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{ kind: "move-memory", scope: memory.scope, memoryId: memory.id }],
			});
			return result?.status === "committed" ? result.results?.[0] as MemoryRecord : memory;
		}
		case "delete": {
			const result = await reviewAndCommitMemoryOperations({
				coordinator, ctx, operations: [{ kind: "delete-memory", scope: memory.scope, memoryId: memory.id }],
			});
			if (result?.status !== "committed") return memory;
			ctx.ui.notify("记忆已删除", "info");
			return undefined;
		}
	}
}

export async function showMemoryManager(options: MemoryManagerOptions): Promise<void> {
	const { ctx, store } = options;
	const assistant = options.createAssistant?.();
	const state: ManagerState = {
		page: options.initialPage ?? "list",
		filter: "all",
		query: "",
		checkedCandidateIds: new Set(),
		reviewQueue: [],
		reviewIndex: 0,
		reviewSaved: 0,
		reviewSkipped: 0,
		reviewFailed: 0,
		pickerIndex: 0,
		replacementIndex: 0,
		budgetIndex: 0,
		historyIndex: 0,
		historyResultIndex: 0,
		historyResultActionIndex: 0,
	};
	const finishReviewQueue = () => {
		ctx.ui.notify(
			`处理完成：已保存 ${state.reviewSaved} 条 · 跳过 ${state.reviewSkipped} 条 · 失败 ${state.reviewFailed} 条`,
			state.reviewFailed > 0 ? "warning" : "info",
		);
		state.page = "list";
		state.reviewQueue = [];
		state.reviewIndex = 0;
		state.checkedCandidateIds.clear();
	};

	try {
	while (true) {
		store.cleanupExpiredCandidates();
		const pendingCandidates = store.listPendingCandidates();
		const recoveries = store.listPendingRecoveryOperations();
		while (state.page === "queue" && state.reviewIndex < state.reviewQueue.length) {
			if (store.getMemoryCandidate(state.reviewQueue[state.reviewIndex]!)) break;
			state.reviewFailed += 1;
			state.reviewIndex += 1;
		}
		if (state.page === "queue" && state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
		const autoExtractEnabled = store.isAutoExtractEnabled();
		const tokenBudget = store.getMemoryTokenBudget() as MemoryTokenBudget;
		const allItems = store.listItems(ctx.sessionManager.getSessionId());
		let historyError: string | undefined;
		let history = [] as ReturnType<ScopedMemoryStore["listExtractionHistory"]>;
		try {
			history = store.listExtractionHistory(20);
		} catch (error) {
			const redacted = redactLikelySecrets(error instanceof Error ? error.message : String(error)) || "读取失败";
			historyError = [...redacted].slice(0, 160).join("");
		}
		if (history.length > 0) {
			const stableIndex = state.selectedHistoryJobId
				? history.findIndex((item) => item.job.id === state.selectedHistoryJobId)
				: -1;
			state.historyIndex = stableIndex >= 0
				? stableIndex
				: Math.min(state.historyIndex, history.length - 1);
			state.selectedHistoryJobId = history[state.historyIndex]?.job.id;
		} else {
			state.historyIndex = 0;
			state.selectedHistoryJobId = undefined;
		}
		const latestJob = store.listRecentExtractionJobs().find((job) =>
			!options.workflowIdentity ||
			(job.sessionId === options.workflowIdentity.sessionId && job.branchId === options.workflowIdentity.branchId));
		const diagnostics: MemoryWorkflowDiagnostics = buildWorkflowDiagnostics({
			scheduler: options.workflowScheduler?.(),
			progress: options.workflowIdentity
				? store.getExtractionProgress(options.workflowIdentity.sessionId, options.workflowIdentity.branchId)
				: undefined,
			latestJob,
			latestAttempts: latestJob ? store.listExtractionAttempts(latestJob.id) : [],
			capsules: store.project.listCapsules({
				...(options.workflowIdentity ? options.workflowIdentity : {}),
				limit: 100,
			}),
			fallback: options.workflowFallback?.(),
			activeCount: store.listMemories("active").length,
			candidateCount: pendingCandidates.length,
		});
		const ftsQuery = buildFtsQuery(state.query);
		const ftsMemoryKeys = new Set(
			ftsQuery ? store.searchFts(ftsQuery).map((item) => `${item.scope}:${item.memoryId}`) : [],
		);
		const rows = buildManagerRows({
			items: allItems,
			candidates: pendingCandidates,
			history,
			recoveries,
			diagnostics,
			filter: state.filter,
			query: state.query,
			ftsMemoryKeys,
		});
		let selectedIndex = resolveSelectedIndex(rows, state.selectedKey);
		const pickerCandidates = [...pendingCandidates].sort(
			(left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
		);
		state.pickerIndex = Math.min(state.pickerIndex, pickerCandidates.length);
		let actionIndex = 0;
		let filterIndex = Math.max(
			0,
			FILTERS.findIndex((item) => item.value === state.filter),
		);
		state.budgetIndex = Math.max(
			0,
			MEMORY_TOKEN_BUDGET_OPTIONS.findIndex((option) => option.value === tokenBudget),
		);
		let helpOffset = 0;
		let showAdvancedHelp = false;
		let showAdvancedDetails = false;

		const action = await ctx.ui.custom<ManagerAction>((tui, theme, keybindings, done) => ({
			render(width: number) {
				const selectedRow = rows[selectedIndex];
				const selectedHistory = history[state.historyIndex];
				if (state.page === "list" && selectedRow) state.selectedKey = selectedRow.key;
				let source: string;
				let footer: string[];
				if (state.page === "history") {
					source = extractionHistoryListMarkdown(history, state.historyIndex);
					footer = ["↑↓ 选择 · Enter 查看 · Esc 返回 Memory"];
				} else if (state.page === "history-detail") {
					source = extractionHistoryDetailMarkdown(
						selectedHistory,
						state.historyResultIndex,
						state.expandedHistoryResultIndex,
					);
					footer = [selectedHistory?.results.length ? "↑↓ 选择 · Enter 打开 · Esc 返回历史" : "Esc 返回历史"];
				} else if (state.page === "history-result") {
					const result = selectedHistory?.results[state.historyResultIndex];
					source = extractionHistoryResultMarkdown(result, state.historyResultActionIndex);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回整理详情"];
				} else if (state.page === "chat") {
					source = memoryAssistantMarkdown({
						transcript: assistant?.getTranscript() ?? [],
						available: Boolean(assistant),
					});
					footer = [assistant ? "Enter 输入 · Esc 返回列表" : "Esc 返回列表"];
				} else if (state.page === "detail") {
					const item = selectedRow?.kind === "memory" ? selectedRow.item : undefined;
					source = detailMarkdown(item, actionIndex, showAdvancedDetails);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回"];
				} else if (state.page === "candidate") {
					const candidate = selectedRow?.kind === "candidate" ? selectedRow.candidate : undefined;
					const relatedContent = candidate?.relatedMemoryId
						? store.getMemory(candidate.proposedScope, candidate.relatedMemoryId)?.content
						: undefined;
					source = candidateReviewMarkdown(candidate, actionIndex, relatedContent);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回"];
				} else if (state.page === "picker") {
					source = recentSuggestionPickerMarkdown(pickerCandidates, state.pickerIndex, state.checkedCandidateIds);
					footer = ["↑↓ 选择 · Space 勾选 · Enter 继续 · Esc 返回"];
				} else if (state.page === "replacementPicker") {
					const replacements = replacementMemoryOptions(allItems, state.replacementFor);
					source = replacementPickerMarkdown(replacements, state.replacementIndex);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回"];
				} else if (state.page === "budget") {
					source = tokenBudgetMarkdown(tokenBudget, state.budgetIndex);
					footer = ["↑↓ 选择 · Enter 应用 · Esc 返回"];
				} else if (state.page === "queue") {
					const candidate = store.getMemoryCandidate(state.reviewQueue[state.reviewIndex] ?? "");
					source = queuedCandidateReviewMarkdown(
						candidate,
						actionIndex,
						state.reviewIndex,
						state.reviewQueue.length,
					);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回选择"];
				} else if (state.page === "diagnostic") {
					source = extractionDiagnosticMarkdown(diagnostics);
					footer = ["Esc 返回 · /memory extract 手动重试"];
				} else if (state.page === "recovery") {
					const recovery = selectedRow?.kind === "recovery" ? selectedRow.recovery : undefined;
					source = recoveryMarkdown(recovery, actionIndex);
					footer = ["↑↓ 选择 · Enter 确认 · Esc 返回"];
				} else if (state.page === "filter") {
					source = filterMarkdown(filterIndex, state.filter);
					footer = ["↑↓ 选择 · Enter 应用 · Esc 返回"];
				} else if (state.page === "help") {
					source = showAdvancedHelp ? `${HELP_MARKDOWN}\n\n${ADVANCED_HELP_MARKDOWN}` : HELP_MARKDOWN;
					footer = ["↑↓ 滚动 · Enter 高级命令 · Esc 返回"];
				} else {
					source = managerListMarkdown({
						rows,
						selectedIndex,
						projectCount: allItems.filter((item) => item.memory.scope === "project").length,
						globalCount: allItems.filter((item) => item.memory.scope === "global").length,
						pendingCount: pendingCandidates.length,
						autoExtractionEnabled: autoExtractEnabled,
						tokenBudget,
						diagnostics,
						filter: state.filter,
						query: state.query,
						globalError: store.globalError,
						historyError,
						recoveryCount: recoveries.length,
						totalItemCount: allItems.length,
					});
					footer = managerFooter(width);
				}
				const lines = new Markdown(source, 1, 0, getMarkdownTheme()).render(width);
				const visible = state.page === "help" ? lines.slice(helpOffset, helpOffset + 22) : lines;
				return [...visible, "", ...footer.map((line) => theme.fg("dim", truncateToWidth(line, width)))];
			},
			invalidate() {},
			handleInput(data: string) {
				const down = keybindings.matches?.(data, "tui.select.down") || matchesKey(data, Key.down) || data === "j";
				const up = keybindings.matches?.(data, "tui.select.up") || matchesKey(data, Key.up) || data === "k";
				const enter =
					keybindings.matches?.(data, "tui.select.confirm") || matchesKey(data, Key.enter) || data === "\n";
				const escapePressed = keybindings.matches?.(data, "tui.select.cancel") || matchesKey(data, Key.escape);

				if (state.page === "history") {
					if (escapePressed || history.length === 0) state.page = "list";
					else if (down) state.historyIndex = (state.historyIndex + 1) % history.length;
					else if (up) state.historyIndex = (state.historyIndex - 1 + history.length) % history.length;
					else if (enter) {
						state.page = "history-detail";
						state.historyResultIndex = 0;
						state.expandedHistoryResultIndex = undefined;
					}
					state.selectedHistoryJobId = history[state.historyIndex]?.job.id;
					tui.requestRender();
					return;
				}
				if (state.page === "history-detail") {
					const item = history[state.historyIndex];
					const count = item?.results.length ?? 0;
					if (escapePressed || !item) state.page = "history";
					else if (count > 0 && down) state.historyResultIndex = (state.historyResultIndex + 1) % count;
					else if (count > 0 && up) state.historyResultIndex = (state.historyResultIndex - 1 + count) % count;
					else if (count > 0 && enter) {
						const result = item.results[state.historyResultIndex];
						if (result?.resultKind === "ignored" || result?.resultKind === "rejected") {
							state.page = "history-result";
							state.historyResultActionIndex = 0;
						} else if (!result?.artifactId || !result.artifactAvailable) {
							ctx.ui.notify("Artifact 已不存在", "info");
						} else {
							const key = result.artifactKind === "candidate"
								? candidateRowKey({ id: result.artifactId })
								: result.artifactScope ? `${result.artifactScope}:${result.artifactId}` : undefined;
							const artifactIndex = key ? rows.findIndex((row) => row.key === key) : -1;
							if (artifactIndex < 0) ctx.ui.notify("Artifact 已不存在", "info");
							else {
								selectedIndex = artifactIndex;
								state.selectedKey = rows[artifactIndex]!.key;
								state.detailReturnPage = "history-detail";
								state.page = result.artifactKind === "candidate" ? "candidate" : "detail";
							}
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "history-result") {
					const result = history[state.historyIndex]?.results[state.historyResultIndex];
					if (escapePressed || !result || (result.resultKind !== "ignored" && result.resultKind !== "rejected")) {
						state.page = "history-detail";
					} else {
						const actions = extractionHistoryResultActions(result);
						if (down) state.historyResultActionIndex = (state.historyResultActionIndex + 1) % actions.length;
						else if (up) state.historyResultActionIndex = (state.historyResultActionIndex - 1 + actions.length) % actions.length;
						else if (enter) {
							const selectedAction = actions[state.historyResultActionIndex];
							if (selectedAction === "复制内容") done({ type: "copyHistoryResult", result });
							else if (selectedAction === "返回") state.page = "history-detail";
							else done({ type: "recoverHistoryResult", result });
						}
					}
					tui.requestRender();
					return;
				}

				if (state.page === "chat") {
					if (escapePressed) state.page = "list";
					else if (enter && assistant) done({ type: "chatPrompt" });
					tui.requestRender();
					return;
				}
				if (state.page === "help") {
					if (escapePressed) state.page = "list";
					else if (down) helpOffset += 1;
					else if (up) helpOffset = Math.max(0, helpOffset - 1);
					else if (enter) {
						showAdvancedHelp = !showAdvancedHelp;
						helpOffset = 0;
					}
					tui.requestRender();
					return;
				}
				if (state.page === "filter") {
					if (escapePressed) state.page = "list";
					else if (down) filterIndex = (filterIndex + 1) % FILTERS.length;
					else if (up) filterIndex = (filterIndex - 1 + FILTERS.length) % FILTERS.length;
					else if (enter) {
						state.filter = FILTERS[filterIndex]?.value ?? "all";
						state.page = "list";
						state.selectedKey = undefined;
					}
					tui.requestRender();
					return;
				}
				if (state.page === "budget") {
					if (escapePressed) state.page = "list";
					else if (down) state.budgetIndex = (state.budgetIndex + 1) % MEMORY_TOKEN_BUDGET_OPTIONS.length;
					else if (up)
						state.budgetIndex =
							(state.budgetIndex - 1 + MEMORY_TOKEN_BUDGET_OPTIONS.length) % MEMORY_TOKEN_BUDGET_OPTIONS.length;
					else if (enter) {
						const option = MEMORY_TOKEN_BUDGET_OPTIONS[state.budgetIndex];
						if (option) done({ type: "setTokenBudget", tokenBudget: option.value });
					}
					tui.requestRender();
					return;
				}
				if (state.page === "diagnostic") {
					if (escapePressed) state.page = "list";
					tui.requestRender();
					return;
				}
				if (state.page === "recovery") {
					const row = rows[selectedIndex];
					const recovery = row?.kind === "recovery" ? row.recovery : undefined;
					if (escapePressed || !recovery) state.page = "list";
					else {
						const actions = ["retry", "return"] as const;
						if (down) actionIndex = (actionIndex + 1) % actions.length;
						else if (up) actionIndex = (actionIndex - 1 + actions.length) % actions.length;
						else if (enter) {
							if (actions[actionIndex] === "retry") done({ type: "retryRecovery", recovery });
							else state.page = "list";
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "picker") {
					const count = pickerCandidates.length + 1;
					if (escapePressed) state.page = "list";
					else if (down) state.pickerIndex = (state.pickerIndex + 1) % count;
					else if (up) state.pickerIndex = (state.pickerIndex - 1 + count) % count;
					else if (data === " " && state.pickerIndex < pickerCandidates.length) {
						const id = pickerCandidates[state.pickerIndex]!.id;
						if (state.checkedCandidateIds.has(id)) state.checkedCandidateIds.delete(id);
						else state.checkedCandidateIds.add(id);
					} else if (enter) {
						if (state.pickerIndex === pickerCandidates.length) done({ type: "add" });
						else {
							if (state.checkedCandidateIds.size === 0) {
								const candidate = pickerCandidates[state.pickerIndex];
								if (candidate) state.checkedCandidateIds.add(candidate.id);
							}
							state.reviewQueue = pickerCandidates
								.filter((candidate) => state.checkedCandidateIds.has(candidate.id))
								.map((candidate) => candidate.id);
							state.reviewIndex = 0;
							state.reviewSaved = 0;
							state.reviewSkipped = 0;
							state.reviewFailed = 0;
							if (state.reviewQueue.length > 0) state.page = "queue";
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "replacementPicker") {
					const replacements = replacementMemoryOptions(allItems, state.replacementFor);
					if (escapePressed) {
						state.page = "detail";
						state.replacementFor = undefined;
					} else if (replacements.length > 0) {
						if (down) state.replacementIndex = (state.replacementIndex + 1) % replacements.length;
						else if (up)
							state.replacementIndex = (state.replacementIndex - 1 + replacements.length) % replacements.length;
						else if (enter) {
							const replacement = replacements[state.replacementIndex];
							if (state.replacementFor && replacement)
								done({ type: "replaceWithExisting", memory: state.replacementFor, replacement });
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "queue") {
					const candidate = store.getMemoryCandidate(state.reviewQueue[state.reviewIndex] ?? "");
					if (escapePressed) state.page = "picker";
					else if (!candidate) {
						state.reviewFailed += 1;
						state.reviewIndex += 1;
						actionIndex = 0;
						if (state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
					} else {
						const actions = ["project", "global", "edit", "skip", "return"] as const;
						if (down) actionIndex = (actionIndex + 1) % actions.length;
						else if (up) actionIndex = (actionIndex - 1 + actions.length) % actions.length;
						else if (enter) {
							const selectedAction = actions[actionIndex];
							if (selectedAction === "project" || selectedAction === "global") {
								done({ type: "acceptCandidate", candidate, scope: selectedAction, fromQueue: true });
							} else if (selectedAction === "edit")
								done({ type: "editCandidate", candidate, fromQueue: true, acceptAfterEdit: true });
							else if (selectedAction === "skip") {
								state.reviewSkipped += 1;
								state.reviewIndex += 1;
								actionIndex = 0;
								if (state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
							} else state.page = "picker";
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "candidate") {
					const row = rows[selectedIndex];
					const candidate = row?.kind === "candidate" ? row.candidate : undefined;
					if (escapePressed || !candidate) state.page = state.detailReturnPage ?? "list";
					else {
						const actions = ["accept", "edit", "scope", "type", "ignore", "return"] as const;
						if (down) actionIndex = (actionIndex + 1) % actions.length;
						else if (up) actionIndex = (actionIndex - 1 + actions.length) % actions.length;
						else if (enter) {
							const selectedAction = actions[actionIndex];
							if (selectedAction === "accept")
								done({ type: "acceptCandidate", candidate, scope: candidate.proposedScope, fromQueue: false });
							else if (selectedAction === "edit")
								done({ type: "editCandidate", candidate, fromQueue: false, acceptAfterEdit: false });
							else if (selectedAction === "scope") done({ type: "changeCandidateScope", candidate });
							else if (selectedAction === "type") done({ type: "changeCandidateType", candidate });
							else if (selectedAction === "ignore")
								done({ type: "ignoreCandidate", candidate, fromQueue: false });
							else state.page = state.detailReturnPage ?? "list";
						}
					}
					tui.requestRender();
					return;
				}
				if (state.page === "detail") {
					const row = rows[selectedIndex];
					const item = row?.kind === "memory" ? row.item : undefined;
					if (escapePressed || !item) state.page = state.detailReturnPage ?? "list";
					else {
						const actions = detailActions(item.memory, showAdvancedDetails);
						if (down) actionIndex = (actionIndex + 1) % actions.length;
						else if (up) actionIndex = (actionIndex - 1 + actions.length) % actions.length;
						else if (enter) {
							const selectedAction = actions[actionIndex];
							if (selectedAction === "返回列表") state.page = state.detailReturnPage ?? "list";
							else if (selectedAction === "编辑内容") done({ type: "edit", memory: item.memory });
							else if (selectedAction === "固定记忆" || selectedAction === "取消固定")
								done({ type: "pin", memory: item.memory });
							else if (selectedAction === "暂时禁用" || selectedAction === "重新启用")
								done({ type: "status", memory: item.memory });
							else if (selectedAction === "用新记忆替代") {
								state.replacementFor = item.memory;
								state.replacementIndex = 0;
								state.page = "replacementPicker";
							} else if (selectedAction.startsWith("移动到")) done({ type: "move", memory: item.memory });
							else if (selectedAction === "查看高级信息" || selectedAction === "隐藏高级信息") {
								showAdvancedDetails = !showAdvancedDetails;
								actionIndex = Math.min(actionIndex, detailActions(item.memory, showAdvancedDetails).length - 1);
							} else if (selectedAction === "删除") done({ type: "delete", memory: item.memory });
						}
					}
					tui.requestRender();
					return;
				}

				if (escapePressed) {
					if (state.query || state.filter !== "all") {
						state.query = "";
						state.filter = "all";
						state.selectedKey = undefined;
					} else done({ type: "close" });
				} else if (down && rows.length > 0) selectedIndex = (selectedIndex + 1) % rows.length;
				else if (up && rows.length > 0) selectedIndex = (selectedIndex - 1 + rows.length) % rows.length;
				else if (enter && rows[selectedIndex]) {
					const row = rows[selectedIndex]!;
					if (row.kind === "memory" || row.kind === "candidate") state.detailReturnPage = "list";
					state.page =
						row.kind === "memory"
							? "detail"
							: row.kind === "candidate"
								? "candidate"
								: row.kind === "recovery"
									? "recovery"
									: row.kind === "history"
										? "history"
										: "diagnostic";
					if (row.kind === "history") {
						state.historyIndex = 0;
						state.selectedHistoryJobId = history[0]?.job.id;
						state.historyResultIndex = 0;
						state.expandedHistoryResultIndex = undefined;
					}
				} else if (data.toLocaleLowerCase() === "r") {
					const candidateIndex = rows.findIndex((row) => row.kind === "candidate");
					if (candidateIndex >= 0) {
						selectedIndex = candidateIndex;
						state.selectedKey = rows[candidateIndex]!.key;
						state.page = "candidate";
					} else ctx.ui.notify("没有待确认的记忆建议", "info");
				} else if (data.toLocaleLowerCase() === "c") state.page = "chat";
				else if (data.toLocaleLowerCase() === "t") done({ type: "toggleAuto" });
				else if (data.toLocaleLowerCase() === "b") state.page = "budget";
				else if (data.toLocaleLowerCase() === "a") {
					if (pickerCandidates.length === 0) done({ type: "add" });
					else {
						state.page = "picker";
						state.pickerIndex = 0;
					}
				} else if (data === "/") done({ type: "search" });
				else if (data.toLocaleLowerCase() === "f") state.page = "filter";
				else if (data === "?") state.page = "help";
				tui.requestRender();
			},
		}));

		if (action.type === "close") return;
		try {
			if (action.type === "copyHistoryResult") {
				if (!action.result.copyable || action.result.recoverability === "none" || action.result.recoverability === "blank-candidate") {
					ctx.ui.notify("该整理结果不可复制", "warning");
					state.page = "history-result";
					continue;
				}
				try {
					await (options.copyText ?? copyToClipboard)(action.result.preview);
					ctx.ui.notify("已复制整理结果内容", "info");
				} catch {
					ctx.ui.notify("复制失败", "warning");
				}
				state.page = "history-result";
				continue;
			}
			if (action.type === "recoverHistoryResult") {
				const result = action.result;
				if (result.recoverability === "none") {
					ctx.ui.notify("该整理结果不可恢复", "warning");
					state.page = "history-result";
					continue;
				}
				let content: string | undefined;
				let type = result.proposal?.type;
				let scope = result.proposal?.scope;
				if (result.recoverability === "direct-candidate") {
					content = result.proposal?.content;
				} else {
					const placeholder = result.recoverability === "blank-candidate" ? "" : result.preview;
					content = await ctx.ui.input("Candidate 内容", placeholder);
					if (!content?.trim()) {
						state.page = "history-result";
						continue;
					}
					const selectedType = await ctx.ui.select("选择 Candidate 类型", [...MEMORY_TYPES]);
					type = MEMORY_TYPES.find((candidateType) => candidateType === selectedType);
					if (!type) {
						state.page = "history-result";
						continue;
					}
					const selectedScope = await ctx.ui.select("选择 Candidate 范围", ["project", "global"]);
					scope = selectedScope === "project" || selectedScope === "global" ? selectedScope : undefined;
					if (!scope) {
						state.page = "history-result";
						continue;
					}
				}
				if (!content?.trim() || !type || !scope) {
					ctx.ui.notify("整理结果缺少可恢复的 Candidate 字段", "warning");
					state.page = "history-result";
					continue;
				}
				const committed = await reviewAndCommitMemoryOperations({
					coordinator: options.coordinator,
					ctx,
					operations: [{
						kind: "recover-history-result",
						jobId: state.selectedHistoryJobId ?? "",
						operationId: result.operationId,
						proposalFingerprint: result.proposalFingerprint,
						content,
						type,
						scope,
					}],
				});
				const candidate = committed?.status === "committed" ? committed.results?.[0] as MemoryCandidate | undefined : undefined;
				if (candidate?.id) {
					state.selectedKey = candidateRowKey(candidate);
					state.detailReturnPage = "history-result";
					state.page = "candidate";
				} else state.page = "history-result";
				continue;
			}
			if (action.type === "chatPrompt") {
				if (!assistant) {
					ctx.ui.notify("当前没有可用的 Memory Assistant 模型", "warning");
					continue;
				}
				const prompt = await ctx.ui.editor("Memory Assistant · 输入问题");
				if (!prompt?.trim()) continue;
				ctx.ui.setWorkingMessage("Memory Assistant 正在处理…");
				ctx.ui.setWorkingVisible(true);
				try {
					const result = await assistant.send(prompt);
					if (result.status === "change-set") {
						const committed = await reviewAndCommitMemoryChangeSet({
							coordinator: options.coordinator,
							ctx,
							changeSet: result.changeSet,
						});
						assistant.recordChangeSetOutcome(
							result.changeSet.id,
							committed?.status ?? "rejected",
						);
					}
				} finally {
					ctx.ui.setWorkingVisible(false);
					ctx.ui.setWorkingMessage();
				}
				state.page = "chat";
				continue;
			}
			if (action.type === "retryRecovery") {
				store.retryRecoveryOperation(action.recovery.id);
				state.page = "list";
				state.selectedKey = undefined;
				ctx.ui.notify("跨库操作已恢复", "info");
				continue;
			}
			if (action.type === "toggleAuto") {
				store.setAutoExtractEnabled(!autoExtractEnabled);
				ctx.ui.notify(`Memory 五回合自动整理已${autoExtractEnabled ? "关闭" : "开启"}`, "info");
				continue;
			}
			if (action.type === "setTokenBudget") {
				store.setMemoryTokenBudget(action.tokenBudget);
				state.page = "list";
				ctx.ui.notify(`Memory 注入预算已设为 ${action.tokenBudget.toLocaleString()} token`, "info");
				continue;
			}
			if (action.type === "add") {
				const memory = await promptForNewMemory(ctx, options.coordinator, options.source);
				if (memory) {
					state.selectedKey = memoryRowKey(memory);
					state.page = "detail";
				}
				continue;
			}
			if (action.type === "editCandidate") {
				const content = await ctx.ui.editor("编辑候选记忆", action.candidate.content);
				if (content?.trim()) {
					const operation = action.acceptAfterEdit
						? { kind: "accept-candidate" as const, candidateId: action.candidate.id, patch: { content } }
						: { kind: "edit-candidate" as const, candidateId: action.candidate.id, patch: { content } };
					const result = await reviewAndCommitMemoryOperations({ coordinator: options.coordinator, ctx, operations: [operation] });
					if (action.acceptAfterEdit) {
						if (result?.status === "committed") {
							state.reviewSaved += 1;
							state.reviewIndex += 1;
							if (state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
						}
					}
				}
				continue;
			}
			if (action.type === "changeCandidateScope") {
				const scope: MemoryScope = action.candidate.proposedScope === "project" ? "global" : "project";
				await reviewAndCommitMemoryOperations({
					coordinator: options.coordinator, ctx,
					operations: [{ kind: "edit-candidate", candidateId: action.candidate.id, patch: { proposedScope: scope } }],
				});
				continue;
			}
			if (action.type === "changeCandidateType") {
				const selected = await ctx.ui.select("修改候选类型", [...MEMORY_TYPES]);
				const selectedType = MEMORY_TYPES.find((type) => type === selected);
				if (selectedType && selectedType !== action.candidate.proposedType) {
					await reviewAndCommitMemoryOperations({
						coordinator: options.coordinator, ctx,
						operations: [{ kind: "edit-candidate", candidateId: action.candidate.id, patch: { proposedType: selectedType } }],
					});
				}
				continue;
			}
			if (action.type === "ignoreCandidate") {
				const result = await reviewAndCommitMemoryOperations({
					coordinator: options.coordinator, ctx,
					operations: [{ kind: "ignore-candidate", candidateId: action.candidate.id, reason: "user_rejected" }],
				});
				if (result?.status === "committed") {
					state.page = "list";
					state.selectedKey = selectedKeyAfterRemoval(rows, candidateRowKey(action.candidate));
				}
				continue;
			}
			if (action.type === "acceptCandidate") {
				let candidate = store.getMemoryCandidate(action.candidate.id);
				if (!candidate) throw new Error("这条记忆建议已经不存在");
				const result = await reviewAndCommitMemoryOperations({
					coordinator: options.coordinator, ctx,
					operations: [{
						kind: "accept-candidate", candidateId: candidate.id,
						patch: candidate.proposedScope === action.scope ? undefined : { proposedScope: action.scope },
					}],
				});
				if (result?.status !== "committed") continue;
				const memory = result.results?.[0] as MemoryRecord;
				if (action.fromQueue) {
					state.reviewSaved += 1;
					state.reviewIndex += 1;
					if (state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
				} else {
					state.selectedKey = memoryRowKey(memory);
					state.page = "detail";
				}
				continue;
			}
			if (action.type === "search") {
				const query = await ctx.ui.input("搜索记忆", state.query || "输入内容关键词");
				if (query !== undefined) {
					state.query = query.trim();
					state.selectedKey = undefined;
				}
				continue;
			}
			const memory = await runAction(action, options);
			if (memory) {
				state.selectedKey = memoryRowKey(memory);
				state.page = "detail";
			} else {
				state.selectedKey =
					action.type === "delete" ? selectedKeyAfterRemoval(rows, memoryRowKey(action.memory)) : undefined;
				state.page = "list";
			}
		} catch (error) {
			if (
				(action.type === "acceptCandidate" && action.fromQueue) ||
				(action.type === "editCandidate" && action.fromQueue)
			) {
				state.reviewFailed += 1;
				state.reviewIndex += 1;
				if (state.reviewIndex >= state.reviewQueue.length) finishReviewQueue();
			}
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	}
	} finally {
		assistant?.dispose();
	}
}

export function memoryHelpText(): string {
	return `${HELP_MARKDOWN}\n\n${ADVANCED_HELP_MARKDOWN}`;
}
