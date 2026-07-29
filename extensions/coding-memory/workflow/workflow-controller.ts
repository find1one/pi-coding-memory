import type { ExtractionProgress } from "../domain/extraction-progress.ts";
import {
	collectCompletedUserTurns,
	resolveExtractionRange,
	type CompletedUserTurn,
	type ExtractionRangeScope,
	type ResolvedExtractionRange,
	type SessionBranchIndex,
} from "../domain/session-turns.ts";
import type { CapsuleTask, ExtractionTask, TaskRangeRef } from "../domain/task-types.ts";
import type { TriggerIntent } from "../domain/trigger-rules.ts";

export type WorkflowControllerErrorCode = "identity-mismatch" | "stale-boundary" | "invalid-capsule-range";

export class WorkflowControllerError extends Error {
	readonly code: WorkflowControllerErrorCode;

	constructor(code: WorkflowControllerErrorCode, message: string) {
		super(message);
		this.name = "WorkflowControllerError";
		this.code = code;
	}
}

export interface WorkflowTaskFactory {
	readonly createId: () => string;
}

export type WorkflowControllerResult =
	| { readonly tasks: readonly [ExtractionTask] }
	| { readonly tasks: readonly [CapsuleTask] }
	| { readonly tasks: readonly [ExtractionTask, CapsuleTask] };

function taskRange(range: ResolvedExtractionRange): TaskRangeRef {
	return Object.freeze({
		sessionId: range.sessionId,
		branchId: range.branchId,
		startEntryId: range.startEntryId,
		endEntryId: range.endEntryId,
		startSequence: range.startSequence,
		endSequence: range.endSequence,
	});
}

function rangeFromTurns(branch: SessionBranchIndex, turns: readonly CompletedUserTurn[]): ResolvedExtractionRange {
	const first = turns[0];
	const last = turns.at(-1);
	if (!first || !last) throw new WorkflowControllerError("stale-boundary", "No pending user turns reach the requested boundary");
	return Object.freeze({
		sessionId: branch.sessionId,
		branchId: branch.branchId,
		startEntryId: first.startEntryId,
		endEntryId: last.endEntryId,
		startSequence: first.startSequence,
		endSequence: last.endSequence,
		turns: Object.freeze([...turns]),
		entries: Object.freeze(branch.entries.slice(first.startSequence, last.endSequence + 1)),
	});
}

function extractionTask(
	id: string,
	range: ResolvedExtractionRange,
	mode: ExtractionTask["mode"],
	trigger: ExtractionTask["trigger"],
): ExtractionTask {
	return Object.freeze({ id, type: "extraction", status: "queued", range: taskRange(range), mode, trigger });
}

function assertIdentity(branch: SessionBranchIndex, progress: ExtractionProgress): void {
	if (branch.sessionId !== progress.sessionId || branch.branchId !== progress.branchId) {
		throw new WorkflowControllerError(
			"identity-mismatch",
			`Branch ${branch.sessionId}/${branch.branchId} does not match Progress ${progress.sessionId}/${progress.branchId}`,
		);
	}
}

function manualScope(intent: Extract<TriggerIntent, { type: "manual-extraction" }>, progress: ExtractionProgress): ExtractionRangeScope {
	if (intent.scope.type === "all-unprocessed") {
		return { type: "all-unprocessed", processedThroughSequence: progress.processedThroughSequence < 0 ? null : progress.processedThroughSequence };
	}
	return intent.scope;
}

export function tasksFromIntent(input: {
	readonly intent: TriggerIntent;
	readonly branch: SessionBranchIndex;
	readonly progress: ExtractionProgress;
	readonly factory: WorkflowTaskFactory;
}): WorkflowControllerResult {
	assertIdentity(input.branch, input.progress);
	if (input.intent.type === "periodic-extraction") {
		if (input.intent.throughSequence <= input.progress.processedThroughSequence) {
			throw new WorkflowControllerError("stale-boundary", "Periodic Extraction boundary is already processed");
		}
		const pending = collectCompletedUserTurns(input.branch)
			.filter((turn) => turn.endSequence > input.progress.processedThroughSequence);
		const boundary = pending.findIndex((turn) =>
			turn.endSequence === input.intent.throughSequence && turn.endEntryId === input.intent.throughEntryId);
		if (boundary < 0) throw new WorkflowControllerError("stale-boundary", "Periodic Extraction boundary is not a pending turn boundary");
		return Object.freeze({ tasks: Object.freeze([
			extractionTask(input.factory.createId(), rangeFromTurns(input.branch, pending.slice(0, boundary + 1)), "automatic", "periodic"),
		]) });
	}

	if (input.intent.type === "manual-extraction") {
		const range = resolveExtractionRange(input.branch, manualScope(input.intent, input.progress));
		return Object.freeze({ tasks: Object.freeze([
			extractionTask(input.factory.createId(), range, "manual-review", "manual"),
		]) });
	}

	const start = input.branch.byId.get(input.intent.startEntryId);
	const end = input.branch.byId.get(input.intent.endEntryId);
	if (!start || !end || start.sequence > end.sequence) {
		throw new WorkflowControllerError("invalid-capsule-range", "Capsule range is missing or reversed");
	}
	const capsuleRange = Object.freeze({
		sessionId: input.branch.sessionId,
		branchId: input.branch.branchId,
		startEntryId: start.entryId,
		endEntryId: end.entryId,
		startSequence: start.sequence,
		endSequence: end.sequence,
	});
	if (end.sequence <= input.progress.processedThroughSequence) {
		const capsule = Object.freeze({
			id: input.factory.createId(), type: "capsule", status: "queued", range: capsuleRange, reason: input.intent.reason,
		} satisfies CapsuleTask);
		return Object.freeze({ tasks: Object.freeze([capsule]) });
	}
	const pending = collectCompletedUserTurns(input.branch).filter((turn) =>
		turn.endSequence > input.progress.processedThroughSequence && turn.startSequence <= end.sequence);
	const barrier = extractionTask(input.factory.createId(), rangeFromTurns(input.branch, pending), "automatic", "capsule-barrier");
	const capsule = Object.freeze({
		id: input.factory.createId(),
		type: "capsule",
		status: "queued",
		range: capsuleRange,
		reason: input.intent.reason,
		waitingForExtractionTaskId: barrier.id,
	} satisfies CapsuleTask);
	return Object.freeze({ tasks: Object.freeze([barrier, capsule]) });
}
