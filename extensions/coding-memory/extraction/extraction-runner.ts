import { createHash } from "node:crypto";
import { candidateFingerprint, redactLikelySecrets, reinforceCandidateFingerprint } from "../candidate-consolidator.ts";
import {
	advanceExtractionProgress,
	createExtractionProgress,
	reconcileExtractionProgress,
} from "../domain/extraction-progress.ts";
import { evaluateMemoryPolicy, type MemoryPolicyResult } from "../domain/memory-policy.ts";
import {
	collectCompletedUserTurns,
	resolveExtractionRange,
	type CompletedUserTurn,
	type OrderedSessionEntry,
	type ResolvedExtractionRange,
	type SessionBranchIndex,
} from "../domain/session-turns.ts";
import type { ExtractionTask, TaskRangeRef } from "../domain/task-types.ts";
import type { MemoryDecisionCode } from "../domain/memory-decision.ts";
import type { MemoryRecord, ExtractionArtifactEffect, MemoryType, MemoryScope } from "../memory-store.ts";
import type { MemoryMutationLock } from "../management/mutation-coordinator.ts";
import type { ScopedMemoryStore } from "../scoped-memory-store.ts";
import {
	extractionProposalFingerprint,
	type ExtractionOperationCommit,
} from "../storage/extraction-store.ts";
import type { ScheduledTaskResult, SchedulerTaskControl } from "../workflow/task-scheduler.ts";
import { buildEvidenceBundle, type EvidenceBundle } from "./evidence-bundle.ts";
import {
	MemoryExtractorOutputError,
	type ParsedMemoryOperations,
	type ProposedMemoryOperation,
} from "./memory-extractor.ts";

export interface ExtractionRunnerDependencies {
	readonly store: ScopedMemoryStore;
	readonly getBranch: (sessionId: string, branchId: string) => SessionBranchIndex;
	readonly selectActiveMemories: (range: ResolvedExtractionRange) => readonly MemoryRecord[];
	readonly extract: (bundle: EvidenceBundle, signal: AbortSignal) => Promise<ParsedMemoryOperations>;
	readonly now: () => Date;
	readonly pipelineVersion: string;
	readonly projectPath: string;
	readonly candidateTtlDays?: number;
	readonly mutationLock?: MemoryMutationLock;
}

export interface ExtractionRunResult {
	readonly taskId: string;
	readonly jobId: string;
	readonly status: "committed" | "failed" | "cancelled";
	readonly reused: boolean;
	readonly recovered: boolean;
	readonly operationCount: number;
	readonly failureKind?: "transient" | "terminal";
}

export interface ExtractionRecoveryResult {
	readonly taskId: string;
	readonly status: "committed" | "partial" | "failed" | "cancelled";
	readonly code?: "partial-extraction" | "extraction-failed" | "cancelled";
	readonly committedRanges: readonly TaskRangeRef[];
	readonly committedJobIds: readonly string[];
	readonly failedRange?: TaskRangeRef;
	readonly operationCount: number;
}

interface CommitDeclarations {
	readonly operations: readonly ExtractionOperationCommit[];
	readonly effects: readonly ExtractionArtifactEffect[];
}

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function deterministicId(prefix: "op" | "mem" | "cand", jobId: string, proposalIndex: number): string {
	return `${prefix}_${hash([jobId, proposalIndex, prefix]).slice(0, 32)}`;
}

function evidenceText(bundle: EvidenceBundle): ReadonlyMap<string, string> {
	const result = new Map<string, string>();
	for (const turn of bundle.turns) {
		result.set(turn.user.entryId, turn.user.text);
		if (turn.assistant) result.set(turn.assistant.entryId, turn.assistant.text);
	}
	for (const tool of bundle.toolResults) result.set(tool.entryId, tool.text);
	return result;
}

function candidatePreview(
	result: Extract<MemoryPolicyResult, { kind: "candidate" }>,
	bundle: EvidenceBundle,
): { type: MemoryType; scope: MemoryScope; content: string } {
	if (result.operation.action === "create") {
		return { type: result.operation.type, scope: result.operation.scope, content: result.operation.content };
	}
	const target = bundle.activeMemories.find((memory) => memory.id === result.operation.targetMemoryId);
	if (!target) throw new Error(`Candidate target is absent from Evidence Bundle: ${result.operation.targetMemoryId}`);
	return {
		type: target.type,
		scope: target.scope,
		content: result.operation.action === "supersede" ? result.operation.content : target.content,
	};
}

function declarations(input: {
	jobId: string;
	results: readonly MemoryPolicyResult[];
	proposals: readonly ProposedMemoryOperation[];
	bundle: EvidenceBundle;
	sourceSessionId: string;
	expiresAt: string;
	store: ScopedMemoryStore;
}): CommitDeclarations {
	const operations: ExtractionOperationCommit[] = [];
	const effects: ExtractionArtifactEffect[] = [];
	const excerpts = evidenceText(input.bundle);
	for (const result of input.results) {
		const proposed = input.proposals[result.proposalIndex];
		if (!proposed) throw new Error("Policy result references a missing normalized proposal");
		const proposalFingerprint = extractionProposalFingerprint(proposed);
		let artifactId: string | undefined;
		let resultKind: ExtractionOperationCommit["resultKind"];
		let operationType: ExtractionOperationCommit["operationType"];
		let evidenceEntryIds: readonly string[];
		let decisionCode: MemoryDecisionCode | undefined;
		if (result.kind === "active") {
			artifactId = deterministicId("mem", input.jobId, result.proposalIndex);
			resultKind = "active";
			operationType = "create";
			evidenceEntryIds = result.operation.evidenceEntryIds;
			effects.push({
				kind: "active-create", artifactId, operation: result.operation,
				sourceSessionId: input.sourceSessionId, sourceEntryId: evidenceEntryIds[0],
			});
		} else if (result.kind === "evidence") {
			artifactId = result.operation.targetMemoryId;
			resultKind = "evidence";
			operationType = "reinforce";
			evidenceEntryIds = result.operation.evidenceEntryIds;
			effects.push({ kind: "evidence-add", artifactId, operation: result.operation, sourceSessionId: input.sourceSessionId });
		} else if (result.kind === "candidate") {
			const preview = candidatePreview(result, input.bundle);
			const fingerprint = result.operation.action === "reinforce"
				? reinforceCandidateFingerprint(preview.scope, result.operation.targetMemoryId)
				: candidateFingerprint(preview.scope, preview.type, preview.content);
			artifactId = input.store.findPendingCandidateByFingerprint(fingerprint)?.id ?? `cand_${fingerprint.slice(0, 32)}`;
			resultKind = "candidate";
			operationType = result.operation.action;
			evidenceEntryIds = result.operation.evidenceEntryIds;
			effects.push({
				kind: "candidate-add", artifactId, operation: result.operation,
				preview, sourceSessionId: input.sourceSessionId,
				expiresAt: input.expiresAt,
				evidence: evidenceEntryIds.map((entryId) => ({ entryId, excerpt: excerpts.get(entryId) ?? "evidence" })),
			});
		} else if (result.kind === "ignored") {
			resultKind = "ignored";
			operationType = "ignore";
			evidenceEntryIds = [];
			decisionCode = result.reason;
		} else {
			resultKind = "rejected";
			operationType = "ignore";
			evidenceEntryIds = result.evidenceEntryIds;
			decisionCode = result.code;
		}
		operations.push({
			operationId: deterministicId("op", input.jobId, result.proposalIndex),
			proposalIndex: result.proposalIndex,
			proposalFingerprint,
			operationType,
			resultKind,
			artifactId,
			evidenceEntryIds,
			...(decisionCode ? { decisionCode } : {}),
		});
	}
	return Object.freeze({ operations: Object.freeze(operations), effects: Object.freeze(effects) });
}

export class ExtractionRunner {
	private readonly dependencies: ExtractionRunnerDependencies;

	constructor(dependencies: ExtractionRunnerDependencies) {
		this.dependencies = dependencies;
	}

	static contentFingerprint(entries: readonly OrderedSessionEntry[]): string {
		return hash(entries.map((entry) => [entry.entryId, entry.parentEntryId, entry.sequence, entry.entry]));
	}

	private resolveRange(task: ExtractionTask): { branch: SessionBranchIndex; range: ResolvedExtractionRange } {
		const branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		const range = resolveExtractionRange(branch, {
			type: "selected-range", startEntryId: task.range.startEntryId, endEntryId: task.range.endEntryId,
		});
		if (range.startSequence !== task.range.startSequence || range.endSequence !== task.range.endSequence) {
			throw new Error(`Extraction Task range is not aligned to complete turns: ${task.id}`);
		}
		return { branch, range };
	}

	async run(
		task: ExtractionTask,
		signal: AbortSignal,
		candidateOnlyEntryIds: ReadonlySet<string> | (() => ReadonlySet<string>) = new Set(),
		commitControl?: Pick<SchedulerTaskControl, "enterCommitGate" | "leaveCommitGate">,
	): Promise<ExtractionRunResult> {
		const { store, now, pipelineVersion } = this.dependencies;
		const { branch, range } = this.resolveRange(task);
		const timestamp = now().toISOString();
		const currentProgress = store.getExtractionProgress(range.sessionId, range.branchId) ??
			createExtractionProgress(range.sessionId, range.branchId, timestamp);
		const progress = reconcileExtractionProgress(currentProgress, collectCompletedUserTurns(branch), timestamp);
		const claimed = store.claimExtractionJob({
			sessionId: range.sessionId,
			branchId: range.branchId,
			startEntryId: range.startEntryId,
			endEntryId: range.endEntryId,
			startSequence: range.startSequence,
			endSequence: range.endSequence,
			mode: task.mode,
			contentFingerprint: ExtractionRunner.contentFingerprint(range.entries),
			pipelineVersion,
		});
		if (claimed.job.status === "committed") {
			return { taskId: task.id, jobId: claimed.job.id, status: "committed", reused: true, recovered: false, operationCount: 0 };
		}

		if (claimed.job.status === "running") {
			store.interruptIncompleteExtractionJob(claimed.job.id, "Previous Extraction process was interrupted");
		}

		let proposals: readonly ProposedMemoryOperation[];
		let bundle: EvidenceBundle;
		const recovered = claimed.job.status === "generated";
		if (recovered) {
			proposals = (claimed.job.normalizedProposals ?? []) as readonly ProposedMemoryOperation[];
			bundle = buildEvidenceBundle(range, {
				projectPath: this.dependencies.projectPath,
				activeMemories: this.dependencies.selectActiveMemories(range),
			});
		} else {
			const attempt = store.startExtractionAttempt(claimed.job.id);
			try {
				signal.throwIfAborted();
				const activeMemories = this.dependencies.selectActiveMemories(range);
				bundle = buildEvidenceBundle(range, {
					projectPath: this.dependencies.projectPath,
					activeMemories,
				});
				const parsed = await this.dependencies.extract(bundle, signal);
				signal.throwIfAborted();
				proposals = parsed.proposals;
				store.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
				store.saveGeneratedExtractionProposals(claimed.job.id, proposals);
			} catch (error) {
				const cancelled = signal.aborted;
				const failureKind = !cancelled && error instanceof MemoryExtractorOutputError ? "terminal" : "transient";
				const message = redactLikelySecrets(error instanceof Error ? error.message : "Extraction failed");
				store.finishExtractionAttempt(attempt.id, {
					status: cancelled ? "interrupted" : "failed",
					errorCategory: cancelled ? "cancelled" : failureKind === "terminal" ? "invalid-output" : "llm-failed",
					redactedError: message || "Extraction failed",
				});
				return {
					taskId: task.id, jobId: claimed.job.id, status: cancelled ? "cancelled" : "failed",
					reused: false, recovered: false, operationCount: 0,
					...(cancelled ? {} : { failureKind }),
				};
			}
		}

		const commitResult = (): ExtractionRunResult => {
			signal.throwIfAborted();
			commitControl?.enterCommitGate();
			try {
				const selectedEvidence = typeof candidateOnlyEntryIds === "function"
					? candidateOnlyEntryIds()
					: candidateOnlyEntryIds;
				const results = evaluateMemoryPolicy(proposals, {
					mode: task.mode,
					bundle,
					candidateOnlyEvidenceEntryIds: selectedEvidence,
				});
				const ttl = this.dependencies.candidateTtlDays ?? 7;
				const expiresAt = new Date(now().getTime() + ttl * 86_400_000).toISOString();
				const commit = declarations({
					jobId: claimed.job.id, results, proposals, bundle, sourceSessionId: range.sessionId, expiresAt, store,
				});
				const outcome = results.length === 0 ? "valid-empty-committed" :
					task.mode === "automatic" ? "automatic-committed" : "manual-review-committed";
				const advanced = advanceExtractionProgress({
					progress,
					range,
					allTurns: collectCompletedUserTurns(branch),
					outcome,
					updatedAt: now().toISOString(),
				});
				store.commitExtractionResult({
					jobId: claimed.job.id,
					progress: advanced,
					operations: commit.operations,
					effects: commit.effects,
				});
				return {
					taskId: task.id,
					jobId: claimed.job.id,
					status: "committed",
					reused: false,
					recovered,
					operationCount: commit.operations.length,
				};
			} finally {
				commitControl?.leaveCommitGate();
			}
		};
		return this.dependencies.mutationLock
			? this.dependencies.mutationLock.runExclusive(commitResult, signal)
			: commitResult();
	}

	private taskForTurns(parent: ExtractionTask, turns: readonly CompletedUserTurn[]): ExtractionTask {
		const first = turns[0];
		const last = turns.at(-1);
		if (!first || !last) throw new Error("Recovery child requires at least one complete turn");
		return Object.freeze({
			id: `${parent.id}:recovery:${first.startSequence}-${last.endSequence}`,
			type: "extraction",
			status: "queued",
			mode: parent.mode,
			trigger: "recovery",
			range: Object.freeze({
				sessionId: parent.range.sessionId,
				branchId: parent.range.branchId,
				startEntryId: first.startEntryId,
				endEntryId: last.endEntryId,
				startSequence: first.startSequence,
				endSequence: last.endSequence,
			}),
		});
	}

	private frozenRecovery(
		result: Omit<ExtractionRecoveryResult, "committedJobIds"> & { readonly committedJobIds?: readonly string[] },
	): ExtractionRecoveryResult {
		return Object.freeze({
			...result,
			committedRanges: Object.freeze(result.committedRanges.map((range) => Object.freeze({ ...range }))),
			committedJobIds: Object.freeze([...new Set(result.committedJobIds ?? [])]),
			...(result.failedRange ? { failedRange: Object.freeze({ ...result.failedRange }) } : {}),
		});
	}

	async runWithRecovery(
		task: ExtractionTask,
		signal: AbortSignal,
		candidateOnlyEntryIds: ReadonlySet<string> | (() => ReadonlySet<string>) = new Set(),
		commitControl?: Pick<SchedulerTaskControl, "enterCommitGate" | "leaveCommitGate">,
	): Promise<ExtractionRecoveryResult> {
		const attempt = async (): Promise<ExtractionRunResult> =>
			this.run(task, signal, candidateOnlyEntryIds, commitControl);
		let result: ExtractionRunResult;
		try {
			result = await attempt();
		} catch {
			return this.frozenRecovery({
				taskId: task.id,
				status: signal.aborted ? "cancelled" : "failed",
				code: signal.aborted ? "cancelled" : "extraction-failed",
				committedRanges: [],
				failedRange: task.range,
				operationCount: 0,
			});
		}
		if (result.status === "committed") {
			return this.frozenRecovery({
				taskId: task.id, status: "committed", committedRanges: [task.range],
				committedJobIds: [result.jobId], operationCount: result.operationCount,
			});
		}
		if (result.status === "cancelled" || signal.aborted) {
			return this.frozenRecovery({ taskId: task.id, status: "cancelled", code: "cancelled", committedRanges: [], failedRange: task.range, operationCount: 0 });
		}
		if (result.failureKind === "terminal") {
			return this.frozenRecovery({ taskId: task.id, status: "failed", code: "extraction-failed", committedRanges: [], failedRange: task.range, operationCount: 0 });
		}
		if (this.dependencies.store.listExtractionAttempts(result.jobId).length < 2) {
			try {
				result = await attempt();
			} catch {
				return this.frozenRecovery({ taskId: task.id, status: signal.aborted ? "cancelled" : "failed", code: signal.aborted ? "cancelled" : "extraction-failed", committedRanges: [], failedRange: task.range, operationCount: 0 });
			}
			if (result.status === "committed") {
				return this.frozenRecovery({
					taskId: task.id, status: "committed", committedRanges: [task.range],
					committedJobIds: [result.jobId], operationCount: result.operationCount,
				});
			}
			if (result.status === "cancelled" || signal.aborted) {
				return this.frozenRecovery({ taskId: task.id, status: "cancelled", code: "cancelled", committedRanges: [], failedRange: task.range, operationCount: 0 });
			}
			if (result.failureKind === "terminal") {
				return this.frozenRecovery({ taskId: task.id, status: "failed", code: "extraction-failed", committedRanges: [], failedRange: task.range, operationCount: 0 });
			}
		}

		const { range } = this.resolveRange(task);
		if (range.turns.length <= 1) {
			return this.frozenRecovery({ taskId: task.id, status: "failed", code: "extraction-failed", committedRanges: [], failedRange: task.range, operationCount: 0 });
		}
		const midpoint = Math.ceil(range.turns.length / 2);
		const left = await this.runWithRecovery(
			this.taskForTurns(task, range.turns.slice(0, midpoint)), signal, candidateOnlyEntryIds, commitControl,
		);
		if (left.status !== "committed") return this.frozenRecovery({ ...left, taskId: task.id });
		const right = await this.runWithRecovery(
			this.taskForTurns(task, range.turns.slice(midpoint)), signal, candidateOnlyEntryIds, commitControl,
		);
		const committedRanges = [...left.committedRanges, ...right.committedRanges];
		const committedJobIds = [...left.committedJobIds, ...right.committedJobIds];
		const operationCount = left.operationCount + right.operationCount;
		if (right.status === "committed") {
			return this.frozenRecovery({ taskId: task.id, status: "committed", committedRanges, committedJobIds, operationCount });
		}
		if (right.status === "cancelled") {
			return this.frozenRecovery({ taskId: task.id, status: "cancelled", code: "cancelled", committedRanges, committedJobIds, failedRange: right.failedRange, operationCount });
		}
		return this.frozenRecovery({ taskId: task.id, status: "partial", code: "partial-extraction", committedRanges, committedJobIds, failedRange: right.failedRange, operationCount });
	}

	async runScheduled(task: ExtractionTask, control: SchedulerTaskControl): Promise<ScheduledTaskResult> {
		const selectedEvidence = (): ReadonlySet<string> => {
			const ranges = control.candidateOnlyRanges();
			const branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
			return new Set(branch.entries.filter((entry) => ranges.some((range) =>
				range.sessionId === entry.sessionId && range.branchId === entry.branchId &&
				entry.sequence >= range.startSequence && entry.sequence <= range.endSequence,
			)).map((entry) => entry.entryId));
		};
		const result = await this.runWithRecovery(task, control.signal, selectedEvidence, control);
		return Object.freeze({
			taskId: task.id,
			status: result.status === "committed" || result.status === "partial" ? "completed" : result.status,
			...(result.code ? { code: result.code } : {}),
			committedJobIds: result.committedJobIds,
			operationCount: result.operationCount,
		});
	}
}
