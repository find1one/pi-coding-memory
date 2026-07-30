import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveNormalCapsulePolicy } from "../extensions/coding-memory/domain/capsule-policy.ts";
import {
	IGNORED_MEMORY_DECISION_CODES,
	REJECTED_MEMORY_DECISION_CODES,
	validateMemoryDecision,
} from "../extensions/coding-memory/domain/memory-decision.ts";
import {
	advanceExtractionProgress,
	createExtractionProgress,
	reconcileExtractionProgress,
	type ProgressAdvanceOutcome,
} from "../extensions/coding-memory/domain/extraction-progress.ts";
import {
	collectCompletedUserTurns,
	indexSessionBranch,
	type CompletedUserTurn,
	type ResolvedExtractionRange,
} from "../extensions/coding-memory/domain/session-turns.ts";

const SEEDS = [1, 7, 42, 0x5eed, 0xc0ffee] as const;
const STEPS = 120;

type PropertyEvent =
	| { readonly type: "advance"; readonly outcome: ProgressAdvanceOutcome; readonly turnCount: number }
	| { readonly type: "historical"; readonly turnIndex: number }
	| { readonly type: "gap"; readonly turnIndex: number }
	| { readonly type: "capsule"; readonly start: number; readonly end: number };

function prng(seed: number): () => number {
	let state = seed >>> 0 || 0x9e3779b9;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
}

function message(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
	const base = { type: "message" as const, id, parentId, timestamp: "2026-07-29T00:00:00.000Z" };
	if (role === "user") return { ...base, message: { role, content: text, timestamp: 1 } };
	return {
		...base,
		message: {
			role, content: [{ type: "text", text }], api: "test", provider: "test", model: "test",
			stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
		},
	} as SessionEntry;
}

function sessionEntries(turnCount = 12): readonly SessionEntry[] {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let index = 0; index < turnCount; index += 1) {
		const userId = `u${index}`;
		const assistantId = `a${index}`;
		entries.push(message(userId, parentId, "user", `raw-user-${index}`));
		entries.push(message(assistantId, userId, "assistant", `raw-assistant-${index}`));
		parentId = assistantId;
	}
	return entries;
}

function range(turns: readonly CompletedUserTurn[]): ResolvedExtractionRange {
	const first = turns[0]!;
	const last = turns.at(-1)!;
	return {
		sessionId: "property-session", branchId: "root",
		startEntryId: first.startEntryId, endEntryId: last.endEntryId,
		startSequence: first.startSequence, endSequence: last.endSequence,
		turns, entries: turns.flatMap((item) => item.entries),
	};
}

function propertyFailure(seed: number, step: number, prefix: readonly PropertyEvent[], error: unknown): Error {
	const cause = error instanceof Error ? error.message : String(error);
	return new Error(`property failure seed=${seed} step=${step} prefix=${JSON.stringify(prefix)} cause=${cause}`);
}

test("fixed-seed progress and Capsule policy sequences preserve cursor and raw Session invariants", () => {
	const advancing: readonly ProgressAdvanceOutcome[] = ["automatic-committed", "manual-review-committed", "valid-empty-committed", "skip-confirmed"];
	const blocked: readonly ProgressAdvanceOutcome[] = ["failed", "invalid-output", "rolled-back", "cancelled", "emergency-capsule"];
	for (const seed of SEEDS) {
		const random = prng(seed);
		const rawEntries = sessionEntries();
		const rawSnapshot = JSON.stringify(rawEntries);
		const branch = indexSessionBranch({ sessionId: "property-session", branchId: "root", entries: rawEntries });
		const turns = collectCompletedUserTurns(branch);
		let progress = reconcileExtractionProgress(
			createExtractionProgress(branch.sessionId, branch.branchId, "2026-07-29T00:00:00.000Z"),
			turns,
			"2026-07-29T00:00:00.000Z",
		);
		const prefix: PropertyEvent[] = [];
		for (let step = 0; step < STEPS; step += 1) {
			try {
				const choice = random() % 5;
				const previous = progress;
				const nextTurnIndex = turns.findIndex((turn) => turn.startSequence > progress.processedThroughSequence);
				if (choice <= 2 && nextTurnIndex >= 0) {
					const turnCount = 1 + (random() % Math.min(3, turns.length - nextTurnIndex));
					const outcome = choice === 0 ? advancing[random() % advancing.length]! : blocked[random() % blocked.length]!;
					const event = { type: "advance", outcome, turnCount } as const;
					prefix.push(event);
					progress = advanceExtractionProgress({
						progress, range: range(turns.slice(nextTurnIndex, nextTurnIndex + turnCount)), allTurns: turns,
						outcome, updatedAt: `2026-07-29T00:${String(step).padStart(2, "0")}:00.000Z`,
					});
					if (blocked.includes(outcome)) assert.equal(progress, previous);
				} else if (choice === 3 && progress.processedThroughSequence >= 0) {
					const eligible = turns.filter((turn) => turn.endSequence <= progress.processedThroughSequence);
					const turnIndex = random() % eligible.length;
					prefix.push({ type: "historical", turnIndex });
					progress = advanceExtractionProgress({
						progress, range: range([eligible[turnIndex]!]), allTurns: turns,
						outcome: "manual-review-committed", updatedAt: "2026-07-29T02:00:00.000Z",
					});
					assert.equal(progress, previous);
				} else {
					const start = random() % turns.length;
					const end = start + (random() % (turns.length - start));
					prefix.push({ type: "capsule", start, end });
					const decision = resolveNormalCapsulePolicy({
						branch, progress, request: { mode: "range", startEntryId: turns[start]!.startEntryId, endEntryId: turns[end]!.endEntryId },
						recentProtectionEntries: 0,
					});
					if (decision.kind === "ready" || decision.kind === "safe-prefix") {
						assert.equal(decision.range.endSequence <= progress.processedThroughSequence, true);
					}
				}
				assert.equal(progress.processedThroughSequence >= previous.processedThroughSequence, true);
				assert.equal(progress.processedThroughEntryId,
					progress.processedThroughSequence < 0 ? null : branch.entries[progress.processedThroughSequence]?.entryId);
				assert.equal(progress.unprocessedTurnCount,
					turns.filter((turn) => turn.startSequence > progress.processedThroughSequence).length);
				assert.equal(JSON.stringify(rawEntries), rawSnapshot);
			} catch (error) {
				throw propertyFailure(seed, step, prefix, error);
			}
		}
	}
});

test("property failures disclose the reproducible seed and executed prefix", () => {
	const event: PropertyEvent = { type: "gap", turnIndex: 3 };
	const failure = propertyFailure(42, 7, [event], new Error("cursor crossed gap"));
	assert.match(failure.message, /seed=42 step=7/u);
	assert.match(failure.message, /"type":"gap"/u);
});

test("decision-code families are total and exclusive for every extraction result kind", () => {
	const expectedIgnored = ["llm-ignore", "project-state", "confirmed-skip"] as const;
	const expectedRejected = [
		"invalid-operation", "invalid-type", "invalid-scope", "invalid-source", "target-not-found", "secret-detected",
	] as const;
	assert.deepEqual(IGNORED_MEMORY_DECISION_CODES, expectedIgnored);
	assert.deepEqual(REJECTED_MEMORY_DECISION_CODES, expectedRejected);
	const resultKinds = ["active", "candidate", "evidence", "ignored", "rejected"] as const;
	const codes = [...expectedIgnored, ...expectedRejected] as const;
	for (const resultKind of resultKinds) {
		for (const decisionCode of [undefined, ...codes] as const) {
			const valid = resultKind === "ignored"
				? decisionCode !== undefined && expectedIgnored.includes(decisionCode as never)
				: resultKind === "rejected"
					? decisionCode !== undefined && expectedRejected.includes(decisionCode as never)
					: decisionCode === undefined;
			if (valid) assert.doesNotThrow(() => validateMemoryDecision(resultKind, decisionCode));
			else assert.throws(() => validateMemoryDecision(resultKind, decisionCode));
		}
	}
});
