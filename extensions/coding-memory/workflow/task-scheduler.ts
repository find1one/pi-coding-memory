import type { ExtractionTask, MemoryTask, TaskRangeRef } from "../domain/task-types.ts";
import type { ExtractionProgress } from "../domain/extraction-progress.ts";
import type { SessionBranchIndex } from "../domain/session-turns.ts";
import type { ExtractionJob } from "../storage/extraction-store.ts";

export type RecoveryTaskErrorCode = "identity-mismatch" | "cursor-crossing-job" | "stale-job-range";

export class RecoveryTaskError extends Error {
	readonly code: RecoveryTaskErrorCode;

	constructor(code: RecoveryTaskErrorCode, message: string) {
		super(message);
		this.name = "RecoveryTaskError";
		this.code = code;
	}
}

export function rebuildExtractionTasks(input: {
	readonly branch: SessionBranchIndex;
	readonly progress: ExtractionProgress;
	readonly jobs: readonly ExtractionJob[];
}): readonly ExtractionTask[] {
	if (input.branch.sessionId !== input.progress.sessionId || input.branch.branchId !== input.progress.branchId) {
		throw new RecoveryTaskError("identity-mismatch", "Recovery branch and Progress identity do not match");
	}
	const pending: ExtractionTask[] = [];
	for (const job of input.jobs) {
		if (job.status === "committed" || job.sessionId !== input.branch.sessionId || job.branchId !== input.branch.branchId) continue;
		if (job.endSequence <= input.progress.processedThroughSequence) continue;
		if (job.startSequence <= input.progress.processedThroughSequence) {
			throw new RecoveryTaskError("cursor-crossing-job", `Recoverable Job ${job.id} crosses the current cursor`);
		}
		if (input.branch.entries[job.startSequence]?.entryId !== job.startEntryId ||
			input.branch.entries[job.endSequence]?.entryId !== job.endEntryId) {
			throw new RecoveryTaskError("stale-job-range", `Recoverable Job ${job.id} no longer matches the current branch`);
		}
		const current = pending.at(-1);
		if (current && current.mode === job.mode && job.startSequence <= current.range.endSequence) {
			const startsEarlier = job.startSequence < current.range.startSequence;
			const endsLater = job.endSequence > current.range.endSequence;
			pending[pending.length - 1] = Object.freeze({
				...current,
				range: Object.freeze({
					...current.range,
					startEntryId: startsEarlier ? job.startEntryId : current.range.startEntryId,
					endEntryId: endsLater ? job.endEntryId : current.range.endEntryId,
					startSequence: Math.min(current.range.startSequence, job.startSequence),
					endSequence: Math.max(current.range.endSequence, job.endSequence),
				}),
			});
			continue;
		}
		pending.push(Object.freeze({
			id: `recovery:${job.id}`,
			type: "extraction",
			status: "queued",
			mode: job.mode,
			trigger: "recovery",
			range: Object.freeze({
				sessionId: job.sessionId, branchId: job.branchId,
				startEntryId: job.startEntryId, endEntryId: job.endEntryId,
				startSequence: job.startSequence, endSequence: job.endSequence,
			}),
		}));
	}
	return Object.freeze(pending);
}

export interface ScheduledTaskResult {
	readonly taskId: string;
	readonly status: "completed" | "failed" | "cancelled";
	readonly code?: string;
	readonly committedJobIds?: readonly string[];
	readonly operationCount?: number;
}

export interface SchedulerTaskControl {
	readonly signal: AbortSignal;
	readonly candidateOnlyRanges: () => readonly TaskRangeRef[];
	readonly enterCommitGate: () => void;
	readonly leaveCommitGate: () => void;
}

export type MemoryTaskExecutor = (task: MemoryTask, control: SchedulerTaskControl) => Promise<ScheduledTaskResult>;
export type SchedulerLifecycleState = "accepting" | "shutting-down" | "closed";

export interface SchedulerLifecycleSnapshot {
	readonly state: SchedulerLifecycleState;
	readonly tasks: readonly MemoryTask[];
}

interface ScheduledRecord {
	task: MemoryTask;
	readonly controller: AbortController;
	readonly candidateOnly: TaskRangeRef[];
	readonly aliases: Set<string>;
	readonly promise: Promise<ScheduledTaskResult>;
	resolve: (result: ScheduledTaskResult) => void;
	state: "queued" | "running" | "done";
	commitDepth: number;
}

function overlaps(left: TaskRangeRef, right: TaskRangeRef): boolean {
	return left.sessionId === right.sessionId && left.branchId === right.branchId &&
		left.startSequence <= right.endSequence && right.startSequence <= left.endSequence;
}

function unionRange(left: TaskRangeRef, right: TaskRangeRef): TaskRangeRef {
	const start = left.startSequence <= right.startSequence ? left : right;
	const end = left.endSequence >= right.endSequence ? left : right;
	return Object.freeze({
		sessionId: left.sessionId,
		branchId: left.branchId,
		startEntryId: start.startEntryId,
		endEntryId: end.endEntryId,
		startSequence: Math.min(left.startSequence, right.startSequence),
		endSequence: Math.max(left.endSequence, right.endSequence),
	});
}

function extractionWith(task: ExtractionTask, update: Partial<ExtractionTask>): ExtractionTask {
	return Object.freeze({ ...task, ...update });
}

function normalizedRange(range: TaskRangeRef): TaskRangeRef {
	return Object.freeze({ ...range });
}

export class MemoryTaskScheduler {
	private readonly execute: MemoryTaskExecutor;
	private readonly queue: ScheduledRecord[] = [];
	private readonly recordsById = new Map<string, ScheduledRecord>();
	private readonly promisesById = new Map<string, Promise<ScheduledTaskResult>>();
	private readonly resultsById = new Map<string, ScheduledTaskResult>();
	private current?: ScheduledRecord;
	private draining?: Promise<void>;
	private lifecycle: SchedulerLifecycleState = "accepting";
	private shutdownPromise?: Promise<void>;

	constructor(execute: MemoryTaskExecutor) {
		this.execute = execute;
	}

	private newRecord(task: MemoryTask): ScheduledRecord {
		let resolve!: (result: ScheduledTaskResult) => void;
		const promise = new Promise<ScheduledTaskResult>((done) => { resolve = done; });
		return {
			task: Object.freeze({ ...task, range: normalizedRange(task.range) }) as MemoryTask,
			controller: new AbortController(),
			candidateOnly: [],
			aliases: new Set([task.id]),
			promise,
			resolve,
			state: "queued",
			commitDepth: 0,
		};
	}

	private alias(record: ScheduledRecord, id: string): Promise<ScheduledTaskResult> {
		record.aliases.add(id);
		this.recordsById.set(id, record);
		this.promisesById.set(id, record.promise);
		return record.promise;
	}

	private addCandidateOnly(record: ScheduledRecord, range: TaskRangeRef): void {
		if (!record.candidateOnly.some((item) =>
			item.sessionId === range.sessionId && item.branchId === range.branchId &&
			item.startSequence === range.startSequence && item.endSequence === range.endSequence)) {
			record.candidateOnly.push(normalizedRange(range));
		}
	}

	private mergeExtraction(task: ExtractionTask): ScheduledRecord | undefined {
		for (const record of [this.current, ...this.queue]) {
			if (!record || record.task.type !== "extraction" || !overlaps(record.task.range, task.range)) continue;
			if (record.task.mode === task.mode) {
				if (record.state !== "queued") continue;
				record.task = extractionWith(record.task, { range: unionRange(record.task.range, task.range) });
				return record;
			}
			if (record.task.mode === "automatic" && task.mode === "manual-review") {
				if (record.state === "running" &&
					(task.range.startSequence < record.task.range.startSequence || task.range.endSequence > record.task.range.endSequence)) continue;
				this.addCandidateOnly(record, task.range);
				if (record.state === "queued") record.task = extractionWith(record.task, { range: unionRange(record.task.range, task.range) });
				return record;
			}
			if (record.state === "queued" && record.task.mode === "manual-review" && task.mode === "automatic") {
				this.addCandidateOnly(record, record.task.range);
				record.task = extractionWith(record.task, {
					mode: "automatic",
					trigger: task.trigger,
					range: unionRange(record.task.range, task.range),
				});
				return record;
			}
		}
		return undefined;
	}

	enqueue(task: MemoryTask): Promise<ScheduledTaskResult> {
		const known = this.promisesById.get(task.id);
		if (known) return known;
		if (this.lifecycle !== "accepting") throw new Error("Memory task scheduler is shutting down");
		if (task.type === "extraction") {
			const merged = this.mergeExtraction(task);
			if (merged) return this.alias(merged, task.id);
		}
		const record = this.newRecord(task);
		this.queue.push(record);
		this.alias(record, task.id);
		queueMicrotask(() => { void this.drain(); });
		return record.promise;
	}

	cancel(taskId: string): boolean {
		const record = this.recordsById.get(taskId);
		if (!record || record.state === "done") return false;
		if (record.state === "queued") {
			const index = this.queue.indexOf(record);
			if (index >= 0) this.queue.splice(index, 1);
			this.finish(record, { taskId: record.task.id, status: "cancelled" });
			return true;
		}
		if (record.commitDepth > 0) return false;
		record.controller.abort(new Error(`Memory task cancelled: ${taskId}`));
		return true;
	}

	upgradeOverlap(task: ExtractionTask): void {
		if (task.mode === "manual-review") this.mergeExtraction(task);
	}

	private finish(record: ScheduledRecord, result: ScheduledTaskResult): void {
		if (record.state === "done") return;
		record.state = "done";
		for (const alias of record.aliases) {
			this.recordsById.delete(alias);
			this.resultsById.set(alias, { ...result, taskId: alias });
		}
		record.resolve(result);
	}

	private async executeRecord(record: ScheduledRecord): Promise<ScheduledTaskResult> {
		if (record.task.type === "capsule") {
			const barrierId = record.task.waitingForExtractionTaskId;
			const barrier = barrierId ? this.resultsById.get(barrierId) : undefined;
			if (barrierId && (!barrier || (barrier.status !== "completed" && record.task.reason !== "context-pressure"))) {
				return { taskId: record.task.id, status: "failed", code: "extraction-barrier-not-completed" };
			}
		}
		const control: SchedulerTaskControl = {
			signal: record.controller.signal,
			candidateOnlyRanges: () => Object.freeze(record.candidateOnly.map(normalizedRange)),
			enterCommitGate: () => { record.commitDepth += 1; },
			leaveCommitGate: () => { record.commitDepth = Math.max(0, record.commitDepth - 1); },
		};
		return this.execute(record.task, control);
	}

	private drain(): Promise<void> {
		if (this.draining) return this.draining;
		this.draining = (async () => {
			while (this.queue.length > 0) {
				const record = this.queue.shift()!;
				if (record.state === "done") continue;
				this.current = record;
				record.state = "running";
				try {
					const result = await this.executeRecord(record);
					this.finish(record, record.controller.signal.aborted
						? { taskId: record.task.id, status: "cancelled" }
						: result);
				} catch (error) {
					this.finish(record, record.controller.signal.aborted
						? { taskId: record.task.id, status: "cancelled" }
						: { taskId: record.task.id, status: "failed", code: error instanceof Error ? error.message : "task-failed" });
				} finally {
					this.current = undefined;
				}
			}
		})().finally(() => { this.draining = undefined; });
		return this.draining;
	}

	shutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.lifecycle = "shutting-down";
		this.shutdownPromise = (async () => {
			for (const record of [...this.queue]) this.cancel(record.task.id);
			if (this.current && this.current.commitDepth === 0) {
				this.current.controller.abort(new Error("Memory task scheduler shutdown"));
			}
			await this.draining;
			this.lifecycle = "closed";
		})();
		return this.shutdownPromise;
	}

	snapshot(): readonly MemoryTask[] {
		return Object.freeze([
			...(this.current ? [this.current.task] : []),
			...this.queue.filter((record) => record.state !== "done").map((record) => record.task),
	]);
	}

	lifecycleSnapshot(): SchedulerLifecycleSnapshot {
		return Object.freeze({ state: this.lifecycle, tasks: this.snapshot() });
	}
}
