import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExtractionProgress } from "../domain/extraction-progress.ts";
import {
	type MemoryDecisionCode,
	validateMemoryDecision,
} from "../domain/memory-decision.ts";

export type ExtractionMode = "automatic" | "manual-review";
export type ExtractionJobStatus = "pending" | "running" | "generated" | "committed" | "failed";
export type ExtractionAttemptStatus = "running" | "llm-succeeded" | "failed" | "interrupted";
export type ExtractionIdFactory = (prefix: "job" | "att") => string;

export interface ExtractionJobIdentity {
	readonly sessionId: string;
	readonly branchId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
	readonly mode: ExtractionMode;
	readonly contentFingerprint: string;
	readonly pipelineVersion: string;
}

export interface ExtractionJob extends ExtractionJobIdentity {
	readonly id: string;
	readonly extractionKey: string;
	readonly status: ExtractionJobStatus;
	readonly normalizedProposals?: readonly unknown[];
	readonly errorCategory?: string;
	readonly errorMessage?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly generatedAt?: string;
	readonly committedAt?: string;
}

export interface ExtractionAttempt {
	readonly id: string;
	readonly jobId: string;
	readonly attemptNumber: number;
	readonly status: ExtractionAttemptStatus;
	readonly provider?: string;
	readonly model?: string;
	readonly errorCategory?: string;
	readonly errorMessage?: string;
	readonly startedAt: string;
	readonly completedAt?: string;
}

export interface ExtractionOperationCommit {
	readonly operationId: string;
	readonly proposalIndex: number;
	readonly proposalFingerprint: string;
	readonly operationType: "create" | "reinforce" | "supersede" | "ignore";
	readonly resultKind: "active" | "candidate" | "evidence" | "ignored" | "rejected";
	readonly decisionCode?: MemoryDecisionCode;
	readonly artifactId?: string;
	readonly evidenceEntryIds: readonly string[];
}

export interface ConfirmedSkipIdentity {
	readonly sessionId: string;
	readonly branchId: string;
	readonly startEntryId: string;
	readonly endEntryId: string;
	readonly startSequence: number;
	readonly endSequence: number;
}

interface JobRow {
	id: string;
	extraction_key: string;
	session_id: string;
	branch_id: string;
	start_entry_id: string;
	end_entry_id: string;
	start_sequence: number;
	end_sequence: number;
	mode: ExtractionMode;
	content_fingerprint: string;
	pipeline_version: string;
	status: ExtractionJobStatus;
	normalized_proposals_json: string | null;
	error_category: string | null;
	error_message: string | null;
	created_at: string;
	updated_at: string;
	generated_at: string | null;
	committed_at: string | null;
}

interface AttemptRow {
	id: string;
	job_id: string;
	attempt_number: number;
	status: ExtractionAttemptStatus;
	model_provider: string | null;
	model_id: string | null;
	error_category: string | null;
	error_message: string | null;
	started_at: string;
	completed_at: string | null;
}

interface OperationRow {
	operation_id: string;
	job_id: string;
	proposal_index: number;
	proposal_fingerprint: string;
	operation_type: ExtractionOperationCommit["operationType"];
	result_kind: ExtractionOperationCommit["resultKind"];
	decision_code: string | null;
	artifact_id: string | null;
	evidence_entry_ids_json: string;
}

const MAX_PROPOSAL_JSON_CHARACTERS = 1_000_000;

export function extractionProposalFingerprint(value: unknown): string {
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new TypeError("Extraction proposal must be JSON-serializable");
	return createHash("sha256").update(serialized).digest("hex");
}

function required(value: string, label: string): string {
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${label} must be non-empty`);
	return normalized;
}

function normalizedIdentity(identity: ExtractionJobIdentity): ExtractionJobIdentity {
	if (!Number.isInteger(identity.startSequence) || identity.startSequence < 0) {
		throw new TypeError("Start sequence must be a non-negative integer");
	}
	if (!Number.isInteger(identity.endSequence) || identity.endSequence < identity.startSequence) {
		throw new TypeError("End sequence must be an integer at or after start sequence");
	}
	return {
		sessionId: required(identity.sessionId, "Session ID"),
		branchId: required(identity.branchId, "Branch ID"),
		startEntryId: required(identity.startEntryId, "Start Entry ID"),
		endEntryId: required(identity.endEntryId, "End Entry ID"),
		startSequence: identity.startSequence,
		endSequence: identity.endSequence,
		mode: identity.mode,
		contentFingerprint: required(identity.contentFingerprint, "Content fingerprint"),
		pipelineVersion: required(identity.pipelineVersion, "Pipeline version"),
	};
}

export function buildExtractionKey(identity: ExtractionJobIdentity): string {
	const value = normalizedIdentity(identity);
	return createHash("sha256").update(JSON.stringify([
		value.sessionId,
		value.branchId,
		value.startEntryId,
		value.endEntryId,
		value.startSequence,
		value.endSequence,
		value.mode,
		value.contentFingerprint,
		value.pipelineVersion,
	])).digest("hex");
}

function jsonSafeArray(value: readonly unknown[]): string {
	if (!Array.isArray(value)) throw new TypeError("Normalized proposals must be an array");
	let serialized: string;
	try {
		serialized = JSON.stringify(value, (_key, item) => {
			if (typeof item === "bigint" || typeof item === "function" || typeof item === "symbol" || item === undefined) {
				throw new TypeError("Normalized proposals must contain JSON-safe values only");
			}
			if (typeof item === "number" && !Number.isFinite(item)) {
				throw new TypeError("Normalized proposals must contain finite numbers");
			}
			return item;
		});
	} catch (error) {
		throw error instanceof TypeError ? error : new TypeError("Normalized proposals must be JSON-safe", { cause: error });
	}
	if (serialized.length > MAX_PROPOSAL_JSON_CHARACTERS) throw new TypeError("Normalized proposals exceed storage limit");
	return serialized;
}

export class ExtractionStore {
	private readonly db: DatabaseSync;
	private readonly now: () => Date;
	private readonly createId: ExtractionIdFactory;

	constructor(db: DatabaseSync, options: { now: () => Date; createId: ExtractionIdFactory }) {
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

	private jobFromRow(row: JobRow): ExtractionJob {
		return {
			id: row.id,
			extractionKey: row.extraction_key,
			sessionId: row.session_id,
			branchId: row.branch_id,
			startEntryId: row.start_entry_id,
			endEntryId: row.end_entry_id,
			startSequence: row.start_sequence,
			endSequence: row.end_sequence,
			mode: row.mode,
			contentFingerprint: row.content_fingerprint,
			pipelineVersion: row.pipeline_version,
			status: row.status,
			normalizedProposals: row.normalized_proposals_json
				? JSON.parse(row.normalized_proposals_json) as unknown[]
				: undefined,
			errorCategory: row.error_category ?? undefined,
			errorMessage: row.error_message ?? undefined,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			generatedAt: row.generated_at ?? undefined,
			committedAt: row.committed_at ?? undefined,
		};
	}

	private attemptFromRow(row: AttemptRow): ExtractionAttempt {
		return {
			id: row.id,
			jobId: row.job_id,
			attemptNumber: row.attempt_number,
			status: row.status,
			provider: row.model_provider ?? undefined,
			model: row.model_id ?? undefined,
			errorCategory: row.error_category ?? undefined,
			errorMessage: row.error_message ?? undefined,
			startedAt: row.started_at,
			completedAt: row.completed_at ?? undefined,
		};
	}

	getJob(id: string): ExtractionJob | undefined {
		const row = this.db.prepare("SELECT * FROM extraction_jobs WHERE id = ?").get(id) as JobRow | undefined;
		return row ? this.jobFromRow(row) : undefined;
	}

	getJobByKey(key: string): ExtractionJob | undefined {
		const row = this.db.prepare("SELECT * FROM extraction_jobs WHERE extraction_key = ?").get(key) as JobRow | undefined;
		return row ? this.jobFromRow(row) : undefined;
	}

	listRecentJobs(limit = 20): readonly ExtractionJob[] {
		if (!Number.isInteger(limit) || limit <= 0 || limit > 100) throw new TypeError("Job limit must be between 1 and 100");
		const rows = this.db.prepare("SELECT * FROM extraction_jobs ORDER BY updated_at DESC, id DESC LIMIT ?")
			.all(limit) as unknown as JobRow[];
		return rows.map((row) => this.jobFromRow(row));
	}

	listRecentSessionJobs(limit = 20): readonly ExtractionJob[] {
		if (!Number.isInteger(limit) || limit <= 0 || limit > 20) {
			throw new TypeError("Session Job limit must be between 1 and 20");
		}
		const rows = this.db.prepare(`
			SELECT * FROM extraction_jobs
			WHERE branch_id <> 'memory-management'
				AND pipeline_version NOT LIKE 'memory-management-%'
			ORDER BY updated_at DESC, id DESC LIMIT ?
		`).all(limit) as unknown as JobRow[];
		return Object.freeze(rows.map((row) => Object.freeze(this.jobFromRow(row))));
	}

	listRecoverableJobs(sessionId: string, branchId: string, limit = 100): readonly ExtractionJob[] {
		if (!Number.isInteger(limit) || limit <= 0 || limit > 500) throw new TypeError("Recoverable Job limit must be between 1 and 500");
		const rows = this.db.prepare(`
			SELECT * FROM extraction_jobs
			WHERE session_id = ? AND branch_id = ? AND status IN ('pending', 'running', 'generated', 'failed')
			ORDER BY start_sequence, end_sequence DESC, updated_at, id LIMIT ?
		`).all(required(sessionId, "Session ID"), required(branchId, "Branch ID"), limit) as unknown as JobRow[];
		return Object.freeze(rows.map((row) => Object.freeze(this.jobFromRow(row))));
	}

	listOperations(jobId?: string): readonly ExtractionOperationCommit[] {
		const rows = (jobId
			? this.db.prepare("SELECT * FROM memory_operations WHERE job_id = ? ORDER BY proposal_index").all(jobId)
			: this.db.prepare("SELECT * FROM memory_operations ORDER BY created_at, operation_id").all()) as unknown as OperationRow[];
		return rows.map((row) => Object.freeze({
			operationId: row.operation_id,
			proposalIndex: row.proposal_index,
			proposalFingerprint: row.proposal_fingerprint,
			operationType: row.operation_type,
			resultKind: row.result_kind,
			decisionCode: row.decision_code ? row.decision_code as MemoryDecisionCode : undefined,
			artifactId: row.artifact_id ?? undefined,
			evidenceEntryIds: Object.freeze(JSON.parse(row.evidence_entry_ids_json) as string[]),
		}));
	}

	claimJob(identity: ExtractionJobIdentity): { job: ExtractionJob; created: boolean } {
		const value = normalizedIdentity(identity);
		const extractionKey = buildExtractionKey(value);
		const timestamp = this.now().toISOString();
		const id = this.createId("job");
		const result = this.db.prepare(`
			INSERT OR IGNORE INTO extraction_jobs (
				id, extraction_key, session_id, branch_id, start_entry_id, end_entry_id,
				start_sequence, end_sequence, mode, content_fingerprint, pipeline_version,
				status, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
		`).run(
			id, extractionKey, value.sessionId, value.branchId, value.startEntryId, value.endEntryId,
			value.startSequence, value.endSequence, value.mode, value.contentFingerprint, value.pipelineVersion,
			timestamp, timestamp,
		);
		return { job: this.getJobByKey(extractionKey)!, created: result.changes === 1 };
	}

	markJobRunning(id: string): ExtractionJob {
		const timestamp = this.now().toISOString();
		const result = this.db.prepare(`
			UPDATE extraction_jobs SET status = 'running', error_category = NULL, error_message = NULL, updated_at = ?
			WHERE id = ? AND status IN ('pending', 'failed')
		`).run(timestamp, id);
		if (result.changes !== 1) throw new Error(`Pending or failed Extraction Job not found: ${id}`);
		return this.getJob(id)!;
	}

	saveGeneratedProposals(id: string, proposals: readonly unknown[]): ExtractionJob {
		const serialized = jsonSafeArray(proposals);
		const succeeded = this.db.prepare(`
			SELECT 1 AS found FROM extraction_attempts
			WHERE job_id = ? AND status = 'llm-succeeded' LIMIT 1
		`).get(id) as { found: number } | undefined;
		if (!succeeded) throw new Error(`Extraction Job has no successful LLM Attempt: ${id}`);
		const timestamp = this.now().toISOString();
		const result = this.db.prepare(`
			UPDATE extraction_jobs SET status = 'generated', normalized_proposals_json = ?,
				error_category = NULL, error_message = NULL, generated_at = ?, updated_at = ?
			WHERE id = ? AND status = 'running'
		`).run(serialized, timestamp, timestamp, id);
		if (result.changes !== 1) throw new Error(`Running Extraction Job not found: ${id}`);
		return this.getJob(id)!;
	}

	markJobFailed(id: string, category: string, redactedMessage: string): ExtractionJob {
		const timestamp = this.now().toISOString();
		const result = this.db.prepare(`
			UPDATE extraction_jobs SET status = 'failed', error_category = ?, error_message = ?, updated_at = ?
			WHERE id = ? AND status IN ('pending', 'running')
		`).run(required(category, "Error category"), required(redactedMessage, "Redacted error"), timestamp, id);
		if (result.changes !== 1) throw new Error(`Pending or running Extraction Job not found: ${id}`);
		return this.getJob(id)!;
	}

	startAttempt(jobId: string, metadata: { provider?: string; model?: string } = {}): ExtractionAttempt {
		return this.transaction(() => {
			const job = this.getJob(jobId);
			if (!job || job.status === "generated" || job.status === "committed") {
				throw new Error(`Retryable Extraction Job not found: ${jobId}`);
			}
			const blocking = this.db.prepare(`
				SELECT status FROM extraction_attempts
				WHERE job_id = ? AND status IN ('running', 'llm-succeeded') LIMIT 1
			`).get(jobId) as { status: ExtractionAttemptStatus } | undefined;
			if (blocking) throw new Error(`Extraction Job already has a ${blocking.status} Attempt: ${jobId}`);
			const row = this.db.prepare("SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next FROM extraction_attempts WHERE job_id = ?")
				.get(jobId) as { next: number };
			const id = this.createId("att");
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				INSERT INTO extraction_attempts (
					id, job_id, attempt_number, status, model_provider, model_id, started_at
				) VALUES (?, ?, ?, 'running', ?, ?, ?)
			`).run(id, jobId, row.next, metadata.provider?.trim() || null, metadata.model?.trim() || null, timestamp);
			this.db.prepare("UPDATE extraction_jobs SET status = 'running', updated_at = ? WHERE id = ?")
				.run(timestamp, jobId);
			return this.listAttempts(jobId).at(-1)!;
		});
	}

	finishAttempt(
		id: string,
		input:
			| { status: "llm-succeeded" }
			| { status: "failed" | "interrupted"; errorCategory: string; redactedError: string },
	): ExtractionAttempt {
		return this.transaction(() => {
			const current = this.db.prepare("SELECT * FROM extraction_attempts WHERE id = ?").get(id) as AttemptRow | undefined;
			if (!current || current.status !== "running") throw new Error(`Running Extraction Attempt not found: ${id}`);
			const timestamp = this.now().toISOString();
			const category = input.status === "llm-succeeded" ? null : required(input.errorCategory, "Error category");
			const message = input.status === "llm-succeeded" ? null : required(input.redactedError, "Redacted error");
			const result = this.db.prepare(`
				UPDATE extraction_attempts SET status = ?, error_category = ?, error_message = ?, completed_at = ?
				WHERE id = ? AND status = 'running'
			`).run(input.status, category, message, timestamp, id);
			if (result.changes !== 1) throw new Error(`Running Extraction Attempt not found: ${id}`);
			if (input.status === "failed" || input.status === "interrupted") {
				this.db.prepare(`
					UPDATE extraction_jobs SET status = 'failed', error_category = ?, error_message = ?, updated_at = ?
					WHERE id = ? AND status = 'running'
				`).run(category, message, timestamp, current.job_id);
			}
			const row = this.db.prepare("SELECT * FROM extraction_attempts WHERE id = ?").get(id) as AttemptRow;
			return this.attemptFromRow(row);
		});
	}

	listAttempts(jobId: string): readonly ExtractionAttempt[] {
		const rows = this.db.prepare("SELECT * FROM extraction_attempts WHERE job_id = ? ORDER BY attempt_number")
			.all(jobId) as unknown as AttemptRow[];
		return rows.map((row) => this.attemptFromRow(row));
	}

	interruptIncompleteJob(id: string, redactedMessage: string): ExtractionJob {
		return this.transaction(() => {
			const job = this.getJob(id);
			if (!job || job.status !== "running") throw new Error(`Running Extraction Job not found: ${id}`);
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				UPDATE extraction_attempts SET status = 'interrupted', error_category = 'process-interrupted',
					error_message = ?, completed_at = ?
				WHERE job_id = ? AND status IN ('running', 'llm-succeeded')
			`).run(required(redactedMessage, "Redacted error"), timestamp, id);
			this.db.prepare(`
				UPDATE extraction_jobs SET status = 'failed', error_category = 'process-interrupted',
					error_message = ?, updated_at = ? WHERE id = ? AND status = 'running'
			`).run(redactedMessage, timestamp, id);
			return this.getJob(id)!;
		});
	}

	getProgress(sessionId: string, branchId: string): ExtractionProgress | undefined {
		const row = this.db.prepare(`
			SELECT session_id, branch_id, processed_through_entry_id, processed_through_sequence,
				unprocessed_turn_count, updated_at FROM extraction_progress
			WHERE session_id = ? AND branch_id = ?
		`).get(sessionId, branchId) as {
			session_id: string; branch_id: string; processed_through_entry_id: string | null;
			processed_through_sequence: number; unprocessed_turn_count: number; updated_at: string;
		} | undefined;
		return row ? {
			sessionId: row.session_id,
			branchId: row.branch_id,
			processedThroughEntryId: row.processed_through_entry_id,
			processedThroughSequence: row.processed_through_sequence,
			unprocessedTurnCount: row.unprocessed_turn_count,
			updatedAt: row.updated_at,
		} : undefined;
	}

	private putProgressWithinTransaction(progress: ExtractionProgress): ExtractionProgress {
		const previous = this.getProgress(progress.sessionId, progress.branchId);
		if (previous && progress.processedThroughSequence < previous.processedThroughSequence) {
			throw new Error("Extraction Progress cannot move backward");
		}
		if (
			previous &&
			progress.processedThroughSequence === previous.processedThroughSequence &&
			progress.processedThroughEntryId !== previous.processedThroughEntryId
		) throw new Error("Extraction Progress Entry ID conflicts at the same sequence");
		this.db.prepare(`
			INSERT INTO extraction_progress (
				session_id, branch_id, processed_through_entry_id, processed_through_sequence,
				unprocessed_turn_count, updated_at
			) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(session_id, branch_id) DO UPDATE SET
				processed_through_entry_id = excluded.processed_through_entry_id,
				processed_through_sequence = excluded.processed_through_sequence,
				unprocessed_turn_count = excluded.unprocessed_turn_count,
				updated_at = excluded.updated_at
		`).run(
			progress.sessionId, progress.branchId, progress.processedThroughEntryId,
			progress.processedThroughSequence, progress.unprocessedTurnCount, progress.updatedAt,
		);
		return this.getProgress(progress.sessionId, progress.branchId)!;
	}

	putProgress(progress: ExtractionProgress): ExtractionProgress {
		return this.transaction(() => this.putProgressWithinTransaction(progress));
	}

	private operationPayload(operation: ExtractionOperationCommit): string {
		return JSON.stringify({
			proposalIndex: operation.proposalIndex,
			proposalFingerprint: operation.proposalFingerprint,
			operationType: operation.operationType,
			resultKind: operation.resultKind,
			decisionCode: operation.decisionCode ?? null,
			artifactId: operation.artifactId ?? null,
			evidenceEntryIds: operation.evidenceEntryIds,
		});
	}

	private assertCommittedReplay(jobId: string, operations: readonly ExtractionOperationCommit[]): void {
		const rows = this.db.prepare("SELECT * FROM memory_operations WHERE job_id = ? ORDER BY proposal_index")
			.all(jobId) as unknown as OperationRow[];
		if (rows.length !== operations.length) throw new Error("Committed Extraction operation replay does not match");
		for (const [index, row] of rows.entries()) {
			const operation = operations[index];
			const stored = JSON.stringify({
				proposalIndex: row.proposal_index,
				proposalFingerprint: row.proposal_fingerprint,
				operationType: row.operation_type,
				resultKind: row.result_kind,
				decisionCode: row.decision_code,
				artifactId: row.artifact_id,
				evidenceEntryIds: JSON.parse(row.evidence_entry_ids_json),
			});
			if (row.operation_id !== operation.operationId || stored !== this.operationPayload(operation)) {
				throw new Error(`Conflicting Extraction operation replay: ${operation.operationId}`);
			}
		}
	}

	private commitGeneratedWithinTransaction(input: {
		jobId: string;
		progress?: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
		applyEffects?: () => void;
		beforeCommitStep?: (step: "operations" | "effects" | "progress" | "job") => void;
	}): ExtractionJob {
		const timestamp = this.now().toISOString();
		for (const operation of input.operations) {
			validateMemoryDecision(operation.resultKind, operation.decisionCode);
			this.db.prepare(`
				INSERT INTO memory_operations (
					operation_id, job_id, proposal_index, proposal_fingerprint, operation_type,
					result_kind, decision_code, artifact_id, evidence_entry_ids_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				required(operation.operationId, "Operation ID"), input.jobId, operation.proposalIndex,
				required(operation.proposalFingerprint, "Proposal fingerprint"), operation.operationType,
				operation.resultKind, operation.decisionCode ?? null, operation.artifactId ?? null,
				JSON.stringify(operation.evidenceEntryIds), timestamp,
			);
		}
		input.beforeCommitStep?.("operations");
		input.applyEffects?.();
		input.beforeCommitStep?.("effects");
		if (input.progress) {
			this.putProgressWithinTransaction(input.progress);
			input.beforeCommitStep?.("progress");
		}
		input.beforeCommitStep?.("job");
		const result = this.db.prepare(`
			UPDATE extraction_jobs SET status = 'committed', committed_at = ?, updated_at = ?
			WHERE id = ? AND status = 'generated'
		`).run(timestamp, timestamp, input.jobId);
		if (result.changes !== 1) throw new Error(`Generated Extraction Job changed during commit: ${input.jobId}`);
		return this.getJob(input.jobId)!;
	}

	commitJob(input: {
		jobId: string;
		progress: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
		applyEffects?: () => void;
		beforeCommitStep?: (step: "operations" | "effects" | "progress" | "job") => void;
	}): ExtractionJob {
		const current = this.getJob(input.jobId);
		if (!current) throw new Error(`Extraction Job not found: ${input.jobId}`);
		if (current.sessionId !== input.progress.sessionId || current.branchId !== input.progress.branchId) {
			throw new Error(`Extraction Job and Progress identity mismatch: ${input.jobId}`);
		}
		if (current.status === "committed") {
			this.assertCommittedReplay(input.jobId, input.operations);
			return current;
		}
		if (current.status !== "generated") throw new Error(`Generated Extraction Job not found: ${input.jobId}`);
		return this.transaction(() => this.commitGeneratedWithinTransaction(input));
	}

	commitPreparedJob(input: {
		identity: ExtractionJobIdentity;
		normalizedProposals: readonly unknown[];
		operations: readonly ExtractionOperationCommit[];
		applyEffects?: (jobId: string) => void;
		beforeCommitStep?: (step: "operations" | "effects" | "job") => void;
	}): ExtractionJob {
		const proposals = jsonSafeArray(input.normalizedProposals);
		return this.transaction(() => {
			const claimed = this.claimJob(input.identity).job;
			if (claimed.status === "committed") {
				if (JSON.stringify(claimed.normalizedProposals ?? []) !== proposals) {
					throw new Error(`Conflicting prepared Extraction proposal replay: ${claimed.id}`);
				}
				this.assertCommittedReplay(claimed.id, input.operations);
				return claimed;
			}
			if (claimed.status !== "pending") throw new Error(`Pending prepared Extraction Job not found: ${claimed.id}`);
			const timestamp = this.now().toISOString();
			const generated = this.db.prepare(`
				UPDATE extraction_jobs SET status = 'generated', normalized_proposals_json = ?,
					generated_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'
			`).run(proposals, timestamp, timestamp, claimed.id);
			if (generated.changes !== 1) throw new Error(`Pending prepared Extraction Job changed: ${claimed.id}`);
			return this.commitGeneratedWithinTransaction({
				jobId: claimed.id,
				operations: input.operations,
				applyEffects: () => input.applyEffects?.(claimed.id),
				beforeCommitStep: (step) => {
					if (step !== "progress") input.beforeCommitStep?.(step);
				},
			});
		});
	}

	commitConfirmedSkip(input: { identity: ConfirmedSkipIdentity; progress: ExtractionProgress }): ExtractionJob {
		const { identity, progress } = input;
		if (identity.sessionId !== progress.sessionId || identity.branchId !== progress.branchId ||
			identity.endEntryId !== progress.processedThroughEntryId || identity.endSequence !== progress.processedThroughSequence) {
			throw new Error("Confirmed Skip identity mismatch");
		}
		const contentFingerprint = createHash("sha256").update(JSON.stringify([
			identity.sessionId, identity.branchId, identity.startEntryId, identity.endEntryId,
			identity.startSequence, identity.endSequence,
		])).digest("hex");
		const jobIdentity: ExtractionJobIdentity = {
			...identity,
			mode: "manual-review",
			contentFingerprint,
			pipelineVersion: "memory-skip-v1",
		};
		return this.transaction(() => {
			const claimed = this.claimJob(jobIdentity).job;
			const operation: ExtractionOperationCommit = {
				operationId: `op_skip_${claimed.extractionKey.slice(0, 32)}`,
				proposalIndex: 0,
				proposalFingerprint: contentFingerprint,
				operationType: "ignore",
				resultKind: "ignored",
				decisionCode: "confirmed-skip",
				evidenceEntryIds: Object.freeze([]),
			};
			if (claimed.status === "committed") {
				this.assertCommittedReplay(claimed.id, [operation]);
				return claimed;
			}
			if (claimed.status !== "pending") throw new Error(`Pending confirmed Skip Job not found: ${claimed.id}`);
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				UPDATE extraction_jobs SET status = 'generated', normalized_proposals_json = '[]',
					generated_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'
			`).run(timestamp, timestamp, claimed.id);
			return this.commitGeneratedWithinTransaction({ jobId: claimed.id, progress, operations: [operation] });
		});
	}
}
