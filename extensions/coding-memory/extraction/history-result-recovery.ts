import { createHash } from "node:crypto";
import { findLikelySecrets } from "../candidate-consolidator.ts";
import {
	IGNORED_MEMORY_DECISION_CODES,
	type IgnoredMemoryDecisionCode,
	type MemoryDecisionCode,
	REJECTED_MEMORY_DECISION_CODES,
	type RejectedMemoryDecisionCode,
} from "../domain/memory-decision.ts";
import { isMemoryType, type MemoryScope, type MemoryType } from "../memory-store.ts";
import type { ArtifactSnapshot } from "../management/memory-change-set.ts";
import type { ScopedMemoryStore } from "../scoped-memory-store.ts";
import { extractionProposalFingerprint } from "../storage/extraction-store.ts";
import {
	buildExtractionHistoryItem,
	type ExtractionHistoryRecoverability,
	type RecoverableHistoryProposal,
} from "./extraction-history.ts";
import { boundedMemoryOperationContent } from "./memory-extractor.ts";

export type HistoryResultRecoveryErrorCode =
	| "source-missing"
	| "not-recoverable"
	| "stale"
	| "invalid-edits"
	| "secret-detected";

export class HistoryResultRecoveryError extends Error {
	readonly code: HistoryResultRecoveryErrorCode;

	constructor(code: HistoryResultRecoveryErrorCode, message: string) {
		super(message);
		this.name = "HistoryResultRecoveryError";
		this.code = code;
	}
}

export interface HistoryResultRecoverySource {
	readonly jobId: string;
	readonly sessionId: string;
	readonly operationId: string;
	readonly proposalIndex: number;
	readonly proposalFingerprint: string;
	readonly resultKind: "ignored" | "rejected";
	readonly decisionCode?: MemoryDecisionCode;
	readonly recoverability: ExtractionHistoryRecoverability;
	readonly proposal?: RecoverableHistoryProposal;
}

export interface HistoryResultRecoveryEdits {
	readonly content?: string;
	readonly type?: MemoryType;
	readonly scope?: MemoryScope;
}

export interface HistoryResultRecoveryDraft {
	readonly jobId: string;
	readonly operationId: string;
	readonly proposalFingerprint: string;
	readonly content: string;
	readonly type: MemoryType;
	readonly scope: MemoryScope;
	readonly rationale: string;
}

function canonicalSnapshotValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalSnapshotValue);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => [key, canonicalSnapshotValue(item)]));
	}
	return value;
}

function immutableValue<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) immutableValue(nested);
		Object.freeze(value);
	}
	return value;
}

export function buildHistoryResultSnapshot(source: HistoryResultRecoverySource): ArtifactSnapshot {
	validateRecoverySource(source);
	const proposal = immutableProposal(source.proposal);
	const value = immutableValue(canonicalSnapshotValue({
		jobId: source.jobId,
		operationId: source.operationId,
		proposalIndex: source.proposalIndex,
		proposalFingerprint: source.proposalFingerprint,
		resultKind: source.resultKind,
		decisionCode: source.decisionCode ?? null,
		recoverability: source.recoverability,
		proposal: proposal ?? null,
	}) as Record<string, unknown>);
	return immutableValue({
		artifactKind: "history-result",
		artifactId: `history-result:${source.jobId}:${source.operationId}`,
		version: source.proposalIndex,
		hash: createHash("sha256").update(JSON.stringify(value)).digest("hex"),
		value,
	});
}

function immutableProposal(value: RecoverableHistoryProposal | undefined): RecoverableHistoryProposal | undefined {
	if (!value) return undefined;
	const proposal = Object.freeze({
		action: value.action,
		...(value.content !== undefined ? { content: value.content } : {}),
		...(value.type !== undefined ? { type: value.type } : {}),
		...(value.scope !== undefined ? { scope: value.scope } : {}),
		...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
		...(value.rationale !== undefined ? { rationale: value.rationale } : {}),
		...(value.reason !== undefined ? { reason: value.reason } : {}),
	});
	return findLikelySecrets(JSON.stringify(proposal)).length === 0 ? proposal : undefined;
}

type TrustedRecoveryRecord = NonNullable<ReturnType<ScopedMemoryStore["getTrustedExtractionHistoryRecoveryRecord"]>>;

function rawProposal(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function exactFields(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const actual = Object.keys(value).sort();
	const orderedExpected = [...expected].sort();
	return actual.length === orderedExpected.length &&
		orderedExpected.every((field, index) => field === actual[index]);
}

function boundedString(value: unknown, maximum: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim();
	return normalized && [...normalized].length <= maximum ? normalized : undefined;
}

function normalizedEvidenceIds(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
	return value as readonly string[];
}

function normalizedActionShape(proposal: Record<string, unknown>): boolean {
	if (proposal.action === "create") {
		return exactFields(proposal, ["action", "type", "scope", "content", "evidenceEntryIds", "confidence", "rationale"]) &&
			boundedMemoryOperationContent(proposal.content) !== undefined && boundedString(proposal.rationale, 500) !== undefined &&
			typeof proposal.confidence === "number" && Number.isFinite(proposal.confidence) &&
			proposal.confidence >= 0 && proposal.confidence <= 1 && normalizedEvidenceIds(proposal.evidenceEntryIds) !== undefined;
	}
	if (proposal.action === "ignore") {
		return exactFields(proposal, ["action", "reason", "evidenceEntryIds"]) &&
			boundedString(proposal.reason, 500) !== undefined && normalizedEvidenceIds(proposal.evidenceEntryIds) !== undefined;
	}
	if (proposal.action === "reinforce") {
		return exactFields(proposal, ["action", "targetMemoryId", "evidenceEntryIds", "rationale"]) &&
			boundedString(proposal.targetMemoryId, 200) !== undefined && boundedString(proposal.rationale, 500) !== undefined &&
			normalizedEvidenceIds(proposal.evidenceEntryIds) !== undefined;
	}
	if (proposal.action === "supersede") {
		return exactFields(proposal, ["action", "targetMemoryId", "content", "evidenceEntryIds", "rationale"]) &&
			boundedString(proposal.targetMemoryId, 200) !== undefined && boundedMemoryOperationContent(proposal.content) !== undefined &&
			boundedString(proposal.rationale, 500) !== undefined && normalizedEvidenceIds(proposal.evidenceEntryIds) !== undefined;
	}
	return false;
}

function compatibleIgnoredReason(value: unknown): IgnoredMemoryDecisionCode | undefined {
	const proposal = rawProposal(value);
	if (!proposal || !normalizedActionShape(proposal) || findLikelySecrets(JSON.stringify(proposal)).length > 0) {
		return undefined;
	}
	const evidenceEntryIds = normalizedEvidenceIds(proposal.evidenceEntryIds);
	if (!evidenceEntryIds || evidenceEntryIds.length === 0) return undefined;
	if (proposal.action === "ignore") return "llm-ignore";
	if (proposal.action === "create" && proposal.type === "project_state" &&
		(proposal.scope === "project" || proposal.scope === "global")) return "project-state";
	return undefined;
}

function compatibleRejectedCode(record: TrustedRecoveryRecord): RejectedMemoryDecisionCode | undefined {
	const proposal = rawProposal(record.proposal);
	if (
		!proposal ||
		(proposal.action !== "create" && proposal.action !== "reinforce" &&
			proposal.action !== "supersede" && proposal.action !== "ignore")
	) return "invalid-operation";
	if (!normalizedActionShape(proposal)) return undefined;
	const evidenceEntryIds = normalizedEvidenceIds(proposal.evidenceEntryIds)!;
	if (evidenceEntryIds.length === 0 || !sameStrings(evidenceEntryIds, record.operation.evidenceEntryIds)) {
		return "invalid-source";
	}
	if (findLikelySecrets(JSON.stringify(proposal)).length > 0) return "secret-detected";
	if (proposal.action === "create") {
		if (typeof proposal.type !== "string" || !isMemoryType(proposal.type)) return "invalid-type";
		if (proposal.scope !== "project" && proposal.scope !== "global") return "invalid-scope";
	}
	if (proposal.action === "reinforce" || proposal.action === "supersede") return "target-not-found";
	return undefined;
}

function canonicalTargetOnlyCode(record: TrustedRecoveryRecord): RejectedMemoryDecisionCode | undefined {
	if (record.operation.resultKind !== "rejected" || record.operation.decisionCode !== "target-not-found") {
		return undefined;
	}
	const proposal = rawProposal(record.proposal);
	if (!proposal || (proposal.action !== "reinforce" && proposal.action !== "supersede")) return undefined;
	if (!exactFields(proposal, ["action", "targetMemoryId", "evidenceEntryIds"]) ||
		boundedString(proposal.targetMemoryId, 200) === undefined ||
		findLikelySecrets(JSON.stringify(proposal)).length > 0) return undefined;
	const evidenceEntryIds = normalizedEvidenceIds(proposal.evidenceEntryIds);
	return evidenceEntryIds && evidenceEntryIds.length > 0 && sameStrings(evidenceEntryIds, record.operation.evidenceEntryIds)
		? "target-not-found"
		: undefined;
}

function historicalFingerprintMatches(record: TrustedRecoveryRecord): boolean {
	const candidates: unknown[] = [];
	if (record.operation.resultKind === "ignored") {
		const compatibleReason = compatibleIgnoredReason(record.proposal);
		if (
			compatibleReason &&
			(record.operation.decisionCode === undefined || record.operation.decisionCode === compatibleReason)
		) {
			candidates.push({
				kind: "ignored",
				proposalIndex: record.operation.proposalIndex,
				reason: compatibleReason,
			});
		}
	} else if (record.operation.resultKind === "rejected") {
		const compatibleCode = compatibleRejectedCode(record);
		if (
			compatibleCode &&
			(record.operation.decisionCode === undefined || record.operation.decisionCode === compatibleCode)
		) {
			candidates.push({
				kind: "rejected",
				proposalIndex: record.operation.proposalIndex,
				code: compatibleCode,
				evidenceEntryIds: record.operation.evidenceEntryIds,
			});
		}
	}
	const matches = candidates.filter((candidate) =>
		extractionProposalFingerprint(candidate) === record.operation.proposalFingerprint);
	return matches.length === 1;
}

export function resolveHistoryResultRecovery(
	store: Pick<ScopedMemoryStore, "getTrustedExtractionHistoryRecoveryRecord">,
	jobId: string,
	operationId: string,
): HistoryResultRecoverySource {
	const record = store.getTrustedExtractionHistoryRecoveryRecord(jobId, operationId);
	if (!record || record.job.status !== "committed" || !record.proposalPresent) {
		throw new HistoryResultRecoveryError("source-missing", "整理来源已不存在");
	}
	if (record.operation.resultKind !== "ignored" && record.operation.resultKind !== "rejected") {
		throw new HistoryResultRecoveryError("not-recoverable", "该整理结果不可恢复");
	}
	let recomputedFingerprint: string;
	try {
		recomputedFingerprint = extractionProposalFingerprint(record.proposal);
	} catch {
		throw new HistoryResultRecoveryError("source-missing", "整理来源已不存在");
	}
	const compatibleDecisionCode = record.operation.resultKind === "ignored"
		? compatibleIgnoredReason(record.proposal)
		: compatibleRejectedCode(record) ?? canonicalTargetOnlyCode(record);
	const canonicalMatch = recomputedFingerprint === record.operation.proposalFingerprint;
	const canonicalIsValid = canonicalMatch && record.operation.decisionCode !== undefined &&
		record.operation.decisionCode === compatibleDecisionCode;
	const historicalMatch = historicalFingerprintMatches(record);
	if (!canonicalIsValid && !historicalMatch) {
		throw new HistoryResultRecoveryError("stale", "整理结果已发生变化，请刷新后重试");
	}
	const decisionCode = record.operation.decisionCode;
	const decisionMatches = decisionCode === undefined ||
		(record.operation.resultKind === "ignored" &&
			IGNORED_MEMORY_DECISION_CODES.includes(decisionCode as IgnoredMemoryDecisionCode)) ||
		(record.operation.resultKind === "rejected" &&
			REJECTED_MEMORY_DECISION_CODES.includes(decisionCode as RejectedMemoryDecisionCode));
	if (!decisionMatches) {
		throw new HistoryResultRecoveryError("not-recoverable", "该整理结果的决策类型无效");
	}
	const result = buildExtractionHistoryItem({
		job: record.job,
		attempts: [],
		operations: [record.operation],
		resolveArtifact: () => undefined,
	}).results[0];
	if (!result || (result.resultKind !== "ignored" && result.resultKind !== "rejected")) {
		throw new HistoryResultRecoveryError("not-recoverable", "该整理结果不可恢复");
	}
	const proposal = immutableProposal(result.proposal);
	const classifiedRecoverability = result.proposal && !proposal ? "blank-candidate" : result.recoverability;
	const recoverability = historicalMatch && classifiedRecoverability === "direct-candidate"
		? "rebuild-candidate"
		: classifiedRecoverability;
	return Object.freeze({
		jobId: record.job.id,
		sessionId: record.job.sessionId,
		operationId: result.operationId,
		proposalIndex: result.proposalIndex,
		proposalFingerprint: result.proposalFingerprint,
		resultKind: result.resultKind,
		...(result.decisionCode ? { decisionCode: result.decisionCode } : {}),
		recoverability,
		...(proposal ? { proposal } : {}),
	});
}

type ValidatedRecoveryDecision = MemoryDecisionCode | "legacy";

function selectedProposalText(proposal: RecoverableHistoryProposal | undefined): string | undefined {
	for (const value of [proposal?.content, proposal?.rationale, proposal?.reason]) {
		const normalized = value?.replace(/\s+/gu, " ").trim();
		if (normalized) return normalized;
	}
	return undefined;
}

function validSelectedProposal(proposal: RecoverableHistoryProposal | undefined): boolean {
	if (!proposal) return true;
	const fields = proposal.action === "create"
		? ["action", "content", "type", "scope", "confidence", "rationale"]
		: proposal.action === "ignore"
			? ["action", "reason"]
			: proposal.action === "reinforce"
				? ["action", "rationale"]
				: proposal.action === "supersede"
					? ["action", "content", "rationale"]
					: undefined;
	if (!fields || !exactFields(proposal as unknown as Record<string, unknown>,
		fields.filter((field) => field in proposal))) return false;
	if (findLikelySecrets(JSON.stringify(proposal)).length > 0) return false;
	if (proposal.content !== undefined && boundedMemoryOperationContent(proposal.content) === undefined) return false;
	if (proposal.rationale !== undefined && boundedString(proposal.rationale, 500) === undefined) return false;
	if (proposal.reason !== undefined && boundedString(proposal.reason, 500) === undefined) return false;
	if (proposal.type !== undefined && !isMemoryType(proposal.type)) return false;
	if (proposal.scope !== undefined && proposal.scope !== "project" && proposal.scope !== "global") return false;
	if (proposal.confidence !== undefined &&
		(!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1)) return false;
	return true;
}

function validDirectProposal(proposal: RecoverableHistoryProposal | undefined): boolean {
	return proposal?.action === "create" && proposal.type === "project_state" &&
		(proposal.scope === "project" || proposal.scope === "global") &&
		boundedMemoryOperationContent(proposal.content) !== undefined &&
		boundedString(proposal.rationale, 500) !== undefined &&
		typeof proposal.confidence === "number" && Number.isFinite(proposal.confidence) &&
		proposal.confidence >= 0 && proposal.confidence <= 1 && validSelectedProposal(proposal);
}

function validIgnoredRebuildProposal(
	decision: IgnoredMemoryDecisionCode | "legacy",
	proposal: RecoverableHistoryProposal | undefined,
): boolean {
	if (!proposal || !validSelectedProposal(proposal)) return false;
	if (proposal.action === "ignore") {
		return decision !== "project-state" && boundedString(proposal.reason, 500) !== undefined;
	}
	if (proposal.action === "create" && proposal.type === "project_state") {
		return decision !== "llm-ignore" && validDirectProposal(proposal);
	}
	return false;
}

function validSelectedCreateCore(proposal: RecoverableHistoryProposal | undefined): boolean {
	return proposal?.action === "create" && boundedMemoryOperationContent(proposal.content) !== undefined &&
		boundedString(proposal.rationale, 500) !== undefined && typeof proposal.confidence === "number" &&
		Number.isFinite(proposal.confidence) && proposal.confidence >= 0 && proposal.confidence <= 1;
}

function validRejectedRebuildProposal(
	decision: RejectedMemoryDecisionCode | "legacy",
	proposal: RecoverableHistoryProposal | undefined,
): boolean {
	if (!proposal || !validSelectedProposal(proposal) || !selectedProposalText(proposal)) return false;
	if (decision === "legacy") return true;
	if (decision === "invalid-operation" || decision === "secret-detected") return false;
	if (decision === "invalid-type") {
		return validSelectedCreateCore(proposal) && proposal.type === undefined &&
			(proposal.scope === "project" || proposal.scope === "global");
	}
	if (decision === "invalid-scope") {
		return validSelectedCreateCore(proposal) && proposal.type !== undefined && isMemoryType(proposal.type) &&
			proposal.scope === undefined;
	}
	if (decision === "target-not-found") {
		return (proposal.action === "reinforce" && boundedString(proposal.rationale, 500) !== undefined) ||
			(proposal.action === "supersede" && boundedMemoryOperationContent(proposal.content) !== undefined &&
				boundedString(proposal.rationale, 500) !== undefined);
	}
	if (proposal.action === "create") {
		return validSelectedCreateCore(proposal) && proposal.type !== undefined && isMemoryType(proposal.type) &&
			(proposal.scope === "project" || proposal.scope === "global");
	}
	if (proposal.action === "ignore") return boundedString(proposal.reason, 500) !== undefined;
	if (proposal.action === "reinforce") return boundedString(proposal.rationale, 500) !== undefined;
	return proposal.action === "supersede" && boundedMemoryOperationContent(proposal.content) !== undefined &&
		boundedString(proposal.rationale, 500) !== undefined;
}

function validRejectedBlankProposal(
	decision: RejectedMemoryDecisionCode | "legacy",
	proposal: RecoverableHistoryProposal | undefined,
): boolean {
	if (decision === "target-not-found") {
		return (proposal?.action === "reinforce" || proposal?.action === "supersede") &&
			exactFields(proposal as unknown as Record<string, unknown>, ["action"]);
	}
	return (decision === "legacy" || decision === "secret-detected" || decision === "invalid-operation") &&
		proposal === undefined;
}

function validateRecoverySource(source: HistoryResultRecoverySource): ValidatedRecoveryDecision {
	if (source.resultKind !== "ignored" && source.resultKind !== "rejected") {
		throw new HistoryResultRecoveryError("not-recoverable", "整理结果类型无效");
	}
	const decision = source.decisionCode;
	let validated: ValidatedRecoveryDecision;
	if (decision === undefined) validated = "legacy";
	else if (
		source.resultKind === "ignored" &&
		IGNORED_MEMORY_DECISION_CODES.includes(decision as IgnoredMemoryDecisionCode)
	) validated = decision;
	else if (
		source.resultKind === "rejected" &&
		REJECTED_MEMORY_DECISION_CODES.includes(decision as RejectedMemoryDecisionCode)
	) validated = decision;
	else throw new HistoryResultRecoveryError("not-recoverable", "整理结果的决策类型无效");

	if (validated === "confirmed-skip") {
		throw new HistoryResultRecoveryError("not-recoverable", "已确认跳过的整理结果不可恢复");
	}
	if (!validSelectedProposal(source.proposal)) {
		if (source.proposal && findLikelySecrets(JSON.stringify(source.proposal)).length > 0) {
			throw new HistoryResultRecoveryError("secret-detected", "整理来源包含疑似秘密，无法恢复");
		}
		if (source.proposal?.content !== undefined &&
			boundedMemoryOperationContent(source.proposal.content) === undefined) {
			throw new HistoryResultRecoveryError("invalid-edits", "恢复候选内容超过允许长度");
		}
		throw new HistoryResultRecoveryError("not-recoverable", "整理结果的恢复数据无效");
	}

	const hasSafeText = selectedProposalText(source.proposal) !== undefined;
	if (source.recoverability === "none") {
		throw new HistoryResultRecoveryError("not-recoverable", "该整理结果不可恢复");
	}
	if (source.recoverability === "direct-candidate") {
		if (source.resultKind !== "ignored" || validated !== "project-state" || !validDirectProposal(source.proposal)) {
			throw new HistoryResultRecoveryError("not-recoverable", "整理结果不满足直接恢复条件");
		}
	} else if (source.recoverability === "rebuild-candidate") {
		if (!hasSafeText || validated === "secret-detected" ||
			(source.resultKind === "ignored" &&
				!validIgnoredRebuildProposal(validated as IgnoredMemoryDecisionCode | "legacy", source.proposal)) ||
			(source.resultKind === "rejected" &&
				!validRejectedRebuildProposal(validated as RejectedMemoryDecisionCode | "legacy", source.proposal))) {
			throw new HistoryResultRecoveryError("not-recoverable", "整理结果不满足重建条件");
		}
	} else if (source.recoverability === "blank-candidate") {
		if (source.resultKind === "ignored" || hasSafeText ||
			!validRejectedBlankProposal(validated as RejectedMemoryDecisionCode | "legacy", source.proposal)) {
			throw new HistoryResultRecoveryError("not-recoverable", "整理结果不满足空白恢复条件");
		}
	} else {
		throw new HistoryResultRecoveryError("not-recoverable", "整理结果的恢复类型无效");
	}
	return validated;
}

function rationaleFor(source: HistoryResultRecoverySource, decision: ValidatedRecoveryDecision): string {
	const result = source.resultKind === "ignored" ? "Ignored" : "Rejected";
	return `Recovered by user from ${result} ${decision} result`;
}

function draft(
	source: HistoryResultRecoverySource,
	content: string,
	type: MemoryType,
	scope: MemoryScope,
	decision: ValidatedRecoveryDecision,
): HistoryResultRecoveryDraft {
	if (findLikelySecrets(content).length > 0) {
		throw new HistoryResultRecoveryError("secret-detected", "候选内容疑似包含秘密，无法恢复");
	}
	return Object.freeze({
		jobId: source.jobId,
		operationId: source.operationId,
		proposalFingerprint: source.proposalFingerprint,
		content,
		type,
		scope,
		rationale: rationaleFor(source, decision),
	});
}

function editedFields(edits: HistoryResultRecoveryEdits): readonly string[] {
	return Object.keys(edits);
}

function validatedEdits(edits: HistoryResultRecoveryEdits): {
	readonly content: string;
	readonly type: MemoryType;
	readonly scope: MemoryScope;
} {
	const keys = editedFields(edits);
	if (keys.length !== 3 || keys.some((key) => key !== "content" && key !== "type" && key !== "scope")) {
		throw new HistoryResultRecoveryError("invalid-edits", "恢复候选必须重新确认内容、类型和范围");
	}
	const content = boundedMemoryOperationContent(edits.content);
	if (!content || typeof edits.type !== "string" || !isMemoryType(edits.type) ||
		(edits.scope !== "project" && edits.scope !== "global")) {
		throw new HistoryResultRecoveryError("invalid-edits", "恢复候选必须提供有效的内容、类型和范围");
	}
	return { content, type: edits.type, scope: edits.scope };
}

export function buildHistoryResultRecoveryDraft(
	source: HistoryResultRecoverySource,
	edits: HistoryResultRecoveryEdits,
): HistoryResultRecoveryDraft {
	const decision = validateRecoverySource(source);
	if (source.recoverability === "direct-candidate") {
		if (editedFields(edits).length > 0) {
			throw new HistoryResultRecoveryError("invalid-edits", "直接恢复的候选不能覆盖规范化内容");
		}
		const proposal = source.proposal;
		const rawContent = proposal?.content?.trim() ?? "";
		const content = boundedMemoryOperationContent(rawContent);
		if (rawContent && !content) {
			throw new HistoryResultRecoveryError("invalid-edits", "恢复候选内容超过允许长度");
		}
		if (
			source.resultKind !== "ignored" || source.decisionCode === undefined ||
			source.decisionCode === "confirmed-skip" ||
			!IGNORED_MEMORY_DECISION_CODES.includes(source.decisionCode as IgnoredMemoryDecisionCode) ||
			proposal?.action !== "create" || !content ||
			typeof proposal.type !== "string" || !isMemoryType(proposal.type) ||
			(proposal.scope !== "project" && proposal.scope !== "global")
		) {
			throw new HistoryResultRecoveryError("not-recoverable", "整理结果不再满足直接恢复条件");
		}
		return draft(source, content, proposal.type, proposal.scope, decision);
	}
	if (source.recoverability === "blank-candidate" && source.proposal?.content?.trim()) {
		throw new HistoryResultRecoveryError("not-recoverable", "空白恢复来源包含不可预填内容");
	}
	const values = validatedEdits(edits);
	return draft(source, values.content, values.type, values.scope, decision);
}
