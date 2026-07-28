import { extractionRunLabel, type ManagerListRow, MEMORY_FILTERS, type MemoryFilter } from "./memory-manager-model.ts";
import type {
	ExtractionRun,
	MemoryCandidate,
	MemoryRecord,
	MemoryRecoveryOperation,
	MemoryScope,
} from "./memory-store.ts";
import { MEMORY_TOKEN_BUDGET_OPTIONS, type MemoryTokenBudget } from "./retrieval.ts";

export function escapeMemoryMarkdown(value: string): string {
	return value.replaceAll("\\", "\\\\").replace(/([`*_{}[\]()#+.!|>-])/g, "\\$1");
}

export function memorySummary(content: string, maxLength = 72): string {
	const normalized = content.replace(/\s+/g, " ").trim();
	return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

export function memoryScopeLabel(scope: MemoryScope): string {
	return scope === "project" ? "当前项目" : "全局";
}

function candidateLine(candidate: MemoryCandidate): string {
	const occurrenceCount = candidate.occurrences?.length ?? 1;
	const repeated = occurrenceCount > 1 ? ` · 重复出现 ${occurrenceCount} 次` : "";
	return `✦ [${candidate.proposedScope === "project" ? "项目" : "全局"}] ${escapeMemoryMarkdown(memorySummary(candidate.content))}${repeated}`;
}

function memoryLine(row: Extract<ManagerListRow, { kind: "memory" }>): string {
	const memory = row.item.memory;
	const icon =
		memory.pinned && memory.status === "active"
			? "📌"
			: memory.status === "disabled"
				? "○"
				: memory.status === "superseded"
					? "↺"
					: "●";
	return `${icon} ${escapeMemoryMarkdown(memorySummary(memory.content))}`;
}

export interface ManagerListMarkdownInput {
	rows: ManagerListRow[];
	selectedIndex: number;
	projectCount: number;
	globalCount: number;
	pendingCount: number;
	autoCaptureEnabled: boolean;
	tokenBudget: MemoryTokenBudget;
	latestRun?: ExtractionRun;
	filter: MemoryFilter;
	query: string;
	globalError?: string;
	recoveryCount?: number;
	totalItemCount: number;
}

export function managerListMarkdown(input: ManagerListMarkdownInput): string {
	const lines = ["# Memory", "", "保存 Agent 以后需要记住的信息。", ""];
	lines.push(`**回答摘要：** ${input.autoCaptureEnabled ? "开启" : "关闭"} · 按 \`T\` 切换`, "");
	const budget = MEMORY_TOKEN_BUDGET_OPTIONS.find((option) => option.value === input.tokenBudget)!;
	lines.push(`**记忆预算：** ${budget.label} · ${budget.value.toLocaleString()} token · 按 \`B\` 切换`, "");
	if (input.latestRun && input.latestRun.status !== "failed") {
		lines.push(`_最近处理：${escapeMemoryMarkdown(extractionRunLabel(input.latestRun))}_`, "");
	}
	if (input.query) lines.push(`**搜索：** ${escapeMemoryMarkdown(input.query)}`, "");
	if (input.filter !== "all") {
		lines.push(`**筛选：** ${MEMORY_FILTERS.find((item) => item.value === input.filter)?.label ?? input.filter}`, "");
	}
	if (input.globalError) lines.push(`> ⚠ 全局记忆不可用：${escapeMemoryMarkdown(input.globalError)}`, "");
	if (input.recoveryCount) lines.push(`> ⚠ 有 ${input.recoveryCount} 个跨库操作需要恢复处理`, "");

	if (input.rows.length === 0) {
		if (input.totalItemCount === 0 && input.pendingCount === 0) {
			lines.push("这里还没有记忆。", "", "> 按 `A` 手动添加；最近回答的摘要也会出现在这里。", "");
		} else {
			lines.push("没有符合当前搜索或筛选条件的内容。", "", "> 按 `Esc` 清除当前视图条件。", "");
		}
		return lines.join("\n");
	}

	const visibleStart = Math.max(0, Math.min(input.selectedIndex - 6, Math.max(0, input.rows.length - 12)));
	const visible = input.rows.slice(visibleStart, visibleStart + 12);
	const groups: Array<{ title: string; rows: ManagerListRow[] }> = [
		{ title: "恢复", rows: visible.filter((row) => row.kind === "recovery") },
		{ title: "诊断", rows: visible.filter((row) => row.kind === "diagnostic") },
		{ title: `最近回答 · 待确认 ${input.pendingCount}`, rows: visible.filter((row) => row.kind === "candidate") },
		{
			title: `当前项目 · ${input.projectCount}`,
			rows: visible.filter((row) => row.kind === "memory" && row.item.memory.scope === "project"),
		},
		{
			title: `全局 · ${input.globalCount}`,
			rows: visible.filter((row) => row.kind === "memory" && row.item.memory.scope === "global"),
		},
	];
	for (const group of groups) {
		if (group.rows.length === 0) continue;
		lines.push(`## ${group.title}`, "");
		for (const row of group.rows) {
			const actualIndex = input.rows.indexOf(row);
			const label =
				row.kind === "recovery"
					? `⚠ 跨库操作待恢复 · ${row.recovery.operationType === "move_memory" ? "移动记忆" : "保存全局候选"}`
					: row.kind === "diagnostic"
						? `⚠ ${extractionRunLabel(row.run)}`
						: row.kind === "candidate"
							? candidateLine(row.candidate)
							: memoryLine(row);
			lines.push(actualIndex === input.selectedIndex ? `> **${label}**` : `- ${label}`);
		}
		lines.push("");
	}
	if (input.rows.length > visible.length) {
		lines.push(`_显示 ${visibleStart + 1}–${visibleStart + visible.length} / ${input.rows.length}_`);
	}
	return lines.join("\n");
}

export function recoveryMarkdown(recovery: MemoryRecoveryOperation | undefined, actionIndex: number): string {
	if (!recovery) return "# 恢复跨库操作\n\n这条恢复记录已经不存在。按 `Esc` 返回。";
	const actions = ["自动恢复", "返回列表"];
	const lines = [
		"# 恢复跨库操作",
		"",
		`- **操作：** ${recovery.operationType === "move_memory" ? "移动记忆" : "保存全局候选"}`,
		`- **源端：** ${memoryScopeLabel(recovery.sourceScope)} · \`${recovery.sourceId}\``,
		`- **目标端：** ${memoryScopeLabel(recovery.destinationScope)} · ${recovery.destinationId ? `\`${recovery.destinationId}\`` : "尚未创建"}`,
		`- **失败时间：** ${new Date(recovery.createdAt).toLocaleString()}`,
		`- **已完成步骤：** ${recovery.steps.map(escapeMemoryMarkdown).join(" → ")}`,
		"",
		`> ${escapeMemoryMarkdown(recovery.errorMessage)}`,
		"",
		"自动恢复会先检查两端的实际状态，再完成源端标记或删除未完成的目标副本。可重复执行。",
		"",
	];
	for (const [index, action] of actions.entries()) {
		lines.push(index === actionIndex ? `> **${action}**` : `- ${action}`);
	}
	return lines.join("\n");
}

export function candidateReviewMarkdown(
	candidate: MemoryCandidate | undefined,
	actionIndex: number,
	relatedContent?: string,
): string {
	if (!candidate) return "# 待确认记忆\n\n这条建议已经不存在。按 `Esc` 返回。";
	const actions = [
		"接受并保存",
		"编辑内容",
		candidate.proposedScope === "project" ? "改为全局" : "改为当前项目",
		"修改类型",
		"删除候选",
		"返回列表",
	];
	const lines = [
		candidate.proposedAction === "supersede" ? "# 待确认替代" : "# 待确认记忆",
		"",
		candidate.content,
		"",
		`- **范围：** ${memoryScopeLabel(candidate.proposedScope)}`,
		`- **类型：** ${candidate.proposedType}`,
		`- **置信度：** ${Math.round(candidate.confidence * 100)}%`,
		`- **建议原因：** ${escapeMemoryMarkdown(candidate.rationale || "未提供")}`,
		`- **来源时间：** ${new Date(candidate.sourceResponseTimestamp ?? candidate.createdAt).toLocaleString()}`,
		"",
		`## 来源 · ${candidate.occurrences?.length || 1} 次`,
		"",
	];
	for (const occurrence of candidate.occurrences?.slice(0, 5) ?? []) {
		lines.push(
			`### ${new Date(occurrence.sourceResponseTimestamp ?? occurrence.createdAt).toLocaleString()}`,
			"",
			occurrence.sourceExcerpt.split("\n").slice(0, 4).join("\n"),
			"",
		);
	}
	if (candidate.relatedMemoryId) {
		lines.push(
			`_相关记忆：${escapeMemoryMarkdown(memorySummary(relatedContent ?? candidate.relatedMemoryId))} · 相似度 ${Math.round((candidate.similarity ?? 0) * 100)}%_`,
			"",
		);
	}
	for (const [index, action] of actions.entries())
		lines.push(index === actionIndex ? `> **${action}**` : `- ${action}`);
	return lines.join("\n");
}

export function queuedCandidateReviewMarkdown(
	candidate: MemoryCandidate | undefined,
	actionIndex: number,
	position: number,
	total: number,
): string {
	if (!candidate) return `# 确认记忆 · ${Math.min(position + 1, total)}/${total}\n\n这条建议已经不存在。`;
	const actions = ["保存到当前项目", "保存到全局", "编辑后保存", "跳过这一条", "返回选择"];
	const lines = [
		`# 确认记忆 · ${position + 1}/${total}`,
		"",
		candidate.content,
		"",
		`- **建议范围：** ${memoryScopeLabel(candidate.proposedScope)}`,
		`- **建议原因：** ${escapeMemoryMarkdown(candidate.rationale || "未提供")}`,
		`- **来源时间：** ${new Date(candidate.sourceResponseTimestamp ?? candidate.createdAt).toLocaleString()}`,
		"",
	];
	for (const [index, action] of actions.entries())
		lines.push(index === actionIndex ? `> **${action}**` : `- ${action}`);
	return lines.join("\n");
}

export function recentSuggestionPickerMarkdown(
	candidates: MemoryCandidate[],
	selectedIndex: number,
	checkedIds: ReadonlySet<string>,
): string {
	const lines = ["# 添加记忆", "", "从最近回答中选择，也可以手动添加。", "", "## 最近回答摘要", ""];
	for (const [index, candidate] of candidates.entries()) {
		const checked = checkedIds.has(candidate.id) ? "x" : " ";
		const row = `[${checked}] ${escapeMemoryMarkdown(memorySummary(candidate.content))}`;
		lines.push(index === selectedIndex ? `> **${row}**` : `- ${row}`);
	}
	lines.push("", "## 其他方式", "");
	const manualIndex = candidates.length;
	lines.push(manualIndex === selectedIndex ? "> **＋ 手动输入一条记忆**" : "- ＋ 手动输入一条记忆");
	return lines.join("\n");
}

export function replacementPickerMarkdown(memories: MemoryRecord[], selectedIndex: number): string {
	const lines = ["# 选择替代记忆", "", "选择一条已启用记忆作为替代内容。原记忆会停止生效。", ""];
	if (memories.length === 0) {
		lines.push("没有可用的替代记忆。", "", "按 `Esc` 返回上一页。");
		return lines.join("\n");
	}
	for (const [index, memory] of memories.entries()) {
		const row = `[${memoryScopeLabel(memory.scope)}] ${escapeMemoryMarkdown(memorySummary(memory.content))}`;
		lines.push(index === selectedIndex ? `> **${row}**` : `- ${row}`);
	}
	return lines.join("\n");
}

export function tokenBudgetMarkdown(tokenBudget: MemoryTokenBudget, selectedIndex: number): string {
	const lines = ["# 选择记忆预算", "", "预算限制每轮注入项目和全局记忆的总量。", ""];
	for (const [index, option] of MEMORY_TOKEN_BUDGET_OPTIONS.entries()) {
		const label = `${option.label} · ${option.value.toLocaleString()} token · ${option.description}`;
		const selected = option.value === tokenBudget ? "✓ " : "";
		lines.push(index === selectedIndex ? `> **${selected}${label}**` : `- ${selected}${label}`);
	}
	return lines.join("\n");
}

export function extractionDiagnosticMarkdown(run?: ExtractionRun): string {
	if (!run) return "# 摘要诊断\n\n诊断记录已经不存在。";
	return [
		"# 摘要诊断",
		"",
		`- **状态：** ${extractionRunLabel(run)}`,
		`- **方式：** ${run.generationMode === "inline" ? "随回答生成" : "手动提炼"}`,
		`- **模型：** ${run.modelProvider && run.modelId ? `${run.modelProvider}/${run.modelId}` : "未知"}`,
		`- **时间：** ${new Date(run.completedAt ?? run.createdAt).toLocaleString()}`,
		"",
		run.errorMessage ? `> ${escapeMemoryMarkdown(run.errorMessage)}` : "没有更多错误信息。",
		"",
		"可运行 `/memory extract` 重新提炼最近一轮对话。",
	].join("\n");
}
