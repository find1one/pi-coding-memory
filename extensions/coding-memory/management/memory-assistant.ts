import type {
	AssistantMessage,
	Context,
	Message,
	ToolCall,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { MemoryChangeSet } from "../storage/management-store.ts";
import type { MemoryToolRegistry, MemoryToolResult } from "./memory-tools.ts";

export const MEMORY_ASSISTANT_SYSTEM_PROMPT = `You are the isolated Memory Manager assistant.
Use only the published tools to inspect or propose changes to long-term memory.
Read before proposing a change. A mutation tool creates a draft for user review; never claim that a draft was committed.
Request at most one mutation tool per response. A new user preference must be proposed as a Candidate.
Keep answers concise, identify scope explicitly, and do not reveal secrets or internal storage details.`;

export interface MemoryAssistantLimits {
	readonly maxIterations: number;
	readonly timeoutMs: number;
	readonly maxOutputCharacters: number;
	readonly maxToolResultCharacters: number;
}

export interface MemoryAssistantTranscriptEntry {
	readonly role: "user" | "assistant" | "error" | "change-set";
	readonly text: string;
	readonly changeSetId?: string;
	readonly riskLevel?: MemoryChangeSet["riskLevel"];
}

export type MemoryAssistantTurnResult =
	| { readonly status: "completed"; readonly text: string }
	| { readonly status: "change-set"; readonly text: string; readonly changeSet: MemoryChangeSet }
	| { readonly status: "failed"; readonly error: { readonly code: string; readonly message: string } };

export type MemoryAssistantInvoke = (context: Context, signal: AbortSignal) => Promise<AssistantMessage>;

export interface MemoryAssistantOptions {
	readonly registry: MemoryToolRegistry;
	readonly invoke: MemoryAssistantInvoke;
	readonly limits?: Partial<MemoryAssistantLimits>;
	readonly now?: () => number;
}

export interface PiMemoryAssistantDependencies {
	readonly complete?: typeof complete;
}

const DEFAULT_LIMITS: MemoryAssistantLimits = Object.freeze({
	maxIterations: 8,
	timeoutMs: 30_000,
	maxOutputCharacters: 16_000,
	maxToolResultCharacters: 12_000,
});
const MAX_TRANSCRIPT_ENTRIES = 50;

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function positiveInteger(value: number, label: string): number {
	if (!Number.isInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer`);
	return value;
}

function textFromAssistant(message: AssistantMessage): string {
	return message.content
		.flatMap((part) => part.type === "text" ? [part.text] : [])
		.join("\n")
		.trim();
}

function toolCallsFromAssistant(message: AssistantMessage): ToolCall[] {
	return message.content.filter((part): part is ToolCall => part.type === "toolCall");
}

function isMemoryChangeSet(value: unknown): value is MemoryChangeSet {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<MemoryChangeSet>;
	return typeof candidate.id === "string" && candidate.status === "draft" &&
		(candidate.riskLevel === "normal" || candidate.riskLevel === "strong") &&
		typeof candidate.summary === "string" && Array.isArray(candidate.operations);
}

function failure(code: string, message: string): MemoryAssistantTurnResult {
	return deepFreeze({ status: "failed", error: { code, message } });
}

function toolResultMessage(
	call: ToolCall,
	result: MemoryToolResult,
	text: string,
	now: () => number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		details: result,
		isError: !result.ok,
		timestamp: now(),
	};
}

export class MemoryAssistant {
	private readonly registry: MemoryToolRegistry;
	private readonly invoke: MemoryAssistantInvoke;
	private readonly limits: MemoryAssistantLimits;
	private readonly now: () => number;
	private history: Message[] = [];
	private transcript: MemoryAssistantTranscriptEntry[] = [];
	private activeController?: AbortController;
	private busy = false;
	private disposed = false;

	constructor(options: MemoryAssistantOptions) {
		this.registry = options.registry;
		this.invoke = options.invoke;
		this.now = options.now ?? Date.now;
		this.limits = Object.freeze({
			maxIterations: positiveInteger(options.limits?.maxIterations ?? DEFAULT_LIMITS.maxIterations, "Max iterations"),
			timeoutMs: positiveInteger(options.limits?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs, "Timeout"),
			maxOutputCharacters: positiveInteger(
				options.limits?.maxOutputCharacters ?? DEFAULT_LIMITS.maxOutputCharacters,
				"Output budget",
			),
			maxToolResultCharacters: positiveInteger(
				options.limits?.maxToolResultCharacters ?? DEFAULT_LIMITS.maxToolResultCharacters,
				"Tool-result budget",
			),
		});
	}

	getTranscript(): readonly MemoryAssistantTranscriptEntry[] {
		return deepFreeze(this.transcript.map((entry) => ({ ...entry })));
	}

	private appendTranscript(entry: MemoryAssistantTranscriptEntry): void {
		this.transcript.push(entry);
		if (this.transcript.length > MAX_TRANSCRIPT_ENTRIES) {
			this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT_ENTRIES);
		}
	}

	recordChangeSetOutcome(changeSetId: string, status: "committed" | "rejected" | "stale" | "failed"): void {
		if (this.disposed) return;
		this.appendTranscript({
			role: status === "failed" || status === "stale" ? "error" : "assistant",
			text: `ChangeSet ${changeSetId}: ${status}`,
		});
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.activeController?.abort(new Error("Memory Assistant was disposed"));
		this.history = [];
		this.transcript = [];
	}

	async send(text: string, signal?: AbortSignal): Promise<MemoryAssistantTurnResult> {
		if (this.disposed) throw new Error("Memory Assistant is disposed");
		if (this.busy) throw new Error("Memory Assistant is already processing a request");
		const prompt = text.trim();
		if (!prompt) throw new TypeError("Memory Assistant prompt must be non-empty");
		this.busy = true;
		const controller = new AbortController();
		this.activeController = controller;
		const timer = setTimeout(() => controller.abort(new Error("Memory Assistant timed out")), this.limits.timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
		const userMessage: UserMessage = { role: "user", content: prompt, timestamp: this.now() };
		const historyStart = this.history.length;
		this.history.push(userMessage);
		this.appendTranscript({ role: "user", text: prompt });
		let outputCharacters = 0;
		let toolResultCharacters = 0;
		try {
			for (let iteration = 0; iteration < this.limits.maxIterations; iteration += 1) {
				combinedSignal.throwIfAborted();
				const response = await this.invoke({
					systemPrompt: MEMORY_ASSISTANT_SYSTEM_PROMPT,
					messages: [...this.history],
					tools: this.registry.tools.map((tool) => ({
						name: tool.name,
						description: tool.description,
						parameters: tool.inputSchema as never,
					})),
				}, combinedSignal);
				combinedSignal.throwIfAborted();
				if (response.stopReason === "aborted") throw new Error("Memory Assistant was aborted");
				if (response.stopReason === "error") throw new Error(response.errorMessage ?? "Memory Assistant model failed");
				this.history.push(response);
				const assistantText = textFromAssistant(response);
				outputCharacters += assistantText.length;
				if (outputCharacters > this.limits.maxOutputCharacters) {
					throw Object.assign(new Error("Memory Assistant exceeded its output budget"), { code: "output-limit" });
				}
				const calls = toolCallsFromAssistant(response);
				if (calls.length === 0) {
					if (response.stopReason === "length") {
						throw Object.assign(new Error("Memory Assistant response was truncated"), { code: "output-limit" });
					}
					if (response.stopReason === "toolUse") {
						throw Object.assign(new Error("Memory Assistant requested tool use without a tool call"), { code: "invalid-model-response" });
					}
					if (assistantText) this.appendTranscript({ role: "assistant", text: assistantText });
					return deepFreeze({ status: "completed", text: assistantText });
				}

				let mutationDraft: MemoryChangeSet | undefined;
				for (const call of calls) {
					let result: MemoryToolResult;
					if (mutationDraft) {
						result = {
							ok: false,
							error: { code: "confirmation-required", message: "A prior mutation draft requires user confirmation before more tools run" },
						};
					} else {
						result = await this.registry.execute(call.name, call.arguments);
					}
					const serialized = JSON.stringify(result);
					toolResultCharacters += serialized.length;
					if (toolResultCharacters > this.limits.maxToolResultCharacters) {
						throw Object.assign(new Error("Memory Assistant exceeded its tool-result budget"), { code: "tool-result-limit" });
					}
					this.history.push(toolResultMessage(call, result, serialized, this.now));
					if (result.ok && isMemoryChangeSet(result.value)) mutationDraft = result.value;
				}
				if (mutationDraft) {
					if (assistantText) this.appendTranscript({ role: "assistant", text: assistantText });
					this.appendTranscript({
						role: "change-set",
						text: mutationDraft.summary,
						changeSetId: mutationDraft.id,
						riskLevel: mutationDraft.riskLevel,
					});
					return deepFreeze({ status: "change-set", text: assistantText, changeSet: mutationDraft });
				}
			}
			throw Object.assign(new Error("Memory Assistant reached its iteration limit"), { code: "iteration-limit" });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const timedOut = controller.signal.aborted &&
				controller.signal.reason instanceof Error && /timed out/iu.test(controller.signal.reason.message);
			const code = typeof error === "object" && error && "code" in error && typeof error.code === "string"
				? error.code
				: timedOut
					? "timeout"
				: combinedSignal.aborted
					? "aborted"
					: "assistant-failed";
			if (!this.disposed) {
				this.history.length = historyStart;
				this.appendTranscript({ role: "error", text: message });
			}
			return failure(code, message);
		} finally {
			clearTimeout(timer);
			this.busy = false;
			if (this.activeController === controller) this.activeController = undefined;
		}
	}
}

export function createPiMemoryAssistant(
	ctx: ExtensionCommandContext,
	registry: MemoryToolRegistry,
	dependencies: PiMemoryAssistantDependencies = {},
): MemoryAssistant {
	const invoke = dependencies.complete ?? complete;
	return new MemoryAssistant({
		registry,
		invoke: async (context, signal) => {
			if (!ctx.model) throw new Error("No model is selected for Memory Assistant");
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
			if (!auth.ok || !auth.apiKey) {
				throw new Error(auth.ok ? `No API key for ${ctx.model.provider}` : auth.error);
			}
			return invoke(ctx.model, context, {
				apiKey: auth.apiKey,
				headers: auth.headers,
				env: auth.env,
				signal,
				reasoningEffort: "low",
				cacheRetention: "none",
			});
		},
	});
}
