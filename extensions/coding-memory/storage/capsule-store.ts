import type { DatabaseSync } from "node:sqlite";
import { redactLikelySecrets } from "../candidate-consolidator.ts";

export type CapsuleMode = "entry" | "range";
export type CapsuleReason = "normal" | "emergency";
export type CapsuleSourceQuality = "raw" | "summary-derived";
export type CapsuleMemoryCoverage = "complete" | "pending";
export type CapsuleStatus = "generated" | "active" | "inactive" | "failed";
export type CapsuleAuditActor = "system" | "user" | "memory-llm";
export type CapsuleAuditEvent = "activated" | "deactivated" | "recovered";

export interface CapsuleCoverageEntry {
	readonly entryId: string;
	readonly sequence: number;
}

export type CapsuleSourceRef =
	| { readonly kind: "direct-entry" | "effective-entry"; readonly entryId: string; readonly sequence: number }
	| { readonly kind: "included-capsule" | "parent-capsule"; readonly capsuleId: string };

export interface SessionCapsule {
	readonly id: string;
	readonly sessionId: string;
	readonly branchId: string;
	readonly mode: CapsuleMode;
	readonly reason: CapsuleReason;
	readonly sourceQuality: CapsuleSourceQuality;
	readonly memoryCoverage: CapsuleMemoryCoverage;
	readonly status: CapsuleStatus;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly content?: string;
	readonly contentFingerprint: string;
	readonly pipelineVersion: string;
	readonly modelProvider?: string;
	readonly modelId?: string;
	readonly inputEstimatedTokens: number;
	readonly outputEstimatedTokens: number;
	readonly requiresReview: boolean;
	readonly createdAt: string;
	readonly activatedAt?: string;
	readonly deactivatedAt?: string;
	readonly recoveredAt?: string;
	readonly errorCategory?: string;
	readonly errorMessage?: string;
	readonly coverage: readonly CapsuleCoverageEntry[];
	readonly sources: readonly CapsuleSourceRef[];
}

export interface CreateCapsuleInput {
	readonly id?: string;
	readonly sessionId: string;
	readonly branchId: string;
	readonly mode: CapsuleMode;
	readonly reason: CapsuleReason;
	readonly sourceQuality: CapsuleSourceQuality;
	readonly memoryCoverage: CapsuleMemoryCoverage;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly content: string;
	readonly contentFingerprint: string;
	readonly pipelineVersion: string;
	readonly modelProvider?: string;
	readonly modelId?: string;
	readonly inputEstimatedTokens: number;
	readonly outputEstimatedTokens: number;
	readonly requiresReview: boolean;
	readonly coverage: readonly CapsuleCoverageEntry[];
	readonly sources: readonly CapsuleSourceRef[];
	readonly beforeCommitStep?: (step: "capsule" | "coverage" | "sources") => void;
}

export interface CreateFailedCapsuleInput extends CreateCapsuleInput {
	readonly errorCategory: string;
	readonly errorMessage: string;
}

export interface CapsuleActivationAudit {
	readonly id: string;
	readonly capsuleId: string;
	readonly eventType: CapsuleAuditEvent;
	readonly actor: CapsuleAuditActor;
	readonly relatedCapsuleId?: string;
	readonly summary: string;
	readonly createdAt: string;
}

export interface CapsuleStoreOptions {
	readonly now: () => Date;
	readonly createId: (prefix: "cap" | "caa") => string;
}

interface CapsuleRow {
	id: string;
	session_id: string;
	branch_id: string;
	mode: CapsuleMode;
	reason: CapsuleReason;
	source_quality: CapsuleSourceQuality;
	memory_coverage: CapsuleMemoryCoverage;
	status: CapsuleStatus;
	start_entry_id: string;
	end_entry_id: string;
	start_sequence: number;
	end_sequence: number;
	content: string | null;
	content_fingerprint: string;
	pipeline_version: string;
	model_provider: string | null;
	model_id: string | null;
	input_estimated_tokens: number;
	output_estimated_tokens: number;
	requires_review: number;
	created_at: string;
	activated_at: string | null;
	deactivated_at: string | null;
	recovered_at: string | null;
	error_category: string | null;
	error_message: string | null;
}

interface CoverageRow {
	entry_id: string;
	entry_sequence: number;
}

interface SourceRow {
	source_kind: CapsuleSourceRef["kind"];
	entry_id: string | null;
	entry_sequence: number | null;
	source_capsule_id: string | null;
}

interface AuditRow {
	id: string;
	capsule_id: string;
	event_type: CapsuleAuditEvent;
	actor: CapsuleAuditActor;
	related_capsule_id: string | null;
	summary: string;
	created_at: string;
}

interface NormalizedCapsuleInput {
	readonly id: string;
	readonly sessionId: string;
	readonly branchId: string;
	readonly mode: CapsuleMode;
	readonly reason: CapsuleReason;
	readonly sourceQuality: CapsuleSourceQuality;
	readonly memoryCoverage: CapsuleMemoryCoverage;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly content?: string;
	readonly contentFingerprint: string;
	readonly pipelineVersion: string;
	readonly modelProvider?: string;
	readonly modelId?: string;
	readonly inputEstimatedTokens: number;
	readonly outputEstimatedTokens: number;
	readonly requiresReview: boolean;
	readonly coverage: readonly CapsuleCoverageEntry[];
	readonly sources: readonly CapsuleSourceRef[];
	readonly status: "generated" | "failed";
	readonly errorCategory?: string;
	readonly errorMessage?: string;
}

const MAX_CONTENT_CHARACTERS = 200_000;
const MAX_ERROR_CHARACTERS = 2_000;

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function required(value: string, label: string, max = 1_000): string {
	if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${label} must be non-empty`);
	if (normalized.length > max) throw new TypeError(`${label} exceeds storage limit`);
	return normalized;
}

function nonNegativeInteger(value: number, label: string): number {
	if (!Number.isInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer`);
	return value;
}

function sourceIdentity(source: CapsuleSourceRef): string {
	return "entryId" in source
		? `${source.kind}:entry:${source.entryId}:${source.sequence}`
		: `${source.kind}:capsule:${source.capsuleId}`;
}

export class CapsuleStore {
	private readonly db: DatabaseSync;
	private readonly now: () => Date;
	private readonly createId: (prefix: "cap" | "caa") => string;

	constructor(db: DatabaseSync, options: CapsuleStoreOptions) {
		this.db = db;
		this.now = options.now;
		this.createId = options.createId;
	}

	private transaction<T>(operation: () => T): T {
		if (this.db.isTransaction) return operation();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
			throw error;
		}
	}

	private normalize(
		input: CreateCapsuleInput,
		failed?: { errorCategory: string; errorMessage: string },
	): NormalizedCapsuleInput {
		const id = required(input.id ?? this.createId("cap"), "Capsule ID");
		if (input.mode !== "entry" && input.mode !== "range") throw new TypeError("Capsule mode must be entry or range");
		if (input.reason !== "normal" && input.reason !== "emergency") throw new TypeError("Capsule reason must be normal or emergency");
		if (input.sourceQuality !== "raw" && input.sourceQuality !== "summary-derived") throw new TypeError("Invalid Capsule source quality");
		if (input.memoryCoverage !== "complete" && input.memoryCoverage !== "pending") throw new TypeError("Invalid Capsule Memory coverage");
		if (typeof input.requiresReview !== "boolean") throw new TypeError("Capsule review flag must be boolean");
		if (input.reason === "normal" && (input.memoryCoverage !== "complete" || input.requiresReview)) {
			throw new TypeError("Normal Capsule requires complete Memory coverage without review");
		}
		if (input.reason === "emergency" && input.memoryCoverage === "pending" && !input.requiresReview) {
			throw new TypeError("Pending Emergency Capsule requires review");
		}
		const startSequence = nonNegativeInteger(input.startSequence, "Start sequence");
		const endSequence = nonNegativeInteger(input.endSequence, "End sequence");
		if (endSequence < startSequence) throw new TypeError("Capsule range must be ordered");
		const startEntryId = required(input.startEntryId, "Start Entry ID");
		const endEntryId = required(input.endEntryId, "End Entry ID");
		if (input.mode === "entry" && (startSequence !== endSequence || startEntryId !== endEntryId)) {
			throw new TypeError("Entry Capsule range must contain exactly one Entry");
		}
		if (input.mode === "range" && endSequence === startSequence) {
			throw new TypeError("Range Capsule must contain more than one Entry");
		}
		const coverage = input.coverage.map((entry) => ({
			entryId: required(entry.entryId, "Coverage Entry ID"),
			sequence: nonNegativeInteger(entry.sequence, "Coverage sequence"),
		}));
		if (coverage.length === 0 || coverage[0]?.entryId !== startEntryId || coverage[0]?.sequence !== startSequence ||
			coverage.at(-1)?.entryId !== endEntryId || coverage.at(-1)?.sequence !== endSequence) {
			throw new TypeError("Capsule coverage must match its range endpoints");
		}
		for (let index = 1; index < coverage.length; index += 1) {
			if (coverage[index]!.sequence !== coverage[index - 1]!.sequence + 1) {
				throw new TypeError("Capsule coverage must be continuous and ordered");
			}
		}
		if (new Set(coverage.map((entry) => entry.entryId)).size !== coverage.length) {
			throw new TypeError("Capsule coverage Entry IDs must be unique");
		}
		const coverageKeys = new Set(coverage.map((entry) => `${entry.entryId}:${entry.sequence}`));
		const sources = input.sources.map((source): CapsuleSourceRef => {
			if (source.kind === "direct-entry" || source.kind === "effective-entry") {
				const normalized = {
					kind: source.kind,
					entryId: required(source.entryId, "Source Entry ID"),
					sequence: nonNegativeInteger(source.sequence, "Source Entry sequence"),
				};
				if (!coverageKeys.has(`${normalized.entryId}:${normalized.sequence}`)) {
					throw new TypeError("Capsule Entry source must appear in coverage");
				}
				return normalized;
			}
			return { kind: source.kind, capsuleId: required(source.capsuleId, "Source Capsule ID") };
		});
		if (sources.length === 0) throw new TypeError("Capsule requires at least one source");
		if (new Set(sources.map(sourceIdentity)).size !== sources.length) throw new TypeError("Capsule sources must be unique");
		if (sources.filter((source) => source.kind === "parent-capsule").length > 1) {
			throw new TypeError("Capsule can reference only one parent Capsule");
		}
		for (const source of sources) {
			if (!("capsuleId" in source)) continue;
			if (source.capsuleId === id) throw new TypeError("Capsule cannot reference itself");
			const existing = this.getCapsule(source.capsuleId);
			if (!existing) throw new TypeError(`Source Capsule not found: ${source.capsuleId}`);
			if (existing.status === "failed") throw new TypeError(`Failed Capsule cannot be a source: ${source.capsuleId}`);
			if (existing.sessionId !== input.sessionId.trim() || existing.branchId !== input.branchId.trim()) {
				throw new TypeError("Source Capsule must belong to the same Session branch");
			}
		}
		const content = failed ? undefined : required(input.content, "Capsule content", MAX_CONTENT_CHARACTERS);
		return deepFreeze({
			id,
			sessionId: required(input.sessionId, "Session ID"),
			branchId: required(input.branchId, "Branch ID"),
			mode: input.mode,
			reason: input.reason,
			sourceQuality: input.sourceQuality,
			memoryCoverage: input.memoryCoverage,
			startEntryId,
			endEntryId,
			startSequence,
			endSequence,
			content,
			contentFingerprint: required(input.contentFingerprint, "Content fingerprint"),
			pipelineVersion: required(input.pipelineVersion, "Pipeline version"),
			modelProvider: input.modelProvider?.trim() || undefined,
			modelId: input.modelId?.trim() || undefined,
			inputEstimatedTokens: nonNegativeInteger(input.inputEstimatedTokens, "Input token estimate"),
			outputEstimatedTokens: nonNegativeInteger(input.outputEstimatedTokens, "Output token estimate"),
			requiresReview: input.requiresReview,
			coverage,
			sources,
			status: failed ? "failed" : "generated",
			errorCategory: failed ? required(failed.errorCategory, "Error category") : undefined,
			errorMessage: failed
				? redactLikelySecrets(required(failed.errorMessage, "Error message", MAX_ERROR_CHARACTERS))
				: undefined,
		});
	}

	private coverageFor(id: string): CapsuleCoverageEntry[] {
		const rows = this.db.prepare(`
			SELECT entry_id, entry_sequence FROM capsule_coverage
			WHERE capsule_id = ? ORDER BY coverage_index
		`).all(id) as unknown as CoverageRow[];
		return rows.map((row) => ({ entryId: row.entry_id, sequence: row.entry_sequence }));
	}

	private sourcesFor(id: string): CapsuleSourceRef[] {
		const rows = this.db.prepare(`
			SELECT source_kind, entry_id, entry_sequence, source_capsule_id FROM capsule_sources
			WHERE capsule_id = ? ORDER BY source_index
		`).all(id) as unknown as SourceRow[];
		return rows.map((row) => row.source_kind === "direct-entry" || row.source_kind === "effective-entry"
			? { kind: row.source_kind, entryId: row.entry_id!, sequence: row.entry_sequence! }
			: { kind: row.source_kind, capsuleId: row.source_capsule_id! });
	}

	private fromRow(row: CapsuleRow): SessionCapsule {
		const content = row.content ?? undefined;
		const modelProvider = row.model_provider ?? undefined;
		const modelId = row.model_id ?? undefined;
		const activatedAt = row.activated_at ?? undefined;
		const deactivatedAt = row.deactivated_at ?? undefined;
		const recoveredAt = row.recovered_at ?? undefined;
		const errorCategory = row.error_category ?? undefined;
		const errorMessage = row.error_message ?? undefined;
		return deepFreeze({
			id: row.id,
			sessionId: row.session_id,
			branchId: row.branch_id,
			mode: row.mode,
			reason: row.reason,
			sourceQuality: row.source_quality,
			memoryCoverage: row.memory_coverage,
			status: row.status,
			startEntryId: row.start_entry_id,
			endEntryId: row.end_entry_id,
			startSequence: row.start_sequence,
			endSequence: row.end_sequence,
			...(content ? { content } : {}),
			contentFingerprint: row.content_fingerprint,
			pipelineVersion: row.pipeline_version,
			...(modelProvider ? { modelProvider } : {}),
			...(modelId ? { modelId } : {}),
			inputEstimatedTokens: row.input_estimated_tokens,
			outputEstimatedTokens: row.output_estimated_tokens,
			requiresReview: row.requires_review === 1,
			createdAt: row.created_at,
			...(activatedAt ? { activatedAt } : {}),
			...(deactivatedAt ? { deactivatedAt } : {}),
			...(recoveredAt ? { recoveredAt } : {}),
			...(errorCategory ? { errorCategory } : {}),
			...(errorMessage ? { errorMessage } : {}),
			coverage: this.coverageFor(row.id),
			sources: this.sourcesFor(row.id),
		});
	}

	getCapsule(id: string): SessionCapsule | undefined {
		const row = this.db.prepare("SELECT * FROM session_capsules WHERE id = ?").get(id) as CapsuleRow | undefined;
		return row ? this.fromRow(row) : undefined;
	}

	private findByFingerprint(input: NormalizedCapsuleInput): SessionCapsule | undefined {
		const row = this.db.prepare(`
			SELECT * FROM session_capsules
			WHERE session_id = ? AND branch_id = ? AND start_sequence = ? AND end_sequence = ?
				AND mode = ? AND reason = ? AND content_fingerprint = ? AND pipeline_version = ?
		`).get(
			input.sessionId, input.branchId, input.startSequence, input.endSequence,
			input.mode, input.reason, input.contentFingerprint, input.pipelineVersion,
		) as CapsuleRow | undefined;
		return row ? this.fromRow(row) : undefined;
	}

	private immutableShape(capsule: SessionCapsule): unknown {
		return {
			sessionId: capsule.sessionId, branchId: capsule.branchId, mode: capsule.mode, reason: capsule.reason,
			sourceQuality: capsule.sourceQuality, memoryCoverage: capsule.memoryCoverage,
			startEntryId: capsule.startEntryId, endEntryId: capsule.endEntryId,
			startSequence: capsule.startSequence, endSequence: capsule.endSequence,
			content: capsule.content, contentFingerprint: capsule.contentFingerprint,
			pipelineVersion: capsule.pipelineVersion, modelProvider: capsule.modelProvider, modelId: capsule.modelId,
			inputEstimatedTokens: capsule.inputEstimatedTokens, outputEstimatedTokens: capsule.outputEstimatedTokens,
			requiresReview: capsule.requiresReview, coverage: capsule.coverage, sources: capsule.sources,
			errorCategory: capsule.errorCategory, errorMessage: capsule.errorMessage,
		};
	}

	private normalizedShape(input: NormalizedCapsuleInput): unknown {
		return {
			sessionId: input.sessionId, branchId: input.branchId, mode: input.mode, reason: input.reason,
			sourceQuality: input.sourceQuality, memoryCoverage: input.memoryCoverage,
			startEntryId: input.startEntryId, endEntryId: input.endEntryId,
			startSequence: input.startSequence, endSequence: input.endSequence,
			content: input.content, contentFingerprint: input.contentFingerprint,
			pipelineVersion: input.pipelineVersion, modelProvider: input.modelProvider, modelId: input.modelId,
			inputEstimatedTokens: input.inputEstimatedTokens, outputEstimatedTokens: input.outputEstimatedTokens,
			requiresReview: input.requiresReview, coverage: input.coverage, sources: input.sources,
			errorCategory: input.errorCategory, errorMessage: input.errorMessage,
		};
	}

	private insert(input: NormalizedCapsuleInput, beforeCommitStep?: CreateCapsuleInput["beforeCommitStep"]): SessionCapsule {
		const existingById = this.getCapsule(input.id);
		const existingByFingerprint = this.findByFingerprint(input);
		const existing = existingById ?? existingByFingerprint;
		if (existing) {
			if (JSON.stringify(this.immutableShape(existing)) !== JSON.stringify(this.normalizedShape(input))) {
				throw new Error(`Capsule replay is conflicting: ${existing.id}`);
			}
			return existing;
		}
		return this.transaction(() => {
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				INSERT INTO session_capsules (
					id, session_id, branch_id, mode, reason, source_quality, memory_coverage, status,
					start_entry_id, end_entry_id, start_sequence, end_sequence, content, content_fingerprint,
					pipeline_version, model_provider, model_id, input_estimated_tokens, output_estimated_tokens,
					requires_review, created_at, error_category, error_message
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				input.id, input.sessionId, input.branchId, input.mode, input.reason, input.sourceQuality,
				input.memoryCoverage, input.status, input.startEntryId, input.endEntryId, input.startSequence,
				input.endSequence, input.content ?? null, input.contentFingerprint, input.pipelineVersion,
				input.modelProvider ?? null, input.modelId ?? null, input.inputEstimatedTokens,
				input.outputEstimatedTokens, input.requiresReview ? 1 : 0, timestamp,
				input.errorCategory ?? null, input.errorMessage ?? null,
			);
			beforeCommitStep?.("capsule");
			const insertCoverage = this.db.prepare(`
				INSERT INTO capsule_coverage (capsule_id, coverage_index, entry_id, entry_sequence)
				VALUES (?, ?, ?, ?)
			`);
			for (const [index, entry] of input.coverage.entries()) {
				insertCoverage.run(input.id, index, entry.entryId, entry.sequence);
			}
			beforeCommitStep?.("coverage");
			const insertSource = this.db.prepare(`
				INSERT INTO capsule_sources (
					capsule_id, source_index, source_kind, entry_id, entry_sequence, source_capsule_id
				) VALUES (?, ?, ?, ?, ?, ?)
			`);
			for (const [index, source] of input.sources.entries()) {
				insertSource.run(
					input.id, index, source.kind,
					"entryId" in source ? source.entryId : null,
					"entryId" in source ? source.sequence : null,
					"capsuleId" in source ? source.capsuleId : null,
				);
			}
			beforeCommitStep?.("sources");
			return this.getCapsule(input.id)!;
		});
	}

	createCapsule(input: CreateCapsuleInput): SessionCapsule {
		return this.insert(this.normalize(input), input.beforeCommitStep);
	}

	createFailedCapsule(input: CreateFailedCapsuleInput): SessionCapsule {
		return this.insert(this.normalize(input, {
			errorCategory: input.errorCategory,
			errorMessage: input.errorMessage,
		}), input.beforeCommitStep);
	}

	listCapsules(options: {
		readonly sessionId?: string;
		readonly branchId?: string;
		readonly status?: CapsuleStatus;
		readonly limit?: number;
	} = {}): SessionCapsule[] {
		const limit = options.limit ?? 100;
		if (!Number.isInteger(limit) || limit <= 0 || limit > 500) throw new TypeError("Capsule limit must be between 1 and 500");
		const conditions: string[] = [];
		const values: Array<string | number> = [];
		if (options.sessionId) { conditions.push("session_id = ?"); values.push(options.sessionId); }
		if (options.branchId) { conditions.push("branch_id = ?"); values.push(options.branchId); }
		if (options.status) { conditions.push("status = ?"); values.push(options.status); }
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.db.prepare(`
			SELECT * FROM session_capsules ${where}
			ORDER BY created_at DESC, id DESC LIMIT ?
		`).all(...values, limit) as unknown as CapsuleRow[];
		return rows.map((row) => this.fromRow(row));
	}

	listActiveCapsules(sessionId: string, branchId: string): SessionCapsule[] {
		return this.listCapsules({ sessionId, branchId, status: "active", limit: 500 })
			.sort((left, right) => left.startSequence - right.startSequence || left.id.localeCompare(right.id));
	}

	private insertAudit(
		capsuleId: string,
		eventType: CapsuleAuditEvent,
		actor: CapsuleAuditActor,
		summary: string,
		relatedCapsuleId?: string,
	): void {
		this.db.prepare(`
			INSERT INTO capsule_activation_audit (
				id, capsule_id, event_type, actor, related_capsule_id, summary, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(
			this.createId("caa"), capsuleId, eventType, actor, relatedCapsuleId ?? null,
			required(summary, "Capsule audit summary", MAX_ERROR_CHARACTERS), this.now().toISOString(),
		);
	}

	activateCapsule(
		id: string,
		actor: CapsuleAuditActor,
		summary: string,
		beforeCommitStep?: (step: "old-deactivate" | "new-activate" | "audit") => void,
	): SessionCapsule {
		const current = this.getCapsule(id);
		if (!current) throw new Error(`Capsule not found: ${id}`);
		if (current.status === "active") return current;
		if (current.status === "failed") throw new Error(`Failed Capsule cannot be activated: ${id}`);
		return this.transaction(() => {
			const timestamp = this.now().toISOString();
			const overlaps = this.db.prepare(`
				SELECT * FROM session_capsules
				WHERE session_id = ? AND branch_id = ? AND status = 'active' AND id <> ?
					AND NOT (end_sequence < ? OR start_sequence > ?)
				ORDER BY start_sequence, id
			`).all(current.sessionId, current.branchId, id, current.startSequence, current.endSequence) as unknown as CapsuleRow[];
			for (const overlap of overlaps) {
				this.db.prepare(`
					UPDATE session_capsules SET status = 'inactive', deactivated_at = ?
					WHERE id = ? AND status = 'active'
				`).run(timestamp, overlap.id);
			}
			beforeCommitStep?.("old-deactivate");
			const updated = this.db.prepare(`
				UPDATE session_capsules SET status = 'active', activated_at = ?, deactivated_at = NULL
				WHERE id = ? AND status IN ('generated', 'inactive')
			`).run(timestamp, id);
			if (updated.changes !== 1) throw new Error(`Capsule is not activatable: ${id}`);
			beforeCommitStep?.("new-activate");
			for (const overlap of overlaps) {
				this.insertAudit(overlap.id, "deactivated", actor, `Replaced by Capsule ${id}`, id);
			}
			this.insertAudit(id, "activated", actor, summary, overlaps[0]?.id);
			beforeCommitStep?.("audit");
			return this.getCapsule(id)!;
		});
	}

	deactivateCapsule(id: string, actor: CapsuleAuditActor, summary: string): SessionCapsule {
		const current = this.getCapsule(id);
		if (!current) throw new Error(`Capsule not found: ${id}`);
		if (current.status === "inactive") return current;
		if (current.status !== "active") throw new Error(`Only an active Capsule can be deactivated: ${id}`);
		return this.transaction(() => {
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				UPDATE session_capsules SET status = 'inactive', deactivated_at = ?
				WHERE id = ? AND status = 'active'
			`).run(timestamp, id);
			this.insertAudit(id, "deactivated", actor, summary);
			return this.getCapsule(id)!;
		});
	}

	markMemoryCoverageComplete(id: string, actor: CapsuleAuditActor, summary: string): SessionCapsule {
		const current = this.getCapsule(id);
		if (!current) throw new Error(`Capsule not found: ${id}`);
		if (current.reason === "emergency" && current.memoryCoverage === "complete" && current.recoveredAt) return current;
		if (current.reason !== "emergency" || current.memoryCoverage !== "pending") {
			throw new Error("Emergency Capsule must have pending Memory coverage before recovery");
		}
		return this.transaction(() => {
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				UPDATE session_capsules SET memory_coverage = 'complete', recovered_at = ?
				WHERE id = ? AND reason = 'emergency' AND memory_coverage = 'pending'
			`).run(timestamp, id);
			this.insertAudit(id, "recovered", actor, summary);
			return this.getCapsule(id)!;
		});
	}

	recoverPendingEmergencyCapsulesThrough(input: {
		readonly sessionId: string;
		readonly branchId: string;
		readonly endSequence: number;
		readonly actor: CapsuleAuditActor;
		readonly summary: string;
	}): readonly SessionCapsule[] {
		const sessionId = required(input.sessionId, "Session ID");
		const branchId = required(input.branchId, "Branch ID");
		const endSequence = nonNegativeInteger(input.endSequence, "Recovery end sequence");
		const summary = required(input.summary, "Capsule audit summary", MAX_ERROR_CHARACTERS);
		return this.transaction(() => {
			const rows = this.db.prepare(`
				SELECT id FROM session_capsules
				WHERE session_id = ? AND branch_id = ? AND reason = 'emergency'
					AND memory_coverage = 'pending' AND status <> 'failed' AND end_sequence <= ?
				ORDER BY end_sequence, start_sequence, id
			`).all(sessionId, branchId, endSequence) as unknown as Array<{ id: string }>;
			const recovered: SessionCapsule[] = [];
			for (const row of rows) {
				const timestamp = this.now().toISOString();
				const updated = this.db.prepare(`
					UPDATE session_capsules SET memory_coverage = 'complete', recovered_at = ?
					WHERE id = ? AND reason = 'emergency' AND memory_coverage = 'pending'
				`).run(timestamp, row.id);
				if (updated.changes !== 1) throw new Error(`Emergency Capsule recovery raced: ${row.id}`);
				this.insertAudit(row.id, "recovered", input.actor, summary);
				recovered.push(this.getCapsule(row.id)!);
			}
			return Object.freeze(recovered);
		});
	}

	listActivationAudit(capsuleId?: string, limit = 500): CapsuleActivationAudit[] {
		if (!Number.isInteger(limit) || limit <= 0 || limit > 500) throw new TypeError("Capsule audit limit must be between 1 and 500");
		const rows = (capsuleId
			? this.db.prepare(`
				SELECT * FROM capsule_activation_audit WHERE capsule_id = ?
				ORDER BY created_at, id LIMIT ?
			`).all(capsuleId, limit)
			: this.db.prepare(`
				SELECT * FROM capsule_activation_audit ORDER BY created_at, id LIMIT ?
			`).all(limit)) as unknown as AuditRow[];
		return rows.map((row) => deepFreeze({
			id: row.id,
			capsuleId: row.capsule_id,
			eventType: row.event_type,
			actor: row.actor,
			relatedCapsuleId: row.related_capsule_id ?? undefined,
			summary: row.summary,
			createdAt: row.created_at,
		}));
	}
}
