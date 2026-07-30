import { findLikelySecrets, redactLikelySecrets } from "../candidate-consolidator.ts";
import {
	IGNORED_MEMORY_DECISION_CODES,
	type IgnoredMemoryDecisionCode,
	type MemoryDecisionCode,
} from "../domain/memory-decision.ts";
import { isMemoryType, type MemoryScope, type MemoryType } from "../memory-store.ts";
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

export interface RecoverableHistoryProposal {
	readonly action: "create" | "reinforce" | "supersede" | "ignore";
	readonly content?: string;
	readonly type?: MemoryType;
	readonly scope?: MemoryScope;
	readonly confidence?: number;
	readonly rationale?: string;
	readonly reason?: string;
}

export type ExtractionHistoryRecoverability =
	| "direct-candidate"
	| "rebuild-candidate"
	| "blank-candidate"
	| "none";

export interface ExtractionHistoryResult {
	readonly proposalIndex: number;
	readonly operationId: string;
	readonly proposalFingerprint: string;
	readonly resultKind: ExtractionOperationCommit["resultKind"];
	readonly operationType: ExtractionOperationCommit["operationType"];
	readonly decisionCode?: MemoryDecisionCode;
	readonly proposal?: RecoverableHistoryProposal;
	readonly recoverability: ExtractionHistoryRecoverability;
	readonly copyable: boolean;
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
	const { normalizedProposals: _privateProposals, ...metadata } = value;
	return Object.freeze(metadata);
}

function safeProposal(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function recoverableProposal(value: unknown): RecoverableHistoryProposal | undefined {
	const proposal = safeProposal(value);
	if (
		!proposal ||
		(proposal.action !== "create" && proposal.action !== "reinforce" &&
			proposal.action !== "supersede" && proposal.action !== "ignore")
	) return undefined;
	const selected: {
		action: RecoverableHistoryProposal["action"];
		content?: string;
		type?: MemoryType;
		scope?: MemoryScope;
		confidence?: number;
		rationale?: string;
		reason?: string;
	} = { action: proposal.action };
	if (typeof proposal.content === "string") selected.content = redactLikelySecrets(proposal.content);
	if (typeof proposal.type === "string" && isMemoryType(proposal.type)) selected.type = proposal.type;
	if (proposal.scope === "project" || proposal.scope === "global") selected.scope = proposal.scope;
	if (
		typeof proposal.confidence === "number" && Number.isFinite(proposal.confidence) &&
		proposal.confidence >= 0 && proposal.confidence <= 1
	) selected.confidence = proposal.confidence;
	if (typeof proposal.rationale === "string") selected.rationale = redactLikelySecrets(proposal.rationale);
	if (typeof proposal.reason === "string") selected.reason = redactLikelySecrets(proposal.reason);
	return Object.freeze(selected);
}

function proposalContainsLikelySecret(value: unknown): boolean {
	const proposal = safeProposal(value);
	if (!proposal) return false;
	return Object.values(proposal).some((field) => {
		if (typeof field === "string") return findLikelySecrets(field).length > 0;
		return Array.isArray(field) && field.some((item) =>
			typeof item === "string" && findLikelySecrets(item).length > 0);
	});
}

function recoveryClassification(input: {
	readonly job: ExtractionJob;
	readonly operation: ExtractionOperationCommit;
	readonly proposal?: RecoverableHistoryProposal;
	readonly secretBearing: boolean;
}): ExtractionHistoryRecoverability {
	if (input.operation.decisionCode === "confirmed-skip" || input.job.pipelineVersion === "memory-skip-v1") return "none";
	if (input.operation.resultKind !== "ignored" && input.operation.resultKind !== "rejected") return "none";
	if (input.secretBearing) return "blank-candidate";
	// Only a newly classified, complete create proposal may bypass the rebuild form; legacy rows stay conservative.
	if (
		input.operation.resultKind === "ignored" && isIgnoredDecisionCode(input.operation.decisionCode) &&
		isCompleteCreateProposal(input.proposal)
	) return "direct-candidate";
	if (!safeProposalText(input.proposal)) return "blank-candidate";
	return "rebuild-candidate";
}

function isIgnoredDecisionCode(value: MemoryDecisionCode | undefined): value is IgnoredMemoryDecisionCode {
	return value !== undefined && IGNORED_MEMORY_DECISION_CODES.includes(value as IgnoredMemoryDecisionCode);
}

function isCompleteCreateProposal(
	proposal: RecoverableHistoryProposal | undefined,
): proposal is RecoverableHistoryProposal & Required<Pick<RecoverableHistoryProposal, "content" | "type" | "scope" | "confidence" | "rationale">> {
	return proposal?.action === "create" &&
		typeof proposal.content === "string" && proposal.content.trim().length > 0 &&
		proposal.type !== undefined && proposal.scope !== undefined && proposal.confidence !== undefined &&
		typeof proposal.rationale === "string" && proposal.rationale.trim().length > 0;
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

function safeProposalText(proposal: RecoverableHistoryProposal | undefined): string | undefined {
	for (const value of [proposal?.content, proposal?.rationale, proposal?.reason]) {
		const normalized = value?.replace(/\s+/gu, " ").trim();
		if (normalized) return normalized;
	}
	return undefined;
}

function boundedSafeProposalPreview(proposal: RecoverableHistoryProposal | undefined, limit: number): string {
	const source = safeProposalText(proposal);
	if (!source) return "无可显示预览";
	const characters = [...source];
	return characters.length <= limit ? source : `${characters.slice(0, limit - 1).join("")}…`;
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
		const storedProposal = proposals[operation.proposalIndex];
		const recoverableResult = operation.resultKind === "ignored" || operation.resultKind === "rejected";
		const secretBearing = recoverableResult &&
			(operation.decisionCode === "secret-detected" || proposalContainsLikelySecret(storedProposal) ||
				operation.evidenceEntryIds.some((entryId) => findLikelySecrets(entryId).length > 0));
		const proposal = recoverableResult && !secretBearing ? recoverableProposal(storedProposal) : undefined;
		const recoverability = recoveryClassification({ job: input.job, operation, proposal, secretBearing });
		const artifact = operation.artifactId ? input.resolveArtifact(operation, storedProposal) : undefined;
		const preview = secretBearing
			? "内容因安全检测已隐藏"
			: recoverableResult
				? boundedSafeProposalPreview(proposal, previewLimit)
				: boundedPreview(storedProposal, previewLimit);
		return Object.freeze({
			proposalIndex: operation.proposalIndex,
			operationId: operation.operationId,
			proposalFingerprint: operation.proposalFingerprint,
			resultKind: operation.resultKind,
			operationType: operation.operationType,
			...(operation.decisionCode ? { decisionCode: operation.decisionCode } : {}),
			...(proposal ? { proposal } : {}),
			recoverability,
			copyable: recoverability !== "none" && recoverability !== "blank-candidate" && preview !== "无可显示预览",
			...(operation.artifactId ? { artifactId: operation.artifactId } : {}),
			...(artifact ? { artifactKind: artifact.kind, artifactScope: artifact.scope } : {}),
			artifactAvailable: artifact?.available ?? false,
			preview,
			evidenceEntryIds: Object.freeze(secretBearing ? [] : [...operation.evidenceEntryIds]),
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
