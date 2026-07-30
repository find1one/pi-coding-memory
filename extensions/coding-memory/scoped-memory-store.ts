import { redactLikelySecrets } from "./candidate-consolidator.ts";
import type {
	AddMemoryCandidateInput,
	AddMemoryInput,
	FtsMatch,
	InjectionAuditInput,
	MemoryCandidate,
	ExtractionArtifactEffect,
	MemoryRecord,
	MemoryScope,
	MemoryStatus,
	MemoryStore,
} from "./memory-store.ts";
import type { ExtractionProgress } from "./domain/extraction-progress.ts";
import {
	buildExtractionHistoryItem,
	type ExtractionHistoryItem,
	type ResolvedExtractionArtifact,
} from "./extraction/extraction-history.ts";
import type { ExtractionJobIdentity, ExtractionOperationCommit } from "./storage/extraction-store.ts";

export interface MemoryListItem {
	memory: MemoryRecord;
	lastUsedAt?: string;
	usedInSession: boolean;
}

export interface ScopedMemoryStoreOptions {
	project: MemoryStore;
	global?: MemoryStore;
	globalError?: string;
}

function compareListItems(left: MemoryListItem, right: MemoryListItem): number {
	if (left.memory.pinned !== right.memory.pinned) return left.memory.pinned ? -1 : 1;
	if (left.lastUsedAt !== right.lastUsedAt) return (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? "");
	if (left.memory.updatedAt !== right.memory.updatedAt)
		return right.memory.updatedAt.localeCompare(left.memory.updatedAt);
	return left.memory.id.localeCompare(right.memory.id);
}

export class ScopedMemoryStore {
	readonly project: MemoryStore;
	readonly global?: MemoryStore;
	readonly globalError?: string;

	constructor(options: ScopedMemoryStoreOptions) {
		this.project = options.project;
		this.global = options.global;
		this.globalError = options.globalError;
	}

	private storeFor(scope: MemoryScope): MemoryStore {
		if (scope === "project") return this.project;
		if (this.global) return this.global;
		throw new Error(`Global memory is unavailable${this.globalError ? `: ${this.globalError}` : ""}`);
	}

	listMemories(status?: MemoryStatus): MemoryRecord[] {
		return [...this.project.listMemories(status), ...(this.global?.listMemories(status) ?? [])];
	}

	listItems(sessionId: string, status?: MemoryStatus): MemoryListItem[] {
		const usage = new Map<string, { lastUsedAt: string; usedInSession: boolean }>();
		for (const scope of ["project", "global"] as const) {
			for (const item of this.project.getMemoryUsage(scope, sessionId)) {
				usage.set(`${scope}:${item.memoryId}`, item);
			}
		}
		return this.listMemories(status)
			.map((memory) => {
				const itemUsage = usage.get(`${memory.scope}:${memory.id}`);
				return {
					memory,
					lastUsedAt: itemUsage?.lastUsedAt,
					usedInSession: itemUsage?.usedInSession ?? false,
				};
			})
			.sort((left, right) => {
				if (left.memory.scope !== right.memory.scope) return left.memory.scope === "project" ? -1 : 1;
				return compareListItems(left, right);
			});
	}

	listActiveMemories(branch?: string): MemoryRecord[] {
		return [...this.project.listActiveMemories(branch), ...(this.global?.listActiveMemories() ?? [])];
	}

	searchFts(query: string): FtsMatch[] {
		return [...this.project.searchFts(query), ...(this.global?.searchFts(query) ?? [])];
	}

	getMemory(scope: MemoryScope, id: string): MemoryRecord | undefined {
		return this.storeFor(scope).getMemory(id);
	}

	addMemory(scope: MemoryScope, input: AddMemoryInput): MemoryRecord {
		if (scope === "global" && input.branch) throw new Error("Global memories cannot be limited to a Git branch");
		return this.storeFor(scope).addMemory(input);
	}

	editMemory(scope: MemoryScope, id: string, content: string): MemoryRecord {
		return this.storeFor(scope).editMemory(id, content);
	}

	setPinned(scope: MemoryScope, id: string, pinned: boolean): MemoryRecord {
		return this.storeFor(scope).setPinned(id, pinned);
	}

	setStatus(scope: MemoryScope, id: string, status: Extract<MemoryStatus, "active" | "disabled">): MemoryRecord {
		return this.storeFor(scope).setStatus(id, status);
	}

	supersedeMemory(scope: MemoryScope, id: string, input: Omit<AddMemoryInput, "supersedesId">): MemoryRecord {
		if (scope === "global" && input.branch) throw new Error("Global memories cannot be limited to a Git branch");
		return this.storeFor(scope).supersedeMemory(id, input);
	}

	replaceMemoryWithExisting(
		scope: MemoryScope,
		id: string,
		replacementScope: MemoryScope,
		replacementId: string,
	): MemoryRecord {
		const source = this.storeFor(scope);
		if (scope === replacementScope) return source.replaceMemoryWithExisting(id, replacementId);
		const replacement = this.storeFor(replacementScope).getMemory(replacementId);
		if (!replacement) throw new Error(`Replacement memory not found: ${replacementId}`);
		if (replacement.status !== "active") throw new Error(`Replacement memory must be active: ${replacementId}`);
		source.markMemorySuperseded(id);
		return replacement;
	}

	deleteMemory(scope: MemoryScope, id: string): void {
		this.storeFor(scope).deleteMemory(id);
	}

	setKeywords(scope: MemoryScope, id: string, keywords: string[]): MemoryRecord {
		return this.storeFor(scope).setKeywords(id, keywords);
	}

	insertJobMemoryCandidates(extractionJobId: string, inputs: AddMemoryCandidateInput[]): MemoryCandidate[] {
		for (const input of inputs) {
			if (input.proposedAction !== "reinforce") continue;
			const target = input.targetMemoryId ? this.storeFor(input.proposedScope).getMemory(input.targetMemoryId) : undefined;
			if (!target || target.status !== "active") {
				throw new Error(`Reinforce Candidate requires an active target: ${input.targetMemoryId ?? "missing"}`);
			}
			if (target.scope !== input.proposedScope || target.type !== input.proposedType || target.content !== input.content.trim()) {
				throw new Error("Reinforce Candidate preview must match its scoped target");
			}
		}
		return this.project.insertJobMemoryCandidates(extractionJobId, inputs);
	}

	listPendingCandidates(): MemoryCandidate[] {
		return this.project.listPendingCandidates();
	}

	createManagedMemoryCandidate(input: Parameters<MemoryStore["createManagedMemoryCandidate"]>[0]): MemoryCandidate {
		return this.project.createManagedMemoryCandidate(input);
	}

	createRecoveredHistoryCandidate(input: Parameters<MemoryStore["createRecoveredHistoryCandidate"]>[0]): MemoryCandidate {
		return this.project.createRecoveredHistoryCandidate(input);
	}

	getMemoryCandidate(id: string): MemoryCandidate | undefined {
		return this.project.getMemoryCandidate(id);
	}

	listAcceptedMemoryCandidates(memoryId: string, scope: MemoryScope): MemoryCandidate[] {
		return this.project.listAcceptedMemoryCandidates(memoryId, scope);
	}

	listMemoryEvidenceOccurrences(scope: MemoryScope, memoryId: string) {
		return this.storeFor(scope).listMemoryEvidenceOccurrences(memoryId);
	}

	listMemoryInjectionOccurrences(scope: MemoryScope, memoryId: string) {
		return this.project.listMemoryInjectionOccurrences(memoryId, scope);
	}

	findPendingCandidateByFingerprint(fingerprint: string): MemoryCandidate | undefined {
		return this.project.findPendingCandidateByFingerprint(fingerprint);
	}

	updateMemoryCandidate(id: string, update: Parameters<MemoryStore["updateMemoryCandidate"]>[1]): MemoryCandidate {
		return this.project.updateMemoryCandidate(id, update);
	}

	rejectMemoryCandidate(id: string, reason?: string): void {
		this.project.rejectMemoryCandidate(id, reason);
	}

	cleanupExpiredCandidates(): number {
		return this.project.cleanupExpiredCandidates();
	}

	enforcePendingCandidateLimit(limit?: number): number {
		return this.project.enforcePendingCandidateLimit(limit);
	}

	acceptMemoryCandidate(id: string): MemoryRecord {
		const candidate = this.project.getMemoryCandidate(id);
		if (!candidate || candidate.status !== "pending") throw new Error(`Pending memory candidate not found: ${id}`);
		if (candidate.proposedScope === "project") return this.project.acceptProjectMemoryCandidate(id);

		const destination = this.storeFor("global");
		if (candidate.proposedAction === "reinforce") {
			const target = candidate.targetMemoryId ? destination.getMemory(candidate.targetMemoryId) : undefined;
			if (!target || target.status !== "active") {
				throw new Error(`Reinforce Candidate requires an active target: ${candidate.targetMemoryId ?? "missing"}`);
			}
			if (!candidate.extractionJobId) throw new Error("Reinforce Candidate must reference an Extraction Job");
			for (const occurrence of candidate.occurrences) {
				if (!occurrence.sourceEntryId || !occurrence.extractionJobId) {
					throw new Error("Reinforce Candidate occurrence has invalid Job evidence lineage");
				}
				destination.addMemoryEvidenceOccurrence({
					memoryId: target.id,
					extractionJobId: occurrence.extractionJobId,
					sourceSessionId: occurrence.sourceSessionId,
					sourceEntryId: occurrence.sourceEntryId,
				});
			}
			try {
				this.project.markMemoryCandidateAccepted(id, target.id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.project.recordRecoveryOperation({
					operationType: "accept_global_candidate",
					sourceScope: "project",
					sourceId: id,
					destinationScope: "global",
					destinationId: target.id,
					steps: ["evidence_added", "source_mark_failed"],
					errorMessage: redactLikelySecrets(message),
				});
				throw new Error(`Global reinforce Candidate requires recovery: ${message}`);
			}
			return target;
		}
		const source = { sessionId: candidate.sourceSessionId, entryId: candidate.sourceEntryId };
		const memory =
			candidate.proposedAction === "supersede" && candidate.targetMemoryId
				? destination.supersedeMemory(candidate.targetMemoryId, {
						type: candidate.proposedType,
						content: candidate.content,
						source,
					})
				: destination.addMemory({ type: candidate.proposedType, content: candidate.content, source });
		try {
			this.project.markMemoryCandidateAccepted(id, memory.id);
		} catch (error) {
			const sourceError = error instanceof Error ? error.message : String(error);
			try {
				if (candidate.proposedAction === "supersede" && candidate.targetMemoryId) {
					destination.rollbackSupersede(memory.id, candidate.targetMemoryId);
				} else destination.deleteMemory(memory.id);
			} catch (compensationError) {
				this.project.recordRecoveryOperation({
					operationType: "accept_global_candidate",
					sourceScope: "project",
					sourceId: id,
					destinationScope: "global",
					destinationId: memory.id,
					steps: ["destination_created", "source_mark_failed", "compensation_failed"],
					errorMessage: redactLikelySecrets(
						`${sourceError}; compensation: ${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
					),
				});
				throw new Error(
					`Global memory ${memory.id} requires recovery after candidate acceptance failed: ${sourceError}`,
				);
			}
			throw new Error(`Global candidate acceptance was rolled back and can be retried: ${sourceError}`);
		}
		return memory;
	}

	isAutoExtractEnabled(): boolean {
		return this.project.isAutoExtractEnabled();
	}

	setAutoExtractEnabled(enabled: boolean): void {
		this.project.setSetting("auto_extract", enabled ? "true" : "false");
	}

	getCandidateTtlDays(): number {
		return this.project.getCandidateTtlDays();
	}

	getCandidateMaxPending(): number {
		return this.project.getCandidateMaxPending();
	}

	getMemoryTokenBudget(): number {
		return this.project.getMemoryTokenBudget();
	}

	setMemoryTokenBudget(tokenBudget: Parameters<MemoryStore["setMemoryTokenBudget"]>[0]): void {
		this.project.setMemoryTokenBudget(tokenBudget);
	}

	moveMemory(scope: MemoryScope, id: string): MemoryRecord {
		const source = this.storeFor(scope);
		const destinationScope: MemoryScope = scope === "project" ? "global" : "project";
		const destination = this.storeFor(destinationScope);
		const memory = source.getMemory(id);
		if (!memory) throw new Error(`Memory not found: ${id}`);
		if (memory.status === "superseded") throw new Error("Superseded memory history cannot be moved");

		const copy = destination.addMemory({
			type: memory.type,
			content: memory.content,
			branch: destinationScope === "project" ? memory.branch : undefined,
			source: {
				sessionId: memory.sourceSessionId,
				entryId: memory.sourceEntryId,
			},
		});
		if (memory.keywords.length > 0) destination.setKeywords(copy.id, memory.keywords);
		if (memory.pinned) destination.setPinned(copy.id, true);
		if (memory.status === "disabled") destination.setStatus(copy.id, "disabled");

		try {
			source.deleteMemory(id);
		} catch (error) {
			const sourceError = error instanceof Error ? error.message : String(error);
			try {
				destination.deleteMemory(copy.id);
			} catch (compensationError) {
				this.project.recordRecoveryOperation({
					operationType: "move_memory",
					sourceScope: scope,
					sourceId: id,
					destinationScope,
					destinationId: copy.id,
					steps: ["destination_created", "source_delete_failed", "compensation_failed"],
					errorMessage: redactLikelySecrets(
						`${sourceError}; compensation: ${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
					),
				});
				throw new Error(`Memory move requires recovery for destination ${copy.id}: ${sourceError}`);
			}
			throw new Error(`Memory move was rolled back and can be retried: ${sourceError}`);
		}
		return destination.getMemory(copy.id) ?? copy;
	}

	listPendingRecoveryOperations() {
		return this.project.listPendingRecoveryOperations();
	}

	retryRecoveryOperation(id: string) {
		const recovery = this.project.getRecoveryOperation(id);
		if (!recovery || recovery.state !== "pending") throw new Error(`Pending recovery operation not found: ${id}`);
		const destination = recovery.destinationId
			? this.storeFor(recovery.destinationScope).getMemory(recovery.destinationId)
			: undefined;

		if (recovery.operationType === "accept_global_candidate") {
			const candidate = this.project.getMemoryCandidate(recovery.sourceId);
			if (candidate?.status === "pending" && destination) {
				this.project.markMemoryCandidateAccepted(candidate.id, destination.id);
			} else if (candidate?.status === "pending" && !destination) {
				// Compensation already completed; the candidate can be retried normally.
			} else if (!candidate || candidate.status !== "accepted" || !destination) {
				throw new Error("Recovery state is ambiguous; candidate cannot be reconciled automatically");
			}
		} else {
			const source = this.storeFor(recovery.sourceScope).getMemory(recovery.sourceId);
			if (source && destination) {
				this.storeFor(recovery.destinationScope).deleteMemory(destination.id);
			} else if (!source && !destination) {
				throw new Error("Recovery state is ambiguous because both source and destination are missing");
			}
		}
		return this.project.resolveRecoveryOperation(id);
	}

	writeInjectionAudit(input: InjectionAuditInput): string {
		return this.project.writeInjectionAudit(input);
	}

	claimExtractionJob(identity: ExtractionJobIdentity) {
		return this.project.claimExtractionJob(identity);
	}

	getExtractionJob(id: string) {
		return this.project.getExtractionJob(id);
	}

	getExtractionJobByKey(key: string) {
		return this.project.getExtractionJobByKey(key);
	}

	listRecentExtractionJobs(limit = 20) {
		return this.project.listRecentExtractionJobs(limit);
	}

	private extractionArtifact(
		operation: ExtractionOperationCommit,
		proposal: unknown,
	): ResolvedExtractionArtifact | undefined {
		if (!operation.artifactId || operation.resultKind === "ignored" || operation.resultKind === "rejected") {
			return undefined;
		}
		const typed = proposal && typeof proposal === "object" && !Array.isArray(proposal)
			? proposal as Record<string, unknown>
			: undefined;
		const proposalScope = typed?.scope === "project" || typed?.scope === "global" ? typed.scope : undefined;
		if (operation.resultKind === "candidate") {
			const candidate = this.project.getMemoryCandidate(operation.artifactId);
			return Object.freeze({
				kind: "candidate",
				scope: candidate?.proposedScope ?? proposalScope ?? "project",
				available: Boolean(candidate),
			});
		}
		const orderedScopes: readonly MemoryScope[] = proposalScope
			? [proposalScope, proposalScope === "project" ? "global" : "project"]
			: ["project", "global"];
		for (const scope of orderedScopes) {
			const store = scope === "project" ? this.project : this.global;
			if (store?.getMemory(operation.artifactId)) {
				return Object.freeze({ kind: "memory", scope, available: true });
			}
		}
		return Object.freeze({ kind: "memory", scope: proposalScope ?? "project", available: false });
	}

	private buildExtractionHistory(jobId: string): ExtractionHistoryItem | undefined {
		const job = this.project.getExtractionJob(jobId);
		if (!job) return undefined;
		return buildExtractionHistoryItem({
			job,
			attempts: this.project.listExtractionAttempts(job.id),
			operations: this.project.listExtractionOperations(job.id),
			resolveArtifact: (operation, proposal) => this.extractionArtifact(operation, proposal),
		});
	}

	listExtractionHistory(limit = 20): readonly ExtractionHistoryItem[] {
		const jobs = this.project.listRecentSessionExtractionJobs(limit);
		return Object.freeze(jobs.flatMap((job) => {
			const item = this.buildExtractionHistory(job.id);
			return item ? [item] : [];
		}));
	}

	getExtractionHistoryItem(jobId: string): ExtractionHistoryItem | undefined {
		return this.buildExtractionHistory(jobId);
	}

	getTrustedExtractionHistoryRecoveryRecord(jobId: string, operationId: string) {
		return this.project.getTrustedExtractionHistoryRecoveryRecord(jobId, operationId);
	}

	listExtractionOperations(jobId?: string) {
		return this.project.listExtractionOperations(jobId);
	}

	listArtifactExtractionOperations(artifactId: string) {
		return this.project.listArtifactExtractionOperations(artifactId);
	}

	markExtractionJobRunning(id: string) {
		return this.project.markExtractionJobRunning(id);
	}

	saveGeneratedExtractionProposals(id: string, proposals: readonly unknown[]) {
		return this.project.saveGeneratedExtractionProposals(id, proposals);
	}

	markExtractionJobFailed(id: string, category: string, redactedMessage: string) {
		return this.project.markExtractionJobFailed(id, category, redactedMessage);
	}

	startExtractionAttempt(jobId: string, metadata: { provider?: string; model?: string } = {}) {
		return this.project.startExtractionAttempt(jobId, metadata);
	}

	finishExtractionAttempt(
		id: string,
		input:
			| { status: "llm-succeeded" }
			| { status: "failed" | "interrupted"; errorCategory: string; redactedError: string },
	) {
		return this.project.finishExtractionAttempt(id, input);
	}

	listExtractionAttempts(jobId: string) {
		return this.project.listExtractionAttempts(jobId);
	}

	interruptIncompleteExtractionJob(id: string, redactedMessage: string) {
		return this.project.interruptIncompleteExtractionJob(id, redactedMessage);
	}

	getExtractionProgress(sessionId: string, branchId: string) {
		return this.project.getExtractionProgress(sessionId, branchId);
	}

	putExtractionProgress(progress: ExtractionProgress) {
		return this.project.putExtractionProgress(progress);
	}

	commitConfirmedSkip(input: Parameters<MemoryStore["commitConfirmedSkip"]>[0]) {
		return this.project.commitConfirmedSkip(input);
	}

	commitExtractionResult(input: {
		jobId: string;
		progress: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
		effects: readonly ExtractionArtifactEffect[];
		beforeCommitStep?: (step: "operations" | "effects" | "progress" | "job") => void;
	}) {
		return this.project.commitExtractionResult(input);
	}

	commitExtractionJob(input: {
		jobId: string;
		progress: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
	}) {
		return this.project.commitExtractionJob(input);
	}

	deleteInjectionAudit(id: string): void {
		this.project.deleteInjectionAudit(id);
	}

	close(): void {
		this.project.close();
		this.global?.close();
	}
}
