import { redactLikelySecrets } from "../candidate-consolidator.ts";
import type { ExtractionProgress } from "../domain/extraction-progress.ts";
import type { MemoryTask } from "../domain/task-types.ts";
import type { SessionCapsule } from "../storage/capsule-store.ts";
import type { ExtractionAttempt, ExtractionJob } from "../storage/extraction-store.ts";
import type { SchedulerLifecycleSnapshot, SchedulerLifecycleState } from "./task-scheduler.ts";

const MAX_TASKS = 50;
const MAX_ATTEMPTS = 20;
const MAX_CAPSULES = 50;

export interface WorkflowFallbackDiagnostic {
	readonly code: string;
	readonly taskId?: string;
}

export interface WorkflowCapsuleDiagnostic {
	readonly id: string;
	readonly status: SessionCapsule["status"];
	readonly reason: SessionCapsule["reason"];
	readonly memoryCoverage: SessionCapsule["memoryCoverage"];
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly errorCategory?: string;
	readonly errorMessage?: string;
}

export interface WorkflowDiagnostics {
	readonly scheduler: { readonly state: SchedulerLifecycleState; readonly tasks: readonly MemoryTask[] };
	readonly progress?: ExtractionProgress;
	readonly latestJob?: ExtractionJob;
	readonly latestAttempts: readonly ExtractionAttempt[];
	readonly capsules: readonly WorkflowCapsuleDiagnostic[];
	readonly fallback?: WorkflowFallbackDiagnostic;
	readonly activeCount: number;
	readonly candidateCount: number;
	readonly actionableReasons: readonly string[];
}

export interface WorkflowDiagnosticsInput {
	readonly scheduler?: SchedulerLifecycleSnapshot;
	readonly progress?: ExtractionProgress;
	readonly latestJob?: ExtractionJob;
	readonly latestAttempts?: readonly ExtractionAttempt[];
	readonly capsules?: readonly SessionCapsule[];
	readonly fallback?: WorkflowFallbackDiagnostic;
	readonly activeCount: number;
	readonly candidateCount: number;
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function redacted(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return redactLikelySecrets(value).slice(0, 500) || undefined;
}

function taskDiagnostic(task: MemoryTask): MemoryTask {
	return { ...task, range: { ...task.range } } as MemoryTask;
}

export function buildWorkflowDiagnostics(input: WorkflowDiagnosticsInput): WorkflowDiagnostics {
	const scheduler = {
		state: input.scheduler?.state ?? "accepting",
		tasks: (input.scheduler?.tasks ?? []).slice(0, MAX_TASKS).map(taskDiagnostic),
	};
	const latestJob = input.latestJob ? {
		...input.latestJob,
		...(input.latestJob.errorMessage ? { errorMessage: redacted(input.latestJob.errorMessage) } : {}),
	} : undefined;
	const latestAttempts = (input.latestAttempts ?? []).slice(-MAX_ATTEMPTS).map((attempt) => ({
		...attempt,
		...(attempt.errorMessage ? { errorMessage: redacted(attempt.errorMessage) } : {}),
	}));
	const capsules = (input.capsules ?? [])
		.filter((capsule) => capsule.status === "failed" || capsule.memoryCoverage === "pending")
		.slice(0, MAX_CAPSULES)
		.map((capsule): WorkflowCapsuleDiagnostic => ({
			id: capsule.id,
			status: capsule.status,
			reason: capsule.reason,
			memoryCoverage: capsule.memoryCoverage,
			startEntryId: capsule.startEntryId,
			endEntryId: capsule.endEntryId,
			...(capsule.errorCategory ? { errorCategory: capsule.errorCategory } : {}),
			...(capsule.errorMessage ? { errorMessage: redacted(capsule.errorMessage) } : {}),
		}));
	const actionableReasons: string[] = [];
	if (latestJob?.status === "failed") actionableReasons.push("extraction-failed");
	if (latestAttempts.some((attempt) => attempt.status === "interrupted")) actionableReasons.push("attempt-interrupted");
	if (capsules.some((capsule) => capsule.status === "failed")) actionableReasons.push("capsule-failed");
	if (capsules.some((capsule) => capsule.memoryCoverage === "pending")) actionableReasons.push("emergency-memory-pending");
	if (input.fallback?.code) actionableReasons.push(input.fallback.code);
	return deepFreeze({
		scheduler,
		...(input.progress ? { progress: { ...input.progress } } : {}),
		...(latestJob ? { latestJob } : {}),
		latestAttempts,
		capsules,
		...(input.fallback ? { fallback: { ...input.fallback } } : {}),
		activeCount: input.activeCount,
		candidateCount: input.candidateCount,
		actionableReasons,
	});
}
