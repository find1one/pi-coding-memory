import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { redactLikelySecrets } from "../candidate-consolidator.ts";
import {
	resolveNormalCapsulePolicy,
	type CapsuleBenefitEstimate,
	type CapsuleBlockedEntry,
	type CapsulePolicyDecision,
} from "../domain/capsule-policy.ts";
import type { ExtractionProgress } from "../domain/extraction-progress.ts";
import {
	analyzeToolChains,
	resolveCapsuleTurnRange,
	type ResolvedSessionEntryRange,
	type SessionBranchIndex,
} from "../domain/session-turns.ts";
import type { CapsuleTask, TaskRangeRef } from "../domain/task-types.ts";
import type { MemoryMutationLock } from "../management/mutation-coordinator.ts";
import {
	type CapsuleSourceQuality,
	type CapsuleSourceRef,
	type CapsuleStore,
	type SessionCapsule,
} from "../storage/capsule-store.ts";
import type { ScheduledTaskResult, SchedulerTaskControl } from "../workflow/task-scheduler.ts";
import {
	buildCapsuleBundle,
	type CapsuleBundle,
	type CapsuleExtractionResult,
} from "./capsule-extractor.ts";
import {
	assessContextPressure,
	resolveContextPressureAction,
	type ContextPressureInput,
	type ContextPressureSnapshot,
} from "./context-pressure.ts";
import { measureCapsuleContext } from "./context-composer.ts";

export interface CapsuleRunnerPolicyOptions {
	readonly recentProtectionEntries?: number;
	readonly blockedEntries?: readonly CapsuleBlockedEntry[];
	readonly benefit?: CapsuleBenefitEstimate;
}

export interface CapsuleRunnerDependencies {
	readonly store: Pick<CapsuleStore, "listActiveCapsules" | "createCapsule" | "activateCapsule"> &
		Partial<Pick<CapsuleStore, "createFailedCapsule">>;
	readonly getBranch: (sessionId: string, branchId: string) => SessionBranchIndex;
	readonly getProgress: (sessionId: string, branchId: string) => ExtractionProgress;
	readonly extract: (bundle: CapsuleBundle, signal: AbortSignal) => Promise<CapsuleExtractionResult>;
	readonly pipelineVersion: string;
	readonly policyOptions?: (task: CapsuleTask, branch: SessionBranchIndex) => CapsuleRunnerPolicyOptions;
	readonly mutationLock?: MemoryMutationLock;
}

export interface CapsuleRunResult {
	readonly taskId: string;
	readonly status: "completed" | "completed-without-change" | "waiting-for-extraction" | "authorization-required" | "failed" | "cancelled";
	readonly code?: string;
	readonly policyKind: CapsulePolicyDecision["kind"];
	readonly capsuleId?: string;
	readonly reused?: boolean;
	readonly pressure?: ContextPressureSnapshot;
	readonly authorizationRequest?: EmergencyAuthorizationRequest;
}

export interface CapsuleContextPressureInput extends ContextPressureInput {
	readonly estimateMessageTokens: (message: AgentMessage) => number;
}

export interface EmergencyRangeSummary {
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
}

export interface EmergencyAuthorizationRequest {
	readonly id: string;
	readonly taskId: string;
	readonly range: TaskRangeRef;
	readonly safePrefix?: EmergencyRangeSummary;
	readonly pendingSuffix?: EmergencyRangeSummary;
	readonly pressure: ContextPressureSnapshot;
}

interface EmergencyAuthorizationRecord {
	readonly request: EmergencyAuthorizationRequest;
	readonly stateFingerprint: string;
}

interface PreparedGeneration {
	readonly branch: SessionBranchIndex;
	readonly progress: ExtractionProgress;
	readonly decision: Extract<CapsulePolicyDecision, { kind: "ready" | "safe-prefix" }>;
	readonly activeCapsules: readonly SessionCapsule[];
	readonly includedCapsules: readonly SessionCapsule[];
	readonly sourceQuality: CapsuleSourceQuality;
	readonly bundle: CapsuleBundle;
	readonly snapshotFingerprint: string;
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function hash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function policyRequest(task: CapsuleTask) {
	return task.range.startSequence === task.range.endSequence
		? { mode: "entry" as const, entryId: task.range.startEntryId }
		: { mode: "range" as const, startEntryId: task.range.startEntryId, endEntryId: task.range.endEntryId };
}

function taskIdentityIsCurrent(task: CapsuleTask, branch: SessionBranchIndex): boolean {
	const start = branch.byId.get(task.range.startEntryId);
	const end = branch.byId.get(task.range.endEntryId);
	return task.range.sessionId === branch.sessionId && task.range.branchId === branch.branchId &&
		start?.sequence === task.range.startSequence && end?.sequence === task.range.endSequence;
}

function includedById(active: readonly SessionCapsule[], ids: readonly string[]): readonly SessionCapsule[] {
	const byId = new Map(active.map((capsule) => [capsule.id, capsule]));
	return Object.freeze(ids.map((id) => byId.get(id)).filter((capsule): capsule is SessionCapsule => capsule !== undefined));
}

function hasRawCoverage(branch: SessionBranchIndex, capsule: SessionCapsule): boolean {
	return capsule.coverage.every((coverage) => branch.entries[coverage.sequence]?.entryId === coverage.entryId);
}

function snapshotValue(input: {
	branch: SessionBranchIndex;
	progress: ExtractionProgress;
	decision: Extract<CapsulePolicyDecision, { kind: "ready" | "safe-prefix" }>;
	includedCapsules: readonly SessionCapsule[];
	sourceQuality: CapsuleSourceQuality;
}): unknown {
	return {
		kind: input.decision.kind,
		range: {
			startEntryId: input.decision.range.startEntryId,
			endEntryId: input.decision.range.endEntryId,
			startSequence: input.decision.range.startSequence,
			endSequence: input.decision.range.endSequence,
		},
		entries: input.decision.range.entries.map((entry) => [
			entry.entryId, entry.parentEntryId, entry.sequence, entry.entry,
		]),
		cursor: [input.progress.processedThroughEntryId, input.progress.processedThroughSequence],
		included: input.includedCapsules.map((capsule) => [capsule.id, capsule.status, capsule.contentFingerprint, capsule.coverage]),
		sourceQuality: input.sourceQuality,
	};
}

export class CapsuleRunner {
	private readonly dependencies: CapsuleRunnerDependencies;
	private readonly emergencyAuthorizations = new Map<string, EmergencyAuthorizationRecord>();
	private emergencyAuthorizationCounter = 0;

	constructor(dependencies: CapsuleRunnerDependencies) {
		this.dependencies = dependencies;
	}

	private decide(task: CapsuleTask): {
		branch: SessionBranchIndex;
		progress: ExtractionProgress;
		activeCapsules: readonly SessionCapsule[];
		decision: CapsulePolicyDecision;
	} {
		const branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		if (!taskIdentityIsCurrent(task, branch)) throw new Error("Capsule Task range is stale");
		const progress = this.dependencies.getProgress(task.range.sessionId, task.range.branchId);
		const activeCapsules = this.dependencies.store.listActiveCapsules(branch.sessionId, branch.branchId);
		const options = this.dependencies.policyOptions?.(task, branch) ?? {};
		const decision = resolveNormalCapsulePolicy({
			branch,
			progress,
			request: policyRequest(task),
			activeCapsules,
			...options,
		});
		return { branch, progress, activeCapsules, decision };
	}

	private prepare(task: CapsuleTask): PreparedGeneration | CapsulePolicyDecision {
		const state = this.decide(task);
		if (state.decision.kind !== "ready" && state.decision.kind !== "safe-prefix") return state.decision;
		const includedCapsules = includedById(state.activeCapsules, state.decision.includedCapsuleIds);
		if (includedCapsules.length !== state.decision.includedCapsuleIds.length) throw new Error("Included Capsule is stale");
		let sourceQuality: CapsuleSourceQuality = "raw";
		const summarySources: Array<{ capsuleId: string; content: string }> = [];
		for (const capsule of includedCapsules) {
			if (hasRawCoverage(state.branch, capsule)) continue;
			if (!capsule.content) throw new Error(`Included Capsule source is unavailable: ${capsule.id}`);
			sourceQuality = "summary-derived";
			summarySources.push({ capsuleId: capsule.id, content: capsule.content });
		}
		const bundle = buildCapsuleBundle(state.decision.range, { includedCapsules: summarySources });
		const snapshot = snapshotValue({
			branch: state.branch,
			progress: state.progress,
			decision: state.decision,
			includedCapsules,
			sourceQuality,
		});
		return {
			...state,
			decision: state.decision,
			includedCapsules,
			sourceQuality,
			bundle,
			snapshotFingerprint: hash(snapshot),
		};
	}

	private unchanged(task: CapsuleTask, initial: PreparedGeneration): PreparedGeneration | undefined {
		const current = this.prepare(task);
		if ("kind" in current) return undefined;
		return current.snapshotFingerprint === initial.snapshotFingerprint ? current : undefined;
	}

	private sources(range: ResolvedSessionEntryRange, result: CapsuleExtractionResult, included: readonly SessionCapsule[]): readonly CapsuleSourceRef[] {
		const direct = new Set(result.summary.sourceEntryIds);
		return Object.freeze([
			...range.entries.map((entry): CapsuleSourceRef => ({
				kind: direct.has(entry.entryId) ? "direct-entry" : "effective-entry",
				entryId: entry.entryId,
				sequence: entry.sequence,
			})),
			...included.map((capsule): CapsuleSourceRef => ({ kind: "included-capsule", capsuleId: capsule.id })),
		]);
	}

	private recordFailedNormalCapsule(initial: PreparedGeneration, error: unknown): void {
		if (!this.dependencies.store.createFailedCapsule) return;
		const errorMessage = redactLikelySecrets(error instanceof Error ? error.message : "Capsule generation failed") || "Capsule generation failed";
		const contentFingerprint = hash([initial.snapshotFingerprint, this.dependencies.pipelineVersion, "failed", errorMessage]);
		try {
			this.dependencies.store.createFailedCapsule({
				id: `cap_${contentFingerprint.slice(0, 32)}`,
				sessionId: initial.branch.sessionId,
				branchId: initial.branch.branchId,
				mode: initial.decision.range.startSequence === initial.decision.range.endSequence ? "entry" : "range",
				reason: "normal",
				sourceQuality: initial.sourceQuality,
				memoryCoverage: "complete",
				startEntryId: initial.decision.range.startEntryId,
				endEntryId: initial.decision.range.endEntryId,
				startSequence: initial.decision.range.startSequence,
				endSequence: initial.decision.range.endSequence,
				content: "",
				contentFingerprint,
				pipelineVersion: this.dependencies.pipelineVersion,
				inputEstimatedTokens: Math.ceil(JSON.stringify(initial.bundle).length / 4),
				outputEstimatedTokens: 0,
				requiresReview: false,
				coverage: initial.decision.range.entries.map((entry) => ({ entryId: entry.entryId, sequence: entry.sequence })),
				sources: initial.decision.range.entries.map((entry, index): CapsuleSourceRef => ({
					kind: index === 0 ? "direct-entry" : "effective-entry",
					entryId: entry.entryId,
					sequence: entry.sequence,
				})),
				errorCategory: "generation-failed",
				errorMessage,
			});
		} catch {
			// Preserve the primary generation failure and existing active Capsule.
		}
	}

	async run(
		task: CapsuleTask,
		signal: AbortSignal,
		commitControl?: Pick<SchedulerTaskControl, "enterCommitGate" | "leaveCommitGate">,
	): Promise<CapsuleRunResult> {
		let initial: PreparedGeneration | CapsulePolicyDecision;
		try {
			signal.throwIfAborted();
			initial = this.prepare(task);
		} catch {
			return deepFreeze({ taskId: task.id, status: signal.aborted ? "cancelled" : "failed", code: signal.aborted ? "cancelled" : "stale-capsule-range", policyKind: "ready" });
		}
		if ("kind" in initial) {
			if (initial.kind === "waiting-for-extraction") {
				return deepFreeze({ taskId: task.id, status: "waiting-for-extraction", code: "extraction-required", policyKind: initial.kind });
			}
			if (initial.kind === "no-op") {
				return deepFreeze({ taskId: task.id, status: "completed-without-change", code: initial.reason, policyKind: initial.kind });
			}
			throw new Error("Unexpected Capsule Policy decision");
		}
		const replay = initial.includedCapsules.find((capsule) =>
			capsule.status === "active" &&
			capsule.pipelineVersion === this.dependencies.pipelineVersion &&
			capsule.startEntryId === initial.decision.range.startEntryId &&
			capsule.endEntryId === initial.decision.range.endEntryId &&
			capsule.startSequence === initial.decision.range.startSequence &&
			capsule.endSequence === initial.decision.range.endSequence);
		if (replay) {
			return deepFreeze({
				taskId: task.id,
				status: "completed",
				policyKind: initial.decision.kind,
				capsuleId: replay.id,
				reused: true,
			});
		}

		let extracted: CapsuleExtractionResult;
		try {
			extracted = await this.dependencies.extract(initial.bundle, signal);
			signal.throwIfAborted();
		} catch (error) {
			if (!signal.aborted) this.recordFailedNormalCapsule(initial, error);
			return deepFreeze({
				taskId: task.id,
				status: signal.aborted ? "cancelled" : "failed",
				code: signal.aborted ? "cancelled" : "capsule-generation-failed",
				policyKind: initial.decision.kind,
			});
		}

		const commit = (): CapsuleRunResult => {
			signal.throwIfAborted();
			const current = this.unchanged(task, initial);
			if (!current) return deepFreeze({ taskId: task.id, status: "failed", code: "stale-capsule-range", policyKind: initial.decision.kind });
			commitControl?.enterCommitGate();
			try {
				const content = JSON.stringify(extracted.summary);
				const contentFingerprint = hash([
					initial.snapshotFingerprint, this.dependencies.pipelineVersion, content,
				]);
				const id = `cap_${contentFingerprint.slice(0, 32)}`;
				const existing = current.activeCapsules.find((capsule) => capsule.id === id);
				const created = this.dependencies.store.createCapsule({
					id,
					sessionId: current.branch.sessionId,
					branchId: current.branch.branchId,
					mode: current.decision.range.startSequence === current.decision.range.endSequence ? "entry" : "range",
					reason: "normal",
					sourceQuality: current.sourceQuality,
					memoryCoverage: "complete",
					startEntryId: current.decision.range.startEntryId,
					endEntryId: current.decision.range.endEntryId,
					startSequence: current.decision.range.startSequence,
					endSequence: current.decision.range.endSequence,
					content,
					contentFingerprint,
					pipelineVersion: this.dependencies.pipelineVersion,
					modelProvider: extracted.modelProvider,
					modelId: extracted.modelId,
					inputEstimatedTokens: extracted.inputEstimatedTokens,
					outputEstimatedTokens: extracted.outputEstimatedTokens,
					requiresReview: false,
					coverage: current.decision.range.entries.map((entry) => ({ entryId: entry.entryId, sequence: entry.sequence })),
					sources: this.sources(current.decision.range, extracted, current.includedCapsules),
				});
				const activated = this.dependencies.store.activateCapsule(created.id, "system", `Activated Normal Capsule for task ${task.id}`);
				return deepFreeze({
					taskId: task.id,
					status: "completed",
					policyKind: current.decision.kind,
					capsuleId: activated.id,
					reused: existing !== undefined || created.status === "active",
				});
			} finally {
				commitControl?.leaveCommitGate();
			}
		};

		try {
			return this.dependencies.mutationLock
				? await this.dependencies.mutationLock.runExclusive(commit, signal)
				: commit();
		} catch {
			return deepFreeze({
				taskId: task.id,
				status: signal.aborted ? "cancelled" : "failed",
				code: signal.aborted ? "cancelled" : "capsule-commit-failed",
				policyKind: initial.decision.kind,
			});
		}
	}

	private branchMessages(branch: SessionBranchIndex): readonly AgentMessage[] {
		const messages: AgentMessage[] = [];
		for (const entry of branch.entries) {
			if (entry.entry.type === "message") messages.push(entry.entry.message as AgentMessage);
		}
		return Object.freeze(messages);
	}

	private composedTokens(
		branch: SessionBranchIndex,
		activeCapsules: readonly SessionCapsule[],
		estimateMessageTokens: (message: AgentMessage) => number,
	): number {
		const messages = this.branchMessages(branch);
		try {
			return measureCapsuleContext({ branch, messages, activeCapsules, estimateMessageTokens }).composedTokens;
		} catch {
			return measureCapsuleContext({ branch, messages, activeCapsules: [], estimateMessageTokens }).composedTokens;
		}
	}

	private emergencyStateFingerprint(
		task: CapsuleTask,
		branch: SessionBranchIndex,
		progress: ExtractionProgress,
		activeCapsules: readonly SessionCapsule[],
	): string {
		return hash({
			task: [task.id, task.range],
			branch: [branch.sessionId, branch.branchId, branch.entries.map((entry) => [entry.entryId, entry.sequence, entry.parentEntryId])],
			cursor: [progress.processedThroughEntryId, progress.processedThroughSequence],
			active: activeCapsules.map((capsule) => [
				capsule.id, capsule.status, capsule.reason, capsule.memoryCoverage,
				capsule.startSequence, capsule.endSequence, capsule.contentFingerprint,
			]),
		});
	}

	private rangeSummary(branch: SessionBranchIndex, startSequence: number, endSequence: number): EmergencyRangeSummary | undefined {
		const start = branch.entries[startSequence];
		const end = branch.entries[endSequence];
		return start && end ? Object.freeze({
			startEntryId: start.entryId,
			endEntryId: end.entryId,
			startSequence,
			endSequence,
		}) : undefined;
	}

	private issueEmergencyAuthorization(
		task: CapsuleTask,
		pressure: ContextPressureSnapshot,
	): EmergencyAuthorizationRequest {
		const branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		const progress = this.dependencies.getProgress(task.range.sessionId, task.range.branchId);
		const active = this.dependencies.store.listActiveCapsules(branch.sessionId, branch.branchId);
		const safeEnd = Math.min(task.range.endSequence, progress.processedThroughSequence);
		const pendingStart = Math.max(task.range.startSequence, progress.processedThroughSequence + 1);
		const stateFingerprint = this.emergencyStateFingerprint(task, branch, progress, active);
		const id = `emergency-auth_${hash([task.id, stateFingerprint, pressure, ++this.emergencyAuthorizationCounter]).slice(0, 32)}`;
		const request = deepFreeze({
			id,
			taskId: task.id,
			range: Object.freeze({ ...task.range }),
			...(safeEnd >= task.range.startSequence
				? { safePrefix: this.rangeSummary(branch, task.range.startSequence, safeEnd) }
				: {}),
			...(pendingStart <= task.range.endSequence
				? { pendingSuffix: this.rangeSummary(branch, pendingStart, task.range.endSequence) }
				: {}),
			pressure,
		}) as EmergencyAuthorizationRequest;
		this.emergencyAuthorizations.set(id, { request, stateFingerprint });
		while (this.emergencyAuthorizations.size > 32) {
			const oldest = this.emergencyAuthorizations.keys().next().value as string | undefined;
			if (!oldest) break;
			this.emergencyAuthorizations.delete(oldest);
		}
		return request;
	}

	private emergencyFailure(
		task: CapsuleTask,
		status: "failed" | "cancelled",
		code: string,
	): CapsuleRunResult {
		return deepFreeze({ taskId: task.id, status, code, policyKind: "no-op" });
	}

	async runForContextPressure(
		task: CapsuleTask,
		signal: AbortSignal,
		pressureInput: CapsuleContextPressureInput,
		commitControl?: Pick<SchedulerTaskControl, "enterCommitGate" | "leaveCommitGate">,
	): Promise<CapsuleRunResult> {
		const beforePressure = assessContextPressure(pressureInput);
		const initialAction = resolveContextPressureAction({ before: beforePressure });
		if (initialAction.kind === "proceed") {
			return deepFreeze({
				taskId: task.id,
				status: "completed-without-change",
				code: "context-pressure-below-soft",
				policyKind: "no-op",
				pressure: beforePressure,
			});
		}

		const initialBranch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		const initialActive = this.dependencies.store.listActiveCapsules(initialBranch.sessionId, initialBranch.branchId);
		const beforeComposedTokens = this.composedTokens(initialBranch, initialActive, pressureInput.estimateMessageTokens);
		const normal = await this.run(task, signal, commitControl);
		const currentBranch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		const currentActive = this.dependencies.store.listActiveCapsules(currentBranch.sessionId, currentBranch.branchId);
		const afterComposedTokens = this.composedTokens(currentBranch, currentActive, pressureInput.estimateMessageTokens);
		const afterPressure = assessContextPressure({
			...pressureInput,
			estimatedContextTokens: Math.max(0, pressureInput.estimatedContextTokens + afterComposedTokens - beforeComposedTokens),
		});
		if (normal.status === "cancelled") return deepFreeze({ ...normal, pressure: afterPressure });
		const action = resolveContextPressureAction({ before: beforePressure, afterNormalCapsule: afterPressure });
		if (action.kind === "emergency-authorization-required") {
			const authorizationRequest = this.issueEmergencyAuthorization(task, action.pressure);
			return deepFreeze({
				taskId: task.id,
				status: "authorization-required",
				code: action.code,
				policyKind: normal.policyKind,
				pressure: action.pressure,
				authorizationRequest,
			});
		}
		return deepFreeze({ ...normal, pressure: afterPressure });
	}

	async runEmergency(
		task: CapsuleTask,
		authorizationId: string,
		signal: AbortSignal,
		commitControl?: Pick<SchedulerTaskControl, "enterCommitGate" | "leaveCommitGate">,
	): Promise<CapsuleRunResult> {
		const authorization = this.emergencyAuthorizations.get(authorizationId);
		if (!authorization) return this.emergencyFailure(task, "failed", "invalid-emergency-authorization");
		this.emergencyAuthorizations.delete(authorizationId);
		if (authorization.request.taskId !== task.id || JSON.stringify(authorization.request.range) !== JSON.stringify(task.range)) {
			return this.emergencyFailure(task, "failed", "stale-emergency-authorization");
		}
		let branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
		let progress = this.dependencies.getProgress(task.range.sessionId, task.range.branchId);
		let active = this.dependencies.store.listActiveCapsules(branch.sessionId, branch.branchId);
		if (this.emergencyStateFingerprint(task, branch, progress, active) !== authorization.stateFingerprint) {
			return this.emergencyFailure(task, "failed", "stale-emergency-authorization");
		}
		if (signal.aborted) return this.emergencyFailure(task, "cancelled", "cancelled");

		let range: ResolvedSessionEntryRange;
		try {
			range = resolveCapsuleTurnRange(branch, task.range.startEntryId, task.range.endEntryId);
			if (range.startSequence !== task.range.startSequence || range.endSequence !== task.range.endSequence) {
				return this.emergencyFailure(task, "failed", "unsafe-emergency-range");
			}
			const unsafeIds = new Set(analyzeToolChains(branch).unsafeEntryIds);
			const options = this.dependencies.policyOptions?.(task, branch) ?? {};
			const blockedIds = new Set((options.blockedEntries ?? []).map((item) => item.entryId));
			if (range.entries.some((entry) => unsafeIds.has(entry.entryId) || blockedIds.has(entry.entryId))) {
				return this.emergencyFailure(task, "failed", "unsafe-emergency-range");
			}
		} catch {
			return this.emergencyFailure(task, "failed", "unsafe-emergency-range");
		}

		const bundle = buildCapsuleBundle(range);
		let extracted: CapsuleExtractionResult;
		try {
			extracted = await this.dependencies.extract(bundle, signal);
			signal.throwIfAborted();
		} catch (error) {
			redactLikelySecrets(error instanceof Error ? error.message : "Emergency Capsule generation failed");
			return this.emergencyFailure(task, signal.aborted ? "cancelled" : "failed", signal.aborted ? "cancelled" : "emergency-generation-failed");
		}

		const commit = (): CapsuleRunResult => {
			branch = this.dependencies.getBranch(task.range.sessionId, task.range.branchId);
			progress = this.dependencies.getProgress(task.range.sessionId, task.range.branchId);
			active = this.dependencies.store.listActiveCapsules(branch.sessionId, branch.branchId);
			if (this.emergencyStateFingerprint(task, branch, progress, active) !== authorization.stateFingerprint) {
				return this.emergencyFailure(task, "failed", "stale-emergency-authorization");
			}
			signal.throwIfAborted();
			commitControl?.enterCommitGate();
			try {
				const content = JSON.stringify(extracted.summary);
				const contentFingerprint = hash([authorization.stateFingerprint, this.dependencies.pipelineVersion, "emergency", content]);
				const id = `cap_${contentFingerprint.slice(0, 32)}`;
				const created = this.dependencies.store.createCapsule({
					id,
					sessionId: branch.sessionId,
					branchId: branch.branchId,
					mode: range.startSequence === range.endSequence ? "entry" : "range",
					reason: "emergency",
					sourceQuality: "raw",
					memoryCoverage: "pending",
					startEntryId: range.startEntryId,
					endEntryId: range.endEntryId,
					startSequence: range.startSequence,
					endSequence: range.endSequence,
					content,
					contentFingerprint,
					pipelineVersion: this.dependencies.pipelineVersion,
					modelProvider: extracted.modelProvider,
					modelId: extracted.modelId,
					inputEstimatedTokens: extracted.inputEstimatedTokens,
					outputEstimatedTokens: extracted.outputEstimatedTokens,
					requiresReview: true,
					coverage: range.entries.map((entry) => ({ entryId: entry.entryId, sequence: entry.sequence })),
					sources: this.sources(range, extracted, []),
				});
				const activated = this.dependencies.store.activateCapsule(created.id, "user", `Activated one-time authorized Emergency Capsule for task ${task.id}`);
				return deepFreeze({ taskId: task.id, status: "completed", policyKind: "ready", capsuleId: activated.id });
			} finally {
				commitControl?.leaveCommitGate();
			}
		};
		try {
			return this.dependencies.mutationLock
				? await this.dependencies.mutationLock.runExclusive(commit, signal)
				: commit();
		} catch {
			return this.emergencyFailure(task, signal.aborted ? "cancelled" : "failed", signal.aborted ? "cancelled" : "emergency-commit-failed");
		}
	}

	discardEmergencyAuthorization(authorizationId: string): boolean {
		return this.emergencyAuthorizations.delete(authorizationId);
	}

	async runScheduledForContextPressure(
		task: CapsuleTask,
		control: SchedulerTaskControl,
		pressureInput: CapsuleContextPressureInput,
	): Promise<ScheduledTaskResult> {
		const result = await this.runForContextPressure(task, control.signal, pressureInput, control);
		if (result.status === "completed" || result.status === "completed-without-change") {
			return { taskId: task.id, status: "completed", ...(result.code ? { code: result.code } : {}) };
		}
		return {
			taskId: task.id,
			status: result.status === "cancelled" ? "cancelled" : "failed",
			...(result.code ? { code: result.code } : {}),
		};
	}

	async runScheduled(task: CapsuleTask, control: SchedulerTaskControl): Promise<ScheduledTaskResult> {
		const result = await this.run(task, control.signal, control);
		if (result.status === "completed" || result.status === "completed-without-change") {
			return { taskId: task.id, status: "completed", ...(result.code ? { code: result.code } : {}) };
		}
		return {
			taskId: task.id,
			status: result.status === "cancelled" ? "cancelled" : "failed",
			...(result.code ? { code: result.code } : {}),
		};
	}
}
