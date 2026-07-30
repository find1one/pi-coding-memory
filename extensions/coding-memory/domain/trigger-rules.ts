import {
	type ExtractionProgress,
	unprocessedUserTurns,
} from "./extraction-progress.ts";
import type { CompletedUserTurn } from "./session-turns.ts";

export const PERIODIC_EXTRACTION_TURN_THRESHOLD = 5;

export type ManualExtractionScope =
	| { type: "all-unprocessed" }
	| { type: "current-turn" }
	| { type: "recent-turns"; count: number }
	| { type: "selected-range"; startEntryId: string; endEntryId: string };

export type CapsuleRequestReason = "agent" | "context-pressure" | "manual";

export type TriggerIntent =
	| { type: "periodic-extraction"; throughEntryId: string; throughSequence: number }
	| { type: "manual-extraction"; scope: ManualExtractionScope }
	| {
			type: "capsule-request";
			startEntryId: string;
			endEntryId: string;
			reason: CapsuleRequestReason;
	  };

export type TriggerEvent =
	| { type: "agent-settled" }
	| { type: "manual-memory"; scope: ManualExtractionScope }
	| {
			type: "capsule-request";
			startEntryId: string;
			endEntryId: string;
			reason: CapsuleRequestReason;
	  }
	| { type: "memory-manager-message" | "internal-continuation" | "phase-ended" };

function requireEntryId(value: string, label: string): string {
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${label} must be non-empty`);
	return normalized;
}

function validatedManualScope(scope: ManualExtractionScope): ManualExtractionScope {
	if (scope.type === "recent-turns") {
		if (!Number.isInteger(scope.count) || scope.count <= 0) {
			throw new TypeError(`Recent turn count must be a positive integer: ${scope.count}`);
		}
		return { type: scope.type, count: scope.count };
	}
	if (scope.type === "selected-range") {
		return {
			type: scope.type,
			startEntryId: requireEntryId(scope.startEntryId, "Start Entry ID"),
			endEntryId: requireEntryId(scope.endEntryId, "End Entry ID"),
		};
	}
	return { type: scope.type };
}

export function deriveTriggerIntent(input: {
	event: TriggerEvent;
	progress: ExtractionProgress;
	turns: readonly CompletedUserTurn[];
}): TriggerIntent | null {
	if (input.event.type === "agent-settled") {
		const through = unprocessedUserTurns(input.progress, input.turns)[PERIODIC_EXTRACTION_TURN_THRESHOLD - 1];
		return through
			? {
					type: "periodic-extraction",
					throughEntryId: through.endEntryId,
					throughSequence: through.endSequence,
				}
			: null;
	}
	if (input.event.type === "manual-memory") {
		return { type: "manual-extraction", scope: validatedManualScope(input.event.scope) };
	}
	if (input.event.type === "capsule-request") {
		return {
			type: "capsule-request",
			startEntryId: requireEntryId(input.event.startEntryId, "Start Entry ID"),
			endEntryId: requireEntryId(input.event.endEntryId, "End Entry ID"),
			reason: input.event.reason,
		};
	}
	return null;
}
