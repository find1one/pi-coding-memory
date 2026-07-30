import assert from "node:assert/strict";
import test from "node:test";
import type {
	CompletedUserTurn,
	OrderedSessionEntry,
	ResolvedExtractionRange,
} from "../extensions/coding-memory/domain/session-turns.ts";
import {
	advanceExtractionProgress,
	createExtractionProgress,
	ExtractionProgressError,
	reconcileExtractionProgress,
	type ProgressAdvanceOutcome,
} from "../extensions/coding-memory/domain/extraction-progress.ts";

function turn(turnIndex: number, startSequence: number, endSequence: number): CompletedUserTurn {
	const entries: OrderedSessionEntry[] = [];
	for (let sequence = startSequence; sequence <= endSequence; sequence += 1) {
		entries.push({
			sessionId: "s1",
			branchId: "b1",
			entryId: `e${sequence}`,
			parentEntryId: sequence === 0 ? null : `e${sequence - 1}`,
			sequence,
			timestamp: "2026-07-29T00:00:00.000Z",
			entry: {} as OrderedSessionEntry["entry"],
		});
	}
	return {
		turnIndex,
		userEntryId: `e${startSequence}`,
		startEntryId: `e${startSequence}`,
		endEntryId: `e${endSequence}`,
		startSequence,
		endSequence,
		entries,
	};
}

const allTurns = [turn(0, 1, 3), turn(1, 4, 6), turn(2, 7, 9)];

function range(turns: readonly CompletedUserTurn[], branchId = "b1"): ResolvedExtractionRange {
	const first = turns[0];
	const last = turns.at(-1)!;
	return {
		sessionId: "s1",
		branchId,
		startEntryId: first.startEntryId,
		endEntryId: last.endEntryId,
		startSequence: first.startSequence,
		endSequence: last.endSequence,
		turns,
		entries: turns.flatMap((item) => item.entries),
	};
}

test("initial and reconciled progress derives pending count from turns", () => {
	const initial = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	assert.equal(initial.processedThroughSequence, -1);
	assert.equal(initial.processedThroughEntryId, null);
	assert.equal(initial.unprocessedTurnCount, 0);
	const reconciled = reconcileExtractionProgress(initial, allTurns, "2026-07-29T00:01:00.000Z");
	assert.equal(reconciled.unprocessedTurnCount, 3);
	assert.equal(reconciled.processedThroughSequence, -1);
});

test("committing a consecutive prefix advances cursor and leaves the suffix pending", () => {
	const progress = reconcileExtractionProgress(
		createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z"),
		allTurns,
		"2026-07-29T00:00:01.000Z",
	);
	const next = advanceExtractionProgress({
		progress,
		range: range(allTurns.slice(0, 2)),
		allTurns,
		outcome: "automatic-committed",
		updatedAt: "2026-07-29T00:02:00.000Z",
	});
	assert.equal(next.processedThroughEntryId, "e6");
	assert.equal(next.processedThroughSequence, 6);
	assert.equal(next.unprocessedTurnCount, 1);
});

test("only committed or explicitly confirmed outcomes advance", () => {
	const advancing: ProgressAdvanceOutcome[] = [
		"automatic-committed",
		"manual-review-committed",
		"valid-empty-committed",
		"skip-confirmed",
	];
	const blocked: ProgressAdvanceOutcome[] = [
		"failed",
		"invalid-output",
		"rolled-back",
		"cancelled",
		"source-not-found",
		"security-scan-failed",
		"emergency-capsule",
	];
	for (const outcome of advancing) {
		const initial = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
		assert.equal(advanceExtractionProgress({
			progress: initial,
			range: range(allTurns.slice(0, 1)),
			allTurns,
			outcome,
			updatedAt: "2026-07-29T00:01:00.000Z",
		}).processedThroughSequence, 3, outcome);
	}
	for (const outcome of blocked) {
		const initial = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
		assert.equal(advanceExtractionProgress({
			progress: initial,
			range: range(allTurns.slice(0, 1)),
			allTurns,
			outcome,
			updatedAt: "2026-07-29T00:01:00.000Z",
		}), initial, outcome);
	}
});

test("progress rejects identity mismatches and unresolved gaps", () => {
	const initial = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	assert.throws(
		() => advanceExtractionProgress({
			progress: initial,
			range: range(allTurns.slice(0, 1), "other"),
			allTurns,
			outcome: "automatic-committed",
			updatedAt: "2026-07-29T00:01:00.000Z",
		}),
		(error: unknown) => error instanceof ExtractionProgressError && error.code === "identity-mismatch",
	);
	assert.throws(
		() => advanceExtractionProgress({
			progress: initial,
			range: range(allTurns.slice(1, 2)),
			allTurns,
			outcome: "manual-review-committed",
			updatedAt: "2026-07-29T00:01:00.000Z",
		}),
		(error: unknown) => error instanceof ExtractionProgressError && error.code === "non-contiguous-progress",
	);
	const forged = { ...range(allTurns.slice(0, 1)), endEntryId: "e9", endSequence: 9 };
	assert.throws(
		() => advanceExtractionProgress({
			progress: initial,
			range: forged,
			allTurns,
			outcome: "automatic-committed",
			updatedAt: "2026-07-29T00:01:00.000Z",
		}),
		(error: unknown) => error instanceof ExtractionProgressError && error.code === "non-contiguous-progress",
	);
});

test("historical re-extraction never moves the cursor backward", () => {
	const throughSecond = advanceExtractionProgress({
		progress: createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z"),
		range: range(allTurns.slice(0, 2)),
		allTurns,
		outcome: "automatic-committed",
		updatedAt: "2026-07-29T00:01:00.000Z",
	});
	const historical = advanceExtractionProgress({
		progress: throughSecond,
		range: range(allTurns.slice(0, 1)),
		allTurns,
		outcome: "manual-review-committed",
		updatedAt: "2026-07-29T00:02:00.000Z",
	});
	assert.equal(historical, throughSecond);
});
