import { findLikelySecrets } from "../candidate-consolidator.ts";
import type { EvidenceBundle } from "../extraction/evidence-bundle.ts";
import type { ProposedMemoryOperation } from "../extraction/memory-extractor.ts";
import { isMemoryType } from "../memory-store.ts";

export const AUTOMATIC_MEMORY_CONFIDENCE_THRESHOLD = 0.8;

type CreateOperation = Extract<ProposedMemoryOperation, { action: "create" }>;
type ReinforceOperation = Extract<ProposedMemoryOperation, { action: "reinforce" }>;
type MutableOperation = Exclude<ProposedMemoryOperation, { action: "ignore" }>;

export type MemoryPolicyReason =
	| "manual-review"
	| "global-scope"
	| "supersede"
	| "conflict"
	| "ambiguous"
	| "manual-overlap"
	| "insufficient-evidence";

export type MemoryPolicyRejectCode =
	| "invalid-operation"
	| "invalid-type"
	| "invalid-scope"
	| "invalid-source"
	| "target-not-found"
	| "secret-detected";

export type MemoryPolicyResult =
	| { readonly kind: "active"; readonly proposalIndex: number; readonly operation: CreateOperation }
	| { readonly kind: "evidence"; readonly proposalIndex: number; readonly operation: ReinforceOperation }
	| {
		readonly kind: "candidate";
		readonly proposalIndex: number;
		readonly operation: MutableOperation;
		readonly reasons: readonly MemoryPolicyReason[];
	}
	| { readonly kind: "ignored"; readonly proposalIndex: number; readonly reason: "llm-ignore" | "project-state" }
	| {
		readonly kind: "rejected";
		readonly proposalIndex: number;
		readonly code: MemoryPolicyRejectCode;
		readonly evidenceEntryIds: readonly string[];
	};

export interface MemoryPolicyContext {
	readonly mode: "automatic" | "manual-review";
	readonly bundle: EvidenceBundle;
	readonly conflictingProposalIndexes?: ReadonlySet<number>;
	readonly ambiguousProposalIndexes?: ReadonlySet<number>;
	readonly candidateOnlyEvidenceEntryIds?: ReadonlySet<string>;
}

interface EvidenceIndex {
	readonly all: ReadonlySet<string>;
	readonly users: ReadonlySet<string>;
	readonly verificationSuccesses: ReadonlySet<string>;
	readonly failures: ReadonlySet<string>;
	readonly activeMemoryIds: ReadonlySet<string>;
	readonly activeMemoryScopes: ReadonlyMap<string, "project" | "global">;
}

function evidenceIndex(bundle: EvidenceBundle): EvidenceIndex {
	const all = new Set<string>();
	const users = new Set<string>();
	const verificationSuccesses = new Set<string>();
	const failures = new Set<string>();
	for (const turn of bundle.turns) {
		all.add(turn.user.entryId);
		users.add(turn.user.entryId);
		if (turn.assistant) all.add(turn.assistant.entryId);
	}
	for (const tool of bundle.toolResults) {
		all.add(tool.entryId);
		if (tool.isError) failures.add(tool.entryId);
		if (!tool.isError && tool.priority === "verification") verificationSuccesses.add(tool.entryId);
	}
	return {
		all,
		users,
		verificationSuccesses,
		failures,
		activeMemoryIds: new Set(bundle.activeMemories.map((item) => item.id)),
		activeMemoryScopes: new Map(bundle.activeMemories.map((item) => [item.id, item.scope])),
	};
}

function rawEvidenceIds(operation: unknown): readonly string[] {
	if (!operation || typeof operation !== "object" || !("evidenceEntryIds" in operation)) return Object.freeze([]);
	const value = (operation as { evidenceEntryIds?: unknown }).evidenceEntryIds;
	return Object.freeze(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

function rejected(proposalIndex: number, code: MemoryPolicyRejectCode, ids: readonly string[]): MemoryPolicyResult {
	return Object.freeze({ kind: "rejected", proposalIndex, code, evidenceEntryIds: Object.freeze([...ids]) });
}

function safetyFailure(operation: ProposedMemoryOperation, index: EvidenceIndex): MemoryPolicyRejectCode | undefined {
	if (!operation || typeof operation !== "object" ||
		(operation.action !== "create" && operation.action !== "reinforce" && operation.action !== "supersede" && operation.action !== "ignore")) {
		return "invalid-operation";
	}
	const ids = rawEvidenceIds(operation);
	if (ids.length === 0 || ids.some((id) => !index.all.has(id))) return "invalid-source";
	if (findLikelySecrets(JSON.stringify(operation)).length > 0) return "secret-detected";
	if (operation.action === "create") {
		if (typeof operation.type !== "string" || !isMemoryType(operation.type)) return "invalid-type";
		if (operation.scope !== "project" && operation.scope !== "global") return "invalid-scope";
	}
	if ((operation.action === "reinforce" || operation.action === "supersede") &&
		!index.activeMemoryIds.has(operation.targetMemoryId)) return "target-not-found";
	return undefined;
}

function candidate(proposalIndex: number, operation: MutableOperation, reason: MemoryPolicyReason): MemoryPolicyResult {
	return Object.freeze({ kind: "candidate", proposalIndex, operation, reasons: Object.freeze([reason]) });
}

function intersects(values: readonly string[], selected?: ReadonlySet<string>): boolean {
	return selected ? values.some((value) => selected.has(value)) : false;
}

function automaticEvidenceIsSufficient(operation: CreateOperation, index: EvidenceIndex): boolean {
	if (operation.confidence < AUTOMATIC_MEMORY_CONFIDENCE_THRESHOLD) return false;
	const refs = operation.evidenceEntryIds;
	const hasUser = refs.some((id) => index.users.has(id));
	const hasVerification = refs.some((id) => index.verificationSuccesses.has(id));
	const hasFailure = refs.some((id) => index.failures.has(id));
	if (operation.type === "technical_constraint") return hasUser;
	if (operation.type === "architecture_decision") return hasUser && hasVerification;
	if (operation.type === "workflow") return hasUser && hasVerification;
	if (operation.type === "failure") return hasFailure;
	return false;
}

export function evaluateMemoryPolicy(
	proposals: readonly ProposedMemoryOperation[],
	context: MemoryPolicyContext,
): readonly MemoryPolicyResult[] {
	const index = evidenceIndex(context.bundle);
	return Object.freeze(proposals.map((operation, proposalIndex): MemoryPolicyResult => {
		const failure = safetyFailure(operation, index);
		if (failure) return rejected(
			proposalIndex,
			failure,
			rawEvidenceIds(operation).filter((entryId) => index.all.has(entryId)),
		);
		if (operation.action === "ignore") return Object.freeze({ kind: "ignored", proposalIndex, reason: "llm-ignore" });
		if (operation.action === "create" && operation.type === "project_state") {
			return Object.freeze({ kind: "ignored", proposalIndex, reason: "project-state" });
		}
		if (context.mode === "manual-review") return candidate(proposalIndex, operation, "manual-review");
		if (operation.action === "create" && operation.scope === "global") return candidate(proposalIndex, operation, "global-scope");
		if (operation.action === "reinforce" && index.activeMemoryScopes.get(operation.targetMemoryId) === "global") {
			return candidate(proposalIndex, operation, "global-scope");
		}
		if (operation.action === "supersede") return candidate(proposalIndex, operation, "supersede");
		if (context.conflictingProposalIndexes?.has(proposalIndex)) return candidate(proposalIndex, operation, "conflict");
		if (context.ambiguousProposalIndexes?.has(proposalIndex)) return candidate(proposalIndex, operation, "ambiguous");
		if (intersects(operation.evidenceEntryIds, context.candidateOnlyEvidenceEntryIds)) {
			return candidate(proposalIndex, operation, "manual-overlap");
		}
		if (operation.action === "reinforce") return Object.freeze({ kind: "evidence", proposalIndex, operation });
		if (automaticEvidenceIsSufficient(operation, index)) return Object.freeze({ kind: "active", proposalIndex, operation });
		return candidate(proposalIndex, operation, "insufficient-evidence");
	}));
}
