import { createHash } from "node:crypto";
import {
	MEMORY_TYPES,
	type MemoryCandidate,
	type MemoryRecord,
	type MemoryScope,
	type MemorySource,
	type MemoryType,
} from "../memory-store.ts";
import type { MemoryChangeCreator, MemoryChangeRiskLevel } from "../storage/management-store.ts";

interface CreateMemoryOperation {
	readonly kind: "create-memory";
	readonly scope: MemoryScope;
	readonly type: MemoryType;
	readonly content: string;
	readonly branch?: string;
	readonly keywords?: readonly string[];
	readonly pinned?: boolean;
	readonly source: MemorySource;
}

interface ProposeCandidateOperation {
	readonly kind: "propose-candidate";
	readonly scope: MemoryScope;
	readonly type: MemoryType;
	readonly content: string;
	readonly rationale: string;
	readonly source: MemorySource;
}

export interface RecoverHistoryResultOperation {
	readonly kind: "recover-history-result";
	readonly jobId: string;
	readonly operationId: string;
	readonly proposalFingerprint: string;
	readonly content: string;
	readonly type: MemoryType;
	readonly scope: MemoryScope;
}

interface ScopedMemoryTarget {
	readonly scope: MemoryScope;
	readonly memoryId: string;
}

export type MemoryManagementOperation =
	| CreateMemoryOperation
	| ProposeCandidateOperation
	| RecoverHistoryResultOperation
	| (ScopedMemoryTarget & { readonly kind: "edit-memory"; readonly content: string })
	| (ScopedMemoryTarget & { readonly kind: "set-pinned"; readonly pinned: boolean })
	| (ScopedMemoryTarget & { readonly kind: "set-status"; readonly status: "active" | "disabled" })
	| (ScopedMemoryTarget & { readonly kind: "set-keywords"; readonly keywords: readonly string[] })
	| (ScopedMemoryTarget & { readonly kind: "move-memory" })
	| { readonly kind: "accept-candidate"; readonly candidateId: string; readonly patch?: CandidatePatch }
	| { readonly kind: "edit-candidate"; readonly candidateId: string; readonly patch: CandidatePatch }
	| { readonly kind: "ignore-candidate"; readonly candidateId: string; readonly reason?: string }
	| (ScopedMemoryTarget & {
		readonly kind: "supersede-memory";
		readonly replacement: Omit<CreateMemoryOperation, "kind" | "scope">;
	})
	| (ScopedMemoryTarget & { readonly kind: "delete-memory" })
	| (ScopedMemoryTarget & {
		readonly kind: "replace-memory";
		readonly replacementScope: MemoryScope;
		readonly replacementMemoryId: string;
	})
	| { readonly kind: "deactivate-capsule"; readonly capsuleId: string }
	| { readonly kind: "regenerate-capsule"; readonly capsuleId: string };

export interface CandidatePatch {
	readonly content?: string;
	readonly proposedScope?: MemoryScope;
	readonly proposedType?: MemoryType;
}

export interface ArtifactSnapshot {
	readonly artifactKind: "memory" | "candidate" | "capsule" | "history-result";
	readonly artifactId: string;
	readonly scope?: MemoryScope;
	readonly version: number;
	readonly hash: string;
	readonly value: Readonly<Record<string, unknown>>;
}

export interface MemoryOperationPreview {
	readonly operationKind: MemoryManagementOperation["kind"];
	readonly summary: string;
	readonly before?: Readonly<Record<string, unknown>>;
	readonly after?: Readonly<Record<string, unknown>>;
}

const OPERATION_KEYS: Readonly<Record<MemoryManagementOperation["kind"], readonly string[]>> = {
	"create-memory": ["kind", "scope", "type", "content", "branch", "keywords", "pinned", "source"],
	"propose-candidate": ["kind", "scope", "type", "content", "rationale", "source"],
	"recover-history-result": ["kind", "jobId", "operationId", "proposalFingerprint", "content", "type", "scope"],
	"edit-memory": ["kind", "scope", "memoryId", "content"],
	"set-pinned": ["kind", "scope", "memoryId", "pinned"],
	"set-status": ["kind", "scope", "memoryId", "status"],
	"set-keywords": ["kind", "scope", "memoryId", "keywords"],
	"move-memory": ["kind", "scope", "memoryId"],
	"accept-candidate": ["kind", "candidateId", "patch"],
	"edit-candidate": ["kind", "candidateId", "patch"],
	"ignore-candidate": ["kind", "candidateId", "reason"],
	"supersede-memory": ["kind", "scope", "memoryId", "replacement"],
	"delete-memory": ["kind", "scope", "memoryId"],
	"replace-memory": ["kind", "scope", "memoryId", "replacementScope", "replacementMemoryId"],
	"deactivate-capsule": ["kind", "capsuleId"],
	"regenerate-capsule": ["kind", "capsuleId"],
};

function plainObject(value: unknown, label: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must be a plain object`);
	return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
	const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
	if (unexpected) throw new TypeError(`Unexpected field for ${label}: ${unexpected}`);
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be non-empty`);
	return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
	return value === undefined ? undefined : requiredString(value, label);
}

function scope(value: unknown): MemoryScope {
	if (value !== "project" && value !== "global") throw new TypeError("Scope must be project or global");
	return value;
}

function memoryType(value: unknown): MemoryType {
	if (typeof value !== "string" || !MEMORY_TYPES.includes(value as MemoryType)) throw new TypeError("Invalid Memory type");
	return value as MemoryType;
}

function source(value: unknown): MemorySource {
	const object = plainObject(value, "Memory source");
	onlyKeys(object, ["sessionId", "entryId"], "Memory source");
	return freeze(compact({
		sessionId: optionalString(object.sessionId, "Source session ID"),
		entryId: optionalString(object.entryId, "Source Entry ID"),
	}));
}

function keywords(value: unknown): readonly string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new TypeError("Keywords must be an array");
	return freeze([...new Set(value.map((item) => requiredString(item, "Keyword")))].sort());
}

function replacement(value: unknown): Omit<CreateMemoryOperation, "kind" | "scope"> {
	const object = plainObject(value, "Replacement");
	onlyKeys(object, ["type", "content", "branch", "keywords", "source"], "Replacement");
	return freeze(compact({
		type: memoryType(object.type),
		content: requiredString(object.content, "Replacement content"),
		branch: optionalString(object.branch, "Replacement branch"),
		keywords: keywords(object.keywords),
		source: source(object.source),
	}));
}

function candidatePatch(value: unknown, required: boolean): CandidatePatch | undefined {
	if (value === undefined && !required) return undefined;
	const object = plainObject(value, "Candidate patch");
	onlyKeys(object, ["content", "proposedScope", "proposedType"], "Candidate patch");
	const result = compact({
		content: optionalString(object.content, "Candidate content"),
		proposedScope: object.proposedScope === undefined ? undefined : scope(object.proposedScope),
		proposedType: object.proposedType === undefined ? undefined : memoryType(object.proposedType),
	});
	if (Object.keys(result).length === 0) throw new TypeError("Candidate patch must change at least one field");
	return freeze(result);
}

function freeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const item of Object.values(value)) freeze(item);
		Object.freeze(value);
	}
	return value;
}

function compact<T extends Record<string, unknown>>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export function parseMemoryManagementOperation(input: unknown): MemoryManagementOperation {
	const value = plainObject(input, "Memory management operation");
	const kind = value.kind;
	if (typeof kind !== "string" || !(kind in OPERATION_KEYS)) throw new TypeError(`Unknown operation kind: ${String(kind)}`);
	onlyKeys(value, OPERATION_KEYS[kind as MemoryManagementOperation["kind"]], kind);
	const scopedTarget = () => ({ scope: scope(value.scope), memoryId: requiredString(value.memoryId, "Memory ID") });
	let result: MemoryManagementOperation;
	switch (kind) {
		case "create-memory":
			if (value.pinned !== undefined && typeof value.pinned !== "boolean") throw new TypeError("Pinned must be boolean");
			result = compact({
				kind, scope: scope(value.scope), type: memoryType(value.type),
				content: requiredString(value.content, "Memory content"),
				branch: optionalString(value.branch, "Memory branch"), keywords: keywords(value.keywords),
				pinned: value.pinned as boolean | undefined, source: source(value.source),
			}) as CreateMemoryOperation;
			break;
		case "propose-candidate":
			result = {
				kind, scope: scope(value.scope), type: memoryType(value.type),
				content: requiredString(value.content, "Candidate content"),
				rationale: requiredString(value.rationale, "Candidate rationale"), source: source(value.source),
			};
			break;
		case "recover-history-result":
			result = {
				kind,
				jobId: requiredString(value.jobId, "Extraction Job ID"),
				operationId: requiredString(value.operationId, "Extraction operation ID"),
				proposalFingerprint: requiredString(value.proposalFingerprint, "Proposal fingerprint"),
				content: requiredString(value.content, "Candidate content"),
				type: memoryType(value.type),
				scope: scope(value.scope),
			};
			break;
		case "edit-memory": result = { kind, ...scopedTarget(), content: requiredString(value.content, "Memory content") }; break;
		case "set-pinned":
			if (typeof value.pinned !== "boolean") throw new TypeError("Pinned must be boolean");
			result = { kind, ...scopedTarget(), pinned: value.pinned };
			break;
		case "set-status":
			if (value.status !== "active" && value.status !== "disabled") throw new TypeError("Invalid Memory status");
			result = { kind, ...scopedTarget(), status: value.status };
			break;
		case "set-keywords": result = { kind, ...scopedTarget(), keywords: keywords(value.keywords) ?? [] }; break;
		case "move-memory": result = { kind, ...scopedTarget() }; break;
		case "accept-candidate": result = compact({
			kind, candidateId: requiredString(value.candidateId, "Candidate ID"), patch: candidatePatch(value.patch, false),
		}) as Extract<MemoryManagementOperation, { kind: "accept-candidate" }>;
			break;
		case "edit-candidate": result = {
			kind, candidateId: requiredString(value.candidateId, "Candidate ID"), patch: candidatePatch(value.patch, true)!,
		}; break;
		case "ignore-candidate": result = compact({
			kind, candidateId: requiredString(value.candidateId, "Candidate ID"),
			reason: optionalString(value.reason, "Ignore reason"),
		}) as Extract<MemoryManagementOperation, { kind: "ignore-candidate" }>;
		break;
		case "supersede-memory": result = { kind, ...scopedTarget(), replacement: replacement(value.replacement) }; break;
		case "delete-memory": result = { kind, ...scopedTarget() }; break;
		case "replace-memory": result = {
			kind, ...scopedTarget(), replacementScope: scope(value.replacementScope),
			replacementMemoryId: requiredString(value.replacementMemoryId, "Replacement Memory ID"),
		}; break;
		case "deactivate-capsule": result = { kind, capsuleId: requiredString(value.capsuleId, "Capsule ID") }; break;
		case "regenerate-capsule": result = { kind, capsuleId: requiredString(value.capsuleId, "Capsule ID") }; break;
		default: throw new TypeError(`Unknown operation kind: ${String(kind)}`);
	}
	return freeze(result);
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => [key, canonical(item)]));
	}
	if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Snapshot values must be finite");
	return value;
}

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function version(timestamp: string): number {
	const result = Date.parse(timestamp);
	if (!Number.isSafeInteger(result) || result < 0) throw new TypeError("Artifact timestamp cannot produce a valid version");
	return result;
}

function snapshot(
	artifactKind: ArtifactSnapshot["artifactKind"],
	artifactId: string,
	artifactVersion: number,
	value: Record<string, unknown>,
	snapshotScope?: MemoryScope,
): ArtifactSnapshot {
	const canonicalValue = freeze(canonical(value) as Record<string, unknown>);
	return freeze({
		artifactKind,
		artifactId,
		scope: snapshotScope,
		version: artifactVersion,
		hash: hash(canonicalValue),
		value: canonicalValue,
	});
}

export function buildMemorySnapshot(memory: MemoryRecord): ArtifactSnapshot {
	const value = {
		id: memory.id,
		type: memory.type,
		content: memory.content,
		status: memory.status,
		pinned: memory.pinned,
		repositoryPath: memory.repositoryPath,
		branch: memory.branch ?? null,
		sourceSessionId: memory.sourceSessionId ?? null,
		sourceEntryId: memory.sourceEntryId ?? null,
		createdBy: memory.createdBy,
		createdAt: memory.createdAt,
		updatedAt: memory.updatedAt,
		supersedesId: memory.supersedesId ?? null,
		keywords: [...memory.keywords].sort(),
		scope: memory.scope,
	};
	return snapshot("memory", memory.id, version(memory.updatedAt), value, memory.scope);
}

export function buildMemoryReplacementSnapshot(memory: MemoryRecord, replacementMemory: MemoryRecord): ArtifactSnapshot {
	const source = buildMemorySnapshot(memory);
	const replacement = buildMemorySnapshot(replacementMemory);
	return snapshot(
		"memory",
		memory.id,
		Math.max(source.version, replacement.version),
		{ source: source.value, replacement: replacement.value },
		memory.scope,
	);
}

export function buildCandidateSnapshot(candidate: MemoryCandidate): ArtifactSnapshot {
	const value = {
		id: candidate.id,
		extractionRunId: candidate.extractionRunId ?? null,
		extractionJobId: candidate.extractionJobId ?? null,
		proposedType: candidate.proposedType,
		proposedScope: candidate.proposedScope,
		proposedAction: candidate.proposedAction,
		targetMemoryId: candidate.targetMemoryId ?? null,
		content: candidate.content,
		normalizedFingerprint: candidate.normalizedFingerprint,
		confidence: candidate.confidence,
		rationale: candidate.rationale,
		sourceSessionId: candidate.sourceSessionId,
		sourceEntryId: candidate.sourceEntryId ?? null,
		sourceExcerpt: candidate.sourceExcerpt,
		relatedMemoryId: candidate.relatedMemoryId ?? null,
		similarity: candidate.similarity ?? null,
		status: candidate.status,
		createdAt: candidate.createdAt,
		updatedAt: candidate.updatedAt,
		expiresAt: candidate.expiresAt,
		acceptedMemoryId: candidate.acceptedMemoryId ?? null,
		occurrences: [...candidate.occurrences]
			.sort((left, right) => left.id.localeCompare(right.id))
			.map((occurrence) => ({ ...occurrence })),
	};
	return snapshot("candidate", candidate.id, version(candidate.updatedAt), value, candidate.proposedScope);
}

export function buildCapsuleSnapshot(input: {
	readonly id: string;
	readonly updatedAt: string;
	readonly value: Readonly<Record<string, unknown>>;
}): ArtifactSnapshot {
	return snapshot("capsule", requiredString(input.id, "Capsule ID"), version(input.updatedAt), { ...input.value });
}

export function classifyMemoryChangeRisk(
	operations: readonly MemoryManagementOperation[],
	snapshots: readonly ArtifactSnapshot[],
): MemoryChangeRiskLevel {
	if (operations.length > 1) return "strong";
	const operation = operations[0];
	if (!operation) throw new TypeError("Risk classification requires at least one operation");
	if (operation.kind === "recover-history-result") return "normal";
	if ("scope" in operation && operation.scope === "global") return "strong";
	if ("patch" in operation && operation.patch?.proposedScope === "global") return "strong";
	if (snapshots.some((item) => item.scope === "global")) return "strong";
	if (["move-memory", "supersede-memory", "delete-memory", "replace-memory", "deactivate-capsule", "regenerate-capsule"].includes(operation.kind)) {
		return "strong";
	}
	return "normal";
}

export function normalizeOperationForCreator(
	operation: MemoryManagementOperation,
	creator: MemoryChangeCreator,
): MemoryManagementOperation {
	if (creator !== "memory-llm" || operation.kind !== "create-memory") return operation;
	return freeze({
		kind: "propose-candidate",
		scope: operation.scope,
		type: operation.type,
		content: operation.content,
		rationale: "Proposed from the memory management conversation",
		source: operation.source,
	});
}

function summaryFor(operation: MemoryManagementOperation): string {
	switch (operation.kind) {
		case "create-memory": return `Create ${operation.scope} memory`;
		case "propose-candidate": return `Propose ${operation.scope} Candidate`;
		case "recover-history-result": return `Recover Ignored/Rejected result as ${operation.scope} Candidate`;
		case "edit-memory": return `Edit memory ${operation.memoryId}`;
		case "set-pinned": return `${operation.pinned ? "Pin" : "Unpin"} memory ${operation.memoryId}`;
		case "set-status": return `${operation.status === "active" ? "Reactivate" : "Deactivate"} memory ${operation.memoryId}`;
		case "set-keywords": return `Update keywords for memory ${operation.memoryId}`;
		case "move-memory": return `Move memory ${operation.memoryId}`;
		case "accept-candidate": return `Accept Candidate ${operation.candidateId}`;
		case "edit-candidate": return `Edit Candidate ${operation.candidateId}`;
		case "ignore-candidate": return `Ignore Candidate ${operation.candidateId}`;
		case "supersede-memory": return `Supersede memory ${operation.memoryId}`;
		case "delete-memory": return `Delete memory ${operation.memoryId}`;
		case "replace-memory": return `Replace memory ${operation.memoryId} with ${operation.replacementMemoryId}`;
		case "deactivate-capsule": return `Deactivate Capsule ${operation.capsuleId}`;
		case "regenerate-capsule": return `Regenerate Capsule ${operation.capsuleId}`;
	}
}

export function buildOperationPreview(
	operation: MemoryManagementOperation,
	before?: ArtifactSnapshot,
): MemoryOperationPreview {
	let after: Record<string, unknown> | undefined;
	switch (operation.kind) {
		case "create-memory":
			after = { scope: operation.scope, type: operation.type, content: operation.content, branch: operation.branch ?? null, keywords: operation.keywords ?? [], pinned: operation.pinned ?? false };
			break;
		case "propose-candidate":
			after = { proposedScope: operation.scope, proposedType: operation.type, content: operation.content, rationale: operation.rationale, status: "pending" };
			break;
		case "recover-history-result":
			after = { proposedScope: operation.scope, proposedType: operation.type, content: operation.content, status: "pending" };
			break;
		case "edit-memory": after = before ? { ...before.value, content: operation.content } : { content: operation.content }; break;
		case "set-pinned": after = before ? { ...before.value, pinned: operation.pinned } : { pinned: operation.pinned }; break;
		case "set-status": after = before ? { ...before.value, status: operation.status } : { status: operation.status }; break;
		case "set-keywords": after = before ? { ...before.value, keywords: operation.keywords } : { keywords: operation.keywords }; break;
		case "move-memory": after = before ? { ...before.value, scope: operation.scope === "project" ? "global" : "project" } : undefined; break;
		case "accept-candidate": after = before ? { ...before.value, ...operation.patch, status: "accepted" } : { ...operation.patch, status: "accepted" }; break;
		case "edit-candidate": after = before ? { ...before.value, ...operation.patch } : { ...operation.patch }; break;
		case "ignore-candidate": after = undefined; break;
		case "supersede-memory": after = { type: operation.replacement.type, content: operation.replacement.content, status: "active", supersedesId: operation.memoryId }; break;
		case "delete-memory": after = undefined; break;
		case "replace-memory": after = { replacementScope: operation.replacementScope, replacementMemoryId: operation.replacementMemoryId, status: "superseded" }; break;
		case "deactivate-capsule": after = before ? { ...before.value, status: "inactive" } : { status: "inactive" }; break;
		case "regenerate-capsule": after = before ? { ...before.value, status: "regeneration-requested" } : { status: "regeneration-requested" }; break;
	}
	return freeze(compact({
		operationKind: operation.kind,
		summary: summaryFor(operation),
		before: before?.value,
		after: after ? freeze(canonical(after) as Record<string, unknown>) : undefined,
	}));
}
