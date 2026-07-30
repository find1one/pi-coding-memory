export const MEMORY_TASK_TYPES = ["extraction", "capsule", "skip"] as const;
export const MEMORY_TASK_STATUSES = [
	"queued",
	"running",
	"waiting-for-confirmation",
	"completed",
	"failed",
	"cancelled",
] as const;

export type MemoryTaskStatus = (typeof MEMORY_TASK_STATUSES)[number];

export interface TaskRangeRef {
	readonly sessionId: string;
	readonly branchId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
}

export interface ExtractionTask {
	readonly id: string;
	readonly type: "extraction";
	readonly status: MemoryTaskStatus;
	readonly range: TaskRangeRef;
	readonly mode: "automatic" | "manual-review";
	readonly trigger: "periodic" | "manual" | "capsule-barrier" | "recovery";
}

export interface CapsuleTask {
	readonly id: string;
	readonly type: "capsule";
	readonly status: MemoryTaskStatus;
	readonly range: TaskRangeRef;
	readonly reason: "agent" | "context-pressure" | "manual";
	readonly waitingForExtractionTaskId?: string;
}

export interface SkipTask {
	readonly id: string;
	readonly type: "skip";
	readonly status: MemoryTaskStatus;
	readonly range: TaskRangeRef;
	readonly confirmedByUser: boolean;
}

export type MemoryTask = ExtractionTask | CapsuleTask | SkipTask;
