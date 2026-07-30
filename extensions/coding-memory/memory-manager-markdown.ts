import { extractionJobLabel, type ManagerListRow, MEMORY_FILTERS, type MemoryFilter, type MemoryWorkflowDiagnostics, visibleMemoryAssistantTranscript } from "./memory-manager-model.ts";
import type { MemoryAssistantTranscriptEntry } from "./management/memory-assistant.ts";
import type {
	MemoryCandidate,
	MemoryRecord,
	MemoryRecoveryOperation,
	MemoryScope,
} from "./memory-store.ts";
import { MEMORY_TOKEN_BUDGET_OPTIONS, type MemoryTokenBudget } from "./retrieval.ts";
import type { SessionCapsule } from "./storage/capsule-store.ts";
import type { EmergencyAuthorizationRequest } from "./capsule/capsule-runner.ts";
import type {
	ExtractionHistoryItem,
	ExtractionHistoryResult,
} from "./extraction/extraction-history.ts";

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

function extractionModeLabel(item: ExtractionHistoryItem): string {
	if (item.outcome === "skip") return "Skip";
	return item.job.mode === "manual-review" ? "手动" : "自动";
}

function extractionOutcomeLabel(item: ExtractionHistoryItem): string {
	if (item.outcome === "in-progress") return "整理中";
	if (item.outcome === "failed") return `整理失败${item.job.errorCategory ? ` · ${item.job.errorCategory}` : ""}`;
	if (item.outcome === "skip") return "已确认跳过";
	if (item.outcome === "empty") return "空结果 · 0 项";
	const values = [
		["Active", item.counts.active],
		["Candidate", item.counts.candidate],
		["Evidence", item.counts.evidence],
		["Ignored", item.counts.ignored],
		["Rejected", item.counts.rejected],
	] as const;
	return values.filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`).join(" · ");
}

function extractionIcon(item: ExtractionHistoryItem): string {
	if (item.outcome === "in-progress") return "…";
	if (item.outcome === "failed") return "⚠";
	if (item.outcome === "skip") return "↷";
	return "✓";
}

function extractionHistoryLine(item: ExtractionHistoryItem): string {
	return `${extractionIcon(item)} ${extractionModeLabel(item)} · ${item.job.startSequence} → ${item.job.endSequence} · ${extractionOutcomeLabel(item)}`;
}

export interface ManagerListMarkdownInput {
	rows: ManagerListRow[];
	selectedIndex: number;
	projectCount: number;
	globalCount: number;
	pendingCount: number;
	autoExtractionEnabled: boolean;
	tokenBudget: MemoryTokenBudget;
	diagnostics?: MemoryWorkflowDiagnostics;
	filter: MemoryFilter;
	query: string;
	globalError?: string;
	historyError?: string;
	recoveryCount?: number;
	totalItemCount: number;
}

export function managerListMarkdown(input: ManagerListMarkdownInput): string {
	const lines = ["# Memory", "", "保存 Agent 以后需要记住的信息。按 `C` 可与 Memory Assistant 对话。", ""];
	lines.push(`**五回合自动整理：** ${input.autoExtractionEnabled ? "开启" : "关闭"} · 按 \`T\` 切换`, "");
	const budget = MEMORY_TOKEN_BUDGET_OPTIONS.find((option) => option.value === input.tokenBudget)!;
	lines.push(`**记忆预算：** ${budget.label} · ${budget.value.toLocaleString()} token · 按 \`B\` 切换`, "");
	if (input.diagnostics) {
		const { progress, latestJob, activeCount, candidateCount } = input.diagnostics;
		lines.push(
			`**Cursor：** ${progress?.processedThroughEntryId ? `\`${escapeMemoryMarkdown(progress.processedThroughEntryId)}\` · sequence ${progress.processedThroughSequence}` : "尚未推进"}`,
			`**待处理回合：** ${progress?.unprocessedTurnCount ?? 0}`,
			`**Active：** ${activeCount} · **Candidate：** ${candidateCount}`,
			"",
		);
		if (latestJob && latestJob.status !== "failed" && !input.rows.some((row) => row.kind === "history")) {
			lines.push(`_最近处理：${escapeMemoryMarkdown(extractionJobLabel(latestJob))}_`, "");
		}
	}
	if (input.query) lines.push(`**搜索：** ${escapeMemoryMarkdown(input.query)}`, "");
	if (input.filter !== "all") {
		lines.push(`**筛选：** ${MEMORY_FILTERS.find((item) => item.value === input.filter)?.label ?? input.filter}`, "");
	}
	if (input.globalError) lines.push(`> ⚠ 全局记忆不可用：${escapeMemoryMarkdown(input.globalError)}`, "");
	if (input.historyError) lines.push(`> ⚠ 整理历史暂不可用：${escapeMemoryMarkdown(input.historyError)}`, "");
	if (input.recoveryCount) lines.push(`> ⚠ 有 ${input.recoveryCount} 个跨库操作需要恢复处理`, "");

	if (input.rows.length === 0) {
		if (input.totalItemCount === 0 && input.pendingCount === 0) {
			lines.push("这里还没有记忆。", "", "> 按 `A` 手动添加；批量整理产生的候选也会出现在这里。", "");
		} else {
			lines.push("没有符合当前搜索或筛选条件的内容。", "", "> 按 `Esc` 清除当前视图条件。", "");
		}
		return lines.join("\n");
	}

	const visibleStart = Math.max(0, Math.min(input.selectedIndex - 6, Math.max(0, input.rows.length - 12)));
	const visible = input.rows.slice(visibleStart, visibleStart + 12);
	const groups: Array<{ title: string; rows: ManagerListRow[] }> = [
		{ title: "恢复", rows: visible.filter((row) => row.kind === "recovery") },
		{ title: "最近整理", rows: visible.filter((row) => row.kind === "history") },
		{ title: "诊断", rows: visible.filter((row) => row.kind === "diagnostic") },
		{ title: `待确认 Candidate · ${input.pendingCount}`, rows: visible.filter((row) => row.kind === "candidate") },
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
					: row.kind === "history"
						? extractionHistoryLine(row.latest)
					: row.kind === "diagnostic"
						? `⚠ ${extractionJobLabel(row.diagnostics.latestJob!)}`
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

export function extractionHistoryListMarkdown(
	items: readonly ExtractionHistoryItem[],
	selectedIndex: number,
): string {
	const visible = items.slice(0, 20);
	const lines = ["# 整理历史 · 最近 20 次", ""];
	if (visible.length === 0) return [...lines, "还没有可显示的 Session Extraction Job。"].join("\n");
	for (const [index, item] of visible.entries()) {
		const label = escapeMemoryMarkdown(extractionHistoryLine(item));
		lines.push(index === selectedIndex ? `> **${label}**` : `- ${label}`);
		lines.push(`  ${escapeMemoryMarkdown(new Date(item.job.updatedAt).toLocaleString())}`);
	}
	return lines.join("\n");
}

function extractionResultLabel(result: ExtractionHistoryResult): string {
	return result.resultKind === "active" ? "Active" :
		result.resultKind === "candidate" ? "Candidate" :
		result.resultKind === "evidence" ? "Evidence" :
		result.resultKind === "ignored" ? "Ignored" : "Rejected";
}

function extractionStatusLabel(item: ExtractionHistoryItem): string {
	if (item.outcome === "in-progress") return item.job.status === "generated" ? "等待原子提交" : item.job.status === "running" ? "整理中" : "等待整理";
	if (item.outcome === "failed") return "失败";
	if (item.outcome === "skip") return "已确认 Skip";
	return "已提交";
}

export function extractionHistoryDetailMarkdown(
	item: ExtractionHistoryItem | undefined,
	selectedResultIndex: number,
	expandedResultIndex?: number,
): string {
	if (!item) return "# 整理详情\n\n这条 Extraction Job 已不存在。按 `Esc` 返回。";
	const lines = [
		"# 整理详情", "",
		`- **状态：** ${escapeMemoryMarkdown(extractionStatusLabel(item))}`,
		`- **模式：** ${item.job.mode === "manual-review" ? "手动审核" : "自动"}`,
		`- **范围：** sequence ${item.job.startSequence} → ${item.job.endSequence}`,
		`- **时间：** ${escapeMemoryMarkdown(new Date(item.job.updatedAt).toLocaleString())}`,
		"",
		"## Attempt", "",
	];
	if (item.attempts.length === 0) lines.push("没有 LLM Attempt。", "");
	for (const current of item.attempts) {
		const error = current.errorMessage ? ` · ${escapeMemoryMarkdown(current.errorMessage)}` : "";
		lines.push(`- Attempt ${current.attemptNumber} · ${escapeMemoryMarkdown(current.status)}${error}`);
	}
	lines.push(
		"", "## 结果", "",
		`Active ${item.counts.active} · Candidate ${item.counts.candidate} · Evidence ${item.counts.evidence}`,
		`Ignored ${item.counts.ignored} · Rejected ${item.counts.rejected}`,
		"",
	);
	if (item.outcome === "in-progress") lines.push("整理仍在进行；尚未提交的 proposal 不会显示。");
	else if (item.outcome === "failed") {
		lines.push(`> ${escapeMemoryMarkdown(item.job.errorMessage ?? item.job.errorCategory ?? "Extraction 失败")}`);
	} else if (item.outcome === "skip") lines.push("该范围已由用户确认跳过，未保存 Session 正文。");
	else if (item.outcome === "empty") lines.push("Memory LLM 未提出适合长期保存的内容。");
	for (const [index, result] of item.results.entries()) {
		const scope = result.artifactScope ? ` · ${result.artifactScope}` : "";
		const label = `${extractionResultLabel(result)}${scope}`;
		lines.push(index === selectedResultIndex ? `> **${escapeMemoryMarkdown(label)}**` : `- ${escapeMemoryMarkdown(label)}`);
		lines.push(`  ${escapeMemoryMarkdown(result.preview)}`);
		if (result.artifactId && !result.artifactAvailable) lines.push("  _Artifact 已不存在_");
		if (result.resultKind === "ignored" || result.resultKind === "rejected") {
			lines.push("  _未通过本地 Policy 或 typed-operation 校验_");
			if (expandedResultIndex === index) {
				lines.push(`  - Operation: \`${escapeMemoryMarkdown(result.operationType)}\` · index ${result.proposalIndex}`);
				lines.push(`  - Evidence Entry IDs: ${result.evidenceEntryIds.length > 0 ? result.evidenceEntryIds.map((id) => `\`${escapeMemoryMarkdown(id)}\``).join(", ") : "无"}`);
			}
		}
	}
	return lines.join("\n");
}

export function extractionHistoryResultActions(result: ExtractionHistoryResult): readonly string[] {
	const actions: string[] = [];
	if (result.recoverability === "direct-candidate") actions.push("转为 Candidate");
	else if (result.recoverability === "rebuild-candidate") actions.push("基于此内容新建 Candidate");
	else if (result.recoverability === "blank-candidate") actions.push("新建空白 Candidate");
	if (result.copyable && result.recoverability !== "none") actions.push("复制内容");
	actions.push("返回");
	return actions;
}

export function extractionHistoryResultMarkdown(
	result: ExtractionHistoryResult | undefined,
	selectedActionIndex: number,
): string {
	if (!result || (result.resultKind !== "ignored" && result.resultKind !== "rejected")) {
		return "# 整理结果\n\n这条整理结果已不存在。按 `Esc` 返回。";
	}
	const kind = result.resultKind === "ignored" ? "Ignored" : "Rejected";
	const reason = result.decisionCode ?? "旧记录未保存精确原因";
	const lines = [
		`# 整理结果 · ${kind}`,
		"",
		escapeMemoryMarkdown(result.preview),
		"",
		`- **原因：** ${reason}`,
		`- **Operation：** \`${escapeMemoryMarkdown(result.operationId)}\` · proposal ${result.proposalIndex}`,
		"",
	];
	for (const [index, action] of extractionHistoryResultActions(result).entries()) {
		lines.push(index === selectedActionIndex ? `> **${action}**` : `- ${action}`);
	}
	return lines.join("\n");
}

export function memoryAssistantMarkdown(input: {
	readonly transcript: readonly MemoryAssistantTranscriptEntry[];
	readonly available: boolean;
	readonly working?: boolean;
}): string {
	const lines = ["# Memory Assistant", "", "这段对话只保存在当前管理窗口内，关闭 `/memory` 后销毁。", ""];
	if (!input.available) {
		lines.push("> 当前没有可用模型。你仍可按 `Esc` 返回列表式管理。", "");
	}
	const visible = visibleMemoryAssistantTranscript(input.transcript);
	if (visible.length === 0) lines.push("可以搜索、解释或提出 Memory 变更。所有变更都会先显示 diff 并等待确认。", "");
	for (const entry of visible) {
		const label = entry.role === "user" ? "你" : entry.role === "change-set" ? "待确认变更" : entry.role === "error" ? "错误" : "Memory Assistant";
		lines.push(`## ${label}`, "", escapeMemoryMarkdown(entry.text), "");
		if (entry.changeSetId) lines.push(`- ChangeSet: \`${escapeMemoryMarkdown(entry.changeSetId)}\` · ${entry.riskLevel === "strong" ? "强确认" : "普通确认"}`, "");
	}
	if (input.working) lines.push("_Memory Assistant 正在处理…_", "");
	return lines.join("\n");
}

export function capsuleListMarkdown(capsules: readonly SessionCapsule[]): string {
	const lines = ["# Session Capsules", "", "Capsule 只改变发送给模型的临时上下文；原始 Session 始终保留。", ""];
	if (capsules.length === 0) return [...lines, "当前 Session 还没有 Capsule。"].join("\n");
	for (const capsule of capsules.slice(0, 100)) {
		const emergency = capsule.reason === "emergency" ? " ⚠ EMERGENCY" : "";
		const warning = capsule.memoryCoverage === "pending" ? " ⚠ memory-pending · review-required" : capsule.status === "failed" ? " ⚠ failed" : capsule.recoveredAt ? " · recovered" : "";
		lines.push(
			`- \`${escapeMemoryMarkdown(capsule.id)}\` · ${capsule.status} · ${capsule.sourceQuality}${emergency}${warning}`,
			`  - ${escapeMemoryMarkdown(capsule.startEntryId)} → ${escapeMemoryMarkdown(capsule.endEntryId)} · ${capsule.coverage.length} Entries`,
		);
	}
	return lines.join("\n");
}

export function capsuleRawRecoveryPreview(capsule: SessionCapsule): string {
	return [
		`停用 Capsule \`${escapeMemoryMarkdown(capsule.id)}\` 后，下次请求将恢复 ${capsule.coverage.length} 条原始 Entry。`,
		`范围：\`${escapeMemoryMarkdown(capsule.startEntryId)}\` → \`${escapeMemoryMarkdown(capsule.endEntryId)}\`。`,
		"此操作不会删除 Capsule 或任何原始 Session 内容，可以重新激活。",
	].join("\n");
}

export function capsuleDetailMarkdown(capsule: SessionCapsule): string {
	const lines = [
		`# Capsule ${escapeMemoryMarkdown(capsule.id)}`,
		"",
		`- **状态：** ${capsule.status}`,
		`- **模式：** ${capsule.mode} · ${capsule.reason}`,
		`- **范围：** ${escapeMemoryMarkdown(capsule.startEntryId)} → ${escapeMemoryMarkdown(capsule.endEntryId)} · ${capsule.coverage.length} Entries`,
		`- **来源质量：** ${capsule.sourceQuality}`,
		`- **Memory coverage：** ${capsule.memoryCoverage}`,
		`- **需要复核：** ${capsule.requiresReview ? "是" : "否"}`,
		...(capsule.recoveredAt ? [`- **补提取完成：** ${capsule.recoveredAt}`] : []),
		`- **Token：** input ${capsule.inputEstimatedTokens} · output ${capsule.outputEstimatedTokens}`,
		"",
		"## Sources",
		"",
	];
	for (const source of capsule.sources.slice(0, 100)) {
		lines.push("entryId" in source
			? `- ${source.kind} · \`${escapeMemoryMarkdown(source.entryId)}\` · sequence ${source.sequence}`
			: `- ${source.kind} · \`${escapeMemoryMarkdown(source.capsuleId)}\``);
	}
	if (capsule.status === "active") {
		lines.push("", "## 可恢复操作", "", "停用并恢复原始上下文", "", capsuleRawRecoveryPreview(capsule));
	}
	return lines.join("\n");
}

export function emergencyAuthorizationMarkdown(request: EmergencyAuthorizationRequest): string {
	const safe = request.safePrefix
		? `${escapeMemoryMarkdown(request.safePrefix.startEntryId)} → ${escapeMemoryMarkdown(request.safePrefix.endEntryId)}`
		: "无可安全压缩前缀";
	const pending = request.pendingSuffix
		? `${escapeMemoryMarkdown(request.pendingSuffix.startEntryId)} → ${escapeMemoryMarkdown(request.pendingSuffix.endEntryId)}`
		: "未定位到 pending suffix";
	return [
		"Normal Capsule 与 Extraction retry/split 后，下一次调用仍预计达到硬溢出阈值。",
		`- 已安全处理前缀：${safe}`,
		`- Memory 尚未完成范围：${pending}`,
		`- 预计 token：${request.pressure.projectedTokens} / hard ${request.pressure.hardThresholdTokens}（余量 ${request.pressure.hardHeadroomTokens}）`,
		"- 风险：Emergency 摘要会降低当前上下文保真度，Memory coverage 保持 pending，之后仍从原始 Session 补提取。",
		"- 授权范围：仅此请求、仅此 Session range；拒绝或完成后不会保留许可。",
	].join("\n");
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
		`- **来源时间：** ${new Date(candidate.createdAt).toLocaleString()}`,
		"",
		`## 来源 · ${candidate.occurrences?.length || 1} 次`,
		"",
	];
	for (const occurrence of candidate.occurrences?.slice(0, 5) ?? []) {
		lines.push(
			`### ${new Date(occurrence.createdAt).toLocaleString()}`,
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
		`- **来源时间：** ${new Date(candidate.createdAt).toLocaleString()}`,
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
	const lines = ["# 添加记忆", "", "从待确认 Candidate 中选择，也可以手动添加。", "", "## 待确认 Candidate", ""];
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

export function extractionDiagnosticMarkdown(diagnostics?: MemoryWorkflowDiagnostics): string {
	if (!diagnostics) return "# 整理诊断\n\n诊断记录已经不存在。";
	if (!diagnostics.latestJob) {
		return [
			"# Memory Workflow 诊断",
			"",
			`- **Scheduler：** ${diagnostics.scheduler?.state ?? "unknown"} · ${diagnostics.scheduler?.tasks.length ?? 0} Task`,
			`- **Workflow 阻塞原因：** ${diagnostics.fallback?.code ?? "无"}`,
			`- **Capsule 异常：** ${diagnostics.capsules?.length ?? 0}`,
			...(diagnostics.capsules ?? []).map((capsule) => `  - ${capsule.id} · ${capsule.status} · ${capsule.memoryCoverage}`),
		].join("\n");
	}
	const { latestJob: job, latestAttempts: attempts, progress } = diagnostics;
	const latestAttempt = attempts.at(-1);
	return [
		"# Memory 整理诊断",
		"",
		`- **Job：** ${job.status} · \`${job.id}\``,
		`- **模式：** ${job.mode === "automatic" ? "自动" : "手动审核"}`,
		`- **范围：** ${job.startEntryId} → ${job.endEntryId}`,
		`- **Attempt：** ${attempts.length}${latestAttempt ? ` · 最近 ${latestAttempt.status}` : " · 无 LLM 调用"}`,
		`- **Cursor：** ${progress?.processedThroughEntryId ?? "尚未推进"}`,
		`- **Scheduler：** ${diagnostics.scheduler?.state ?? "unknown"} · ${diagnostics.scheduler?.tasks.length ?? 0} Task`,
		`- **Workflow 阻塞原因：** ${diagnostics.fallback?.code ?? "无"}`,
		`- **Capsule 异常：** ${diagnostics.capsules?.length ?? 0}`,
		`- **时间：** ${new Date(job.committedAt ?? job.generatedAt ?? job.updatedAt).toLocaleString()}`,
		"",
		latestAttempt?.errorMessage || job.errorMessage
			? `> ${escapeMemoryMarkdown(latestAttempt?.errorMessage ?? job.errorMessage ?? "")}`
			: "没有更多错误信息。",
		"",
		"可运行 `/memory extract current` 整理当前回合，或 `/memory extract all` 整理全部未处理回合。",
	].join("\n");
}
