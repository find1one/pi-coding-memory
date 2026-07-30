import type { MemoryRecord, MemoryScope, MemoryType } from "../memory-store.ts";
import { findLikelySecrets, redactLikelySecrets } from "../candidate-consolidator.ts";
import type { CompletedUserTurn, OrderedSessionEntry, ResolvedExtractionRange } from "../domain/session-turns.ts";

export const DEFAULT_MAX_TOOL_CHARACTERS_PER_ITEM = 2_000;
export const DEFAULT_MAX_TOOL_CHARACTERS_TOTAL = 8_000;
export const DEFAULT_MAX_ACTIVE_MEMORIES = 12;

export type EvidenceSecretLocation =
	| "user-prompt"
	| "assistant-answer"
	| "tool-result"
	| "tool-error"
	| "active-memory";

export interface EvidenceText {
	readonly entryId: string;
	readonly sequence: number;
	readonly text: string;
}

export interface EvidenceTurn {
	readonly user: EvidenceText;
	readonly assistant?: EvidenceText;
}

export type EvidenceToolPriority = "failure" | "verification" | "result";

export interface EvidenceToolResult extends EvidenceText {
	readonly toolName: string;
	readonly isError: boolean;
	readonly priority: EvidenceToolPriority;
	readonly truncated: boolean;
}

export interface EvidenceActiveMemory {
	readonly id: string;
	readonly scope: MemoryScope;
	readonly type: MemoryType;
	readonly content: string;
}

export interface EvidenceSecretFinding {
	readonly location: EvidenceSecretLocation;
	readonly kind: string;
	readonly count: number;
}

export interface EvidenceBundle {
	readonly version: 2;
	readonly sessionId: string;
	readonly branchId: string;
	readonly projectPath: string;
	readonly range: {
		readonly startEntryId: string;
		readonly endEntryId: string;
		readonly startSequence: number;
		readonly endSequence: number;
	};
	readonly turns: readonly EvidenceTurn[];
	readonly toolResults: readonly EvidenceToolResult[];
	readonly activeMemories: readonly EvidenceActiveMemory[];
	readonly secretFindings: readonly EvidenceSecretFinding[];
}

export interface EvidenceBundleOptions {
	readonly projectPath: string;
	readonly activeMemories?: readonly MemoryRecord[];
	readonly maxActiveMemories?: number;
	readonly maxToolCharactersPerItem?: number;
	readonly maxToolCharactersTotal?: number;
}

interface SecretAccumulator {
	readonly counts: Map<string, number>;
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer`);
	return value;
}

function nonNegativeInteger(value: number | undefined, fallback: number, label: string): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer`);
	return value;
}

function recordAndRedact(value: string, location: EvidenceSecretLocation, accumulator: SecretAccumulator): string {
	for (const match of findLikelySecrets(value)) {
		const key = `${location}\u0000${match.kind}`;
		accumulator.counts.set(key, (accumulator.counts.get(key) ?? 0) + 1);
	}
	return redactLikelySecrets(value);
}

function textParts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content.flatMap((part) =>
		part && typeof part === "object" && "type" in part && part.type === "text" &&
		"text" in part && typeof part.text === "string" ? [part.text] : [],
	);
}

function entryMessage(entry: OrderedSessionEntry): Record<string, unknown> | undefined {
	if (entry.entry.type !== "message") return undefined;
	return entry.entry.message as unknown as Record<string, unknown>;
}

function entryText(entry: OrderedSessionEntry): string {
	return textParts(entryMessage(entry)?.content).join("\n").trim();
}

function turnEvidence(turn: CompletedUserTurn, accumulator: SecretAccumulator): EvidenceTurn {
	const userEntry = turn.entries.find((entry) => entryMessage(entry)?.role === "user");
	if (!userEntry) throw new TypeError(`Completed turn has no raw user Entry: ${turn.userEntryId}`);
	const user = Object.freeze({
		entryId: userEntry.entryId,
		sequence: userEntry.sequence,
		text: recordAndRedact(entryText(userEntry), "user-prompt", accumulator),
	});
	const assistantEntry = [...turn.entries].reverse().find((entry) =>
		entryMessage(entry)?.role === "assistant" && entryText(entry).length > 0);
	const assistant = assistantEntry ? Object.freeze({
		entryId: assistantEntry.entryId,
		sequence: assistantEntry.sequence,
		text: recordAndRedact(entryText(assistantEntry), "assistant-answer", accumulator),
	}) : undefined;
	return Object.freeze({ user, ...(assistant ? { assistant } : {}) });
}

function toolPriority(toolName: string, isError: boolean): EvidenceToolPriority {
	if (isError) return "failure";
	return /(?:^|[-_])(test|check|lint|verify|pytest|jest)(?:$|[-_])|^(?:npm|pnpm|yarn|bun|cargo|go)$/iu.test(toolName)
		? "verification"
		: "result";
}

function priorityRank(priority: EvidenceToolPriority): number {
	if (priority === "failure") return 0;
	if (priority === "verification") return 1;
	return 2;
}

function truncate(value: string, limit: number): { text: string; truncated: boolean } {
	if (value.length <= limit) return { text: value, truncated: false };
	if (limit === 1) return { text: "…", truncated: true };
	return { text: `${value.slice(0, limit - 1)}…`, truncated: true };
}

function toolEvidence(
	range: ResolvedExtractionRange,
	accumulator: SecretAccumulator,
	perItemBudget: number,
	totalBudget: number,
): readonly EvidenceToolResult[] {
	const candidates = range.entries.flatMap((entry) => {
		const message = entryMessage(entry);
		if (message?.role !== "toolResult") return [];
		const rawText = entryText(entry);
		if (!rawText) return [];
		const toolName = typeof message.toolName === "string" ? message.toolName : "unknown";
		const isError = message.isError === true;
		return [{ entry, rawText, toolName, isError, priority: toolPriority(toolName, isError) }];
	});
	candidates.sort((left, right) => {
		const rank = priorityRank(left.priority) - priorityRank(right.priority);
		if (rank !== 0) return rank;
		return left.priority === "result"
			? right.entry.sequence - left.entry.sequence
			: left.entry.sequence - right.entry.sequence;
	});

	let remaining = totalBudget;
	const results: EvidenceToolResult[] = [];
	for (const candidate of candidates) {
		if (remaining <= 0) break;
		const redacted = recordAndRedact(
			candidate.rawText,
			candidate.isError ? "tool-error" : "tool-result",
			accumulator,
		);
		const limited = truncate(redacted, Math.min(perItemBudget, remaining));
		results.push(Object.freeze({
			entryId: candidate.entry.entryId,
			sequence: candidate.entry.sequence,
			toolName: candidate.toolName,
			isError: candidate.isError,
			priority: candidate.priority,
			text: limited.text,
			truncated: limited.truncated || redacted.length > remaining,
		}));
		remaining -= limited.text.length;
	}
	return Object.freeze(results);
}

export function buildEvidenceBundle(
	range: ResolvedExtractionRange,
	options: EvidenceBundleOptions,
): EvidenceBundle {
	const projectPath = options.projectPath.trim();
	if (!projectPath) throw new TypeError("Project path must be non-empty");
	const perItemBudget = positiveInteger(
		options.maxToolCharactersPerItem,
		DEFAULT_MAX_TOOL_CHARACTERS_PER_ITEM,
		"Per-tool character budget",
	);
	const totalBudget = positiveInteger(
		options.maxToolCharactersTotal,
		DEFAULT_MAX_TOOL_CHARACTERS_TOTAL,
		"Total tool character budget",
	);
	const maxActiveMemories = nonNegativeInteger(
		options.maxActiveMemories,
		DEFAULT_MAX_ACTIVE_MEMORIES,
		"Active Memory limit",
	);
	const accumulator: SecretAccumulator = { counts: new Map() };
	const turns = Object.freeze(range.turns.map((turn) => turnEvidence(turn, accumulator)));
	const toolResults = toolEvidence(range, accumulator, perItemBudget, totalBudget);
	const activeMemories = Object.freeze((options.activeMemories ?? [])
		.filter((memory) => memory.status === "active")
		.slice(0, maxActiveMemories)
		.map((memory) => Object.freeze({
			id: memory.id,
			scope: memory.scope,
			type: memory.type,
			content: recordAndRedact(memory.content, "active-memory", accumulator),
		})));
	const secretFindings = Object.freeze([...accumulator.counts.entries()].map(([key, count]) => {
		const [location, kind] = key.split("\u0000");
		return Object.freeze({ location: location as EvidenceSecretLocation, kind, count });
	}));

	return Object.freeze({
		version: 2,
		sessionId: range.sessionId,
		branchId: range.branchId,
		projectPath,
		range: Object.freeze({
			startEntryId: range.startEntryId,
			endEntryId: range.endEntryId,
			startSequence: range.startSequence,
			endSequence: range.endSequence,
		}),
		turns,
		toolResults,
		activeMemories,
		secretFindings,
	});
}
