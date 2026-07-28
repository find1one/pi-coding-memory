import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	ANSWER_CAPTURE_SYSTEM_PROMPT,
	type AnswerCaptureResult,
	answerResponseFingerprint,
	parseAnswerCapture,
} from "./answer-capture.ts";
import { consolidateMemoryCandidates } from "./candidate-consolidator.ts";
import { type ExtractionTurn, extractionFingerprint } from "./extraction-turn.ts";
import {
	createAuditEntryData,
	formatAuditEntry,
	formatInjectedContext,
	formatMemoryDetails,
	formatMemoryList,
	type InjectionAuditEntryData,
	promptExcerpt,
} from "./format.ts";
import { extractMemoryCandidates, turnFromAgentMessages } from "./memory-extractor.ts";
import { memoryHelpText, showMemoryManager } from "./memory-manager.ts";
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

const AUDIT_ENTRY_TYPE = "coding-memory-injection";

interface RuntimeState {
	store: ScopedMemoryStore;
	branch?: string;
	sessionId: string;
	selection?: RetrievalSelection;
	promptExcerpt?: string;
	capturedPrompt?: string;
	lastTurn?: ExtractionTurn;
	extractionQueue: Promise<void>;
	extractionAbort?: AbortController;
	stagedCapture?: StagedAnswerCapture;
	closed: boolean;
}

interface StagedAnswerCapture {
	result: AnswerCaptureResult;
	assistantTimestamp: number;
	responseFingerprint: string;
	userPrompt: string;
	assistantText: string;
}

interface ParsedScopeFlags {
	branchScoped: boolean;
	scope: MemoryScope;
	rest: string;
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

function takeToken(value: string): { token: string; rest: string } {
	const trimmed = value.trim();
	const separator = trimmed.search(/\s/);
	if (separator === -1) return { token: trimmed, rest: "" };
	return { token: trimmed.slice(0, separator), rest: trimmed.slice(separator).trim() };
}

function sourceFromContext(ctx: ExtensionContext): MemorySource {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		entryId: ctx.sessionManager.getLeafId() ?? undefined,
	};
}

function assistantText(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	return message.content
		.filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function hasToolCall(message: AgentMessage): boolean {
	return message.role === "assistant" && message.content.some((part) => part.type === "toolCall");
}

function replaceLastTextPart(message: Extract<AgentMessage, { role: "assistant" }>, text: string): AgentMessage {
	const content = [...message.content];
	for (let index = content.length - 1; index >= 0; index -= 1) {
		const part = content[index];
		if (part?.type === "text") {
			content[index] = { ...part, text };
			return { ...message, content };
		}
	}
	return message;
}

function helpText(): string {
	return [
		"Memory 保存希望 Agent 在以后的对话中继续使用的信息。",
		"",
		"输入 /memory 打开可交互管理台。",
		"项目记忆只在当前项目生效；全局记忆在所有项目生效。",
		"按 A 可从最近回答的建议中选择，或手动输入。",
		"",
		"高级命令：",
		"/memory add [--global|--branch] <type> <content>",
		"/memory list [--global] [active|disabled|superseded|all]",
		"/memory show|edit|pin|unpin|disable|enable|delete [--global] ...",
		"/memory supersede [--global|--branch] <id> <type> <content>",
		"/memory keywords [--global] <id> <comma-separated-keywords>",
		"/memory auto on|off",
		"/memory extract",
	].join("\n");
}

export default function codingMemoryExtension(pi: ExtensionAPI) {
	let runtime: RuntimeState | undefined;
	let disabledReason: string | undefined;

	const closeRuntime = async () => {
		const state = runtime;
		runtime = undefined;
		if (!state) return;
		state.closed = true;
		state.extractionAbort?.abort();
		try {
			await state.extractionQueue;
		} catch {
			// Extraction errors are persisted by the queued task.
		}
		state.store.close();
	};

	const currentBranch = async (cwd: string): Promise<string | undefined> => {
		try {
			const result = await pi.exec("git", ["branch", "--show-current"], { cwd, timeout: 2000 });
			return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : undefined;
		} catch {
			return undefined;
		}
	};

	const initialize = async (ctx: ExtensionContext) => {
		await closeRuntime();
		disabledReason = undefined;
		if (!ctx.isProjectTrusted()) {
			disabledReason = "Coding memory is disabled because this project is not trusted.";
			ctx.ui.notify(disabledReason, "warning");
			return;
		}

		try {
			const databasePath = resolve(ctx.cwd, CONFIG_DIR_NAME, "memory", "memory.sqlite3");
			const projectStore = new MemoryStore(ctx.cwd, { databasePath, scope: "project" });
			let globalStore: MemoryStore | undefined;
			let globalError: string | undefined;
			try {
				const agentDir = getAgentDir();
				globalStore = new MemoryStore(agentDir, {
					databasePath: resolve(agentDir, "memory", "memory.sqlite3"),
					scope: "global",
				});
			} catch (error) {
				globalError = error instanceof Error ? error.message : String(error);
			}
			runtime = {
				store: new ScopedMemoryStore({ project: projectStore, global: globalStore, globalError }),
				branch: await currentBranch(ctx.cwd),
				sessionId: ctx.sessionManager.getSessionId(),
				extractionQueue: Promise.resolve(),
				closed: false,
			};
		} catch (error) {
			disabledReason = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Coding memory disabled: ${disabledReason}`, "error");
		}
	};

	const runExtraction = async (
		state: RuntimeState,
		ctx: ExtensionContext,
		turn: ExtractionTurn,
		retryFailed = false,
	): Promise<number> => {
		if (state.closed) return 0;
		state.store.cleanupExpiredCandidates();
		const turnFingerprint = extractionFingerprint(turn);
		const previousRun = state.store.getExtractionRunByFingerprint(turnFingerprint);
		if (previousRun && (!retryFailed || (previousRun.status !== "failed" && previousRun.status !== "cancelled")))
			return 0;

		const runInput = {
			sessionId: state.sessionId,
			sourceEntryId: ctx.sessionManager.getLeafId() ?? undefined,
			turnFingerprint,
			gateScore: 0,
			gateReasons: ["user_reviewed_summary"],
			status: "running" as const,
			modelProvider: ctx.model?.provider,
			modelId: ctx.model?.id,
			inputCharacters: turn.userPrompt.length + turn.assistantText.length + turn.toolText.length,
		};
		const run = previousRun
			? state.store.restartExtractionRun(previousRun.id, runInput)
			: state.store.startExtractionRun(runInput);
		if (!run) return 0;
		const controller = new AbortController();
		state.extractionAbort = controller;
		const timeout = AbortSignal.timeout(45_000);
		const signal = AbortSignal.any([controller.signal, timeout]);
		try {
			const activeMemories = state.store.listActiveMemories(state.branch);
			const relatedQuery = buildFtsQuery(`${turn.userPrompt}\n${turn.assistantText}`);
			const relatedKeys = new Set(
				(relatedQuery ? state.store.searchFts(relatedQuery) : []).map(
					(match) => `${match.scope}:${match.memoryId}`,
				),
			);
			const relatedMemories = activeMemories
				.filter((memory) => memory.pinned || relatedKeys.has(`${memory.scope}:${memory.id}`))
				.slice(0, 12);
			const extracted = await extractMemoryCandidates(ctx, turn, relatedMemories, signal, state.branch);
			if (state.closed) throw new Error("Memory extraction was cancelled");
			const consolidated = consolidateMemoryCandidates({
				store: state.store,
				proposals: extracted.proposals,
				sessionId: state.sessionId,
				entryId: ctx.sessionManager.getLeafId() ?? undefined,
				sourceExcerpt: [turn.userPrompt, turn.assistantText].filter(Boolean).join("\n\n"),
			});
			const candidates = state.store.insertMemoryCandidates(run.id, consolidated.candidates);
			state.store.finishExtractionRun(run.id, {
				status: "completed",
				outputCharacters: extracted.rawOutput.length,
				candidateCount: candidates.length,
			});
			if (candidates.length > 0 && ctx.hasUI) {
				ctx.ui.notify(`Memory 提炼出 ${candidates.length} 条待确认内容；输入 /memory 后按 A 选择`, "info");
			}
			return candidates.length;
		} catch (error) {
			const cancelled = controller.signal.aborted || timeout.aborted || state.closed;
			state.store.finishExtractionRun(run.id, {
				status: cancelled ? "cancelled" : "failed",
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			if (!cancelled && ctx.hasUI) ctx.ui.notify("Memory 手动提炼失败；可再次运行 /memory extract", "warning");
			return 0;
		} finally {
			if (state.extractionAbort === controller) state.extractionAbort = undefined;
		}
	};

	const enqueueExtraction = (
		state: RuntimeState,
		ctx: ExtensionContext,
		turn: ExtractionTurn,
		retryFailed = false,
	): Promise<number> => {
		let resolveCount: (count: number) => void = () => {};
		const result = new Promise<number>((resolve) => {
			resolveCount = resolve;
		});
		state.extractionQueue = state.extractionQueue
			.catch(() => {})
			.then(async () => {
				try {
					resolveCount(await runExtraction(state, ctx, turn, retryFailed));
				} catch (error) {
					if (!state.closed && ctx.hasUI) {
						ctx.ui.notify(
							`Memory 提炼队列失败：${error instanceof Error ? error.message : String(error)}`,
							"warning",
						);
					}
					resolveCount(0);
				}
			});
		return result;
	};

	const resolveAssistantEntryId = (ctx: ExtensionContext, capture: StagedAnswerCapture): string | undefined => {
		const entries = ctx.sessionManager.getEntries();
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index];
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.timestamp !== capture.assistantTimestamp) continue;
			if (answerResponseFingerprint(assistantText(entry.message)) === capture.responseFingerprint) return entry.id;
		}
		return undefined;
	};

	const persistStagedCapture = async (
		state: RuntimeState,
		ctx: ExtensionContext,
		capture: StagedAnswerCapture,
	): Promise<number> => {
		if (state.closed) return 0;
		state.store.cleanupExpiredCandidates();
		const sourceEntryId = resolveAssistantEntryId(ctx, capture);
		const turnFingerprint = `inline:${capture.responseFingerprint}`;
		const existing = state.store.getExtractionRunByFingerprint(turnFingerprint);
		if (existing) return 0;

		const mappingFailed = !sourceEntryId;
		const sidecarCompleted = capture.result.status === "completed" && !mappingFailed;
		const shouldFallback =
			capture.result.status !== "completed" && !mappingFailed && Boolean(capture.assistantText.trim());
		const shouldProcess = sidecarCompleted || shouldFallback;
		const run = state.store.startExtractionRun({
			sessionId: state.sessionId,
			sourceEntryId,
			turnFingerprint,
			gateScore: 0,
			gateReasons: [shouldFallback ? "automatic_capture_fallback" : "answer_sidecar"],
			status: shouldProcess ? "running" : "skipped",
			modelProvider: ctx.model?.provider,
			modelId: ctx.model?.id,
			inputCharacters: capture.userPrompt.length + capture.assistantText.length,
			errorMessage: mappingFailed
				? "Could not resolve the persisted source assistant entry"
				: capture.result.errorMessage,
			generationMode: "inline",
			captureStatus: mappingFailed ? "invalid" : capture.result.status,
			sourceResponseTimestamp: capture.assistantTimestamp,
			sourceResponseFingerprint: capture.responseFingerprint,
		});
		if (!run || !shouldProcess) return 0;

		try {
			let proposals = capture.result.proposals;
			let outputCharacters = capture.result.rawCharacters;
			if (shouldFallback) {
				const controller = new AbortController();
				state.extractionAbort = controller;
				const timeout = AbortSignal.timeout(45_000);
				const signal = AbortSignal.any([controller.signal, timeout]);
				const turn = { userPrompt: capture.userPrompt, assistantText: capture.assistantText, toolText: "" };
				const activeMemories = state.store.listActiveMemories(state.branch);
				const relatedQuery = buildFtsQuery(`${turn.userPrompt}\n${turn.assistantText}`);
				const relatedKeys = new Set(
					(relatedQuery ? state.store.searchFts(relatedQuery) : []).map(
						(match) => `${match.scope}:${match.memoryId}`,
					),
				);
				const relatedMemories = activeMemories
					.filter((memory) => memory.pinned || relatedKeys.has(`${memory.scope}:${memory.id}`))
					.slice(0, 12);
				try {
					const extracted = await extractMemoryCandidates(ctx, turn, relatedMemories, signal, state.branch);
					proposals = extracted.proposals;
					outputCharacters = extracted.rawOutput.length;
				} finally {
					if (state.extractionAbort === controller) state.extractionAbort = undefined;
				}
			}
			const consolidated = consolidateMemoryCandidates({
				store: state.store,
				proposals,
				sessionId: state.sessionId,
				entryId: sourceEntryId,
				sourceExcerpt: [capture.userPrompt, capture.assistantText].filter(Boolean).join("\n\n"),
				generationMode: "inline",
				sourceResponseTimestamp: capture.assistantTimestamp,
				sourceResponseFingerprint: capture.responseFingerprint,
			});
			const candidates = state.store.insertMemoryCandidates(run.id, consolidated.candidates);
			state.store.finishExtractionRun(run.id, {
				status: "completed",
				outputCharacters,
				candidateCount: candidates.length,
			});
			return candidates.length;
		} catch (error) {
			state.store.finishExtractionRun(run.id, {
				status: "failed",
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			if (ctx.hasUI) ctx.ui.notify("回答摘要自动补提炼失败；可用 /memory extract 重试", "warning");
			return 0;
		}
	};

	const requireRuntime = (): RuntimeState => {
		if (!runtime) throw new Error(disabledReason ?? "Coding memory is not initialized");
		return runtime;
	};

	const branchFor = (state: RuntimeState, branchScoped: boolean): string | undefined => {
		if (!branchScoped) return undefined;
		if (!state.branch)
			throw new Error("Cannot create branch-scoped memory because the current Git branch is unavailable");
		return state.branch;
	};

	const parseNewMemory = (
		value: string,
		state: RuntimeState,
		ctx: ExtensionContext,
	): { scope: MemoryScope; input: Omit<AddMemoryInput, "supersedesId"> } => {
		const { branchScoped, scope, rest } = parseScopeFlags(value);
		const typePart = takeToken(rest);
		if (!isMemoryType(typePart.token)) throw new Error(`Invalid memory type: ${typePart.token || "(missing)"}`);
		if (!typePart.rest) throw new Error("Memory content is required");
		return {
			scope,
			input: {
				type: typePart.token,
				content: typePart.rest,
				branch: branchFor(state, branchScoped),
				source: sourceFromContext(ctx),
			},
		};
	};

	const runCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		try {
			const state = requireRuntime();
			state.branch = await currentBranch(ctx.cwd);
			const actionPart = takeToken(args);
			const action = actionPart.token;
			if (!action) {
				if (ctx.mode !== "tui") {
					ctx.ui.notify(helpText(), "info");
					return;
				}
				await showMemoryManager({ store: state.store, ctx, source: sourceFromContext(ctx) });
				return;
			}
			switch (action) {
				case "auto": {
					const value = actionPart.rest.trim();
					if (!value) {
						ctx.ui.notify(`回答摘要当前为：${state.store.isAutoExtractEnabled() ? "开启" : "关闭"}`, "info");
						return;
					}
					if (value !== "on" && value !== "off") throw new Error("Usage: /memory auto on|off");
					state.store.setAutoExtractEnabled(value === "on");
					if (value === "off") state.stagedCapture = undefined;
					ctx.ui.notify(`Memory 回答摘要已${value === "on" ? "开启" : "关闭"}`, "info");
					return;
				}
				case "extract": {
					if (!state.lastTurn) throw new Error("当前会话还没有可提炼的完整对话");
					const count = await enqueueExtraction(state, ctx, state.lastTurn, true);
					if (count === 0) ctx.ui.notify("本轮没有生成摘要候选", "info");
					return;
				}
				case "help":
					if (ctx.mode === "tui") {
						await showMemoryManager({
							store: state.store,
							ctx,
							source: sourceFromContext(ctx),
							initialPage: "help",
						});
					} else {
						ctx.ui.notify(memoryHelpText(), "info");
					}
					return;
				case "add": {
					const parsed = parseNewMemory(actionPart.rest, state, ctx);
					const memory = state.store.addMemory(parsed.scope, parsed.input);
					ctx.ui.notify(`Added ${memory.id}`, "info");
					return;
				}
				case "list": {
					const parsed = parseScopeFlags(actionPart.rest);
					const status = parsed.rest || "active";
					if (status !== "all" && !isMemoryStatus(status)) throw new Error(`Invalid memory status: ${status}`);
					const memories = state.store
						.listMemories(status === "all" ? undefined : status)
						.filter((memory) => memory.scope === parsed.scope);
					ctx.ui.notify(formatMemoryList(memories), "info");
					return;
				}
				case "show": {
					const parsed = parseScopeFlags(actionPart.rest);
					const memory = state.store.getMemory(parsed.scope, parsed.rest);
					if (!memory) throw new Error(`Memory not found in ${parsed.scope}: ${parsed.rest || "(missing)"}`);
					ctx.ui.notify(formatMemoryDetails(memory), "info");
					return;
				}
				case "edit": {
					const parsed = parseScopeFlags(actionPart.rest);
					const idPart = takeToken(parsed.rest);
					const memory = state.store.editMemory(parsed.scope, idPart.token, idPart.rest);
					ctx.ui.notify(`Updated ${memory.id}`, "info");
					return;
				}
				case "pin":
				case "unpin": {
					const parsed = parseScopeFlags(actionPart.rest);
					const memory = state.store.setPinned(parsed.scope, parsed.rest, action === "pin");
					ctx.ui.notify(`${memory.id} ${memory.pinned ? "pinned" : "unpinned"}`, "info");
					return;
				}
				case "disable":
				case "enable": {
					const parsed = parseScopeFlags(actionPart.rest);
					const memory = state.store.setStatus(
						parsed.scope,
						parsed.rest,
						action === "enable" ? "active" : "disabled",
					);
					ctx.ui.notify(`${memory.id} is now ${memory.status}`, "info");
					return;
				}
				case "supersede": {
					const { branchScoped, scope, rest } = parseScopeFlags(actionPart.rest);
					const idPart = takeToken(rest);
					const newMemory = parseNewMemory(
						`${scope === "global" ? "--global " : branchScoped ? "--branch " : ""}${idPart.rest}`,
						state,
						ctx,
					);
					const replacement = state.store.supersedeMemory(scope, idPart.token, newMemory.input);
					ctx.ui.notify(`Superseded ${idPart.token} with ${replacement.id}`, "info");
					return;
				}
				case "delete": {
					if (!ctx.hasUI) throw new Error("Deleting memory requires interactive confirmation");
					const parsed = parseScopeFlags(actionPart.rest);
					const id = parsed.rest;
					if (!state.store.getMemory(parsed.scope, id))
						throw new Error(`Memory not found in ${parsed.scope}: ${id || "(missing)"}`);
					const confirmed = await ctx.ui.confirm("Delete memory?", `${id} will be permanently deleted.`);
					if (!confirmed) {
						ctx.ui.notify("Delete cancelled", "info");
						return;
					}
					state.store.deleteMemory(parsed.scope, id);
					ctx.ui.notify(`Deleted ${id}`, "info");
					return;
				}
				case "keywords": {
					const parsed = parseScopeFlags(actionPart.rest);
					const idPart = takeToken(parsed.rest);
					const memory = state.store.setKeywords(parsed.scope, idPart.token, idPart.rest.split(","));
					ctx.ui.notify(`Updated keywords for ${memory.id}: ${memory.keywords.join(", ") || "(none)"}`, "info");
					return;
				}
				default:
					throw new Error(`Unknown memory action: ${action}. Run /memory to open the manager.`);
			}
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	};

	pi.registerEntryRenderer<InjectionAuditEntryData>(AUDIT_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data;
		return new Text(
			theme.fg("muted", data ? formatAuditEntry(data, expanded) : "Invalid memory injection audit"),
			0,
			0,
		);
	});

	pi.registerCommand("memory", {
		description: "Open the interactive project/global memory manager",
		handler: runCommand,
	});

	pi.on("session_start", async (_event, ctx) => initialize(ctx));
	pi.on("session_shutdown", async () => closeRuntime());

	pi.on("before_agent_start", async (event, ctx) => {
		if (!runtime) return;
		try {
			runtime.capturedPrompt = event.prompt;
			runtime.branch = await currentBranch(ctx.cwd);
			const memories = runtime.store.listActiveMemories(runtime.branch);
			const ftsQuery = buildFtsQuery(event.prompt);
			const ftsMatches = ftsQuery ? runtime.store.searchFts(ftsQuery) : [];
			const selection = selectMemories({
				memories,
				ftsMatches,
				prompt: event.prompt,
				tokenBudget: runtime.store.getMemoryTokenBudget(),
			});
			runtime.selection = selection.items.length > 0 ? selection : undefined;
			runtime.promptExcerpt = runtime.selection ? promptExcerpt(event.prompt) : undefined;
			if (runtime.store.isAutoExtractEnabled()) {
				return { systemPrompt: `${event.systemPrompt}\n\n${ANSWER_CAPTURE_SYSTEM_PROMPT}` };
			}
		} catch (error) {
			runtime.selection = undefined;
			runtime.promptExcerpt = undefined;
			throw error;
		}
	});

	pi.on("message_end", async (event) => {
		const state = runtime;
		if (!state || !state.store.isAutoExtractEnabled() || event.message.role !== "assistant") return;
		if (hasToolCall(event.message)) return;
		let lastText = "";
		for (let index = event.message.content.length - 1; index >= 0; index -= 1) {
			const part = event.message.content[index];
			if (part?.type === "text") {
				lastText = part.text;
				break;
			}
		}
		if (!lastText) return;
		const result = parseAnswerCapture(lastText);
		const replacement =
			result.status === "missing" ? event.message : replaceLastTextPart(event.message, result.cleanText);
		const cleanAssistantText = assistantText(replacement);
		state.stagedCapture = {
			result,
			assistantTimestamp: event.message.timestamp,
			responseFingerprint: answerResponseFingerprint(cleanAssistantText),
			userPrompt: state.capturedPrompt ?? "",
			assistantText: cleanAssistantText,
		};
		if (replacement !== event.message) return { message: replacement };
	});

	pi.on("agent_end", async (event) => {
		if (!runtime?.capturedPrompt) return;
		runtime.lastTurn = turnFromAgentMessages(runtime.capturedPrompt, event.messages);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const state = runtime;
		if (!state?.stagedCapture) return;
		const capture = state.stagedCapture;
		state.stagedCapture = undefined;
		state.extractionQueue = state.extractionQueue
			.catch(() => {})
			.then(async () => {
				await persistStagedCapture(state, ctx, capture);
			});
		await state.extractionQueue;
	});

	pi.on("context", async (event, ctx) => {
		if (!runtime?.selection || runtime.promptExcerpt === undefined) return;
		const selection = runtime.selection;
		let injectionId: string | undefined;
		try {
			injectionId = runtime.store.writeInjectionAudit({
				sessionId: runtime.sessionId,
				sessionEntryId: ctx.sessionManager.getLeafId() ?? undefined,
				promptExcerpt: runtime.promptExcerpt,
				tokenBudget: selection.tokenBudget,
				estimatedTokens: selection.estimatedTokens,
				candidateCount: selection.candidateCount,
				omittedCount: selection.omittedCount,
				items: selection.items.map((item, position) => ({ ...item, position })),
			});
			pi.appendEntry(AUDIT_ENTRY_TYPE, createAuditEntryData(injectionId, selection));
			const memoryMessage: AgentMessage = {
				role: "custom",
				customType: "coding-memory-context",
				content: formatInjectedContext(selection),
				display: false,
				details: { injectionId },
				timestamp: Date.now(),
			};
			return { messages: [...event.messages, memoryMessage] };
		} catch (error) {
			if (injectionId) {
				try {
					runtime.store.deleteInjectionAudit(injectionId);
				} catch {
					// Keep the original audit or append failure as the user-facing error.
				}
			}
			ctx.ui.notify(
				`Memory injection cancelled: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return;
		}
	});
}
