import type { ExtractionTask, MemoryTask, TaskRangeRef } from "../domain/task-types.ts";

export interface ScheduledTaskResult {
	readonly taskId: string;
	readonly status: "completed" | "failed" | "cancelled";
	readonly code?: string;
}

export interface SchedulerTaskControl {
	readonly signal: AbortSignal;
	readonly candidateOnlyRanges: () => readonly TaskRangeRef[];
	readonly enterCommitGate: () => void;
	readonly leaveCommitGate: () => void;
}

export type MemoryTaskExecutor = (task: MemoryTask, control: SchedulerTaskControl) => Promise<ScheduledTaskResult>;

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
	private shuttingDown = false;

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
		if (this.shuttingDown) {
			const result = Promise.resolve({ taskId: task.id, status: "cancelled" as const });
			this.promisesById.set(task.id, result);
			return result;
		}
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
			if (barrierId && this.resultsById.get(barrierId)?.status !== "completed") {
				return { taskId: record.task.id, status: "failed", code: "extraction-barrier-not-completed" };
			}
			return { taskId: record.task.id, status: "completed", code: "unsupported-until-stage-3" };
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

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		for (const record of [...this.queue]) this.cancel(record.task.id);
		if (this.current && this.current.commitDepth === 0) {
			this.current.controller.abort(new Error("Memory task scheduler shutdown"));
		}
		await this.draining;
	}

	snapshot(): readonly MemoryTask[] {
		return Object.freeze([
			...(this.current ? [this.current.task] : []),
			...this.queue.filter((record) => record.state !== "done").map((record) => record.task),
	]);
	}
}
