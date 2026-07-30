import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface OrderedSessionEntry {
	readonly sessionId: string;
	readonly branchId: string;
	readonly entryId: string;
	readonly parentEntryId: string | null;
	readonly sequence: number;
	readonly timestamp: string;
	readonly entry: SessionEntry;
}

export interface SessionBranchIndex {
	readonly sessionId: string;
	readonly branchId: string;
	readonly entries: readonly OrderedSessionEntry[];
	readonly byId: ReadonlyMap<string, OrderedSessionEntry>;
}

export type SessionRangeErrorCode =
	| "invalid-branch-identity"
	| "duplicate-entry-id"
	| "non-linear-branch"
	| "entry-not-found"
	| "range-reversed"
	| "no-user-turns"
	| "invalid-recent-count"
	| "cursor-not-at-turn-boundary";

export class SessionRangeError extends Error {
	readonly code: SessionRangeErrorCode;

	constructor(code: SessionRangeErrorCode, message: string) {
		super(message);
		this.name = "SessionRangeError";
		this.code = code;
	}
}

export interface CompletedUserTurn {
	readonly turnIndex: number;
	readonly userEntryId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly entries: readonly OrderedSessionEntry[];
}

export type ExtractionRangeScope =
	| { type: "current-turn" }
	| { type: "recent-turns"; count: number }
	| { type: "all-unprocessed"; processedThroughSequence: number | null }
	| { type: "selected-range"; startEntryId: string; endEntryId: string };

export interface ResolvedExtractionRange {
	readonly sessionId: string;
	readonly branchId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly turns: readonly CompletedUserTurn[];
	readonly entries: readonly OrderedSessionEntry[];
}

export interface ResolvedSessionEntryRange {
	readonly sessionId: string;
	readonly branchId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly entries: readonly OrderedSessionEntry[];
}

export interface UnresolvedToolCall {
	readonly toolCallId: string;
	readonly callEntryId: string;
	readonly callSequence: number;
	readonly turnStartEntryId: string | null;
}

export interface UnsafeToolResult {
	readonly toolCallId: string;
	readonly resultEntryId: string;
	readonly resultSequence: number;
	readonly turnStartEntryId: string | null;
}

export interface ToolChainAnalysis {
	readonly unresolvedCalls: readonly UnresolvedToolCall[];
	readonly orphanResults: readonly UnsafeToolResult[];
	readonly duplicateResults: readonly UnsafeToolResult[];
	readonly unsafeEntryIds: readonly string[];
}

function rangeError(code: SessionRangeErrorCode, message: string): never {
	throw new SessionRangeError(code, message);
}

export function indexSessionBranch(input: {
	sessionId: string;
	branchId: string;
	entries: readonly SessionEntry[];
}): SessionBranchIndex {
	const sessionId = input.sessionId.trim();
	const branchId = input.branchId.trim();
	if (!sessionId || !branchId) rangeError("invalid-branch-identity", "Session and branch IDs must be non-empty");

	const byId = new Map<string, OrderedSessionEntry>();
	const entries: OrderedSessionEntry[] = [];
	for (const [sequence, entry] of input.entries.entries()) {
		if (byId.has(entry.id)) rangeError("duplicate-entry-id", `Duplicate Session Entry ID: ${entry.id}`);
		const previous = entries.at(-1);
		if (previous && entry.parentId !== previous.entryId) {
			rangeError(
				"non-linear-branch",
				`Session Entry ${entry.id} points to ${entry.parentId ?? "null"}, expected ${previous.entryId}`,
			);
		}
		const ordered = Object.freeze({
			sessionId,
			branchId,
			entryId: entry.id,
			parentEntryId: entry.parentId,
			sequence,
			timestamp: entry.timestamp,
			entry,
		});
		entries.push(ordered);
		byId.set(entry.id, ordered);
	}
	return Object.freeze({ sessionId, branchId, entries: Object.freeze(entries), byId });
}

function isUserEntry(entry: OrderedSessionEntry): boolean {
	return entry.entry.type === "message" && entry.entry.message.role === "user";
}

export function collectCompletedUserTurns(index: SessionBranchIndex): readonly CompletedUserTurn[] {
	const starts = index.entries.filter(isUserEntry).map((entry) => entry.sequence);
	const turns = starts.map((startSequence, turnIndex) => {
		const endSequence = (starts[turnIndex + 1] ?? index.entries.length) - 1;
		const entries = Object.freeze(index.entries.slice(startSequence, endSequence + 1));
		return Object.freeze({
			turnIndex,
			userEntryId: entries[0].entryId,
			startEntryId: entries[0].entryId,
			endEntryId: entries.at(-1)!.entryId,
			startSequence,
			endSequence,
			entries,
		});
	});
	return Object.freeze(turns);
}

function resolvedRange(index: SessionBranchIndex, turns: readonly CompletedUserTurn[]): ResolvedExtractionRange {
	if (turns.length === 0) rangeError("no-user-turns", "The requested range contains no user turns");
	const first = turns[0];
	const last = turns.at(-1)!;
	return Object.freeze({
		sessionId: index.sessionId,
		branchId: index.branchId,
		startEntryId: first.startEntryId,
		endEntryId: last.endEntryId,
		startSequence: first.startSequence,
		endSequence: last.endSequence,
		turns: Object.freeze([...turns]),
		entries: Object.freeze(index.entries.slice(first.startSequence, last.endSequence + 1)),
	});
}

export function resolveExtractionRange(
	index: SessionBranchIndex,
	scope: ExtractionRangeScope,
): ResolvedExtractionRange {
	const turns = collectCompletedUserTurns(index);
	if (turns.length === 0) rangeError("no-user-turns", "The Session branch contains no user turns");

	if (scope.type === "current-turn") return resolvedRange(index, turns.slice(-1));

	if (scope.type === "recent-turns") {
		if (!Number.isInteger(scope.count) || scope.count <= 0) {
			rangeError("invalid-recent-count", `Recent turn count must be a positive integer: ${scope.count}`);
		}
		return resolvedRange(index, turns.slice(-scope.count));
	}

	if (scope.type === "all-unprocessed") {
		if (scope.processedThroughSequence === null) return resolvedRange(index, turns);
		const boundary = turns.findIndex((turn) => turn.endSequence === scope.processedThroughSequence);
		if (boundary < 0) {
			rangeError(
				"cursor-not-at-turn-boundary",
				`Processed sequence ${scope.processedThroughSequence} is not a completed turn boundary`,
			);
		}
		return resolvedRange(index, turns.slice(boundary + 1));
	}

	const start = index.byId.get(scope.startEntryId);
	const end = index.byId.get(scope.endEntryId);
	if (!start) rangeError("entry-not-found", `Start Session Entry not found: ${scope.startEntryId}`);
	if (!end) rangeError("entry-not-found", `End Session Entry not found: ${scope.endEntryId}`);
	if (start.sequence > end.sequence) {
		rangeError("range-reversed", `Selected range starts after it ends: ${start.entryId} > ${end.entryId}`);
	}
	const overlapping = turns.filter(
		(turn) => turn.endSequence >= start.sequence && turn.startSequence <= end.sequence,
	);
	return resolvedRange(index, overlapping);
}

export function resolveCapsuleEntryRange(
	index: SessionBranchIndex,
	entryId: string,
): ResolvedSessionEntryRange {
	const entry = index.byId.get(entryId);
	if (!entry) rangeError("entry-not-found", `Session Entry not found: ${entryId}`);
	return Object.freeze({
		sessionId: index.sessionId,
		branchId: index.branchId,
		startEntryId: entry.entryId,
		endEntryId: entry.entryId,
		startSequence: entry.sequence,
		endSequence: entry.sequence,
		entries: Object.freeze([entry]),
	});
}

export function resolveCapsuleTurnRange(
	index: SessionBranchIndex,
	startEntryId: string,
	endEntryId: string,
): ResolvedExtractionRange {
	return resolveExtractionRange(index, { type: "selected-range", startEntryId, endEntryId });
}

function turnStartBySequence(index: SessionBranchIndex): readonly (string | null)[] {
	const starts: Array<string | null> = index.entries.map(() => null);
	for (const turn of collectCompletedUserTurns(index)) {
		for (let sequence = turn.startSequence; sequence <= turn.endSequence; sequence += 1) {
			starts[sequence] = turn.startEntryId;
		}
	}
	return starts;
}

function toolCalls(entry: OrderedSessionEntry): readonly { id: string }[] {
	if (entry.entry.type !== "message" || entry.entry.message.role !== "assistant") return [];
	const content = entry.entry.message.content;
	if (!Array.isArray(content)) return [];
	return content.filter(
		(item): item is { type: "toolCall"; id: string } =>
			typeof item === "object" && item !== null && item.type === "toolCall" && typeof item.id === "string",
	);
}

export function analyzeToolChains(index: SessionBranchIndex): ToolChainAnalysis {
	const turnStarts = turnStartBySequence(index);
	const pending = new Map<string, UnresolvedToolCall>();
	const completed = new Set<string>();
	const orphanResults: UnsafeToolResult[] = [];
	const duplicateResults: UnsafeToolResult[] = [];

	for (const ordered of index.entries) {
		for (const call of toolCalls(ordered)) {
			pending.set(call.id, Object.freeze({
				toolCallId: call.id,
				callEntryId: ordered.entryId,
				callSequence: ordered.sequence,
				turnStartEntryId: turnStarts[ordered.sequence],
			}));
		}
		if (ordered.entry.type !== "message" || ordered.entry.message.role !== "toolResult") continue;
		const toolCallId = ordered.entry.message.toolCallId;
		const result = Object.freeze({
			toolCallId,
			resultEntryId: ordered.entryId,
			resultSequence: ordered.sequence,
			turnStartEntryId: turnStarts[ordered.sequence],
		});
		if (pending.delete(toolCallId)) completed.add(toolCallId);
		else if (completed.has(toolCallId)) duplicateResults.push(result);
		else orphanResults.push(result);
	}

	const unresolvedCalls = [...pending.values()].sort((left, right) => left.callSequence - right.callSequence);
	const unsafeSequences = new Map<string, number>();
	for (const item of unresolvedCalls) unsafeSequences.set(item.callEntryId, item.callSequence);
	for (const item of orphanResults) unsafeSequences.set(item.resultEntryId, item.resultSequence);
	for (const item of duplicateResults) unsafeSequences.set(item.resultEntryId, item.resultSequence);
	const unsafeEntryIds = [...unsafeSequences]
		.sort((left, right) => left[1] - right[1])
		.map(([entryId]) => entryId);

	return Object.freeze({
		unresolvedCalls: Object.freeze(unresolvedCalls),
		orphanResults: Object.freeze(orphanResults),
		duplicateResults: Object.freeze(duplicateResults),
		unsafeEntryIds: Object.freeze(unsafeEntryIds),
	});
}
