import type {
	ExtractionRun,
	MemoryCandidate,
	MemoryRecord,
	MemoryRecoveryOperation,
	MemoryScope,
} from "./memory-store.ts";
import type { MemoryListItem } from "./scoped-memory-store.ts";

export type MemoryFilter = "all" | "pending" | "project" | "global" | "pinned" | "disabled" | "superseded" | "session";

export type ManagerListRow =
	| { kind: "recovery"; key: `recovery:${string}`; recovery: MemoryRecoveryOperation }
	| { kind: "diagnostic"; key: "capture:latest"; run: ExtractionRun }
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

export function isActionableRun(run?: ExtractionRun): run is ExtractionRun {
	return Boolean(
		run &&
			(run.status === "failed" ||
				run.captureStatus === "missing" ||
				run.captureStatus === "invalid" ||
				run.captureStatus === "truncated"),
	);
}

function candidateMatches(candidate: MemoryCandidate, query: string): boolean {
	const terms = [candidate.content, candidate.proposedType, candidate.rationale].join("\n").toLocaleLowerCase();
	return terms.includes(query);
}

export interface BuildManagerRowsInput {
	items: MemoryListItem[];
	candidates: MemoryCandidate[];
	recoveries?: MemoryRecoveryOperation[];
	latestRun?: ExtractionRun;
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
	}
	if (isActionableRun(input.latestRun) && input.filter === "all" && !query) {
		rows.push({ kind: "diagnostic", key: "capture:latest", run: input.latestRun });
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

export function extractionRunLabel(run: ExtractionRun): string {
	if (run.generationMode === "inline") {
		if (run.captureStatus === "missing" || run.captureStatus === "invalid" || run.captureStatus === "truncated") {
			if (run.status === "completed") return `回答摘要缺失 · 已自动补提炼 ${run.candidateCount} 条`;
			if (run.status === "failed") return "自动补提炼失败 · 按 Enter 查看";
			return "摘要未生成 · 正在自动补提炼";
		}
		if (run.status === "completed") return `已完成 · 生成 ${run.candidateCount} 条建议`;
	}
	if (run.status === "completed") return `已完成 · 生成 ${run.candidateCount} 条候选`;
	if (run.status === "gated") return "旧版本记录 · 曾被价值门控跳过";
	if (run.status === "skipped") return "已跳过 · 当前条件不允许提炼";
	if (run.status === "running") return "提炼中";
	if (run.status === "failed") return "提炼失败 · 按 Enter 查看原因";
	return "已取消";
}

export function managerFooter(width: number): string[] {
	if (width >= 96) {
		return ["↑↓ 选择 · Enter 查看 · A 最近回答 · / 搜索 · F 筛选 · T 摘要 · B 预算 · ? 帮助 · Esc 关闭"];
	}
	if (width >= 64) return ["↑↓/Enter 导航 · A 最近回答 · F 筛选", "T 摘要 · B 预算 · ? 帮助 · Esc 关闭"];
	return ["↑↓ 选择 · Enter 打开 · Esc 返回", "B 预算 · ? 使用帮助"];
}
