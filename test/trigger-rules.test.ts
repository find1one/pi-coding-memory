import assert from "node:assert/strict";
import test from "node:test";
import type { CompletedUserTurn } from "../extensions/coding-memory/domain/session-turns.ts";
import { createExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import {
	deriveTriggerIntent,
	PERIODIC_EXTRACTION_TURN_THRESHOLD,
} from "../extensions/coding-memory/domain/trigger-rules.ts";

function turns(count: number): CompletedUserTurn[] {
	return Array.from({ length: count }, (_, index) => {
		const sequence = index * 2;
		return {
			turnIndex: index,
			userEntryId: `e${sequence}`,
			startEntryId: `e${sequence}`,
			endEntryId: `e${sequence + 1}`,
			startSequence: sequence,
			endSequence: sequence + 1,
			entries: [],
		};
	});
}

test("periodic extraction fires for each five pending turns since cursor", () => {
	assert.equal(PERIODIC_EXTRACTION_TURN_THRESHOLD, 5);
	const initial = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	assert.equal(deriveTriggerIntent({ event: { type: "agent-settled" }, progress: initial, turns: turns(4) }), null);
	assert.deepEqual(deriveTriggerIntent({ event: { type: "agent-settled" }, progress: initial, turns: turns(5) }), {
		type: "periodic-extraction",
		throughEntryId: "e9",
		throughSequence: 9,
	});

	const throughFive = { ...initial, processedThroughEntryId: "e9", processedThroughSequence: 9 };
	assert.equal(deriveTriggerIntent({ event: { type: "agent-settled" }, progress: throughFive, turns: turns(9) }), null);
	assert.deepEqual(deriveTriggerIntent({ event: { type: "agent-settled" }, progress: throughFive, turns: turns(10) }), {
		type: "periodic-extraction",
		throughEntryId: "e19",
		throughSequence: 19,
	});
});

test("repeated settled events return the same deterministic intent without mutating progress", () => {
	const progress = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	const first = deriveTriggerIntent({ event: { type: "agent-settled" }, progress, turns: turns(5) });
	const second = deriveTriggerIntent({ event: { type: "agent-settled" }, progress, turns: turns(5) });
	assert.deepEqual(second, first);
	assert.equal(progress.unprocessedTurnCount, 0);
});

test("manual and capsule events preserve validated request data", () => {
	const progress = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	const scopes = [
		{ type: "all-unprocessed" as const },
		{ type: "current-turn" as const },
		{ type: "recent-turns" as const, count: 2 },
		{ type: "selected-range" as const, startEntryId: "e1", endEntryId: "e3" },
	];
	for (const scope of scopes) {
		assert.deepEqual(deriveTriggerIntent({ event: { type: "manual-memory", scope }, progress, turns: [] }), {
			type: "manual-extraction",
			scope,
		});
	}
	assert.deepEqual(deriveTriggerIntent({
		event: { type: "capsule-request", startEntryId: "e1", endEntryId: "e9", reason: "agent" },
		progress,
		turns: [],
	}), { type: "capsule-request", startEntryId: "e1", endEntryId: "e9", reason: "agent" });
});

test("invalid manual and capsule requests fail before producing intents", () => {
	const progress = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	assert.throws(
		() => deriveTriggerIntent({ event: { type: "manual-memory", scope: { type: "recent-turns", count: 0 } }, progress, turns: [] }),
		TypeError,
	);
	assert.throws(
		() => deriveTriggerIntent({ event: { type: "manual-memory", scope: { type: "selected-range", startEntryId: "", endEntryId: "e2" } }, progress, turns: [] }),
		TypeError,
	);
	assert.throws(
		() => deriveTriggerIntent({ event: { type: "capsule-request", startEntryId: "e1", endEntryId: " ", reason: "manual" }, progress, turns: [] }),
		TypeError,
	);
});

test("manager messages, continuations, and phase endings never trigger work", () => {
	const progress = createExtractionProgress("s1", "b1", "2026-07-29T00:00:00.000Z");
	for (const type of ["memory-manager-message", "internal-continuation", "phase-ended"] as const) {
		assert.equal(deriveTriggerIntent({ event: { type }, progress, turns: turns(10) }), null);
	}
});
