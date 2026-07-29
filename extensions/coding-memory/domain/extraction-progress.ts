import type { CompletedUserTurn, ResolvedExtractionRange } from "./session-turns.ts";

export interface ExtractionProgress {
	readonly sessionId: string;
	readonly branchId: string;
	readonly processedThroughEntryId: string | null;
	readonly processedThroughSequence: number;
	readonly unprocessedTurnCount: number;
	readonly updatedAt: string;
}

export type ProgressAdvanceOutcome =
	| "automatic-committed"
	| "manual-review-committed"
	| "valid-empty-committed"
	| "skip-confirmed"
	| "failed"
	| "invalid-output"
	| "rolled-back"
	| "cancelled"
	| "source-not-found"
	| "security-scan-failed"
	| "emergency-capsule";

export type ExtractionProgressErrorCode = "identity-mismatch" | "non-contiguous-progress";

export class ExtractionProgressError extends Error {
	readonly code: ExtractionProgressErrorCode;

	constructor(code: ExtractionProgressErrorCode, message: string) {
		super(message);
		this.name = "ExtractionProgressError";
		this.code = code;
	}
}

const ADVANCING_OUTCOMES = new Set<ProgressAdvanceOutcome>([
	"automatic-committed",
	"manual-review-committed",
	"valid-empty-committed",
	"skip-confirmed",
]);

function requireIdentity(value: string, label: string): string {
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${label} must be non-empty`);
	return normalized;
}

export function createExtractionProgress(
	sessionId: string,
	branchId: string,
	updatedAt: string,
): ExtractionProgress {
	return Object.freeze({
		sessionId: requireIdentity(sessionId, "Session ID"),
		branchId: requireIdentity(branchId, "Branch ID"),
		processedThroughEntryId: null,
		processedThroughSequence: -1,
		unprocessedTurnCount: 0,
		updatedAt: requireIdentity(updatedAt, "Updated timestamp"),
	});
}

export function unprocessedUserTurns(
	progress: ExtractionProgress,
	turns: readonly CompletedUserTurn[],
): readonly CompletedUserTurn[] {
	return turns.filter((turn) => turn.endSequence > progress.processedThroughSequence);
}

export function reconcileExtractionProgress(
	progress: ExtractionProgress,
	turns: readonly CompletedUserTurn[],
	updatedAt: string,
): ExtractionProgress {
	const unprocessedTurnCount = unprocessedUserTurns(progress, turns).length;
	if (unprocessedTurnCount === progress.unprocessedTurnCount) return progress;
	return Object.freeze({
		...progress,
		unprocessedTurnCount,
		updatedAt: requireIdentity(updatedAt, "Updated timestamp"),
	});
}

function assertRangeIdentity(progress: ExtractionProgress, range: ResolvedExtractionRange): void {
	if (range.sessionId !== progress.sessionId || range.branchId !== progress.branchId) {
		throw new ExtractionProgressError(
			"identity-mismatch",
			`Range ${range.sessionId}/${range.branchId} does not match progress ${progress.sessionId}/${progress.branchId}`,
		);
	}
}

export function advanceExtractionProgress(input: {
	progress: ExtractionProgress;
	range: ResolvedExtractionRange;
	allTurns: readonly CompletedUserTurn[];
	outcome: ProgressAdvanceOutcome;
	updatedAt: string;
}): ExtractionProgress {
	assertRangeIdentity(input.progress, input.range);
	if (!ADVANCING_OUTCOMES.has(input.outcome)) return input.progress;
	if (input.range.endSequence <= input.progress.processedThroughSequence) return input.progress;
	const firstRangeTurn = input.range.turns[0];
	const lastRangeTurn = input.range.turns.at(-1);
	if (
		!firstRangeTurn ||
		!lastRangeTurn ||
		input.range.startEntryId !== firstRangeTurn.startEntryId ||
		input.range.startSequence !== firstRangeTurn.startSequence ||
		input.range.endEntryId !== lastRangeTurn.endEntryId ||
		input.range.endSequence !== lastRangeTurn.endSequence
	) {
		throw new ExtractionProgressError(
			"non-contiguous-progress",
			"Range boundaries do not match its complete user turns",
		);
	}

	const pending = unprocessedUserTurns(input.progress, input.allTurns);
	if (input.range.turns.length > pending.length) {
		throw new ExtractionProgressError("non-contiguous-progress", "Range extends beyond known pending turns");
	}
	for (const [index, rangeTurn] of input.range.turns.entries()) {
		const pendingTurn = pending[index];
		if (
			!pendingTurn ||
			pendingTurn.userEntryId !== rangeTurn.userEntryId ||
			pendingTurn.endEntryId !== rangeTurn.endEntryId
		) {
			throw new ExtractionProgressError(
				"non-contiguous-progress",
				`Range skips the pending turn at ${pendingTurn?.userEntryId ?? "end-of-branch"}`,
			);
		}
	}

	return Object.freeze({
		...input.progress,
		processedThroughEntryId: input.range.endEntryId,
		processedThroughSequence: input.range.endSequence,
		unprocessedTurnCount: pending.length - input.range.turns.length,
		updatedAt: requireIdentity(input.updatedAt, "Updated timestamp"),
	});
}
