import type { ExtractionProgress } from "./extraction-progress.ts";
import type { TaskRangeRef } from "./task-types.ts";
import {
	analyzeToolChains,
	resolveCapsuleEntryRange,
	resolveCapsuleTurnRange,
	type ResolvedSessionEntryRange,
	type SessionBranchIndex,
} from "./session-turns.ts";
import type { SessionCapsule } from "../storage/capsule-store.ts";

export type CapsulePolicyRequest =
	| { readonly mode: "entry"; readonly entryId: string }
	| { readonly mode: "range"; readonly startEntryId: string; readonly endEntryId: string };

export type CapsuleBlockedReason = "waiting-for-confirmation" | "active-recovery" | "current-run";

export interface CapsuleBlockedEntry {
	readonly entryId: string;
	readonly reason: CapsuleBlockedReason;
}

export interface CapsuleBenefitEstimate {
	readonly rawTokens: number;
	readonly expectedCapsuleTokens: number;
	readonly minimumSavingsTokens: number;
}

export interface CapsulePolicyInput {
	readonly branch: SessionBranchIndex;
	readonly progress: ExtractionProgress;
	readonly request: CapsulePolicyRequest;
	readonly recentProtectionEntries?: number;
	readonly blockedEntries?: readonly CapsuleBlockedEntry[];
	readonly activeCapsules?: readonly SessionCapsule[];
	readonly benefit?: CapsuleBenefitEstimate;
}

export type CapsuleNoOpReason =
	| "recent-protection"
	| CapsuleBlockedReason
	| "unsafe-tool-chain"
	| "active-capsule-conflict"
	| "pending-emergency-capsule"
	| "insufficient-benefit";

export type CapsulePolicyDecision =
	| {
		readonly kind: "ready";
		readonly range: ResolvedSessionEntryRange;
		readonly includedCapsuleIds: readonly string[];
	}
	| {
		readonly kind: "safe-prefix";
		readonly range: ResolvedSessionEntryRange;
		readonly extractionBarrier: TaskRangeRef;
		readonly includedCapsuleIds: readonly string[];
	}
	| { readonly kind: "waiting-for-extraction"; readonly extractionBarrier: TaskRangeRef }
	| { readonly kind: "no-op"; readonly reason: CapsuleNoOpReason; readonly blockedEntryIds: readonly string[] };

export type CapsulePolicyErrorCode = "identity-mismatch" | "stale-cursor" | "invalid-configuration";

export class CapsulePolicyError extends Error {
	readonly code: CapsulePolicyErrorCode;

	constructor(code: CapsulePolicyErrorCode, message: string) {
		super(message);
		this.name = "CapsulePolicyError";
		this.code = code;
	}
}

function fail(code: CapsulePolicyErrorCode, message: string): never {
	throw new CapsulePolicyError(code, message);
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function taskRange(range: ResolvedSessionEntryRange): TaskRangeRef {
	return Object.freeze({
		sessionId: range.sessionId,
		branchId: range.branchId,
		startEntryId: range.startEntryId,
		endEntryId: range.endEntryId,
		startSequence: range.startSequence,
		endSequence: range.endSequence,
	});
}

function entryRange(
	branch: SessionBranchIndex,
	startSequence: number,
	endSequence: number,
): ResolvedSessionEntryRange {
	const entries = branch.entries.slice(startSequence, endSequence + 1);
	const first = entries[0];
	const last = entries.at(-1);
	if (!first || !last) fail("invalid-configuration", "Capsule range cannot be empty");
	return Object.freeze({
		sessionId: branch.sessionId,
		branchId: branch.branchId,
		startEntryId: first.entryId,
		endEntryId: last.entryId,
		startSequence,
		endSequence,
		entries: Object.freeze(entries),
	});
}

function validate(input: CapsulePolicyInput): void {
	if (input.branch.sessionId !== input.progress.sessionId || input.branch.branchId !== input.progress.branchId) {
		fail("identity-mismatch", "Extraction progress does not belong to the requested Session branch");
	}
	const { processedThroughEntryId, processedThroughSequence } = input.progress;
	if (processedThroughSequence === -1) {
		if (processedThroughEntryId !== null) fail("stale-cursor", "An empty cursor must not name an Entry");
	} else {
		const cursor = input.branch.entries[processedThroughSequence];
		if (!cursor || cursor.entryId !== processedThroughEntryId) {
			fail("stale-cursor", "Extraction cursor is not present at its recorded branch sequence");
		}
	}
	const protectedCount = input.recentProtectionEntries ?? 0;
	if (!Number.isInteger(protectedCount) || protectedCount < 0) {
		fail("invalid-configuration", "Recent protection count must be a non-negative integer");
	}
	if (input.benefit) {
		for (const value of Object.values(input.benefit)) {
			if (!Number.isFinite(value) || value < 0) fail("invalid-configuration", "Benefit values must be finite and non-negative");
		}
	}
}

function noOp(reason: CapsuleNoOpReason, blockedEntryIds: readonly string[]): CapsulePolicyDecision {
	return deepFreeze({ kind: "no-op", reason, blockedEntryIds: [...blockedEntryIds] });
}

function barrierForEntry(branch: SessionBranchIndex, entryId: string): TaskRangeRef {
	return taskRange(resolveCapsuleTurnRange(branch, entryId, entryId));
}

function partition(input: CapsulePolicyInput):
	| { kind: "ready"; range: ResolvedSessionEntryRange }
	| { kind: "safe-prefix"; range: ResolvedSessionEntryRange; extractionBarrier: TaskRangeRef }
	| { kind: "waiting-for-extraction"; extractionBarrier: TaskRangeRef } {
	const cursor = input.progress.processedThroughSequence;
	if (input.request.mode === "entry") {
		const range = resolveCapsuleEntryRange(input.branch, input.request.entryId);
		if (range.endSequence <= cursor) return { kind: "ready", range };
		return { kind: "waiting-for-extraction", extractionBarrier: barrierForEntry(input.branch, input.request.entryId) };
	}

	const requested = resolveCapsuleTurnRange(input.branch, input.request.startEntryId, input.request.endEntryId);
	const safeTurns = requested.turns.filter((turn) => turn.endSequence <= cursor);
	const pendingTurns = requested.turns.slice(safeTurns.length);
	if (safeTurns.length === 0) return { kind: "waiting-for-extraction", extractionBarrier: taskRange(requested) };
	const firstSafe = safeTurns[0];
	const lastSafe = safeTurns.at(-1)!;
	const range = entryRange(input.branch, firstSafe.startSequence, lastSafe.endSequence);
	if (pendingTurns.length === 0) return { kind: "ready", range };
	const firstPending = pendingTurns[0];
	const lastPending = pendingTurns.at(-1)!;
	return {
		kind: "safe-prefix",
		range,
		extractionBarrier: taskRange(entryRange(input.branch, firstPending.startSequence, lastPending.endSequence)),
	};
}

function intersectingIds(range: ResolvedSessionEntryRange, ids: ReadonlySet<string>): string[] {
	return range.entries.filter((entry) => ids.has(entry.entryId)).map((entry) => entry.entryId);
}

function applySafety(
	input: CapsulePolicyInput,
	range: ResolvedSessionEntryRange,
): CapsulePolicyDecision | readonly string[] {
	const recentCount = input.recentProtectionEntries ?? 0;
	const protectedStart = Math.max(0, input.branch.entries.length - recentCount);
	const protectedIds = range.entries
		.filter((entry) => entry.sequence >= protectedStart)
		.map((entry) => entry.entryId);
	if (protectedIds.length > 0) return noOp("recent-protection", protectedIds);

	for (const reason of ["waiting-for-confirmation", "active-recovery", "current-run"] as const) {
		const ids = new Set((input.blockedEntries ?? []).filter((item) => item.reason === reason).map((item) => item.entryId));
		const blocked = intersectingIds(range, ids);
		if (blocked.length > 0) return noOp(reason, blocked);
	}

	const unsafe = intersectingIds(range, new Set(analyzeToolChains(input.branch).unsafeEntryIds));
	if (unsafe.length > 0) return noOp("unsafe-tool-chain", unsafe);

	const included = new Set<string>();
	for (const capsule of (input.activeCapsules ?? []).filter((item) => item.status === "active").sort((a, b) => a.id.localeCompare(b.id))) {
		if (capsule.sessionId !== range.sessionId || capsule.branchId !== range.branchId) {
			return noOp("active-capsule-conflict", [capsule.id]);
		}
		const overlaps = capsule.startSequence <= range.endSequence && capsule.endSequence >= range.startSequence;
		if (!overlaps) continue;
		if (capsule.reason === "emergency" && capsule.memoryCoverage === "pending") {
			return noOp("pending-emergency-capsule", [capsule.id]);
		}
		const contained = capsule.startSequence >= range.startSequence && capsule.endSequence <= range.endSequence;
		if (!contained) return noOp("active-capsule-conflict", [capsule.id]);
		included.add(capsule.id);
	}

	if (input.benefit) {
		const savings = input.benefit.rawTokens - input.benefit.expectedCapsuleTokens;
		if (savings < input.benefit.minimumSavingsTokens) return noOp("insufficient-benefit", []);
	}
	return Object.freeze([...included]);
}

export function resolveNormalCapsulePolicy(input: CapsulePolicyInput): CapsulePolicyDecision {
	validate(input);
	const decision = partition(input);
	if (decision.kind === "waiting-for-extraction") return deepFreeze(decision);
	const safety = applySafety(input, decision.range);
	if (!Array.isArray(safety)) return safety;
	return deepFreeze({ ...decision, includedCapsuleIds: safety });
}
