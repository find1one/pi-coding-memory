import { randomUUID } from "node:crypto";
import { candidateFingerprint, redactLikelySecrets } from "../candidate-consolidator.ts";
import {
	buildHistoryResultRecoveryDraft,
	buildHistoryResultSnapshot,
	HistoryResultRecoveryError,
	resolveHistoryResultRecovery,
	type HistoryResultRecoveryDraft,
	type HistoryResultRecoverySource,
} from "../extraction/history-result-recovery.ts";
import type { MemoryCandidate, MemoryStore } from "../memory-store.ts";
import type { MemoryChangeCreator, MemoryChangeSet } from "../storage/management-store.ts";
import type { ScopedMemoryStore } from "../scoped-memory-store.ts";
import {
	buildCandidateSnapshot,
	buildMemorySnapshot,
	buildMemoryReplacementSnapshot,
	buildOperationPreview,
	classifyMemoryChangeRisk,
	normalizeOperationForCreator,
	parseMemoryManagementOperation,
	type ArtifactSnapshot,
	type MemoryManagementOperation,
	type MemoryOperationPreview,
} from "./memory-change-set.ts";

export interface MemoryMutationLock {
	runExclusive<T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
}

export class SerialMemoryMutationLock implements MemoryMutationLock {
	private tail: Promise<void> = Promise.resolve();

	runExclusive<T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
		const predecessor = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((resolve) => { release = resolve; });
		return (async () => {
			await predecessor;
			try {
				signal?.throwIfAborted();
				return await operation();
			} finally {
				release();
			}
		})();
	}
}

export interface MemoryMutationCoordinatorDependencies {
	readonly store: ScopedMemoryStore;
	readonly lock: MemoryMutationLock;
	readonly createOperationId?: () => string;
	readonly createChangeSetId?: () => string;
	readonly capsule?: {
		readonly getSnapshot: (capsuleId: string) => ArtifactSnapshot | undefined;
		readonly execute: (operation: Extract<MemoryManagementOperation, {
			kind: "deactivate-capsule" | "regenerate-capsule";
		}>) => unknown;
	};
}

export type MemoryConfirmationLevel = "normal" | "strong";

export type MemoryMutationCommitResult =
	| {
		readonly status: "committed";
		readonly reused: boolean;
		readonly changeSet: MemoryChangeSet;
		readonly results?: readonly unknown[];
	}
	| {
		readonly status: "stale";
		readonly reused: false;
		readonly changeSet: MemoryChangeSet;
		readonly refreshedPreviews: readonly MemoryOperationPreview[];
	}
	| {
		readonly status: "failed";
		readonly reused: false;
		readonly changeSet: MemoryChangeSet;
	};

function operationTarget(operation: MemoryManagementOperation): string | undefined {
	if (operation.kind === "recover-history-result") {
		return `history-result:${operation.jobId}:${operation.operationId}`;
	}
	if ("memoryId" in operation) return `memory:${operation.scope}:${operation.memoryId}`;
	if ("candidateId" in operation) return `candidate:project:${operation.candidateId}`;
	if ("capsuleId" in operation) return `capsule:${operation.capsuleId}`;
	return undefined;
}

function operationScope(operation: MemoryManagementOperation): "project" | "global" | "capsule" {
	if (operation.kind === "recover-history-result") return "project";
	if ("scope" in operation) return operation.scope;
	if ("capsuleId" in operation) return "capsule";
	return "project";
}

function immutable<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) immutable(nested);
		Object.freeze(value);
	}
	return value;
}

function recoveredCandidateResult(value: unknown): {
	readonly candidateId: string;
	readonly occurrenceId: string;
} {
	if (value === null || typeof value !== "object") {
		throw new Error("Recovered history Candidate result is unavailable");
	}
	const candidate = value as Partial<MemoryCandidate>;
	const recoveredOccurrenceId = (value as { readonly recoveredOccurrenceId?: unknown }).recoveredOccurrenceId;
	const occurrenceExists = Array.isArray(candidate.occurrences) &&
		candidate.occurrences.some((occurrence) => occurrence.id === recoveredOccurrenceId);
	if (
		typeof candidate.id !== "string" || !candidate.id ||
		typeof recoveredOccurrenceId !== "string" || !recoveredOccurrenceId || !occurrenceExists
	) {
		throw new Error("Recovered history Candidate result identity is unavailable");
	}
	return { candidateId: candidate.id, occurrenceId: recoveredOccurrenceId };
}

export class MemoryMutationCoordinator {
	private readonly dependencies: MemoryMutationCoordinatorDependencies;
	private readonly createOperationId: () => string;
	private readonly createChangeSetId: () => string;

	constructor(dependencies: MemoryMutationCoordinatorDependencies) {
		this.dependencies = dependencies;
		this.createOperationId = dependencies.createOperationId ?? (() => `mop_${randomUUID()}`);
		this.createChangeSetId = dependencies.createChangeSetId ?? (() => `mcs_${randomUUID()}`);
	}

	private storeForChangeSetOperations(operations: readonly MemoryManagementOperation[]): MemoryStore {
		if (operations.length === 1) {
			const operation = operations[0];
			if (operation.kind === "recover-history-result") return this.dependencies.store.project;
			if ("scope" in operation && operation.scope === "global" &&
				operation.kind !== "move-memory" && operation.kind !== "propose-candidate") {
				if (!this.dependencies.store.global) throw new Error("Global memory is unavailable");
				return this.dependencies.store.global;
			}
		}
		return this.dependencies.store.project;
	}

	private findChangeSet(id: string): { store: MemoryStore; changeSet: MemoryChangeSet } | undefined {
		const project = this.dependencies.store.project.getMemoryChangeSet(id);
		const global = this.dependencies.store.global?.getMemoryChangeSet(id);
		if (project && global) throw new Error(`Ambiguous ChangeSet ID across stores: ${id}`);
		if (project) return { store: this.dependencies.store.project, changeSet: project };
		if (global) return { store: this.dependencies.store.global!, changeSet: global };
		return undefined;
	}

	private snapshotFor(operation: MemoryManagementOperation): ArtifactSnapshot | undefined {
		const { store } = this.dependencies;
		if (operation.kind === "recover-history-result") {
			const { source } = this.validateHistoryRecoveryOperation(operation);
			return buildHistoryResultSnapshot(source);
		}
		if (operation.kind === "replace-memory") {
			const memory = store.getMemory(operation.scope, operation.memoryId);
			const replacement = store.getMemory(operation.replacementScope, operation.replacementMemoryId);
			if (!memory) throw new Error(`Memory not found in ${operation.scope}: ${operation.memoryId}`);
			if (!replacement) throw new Error(`Replacement Memory not found in ${operation.replacementScope}: ${operation.replacementMemoryId}`);
			return buildMemoryReplacementSnapshot(memory, replacement);
		}
		if ("memoryId" in operation) {
			const memory = store.getMemory(operation.scope, operation.memoryId);
			if (!memory) throw new Error(`Memory not found in ${operation.scope}: ${operation.memoryId}`);
			return buildMemorySnapshot(memory);
		}
		if ("candidateId" in operation) {
			const candidate = store.getMemoryCandidate(operation.candidateId);
			if (!candidate) throw new Error(`Pending Candidate not found: ${operation.candidateId}`);
			return buildCandidateSnapshot(candidate);
		}
		if ("capsuleId" in operation) {
			const snapshot = this.dependencies.capsule?.getSnapshot(operation.capsuleId);
			if (!snapshot) throw new Error(`Capsule capability or artifact not found: ${operation.capsuleId}`);
			return snapshot;
		}
		return undefined;
	}

	private validateHistoryRecoveryOperation(
		operation: Extract<MemoryManagementOperation, { kind: "recover-history-result" }>,
	): { readonly source: HistoryResultRecoverySource; readonly draft: HistoryResultRecoveryDraft } {
		const source = resolveHistoryResultRecovery(
			this.dependencies.store,
			operation.jobId,
			operation.operationId,
		);
		if (source.proposalFingerprint !== operation.proposalFingerprint) {
			throw new HistoryResultRecoveryError("stale", "整理结果已发生变化，请刷新后重试");
		}
		const draft = buildHistoryResultRecoveryDraft(source, source.recoverability === "direct-candidate" ? {} : {
			content: operation.content,
			type: operation.type,
			scope: operation.scope,
		});
		if (
			draft.jobId !== operation.jobId || draft.operationId !== operation.operationId ||
			draft.proposalFingerprint !== operation.proposalFingerprint || draft.content !== operation.content ||
			draft.type !== operation.type || draft.scope !== operation.scope
		) {
			throw new HistoryResultRecoveryError("invalid-edits", "恢复候选与可信整理来源不一致");
		}
		return { source, draft };
	}

	private validateOperationSet(operations: readonly MemoryManagementOperation[]): void {
		if (operations.length === 0) throw new TypeError("A ChangeSet requires at least one operation");
		const targets = new Set<string>();
		for (const operation of operations) {
			const target = operationTarget(operation);
			if (target && targets.has(target)) throw new TypeError(`Duplicate target in ChangeSet: ${target}`);
			if (target) targets.add(target);
		}
		if (operations.length > 1) {
			const scopes = new Set(operations.map(operationScope));
			if (scopes.size !== 1 || !scopes.has("project") || operations.some((operation) => operation.kind === "move-memory")) {
				throw new TypeError("Cross-store, Capsule, global, and move operations cannot be included in an atomic bulk ChangeSet");
			}
		}
	}

	createDraft(
		requestedOperations: readonly MemoryManagementOperation[],
		createdBy: MemoryChangeCreator,
	): MemoryChangeSet {
		const operations = requestedOperations.map((operation) =>
			normalizeOperationForCreator(parseMemoryManagementOperation(operation), createdBy));
		this.validateOperationSet(operations);
		const snapshots = operations.map((operation) => this.snapshotFor(operation));
		if (operations.length > 1 && snapshots.some((snapshot) => snapshot?.scope === "global")) {
			throw new TypeError("Cross-store or global operations cannot be included in an atomic bulk ChangeSet");
		}
		const previews = operations.map((operation, index) => buildOperationPreview(operation, snapshots[index]));
		const riskLevel = classifyMemoryChangeRisk(operations, snapshots.filter((item): item is ArtifactSnapshot => item !== undefined));
		return this.storeForChangeSetOperations(operations).createMemoryChangeSet({
			id: this.createChangeSetId(),
			riskLevel,
			createdBy,
			summary: previews.map((preview) => preview.summary).join("; ").slice(0, 2_000),
			operations: operations.map((operation, index) => ({
				operationId: this.createOperationId(),
				operationType: operation.kind,
				typedOperation: operation as unknown as Readonly<Record<string, unknown>>,
				beforeHash: snapshots[index]?.hash,
				beforeVersion: snapshots[index]?.version,
				beforeSnapshot: snapshots[index]?.value,
				afterPreview: previews[index] as unknown as Readonly<Record<string, unknown>>,
			})),
		});
	}

	requestConfirmation(id: string, actor: MemoryChangeCreator): MemoryChangeSet {
		const located = this.findChangeSet(id);
		if (!located) throw new Error(`ChangeSet not found: ${id}`);
		return located.store.transitionMemoryChangeSet({
			id,
			expectedStatus: "draft",
			status: "awaiting-confirmation",
			actor,
			summary: "ChangeSet preview presented for confirmation",
		});
	}

	reject(id: string, actor: MemoryChangeCreator, summary: string): MemoryChangeSet {
		const located = this.findChangeSet(id);
		if (!located) throw new Error(`ChangeSet not found: ${id}`);
		const { changeSet } = located;
		if (changeSet.status !== "draft" && changeSet.status !== "awaiting-confirmation") {
			throw new Error(`Only draft or awaiting-confirmation ChangeSets can be rejected: ${id}`);
		}
		return located.store.transitionMemoryChangeSet({
			id,
			expectedStatus: changeSet.status,
			status: "rejected",
			actor,
			summary,
		});
	}

	private operations(changeSet: MemoryChangeSet): readonly MemoryManagementOperation[] {
		return changeSet.operations.map((stored) => parseMemoryManagementOperation(stored.typedOperation));
	}

	private stalePreviews(changeSet: MemoryChangeSet, operations: readonly MemoryManagementOperation[]): readonly MemoryOperationPreview[] | undefined {
		const refreshed: MemoryOperationPreview[] = [];
		let stale = false;
		for (let index = 0; index < operations.length; index += 1) {
			let current: ArtifactSnapshot | undefined;
			try {
				current = this.snapshotFor(operations[index]);
			} catch {
				current = undefined;
			}
			const stored = changeSet.operations[index];
			if ((stored.beforeHash ?? undefined) !== current?.hash || (stored.beforeVersion ?? undefined) !== current?.version) stale = true;
			refreshed.push(buildOperationPreview(operations[index], current));
		}
		return stale ? immutable(refreshed) : undefined;
	}

	private executeOperation(operation: MemoryManagementOperation, operationId: string, changeSetId: string): unknown {
		const { store } = this.dependencies;
		switch (operation.kind) {
			case "create-memory": {
				let memory = store.addMemory(operation.scope, {
					type: operation.type,
					content: operation.content,
					branch: operation.branch,
					source: operation.source,
				});
				if (operation.keywords?.length) memory = store.setKeywords(operation.scope, memory.id, [...operation.keywords]);
				if (operation.pinned) memory = store.setPinned(operation.scope, memory.id, true);
				return memory;
			}
			case "edit-memory": return store.editMemory(operation.scope, operation.memoryId, operation.content);
			case "set-pinned": return store.setPinned(operation.scope, operation.memoryId, operation.pinned);
			case "set-status": return store.setStatus(operation.scope, operation.memoryId, operation.status);
			case "set-keywords": return store.setKeywords(operation.scope, operation.memoryId, [...operation.keywords]);
			case "accept-candidate": {
				if (operation.patch) {
					const candidate = store.getMemoryCandidate(operation.candidateId);
					if (!candidate) throw new Error(`Pending Candidate not found: ${operation.candidateId}`);
					const content = operation.patch.content ?? candidate.content;
					const proposedScope = operation.patch.proposedScope ?? candidate.proposedScope;
					const proposedType = operation.patch.proposedType ?? candidate.proposedType;
					store.updateMemoryCandidate(candidate.id, {
						...operation.patch,
						proposedAction: "create",
						targetMemoryId: undefined,
						normalizedFingerprint: candidateFingerprint(proposedScope, proposedType, content),
					});
				}
				return store.acceptMemoryCandidate(operation.candidateId);
			}
			case "edit-candidate": {
				const candidate = store.getMemoryCandidate(operation.candidateId);
				if (!candidate) throw new Error(`Pending Candidate not found: ${operation.candidateId}`);
				const content = operation.patch.content ?? candidate.content;
				const proposedScope = operation.patch.proposedScope ?? candidate.proposedScope;
				const proposedType = operation.patch.proposedType ?? candidate.proposedType;
				return store.updateMemoryCandidate(candidate.id, {
					...operation.patch,
					proposedAction: operation.patch.proposedScope ? "create" : candidate.proposedAction,
					targetMemoryId: operation.patch.proposedScope ? undefined : candidate.targetMemoryId,
					normalizedFingerprint: candidateFingerprint(proposedScope, proposedType, content),
				});
			}
			case "ignore-candidate":
				store.rejectMemoryCandidate(operation.candidateId, operation.reason ?? "user_ignored");
				return { candidateId: operation.candidateId, ignored: true };
			case "supersede-memory":
				return store.supersedeMemory(operation.scope, operation.memoryId, operation.replacement);
			case "delete-memory":
				store.deleteMemory(operation.scope, operation.memoryId);
				return { memoryId: operation.memoryId, deleted: true };
			case "replace-memory":
				return store.replaceMemoryWithExisting(
					operation.scope,
					operation.memoryId,
					operation.replacementScope,
					operation.replacementMemoryId,
				);
			case "propose-candidate":
				return store.createManagedMemoryCandidate({
					operationId,
					proposedType: operation.type,
					proposedScope: operation.scope,
					content: operation.content,
					rationale: operation.rationale,
					source: operation.source,
				});
			case "recover-history-result": {
				const { source, draft } = this.validateHistoryRecoveryOperation(operation);
				return store.createRecoveredHistoryCandidate({
					changeSetId,
					managedOperationId: operationId,
					jobId: draft.jobId,
					operationId: draft.operationId,
					proposalFingerprint: draft.proposalFingerprint,
					sessionId: source.sessionId,
					type: draft.type,
					scope: draft.scope,
					content: draft.content,
					rationale: draft.rationale,
				});
			}
			case "move-memory": return store.moveMemory(operation.scope, operation.memoryId);
			case "deactivate-capsule":
			case "regenerate-capsule":
				if (!this.dependencies.capsule) throw new Error("Capsule capability is unavailable");
				return this.dependencies.capsule.execute(operation);
		}
	}

	async commit(
		id: string,
		confirmation: { readonly level: MemoryConfirmationLevel; readonly actor: "user" },
		signal?: AbortSignal,
	): Promise<MemoryMutationCommitResult> {
		const initiallyLocated = this.findChangeSet(id);
		if (!initiallyLocated) throw new Error(`ChangeSet not found: ${id}`);
		const initial = initiallyLocated.changeSet;
		if (initial.status === "committed") return immutable({ status: "committed", reused: true, changeSet: initial });
		if (initial.status === "stale") throw new Error(`Stale ChangeSet requires a new ChangeSet and confirmation: ${id}`);
		if (initial.status !== "awaiting-confirmation") throw new Error(`ChangeSet is not awaiting confirmation: ${id}`);
		if (initial.riskLevel === "strong" && confirmation.level !== "strong") {
			throw new Error(`Strong confirmation is required for ChangeSet: ${id}`);
		}

		return this.dependencies.lock.runExclusive(() => {
			const located = this.findChangeSet(id);
			if (!located) throw new Error(`ChangeSet not found: ${id}`);
			const { changeSet } = located;
			if (changeSet.status === "committed") return immutable({ status: "committed", reused: true, changeSet });
			if (changeSet.status !== "awaiting-confirmation") throw new Error(`ChangeSet is no longer awaiting confirmation: ${id}`);
			const operations = this.operations(changeSet);
			const refreshedPreviews = this.stalePreviews(changeSet, operations);
			if (refreshedPreviews) {
				const stale = located.store.transitionMemoryChangeSet({
					id,
					expectedStatus: "awaiting-confirmation",
					status: "stale",
					actor: confirmation.actor,
					summary: "Artifact changed after preview; a new ChangeSet is required",
				});
				return immutable({ status: "stale", reused: false, changeSet: stale, refreshedPreviews });
			}

			try {
				const external = operations.length === 1 && (
					operations[0].kind === "move-memory" ||
					operations[0].kind === "deactivate-capsule" ||
					operations[0].kind === "regenerate-capsule" ||
					(operations[0].kind === "replace-memory" && operations[0].scope !== operations[0].replacementScope) ||
					(operations[0].kind === "accept-candidate" &&
						(operations[0].patch?.proposedScope === "global" || changeSet.operations[0].beforeSnapshot?.proposedScope === "global"))
				);
				if (external) {
					const results = operations.map((operation, index) =>
						this.executeOperation(operation, changeSet.operations[index].operationId, id));
					const committed = located.store.transitionMemoryChangeSet({
						id,
						expectedStatus: "awaiting-confirmation",
						status: "committed",
						actor: confirmation.actor,
						summary: `Confirmed ${confirmation.level} cross-store ChangeSet committed`,
					});
					return immutable({ status: "committed", reused: false, changeSet: committed, results });
				}
				const baseSummary = `Confirmed ${confirmation.level} ChangeSet committed`;
				const hasHistoryRecovery = operations.some((operation) => operation.kind === "recover-history-result");
				const committed = located.store.commitManagedOperations({
					changeSetId: id,
					actor: confirmation.actor,
					summary: hasHistoryRecovery
						? (results: readonly unknown[]) => {
							const recoveries = operations.flatMap((operation, index) => {
								if (operation.kind !== "recover-history-result") return [];
								const identity = recoveredCandidateResult(results[index]);
								return [
									`recovered history ${operation.jobId}/${operation.operationId} as Candidate ` +
									`${identity.candidateId} occurrence ${identity.occurrenceId}`,
								];
							});
							return `${baseSummary}; ${recoveries.join("; ")}`;
						}
						: baseSummary,
					apply: () => operations.map((operation, index) =>
						this.executeOperation(operation, changeSet.operations[index].operationId, id)),
				});
				return immutable({ status: "committed", reused: false, changeSet: committed.changeSet, results: committed.result });
			} catch (error) {
				const current = located.store.getMemoryChangeSet(id);
				if (current?.status !== "awaiting-confirmation") throw error;
				const redacted = redactLikelySecrets(error instanceof Error ? error.message : "Managed mutation failed") || "Managed mutation failed";
				const failed = located.store.transitionMemoryChangeSet({
					id,
					expectedStatus: "awaiting-confirmation",
					status: "failed",
					actor: confirmation.actor,
					summary: redacted.slice(0, 2_000),
				});
				return immutable({ status: "failed", reused: false, changeSet: failed });
			}
		}, signal);
	}
}
