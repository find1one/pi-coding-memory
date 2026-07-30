import type {
	MemoryCandidate,
	MemoryRecord,
	MemoryRecoveryOperation,
	MemoryScope,
} from "./memory-store.ts";
import type { MemoryListItem } from "./scoped-memory-store.ts";
import type { MemoryAssistantTranscriptEntry } from "./management/memory-assistant.ts";
import type { WorkflowDiagnostics } from "./workflow/workflow-diagnostics.ts";
import type { ExtractionHistoryItem } from "./extraction/extraction-history.ts";
import type { ExtractionJob } from "./storage/extraction-store.ts";

export type MemoryFilter = "all" | "pending" | "project" | "global" | "pinned" | "disabled" | "superseded" | "session";

export type ManagerListRow =
	| { kind: "history"; key: "workflow:history"; latest: ExtractionHistoryItem }
	| { kind: "recovery"; key: `recovery:${string}`; recovery: MemoryRecoveryOperation }
	| { kind: "diagnostic"; key: "workflow:latest"; diagnostics: MemoryWorkflowDiagnostics }
	| { kind: "candidate"; key: `candidate:${string}`; candidate: MemoryCandidate }
	| { kind: "memory"; key: `${MemoryScope}:${string}`; item: MemoryListItem };

export const MEMORY_FILTERS: Array<{ value: MemoryFilter; label: string }> = [
	{ value: "all", label: "全部" },
	{ value: "pending", label: "待确认" },
	{ value: "project", label: "当前项目" },
	{ value: "global", label: "全局" },
	{ value: "pinned", label: "已固定" },
	{ value: "disabled", label: "已禁用" },
	{ value: "superseded", label: "已替代" },
	{ value: "session", label: "本轮使用过" },
];

export function memoryRowKey(memory: Pick<MemoryRecord, "scope" | "id">): `${MemoryScope}:${string}` {
	return `${memory.scope}:${memory.id}`;
}

export function candidateRowKey(candidate: Pick<MemoryCandidate, "id">): `candidate:${string}` {
	return `candidate:${candidate.id}`;
}

export function replacementMemoryOptions(
	items: MemoryListItem[],
	source?: Pick<MemoryRecord, "id" | "scope">,
): MemoryRecord[] {
	if (!source) return [];
	return items
		.map((item) => item.memory)
		.filter((memory) => memory.status === "active" && !(memory.scope === source.scope && memory.id === source.id));
}

export type MemoryWorkflowDiagnostics = WorkflowDiagnostics;

export function isActionableWorkflow(diagnostics?: MemoryWorkflowDiagnostics): diagnostics is MemoryWorkflowDiagnostics {
	return (diagnostics?.actionableReasons?.length ?? 0) > 0 || diagnostics?.latestJob?.status === "failed";
}

function candidateMatches(candidate: MemoryCandidate, query: string): boolean {
	const terms = [candidate.content, candidate.proposedType, candidate.rationale].join("\n").toLocaleLowerCase();
	return terms.includes(query);
}

export interface BuildManagerRowsInput {
	items: MemoryListItem[];
	candidates: MemoryCandidate[];
	recoveries?: MemoryRecoveryOperation[];
	diagnostics?: MemoryWorkflowDiagnostics;
	history?: readonly ExtractionHistoryItem[];
	filter: MemoryFilter;
	query: string;
	ftsMemoryKeys?: ReadonlySet<string>;
}

export function buildManagerRows(input: BuildManagerRowsInput): ManagerListRow[] {
	const query = input.query.trim().toLocaleLowerCase();
	const candidates = input.candidates.filter((candidate) => {
		if (
			input.filter === "pinned" ||
			input.filter === "disabled" ||
			input.filter === "superseded" ||
			input.filter === "session"
		)
			return false;
		if (input.filter === "project" || input.filter === "global") {
			if (candidate.proposedScope !== input.filter) return false;
		}
		return !query || candidateMatches(candidate, query);
	});
	const memories = input.items.filter((item) => {
		const memory = item.memory;
		if (input.filter === "pending") return false;
		if ((input.filter === "project" || input.filter === "global") && memory.scope !== input.filter) return false;
		if (input.filter === "pinned" && !memory.pinned) return false;
		if ((input.filter === "disabled" || input.filter === "superseded") && memory.status !== input.filter)
			return false;
		if (input.filter === "session" && !item.usedInSession) return false;
		return (
			!query ||
			memory.content.toLocaleLowerCase().includes(query) ||
			Boolean(input.ftsMemoryKeys?.has(memoryRowKey(memory)))
		);
	});

	const rows: ManagerListRow[] = [];
	if (input.filter === "all" && !query) {
		rows.push(
			...(input.recoveries ?? []).map((recovery) => ({
				kind: "recovery" as const,
				key: `recovery:${recovery.id}` as const,
				recovery,
			})),
		);
		const latest = input.history?.[0];
		if (latest) rows.push({ kind: "history", key: "workflow:history", latest });
	}
	const historyCoversDiagnostic = input.history?.[0]?.job.id === input.diagnostics?.latestJob?.id;
	if (isActionableWorkflow(input.diagnostics) && !historyCoversDiagnostic && input.filter === "all" && !query) {
		rows.push({ kind: "diagnostic", key: "workflow:latest", diagnostics: input.diagnostics });
	}
	rows.push(
		...candidates.map((candidate) => ({ kind: "candidate" as const, key: candidateRowKey(candidate), candidate })),
	);
	rows.push(...memories.map((item) => ({ kind: "memory" as const, key: memoryRowKey(item.memory), item })));
	return rows;
}

export function resolveSelectedIndex(rows: ManagerListRow[], selectedKey?: string): number {
	if (rows.length === 0) return 0;
	const index = selectedKey ? rows.findIndex((row) => row.key === selectedKey) : -1;
	return index >= 0 ? index : 0;
}

export function selectedKeyAfterRemoval(rowsBefore: ManagerListRow[], removedKey: string): string | undefined {
	const index = rowsBefore.findIndex((row) => row.key === removedKey);
	if (index < 0) return rowsBefore[0]?.key;
	return rowsBefore[index + 1]?.key ?? rowsBefore[index - 1]?.key;
}

export function extractionJobLabel(job: ExtractionJob): string {
	if (job.status === "committed") return job.pipelineVersion === "memory-skip-v1" ? "已确认 Skip" : "整理已提交";
	if (job.status === "generated") return "等待原子提交";
	if (job.status === "running") return "整理中";
	if (job.status === "failed") return "整理失败 · 按 Enter 查看原因";
	return "等待整理";
}

export function managerFooter(width: number): string[] {
	if (width >= 96) {
		return ["↑↓ 选择 · Enter 查看 · C 对话 · A 添加/审核 · / 搜索 · F 筛选 · T 自动整理 · B 预算 · ? 帮助 · Esc 关闭"];
	}
	if (width >= 64) return ["↑↓/Enter 导航 · C 对话 · A 添加/审核 · F 筛选", "T 自动整理 · B 预算 · ? 帮助 · Esc 关闭"];
	return ["↑↓ 选择 · Enter 打开 · C 对话", "Esc 返回 · B 预算 · ? 帮助"];
}

export function visibleMemoryAssistantTranscript(
	entries: readonly MemoryAssistantTranscriptEntry[],
	limit = 12,
): readonly MemoryAssistantTranscriptEntry[] {
	if (!Number.isInteger(limit) || limit <= 0) throw new TypeError("Transcript limit must be a positive integer");
	return entries.slice(-limit);
}
