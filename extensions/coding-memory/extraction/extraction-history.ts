import { redactLikelySecrets } from "../candidate-consolidator.ts";
import type { MemoryScope } from "../memory-store.ts";
import type {
	ExtractionAttempt,
	ExtractionJob,
	ExtractionOperationCommit,
} from "../storage/extraction-store.ts";

export interface ExtractionHistoryCounts {
	readonly active: number;
	readonly candidate: number;
	readonly evidence: number;
	readonly ignored: number;
	readonly rejected: number;
}

export type ExtractionHistoryOutcome = "in-progress" | "artifacts" | "empty" | "failed" | "skip";

export interface ExtractionHistoryResult {
	readonly proposalIndex: number;
	readonly operationId: string;
	readonly resultKind: ExtractionOperationCommit["resultKind"];
	readonly operationType: ExtractionOperationCommit["operationType"];
	readonly artifactId?: string;
	readonly artifactKind?: "memory" | "candidate";
	readonly artifactScope?: MemoryScope;
	readonly artifactAvailable: boolean;
	readonly preview: string;
	readonly evidenceEntryIds: readonly string[];
}

export interface ExtractionHistoryItem {
	readonly job: ExtractionJob;
	readonly attempts: readonly ExtractionAttempt[];
	readonly results: readonly ExtractionHistoryResult[];
	readonly counts: ExtractionHistoryCounts;
	readonly outcome: ExtractionHistoryOutcome;
}

export interface ResolvedExtractionArtifact {
	readonly kind: "memory" | "candidate";
	readonly scope: MemoryScope;
	readonly available: boolean;
}

const EMPTY_COUNTS: ExtractionHistoryCounts = Object.freeze({
	active: 0,
	candidate: 0,
	evidence: 0,
	ignored: 0,
	rejected: 0,
});

function frozenJob(value: ExtractionJob): ExtractionJob {
	return Object.freeze({
		...value,
		...(value.normalizedProposals
			? { normalizedProposals: Object.freeze([...value.normalizedProposals]) }
			: {}),
	});
}

function safeProposal(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function previewSource(value: unknown): string | undefined {
	const proposal = safeProposal(value);
	if (!proposal || typeof proposal.action !== "string") return undefined;
	if ((proposal.action === "create" || proposal.action === "supersede") && typeof proposal.content === "string") {
		return proposal.content;
	}
	if (proposal.action === "reinforce") {
		if (typeof proposal.rationale === "string") return proposal.rationale;
		if (typeof proposal.targetMemoryId === "string") return proposal.targetMemoryId;
	}
	if (proposal.action === "ignore" && typeof proposal.reason === "string") return proposal.reason;
	return undefined;
}

function boundedPreview(value: unknown, limit: number): string {
	const source = previewSource(value)?.replace(/\s+/gu, " ").trim();
	if (!source) return "无可显示预览";
	const redacted = redactLikelySecrets(source);
	const characters = [...redacted];
	return characters.length <= limit ? redacted : `${characters.slice(0, limit - 1).join("")}…`;
}

function countsFor(results: readonly ExtractionHistoryResult[]): ExtractionHistoryCounts {
	const counts = { ...EMPTY_COUNTS };
	for (const result of results) counts[result.resultKind] += 1;
	return Object.freeze(counts);
}

function historyOutcome(job: ExtractionJob, operationCount: number): ExtractionHistoryOutcome {
	if (job.status === "pending" || job.status === "running" || job.status === "generated") return "in-progress";
	if (job.status === "failed") return "failed";
	if (job.pipelineVersion === "memory-skip-v1") return "skip";
	return operationCount === 0 ? "empty" : "artifacts";
}

export function buildExtractionHistoryItem(input: {
	readonly job: ExtractionJob;
	readonly attempts: readonly ExtractionAttempt[];
	readonly operations: readonly ExtractionOperationCommit[];
	readonly resolveArtifact: (
		operation: ExtractionOperationCommit,
		proposal: unknown,
	) => ResolvedExtractionArtifact | undefined;
	readonly previewLimit?: number;
}): ExtractionHistoryItem {
	const previewLimit = input.previewLimit ?? 120;
	if (!Number.isInteger(previewLimit) || previewLimit <= 0) {
		throw new TypeError("Extraction history preview limit must be a positive integer");
	}
	const visibleOperations = input.job.status === "pending" || input.job.status === "running" || input.job.status === "generated"
		? []
		: input.operations;
	const proposals = input.job.normalizedProposals ?? [];
	const results = visibleOperations.map((operation): ExtractionHistoryResult => {
		const proposal = proposals[operation.proposalIndex];
		const artifact = operation.artifactId ? input.resolveArtifact(operation, proposal) : undefined;
		return Object.freeze({
			proposalIndex: operation.proposalIndex,
			operationId: operation.operationId,
			resultKind: operation.resultKind,
			operationType: operation.operationType,
			...(operation.artifactId ? { artifactId: operation.artifactId } : {}),
			...(artifact ? { artifactKind: artifact.kind, artifactScope: artifact.scope } : {}),
			artifactAvailable: artifact?.available ?? false,
			preview: boundedPreview(proposal, previewLimit),
			evidenceEntryIds: Object.freeze([...operation.evidenceEntryIds]),
		});
	});
	const frozenResults = Object.freeze(results);
	return Object.freeze({
		job: frozenJob(input.job),
		attempts: Object.freeze(input.attempts.map((value) => Object.freeze({ ...value }))),
		results: frozenResults,
		counts: countsFor(frozenResults),
		outcome: historyOutcome(input.job, frozenResults.length),
	});
}

export function summarizeExtractionHistory(items: readonly ExtractionHistoryItem[]): ExtractionHistoryCounts {
	const counts = { ...EMPTY_COUNTS };
	const seen = new Set<string>();
	for (const item of items) {
		for (const result of item.results) {
			if (seen.has(result.operationId)) continue;
			seen.add(result.operationId);
			counts[result.resultKind] += 1;
		}
	}
	return Object.freeze(counts);
}

export function extractionCompletionMessage(counts: ExtractionHistoryCounts, operationCount: number): string {
	if (!Number.isInteger(operationCount) || operationCount < 0) {
		throw new TypeError("Extraction operation count must be a non-negative integer");
	}
	if (operationCount === 0) return "整理完成：未发现适合长期保存的信息";
	const labels = [
		["Active", counts.active],
		["Candidate", counts.candidate],
		["Evidence", counts.evidence],
		["Ignored", counts.ignored],
		["Rejected", counts.rejected],
	] as const;
	const summary = labels.filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`).join(" · ");
	return `整理完成：${summary || `${operationCount} 项`}`;
}
