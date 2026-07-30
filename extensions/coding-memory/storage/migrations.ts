import type { DatabaseSync } from "node:sqlite";

export const LATEST_MEMORY_SCHEMA_VERSION = 11;

function withImmediateTransaction(db: DatabaseSync, operation: () => void): void {
	db.exec("BEGIN IMMEDIATE");
	try {
		operation();
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Preserve the migration failure.
		}
		throw error;
	}
}

export function migrateToVersionSeven(db: DatabaseSync, beforeVersionCommit?: () => void): void {
	const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version >= 7) return;
	if (version !== 6) throw new Error(`Schema v7 migration requires schema v6, received v${version}`);

	withImmediateTransaction(db, () => {
		db.exec(`
			CREATE TABLE extraction_progress (
				session_id TEXT NOT NULL,
				branch_id TEXT NOT NULL,
				processed_through_entry_id TEXT,
				processed_through_sequence INTEGER NOT NULL DEFAULT -1,
				unprocessed_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (unprocessed_turn_count >= 0),
				updated_at TEXT NOT NULL,
				PRIMARY KEY (session_id, branch_id),
				CHECK (
					(processed_through_entry_id IS NULL AND processed_through_sequence = -1) OR
					(processed_through_entry_id IS NOT NULL AND processed_through_sequence >= 0)
				)
			);

			CREATE TABLE extraction_jobs (
				id TEXT PRIMARY KEY,
				extraction_key TEXT NOT NULL UNIQUE,
				session_id TEXT NOT NULL,
				branch_id TEXT NOT NULL,
				start_entry_id TEXT NOT NULL,
				end_entry_id TEXT NOT NULL,
				start_sequence INTEGER NOT NULL CHECK (start_sequence >= 0),
				end_sequence INTEGER NOT NULL CHECK (end_sequence >= start_sequence),
				mode TEXT NOT NULL CHECK (mode IN ('automatic', 'manual-review')),
				content_fingerprint TEXT NOT NULL,
				pipeline_version TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'generated', 'committed', 'failed')),
				normalized_proposals_json TEXT CHECK (
					normalized_proposals_json IS NULL OR json_valid(normalized_proposals_json)
				),
				error_category TEXT,
				error_message TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				generated_at TEXT,
				committed_at TEXT
			);
			CREATE INDEX extraction_jobs_session_range
				ON extraction_jobs(session_id, branch_id, start_sequence, end_sequence);
			CREATE INDEX extraction_jobs_status ON extraction_jobs(status, updated_at);

			CREATE TABLE extraction_attempts (
				id TEXT PRIMARY KEY,
				job_id TEXT NOT NULL REFERENCES extraction_jobs(id) ON DELETE CASCADE,
				attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
				status TEXT NOT NULL CHECK (status IN ('running', 'llm-succeeded', 'failed', 'interrupted')),
				model_provider TEXT,
				model_id TEXT,
				error_category TEXT,
				error_message TEXT,
				started_at TEXT NOT NULL,
				completed_at TEXT,
				UNIQUE (job_id, attempt_number)
			);
			CREATE INDEX extraction_attempts_job ON extraction_attempts(job_id, attempt_number);

			CREATE TABLE memory_operations (
				operation_id TEXT PRIMARY KEY,
				job_id TEXT NOT NULL REFERENCES extraction_jobs(id) ON DELETE CASCADE,
				proposal_index INTEGER NOT NULL CHECK (proposal_index >= 0),
				proposal_fingerprint TEXT NOT NULL,
				operation_type TEXT NOT NULL CHECK (operation_type IN ('create', 'reinforce', 'supersede', 'ignore')),
				result_kind TEXT NOT NULL CHECK (result_kind IN ('active', 'candidate', 'evidence', 'ignored', 'rejected')),
				artifact_id TEXT,
				evidence_entry_ids_json TEXT NOT NULL CHECK (json_valid(evidence_entry_ids_json)),
				created_at TEXT NOT NULL,
				UNIQUE (job_id, proposal_index)
			);

		`);
		const violations = db.prepare("PRAGMA foreign_key_check").all();
		if (violations.length > 0) throw new Error("Schema v7 migration failed foreign-key validation");
		beforeVersionCommit?.();
		db.exec("PRAGMA user_version = 7");
	});
}

export function migrateToVersionEight(db: DatabaseSync, beforeVersionCommit?: () => void): void {
	const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version >= 8) return;
	if (version !== 7) throw new Error(`Schema v8 migration requires schema v7, received v${version}`);
	const foreignKeysEnabled = (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
	db.exec("PRAGMA foreign_keys = OFF");
	try {
		withImmediateTransaction(db, () => {
			db.exec(`
				DROP INDEX IF EXISTS memory_candidate_occurrences_candidate;
				DROP INDEX IF EXISTS memory_candidates_status_created;
				DROP INDEX IF EXISTS memory_candidates_fingerprint;
				DROP INDEX IF EXISTS memory_candidates_source_response;
				DROP INDEX IF EXISTS memory_candidates_pending_fingerprint;

				ALTER TABLE memory_candidate_occurrences RENAME TO memory_candidate_occurrences_v7;
				ALTER TABLE memory_candidate_reviews RENAME TO memory_candidate_reviews_v7;
				ALTER TABLE memory_candidates RENAME TO memory_candidates_v7;

				CREATE TABLE memory_candidates (
					id TEXT PRIMARY KEY,
					extraction_run_id TEXT REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					extraction_job_id TEXT REFERENCES extraction_jobs(id) ON DELETE CASCADE,
					proposed_type TEXT NOT NULL CHECK (proposed_type IN (
						'general', 'architecture_decision', 'technical_constraint', 'failure',
						'project_state', 'workflow'
					)),
					proposed_scope TEXT NOT NULL CHECK (proposed_scope IN ('project', 'global')),
					proposed_action TEXT NOT NULL CHECK (proposed_action IN ('create', 'reinforce', 'supersede')),
					target_memory_id TEXT,
					content TEXT NOT NULL CHECK (length(trim(content)) > 0),
					normalized_fingerprint TEXT NOT NULL,
					confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
					rationale TEXT NOT NULL,
					source_session_id TEXT NOT NULL,
					source_entry_id TEXT,
					source_excerpt TEXT NOT NULL,
					related_memory_id TEXT,
					similarity REAL CHECK (similarity IS NULL OR (similarity >= 0 AND similarity <= 1)),
					status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					expires_at TEXT NOT NULL,
					accepted_memory_id TEXT,
					generation_mode TEXT NOT NULL DEFAULT 'manual' CHECK (generation_mode IN ('manual', 'inline')),
					source_response_timestamp INTEGER,
					source_response_fingerprint TEXT,
					CHECK ((extraction_run_id IS NULL) <> (extraction_job_id IS NULL))
				);

				INSERT INTO memory_candidates (
					id, extraction_run_id, extraction_job_id, proposed_type, proposed_scope, proposed_action,
					target_memory_id, content, normalized_fingerprint, confidence, rationale, source_session_id,
					source_entry_id, source_excerpt, related_memory_id, similarity, status, created_at,
					updated_at, expires_at, accepted_memory_id, generation_mode,
					source_response_timestamp, source_response_fingerprint
				)
				SELECT id, extraction_run_id, NULL, proposed_type, proposed_scope, proposed_action,
					target_memory_id, content, normalized_fingerprint, confidence, rationale, source_session_id,
					source_entry_id, source_excerpt, related_memory_id, similarity, status, created_at,
					updated_at, expires_at, accepted_memory_id, generation_mode,
					source_response_timestamp, source_response_fingerprint
				FROM memory_candidates_v7;

				CREATE TABLE memory_candidate_occurrences (
					id TEXT PRIMARY KEY,
					candidate_id TEXT NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
					extraction_run_id TEXT REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					extraction_job_id TEXT REFERENCES extraction_jobs(id) ON DELETE CASCADE,
					source_session_id TEXT NOT NULL,
					source_entry_id TEXT,
					source_excerpt TEXT NOT NULL,
					source_response_timestamp INTEGER,
					source_response_fingerprint TEXT,
					created_at TEXT NOT NULL,
					expires_at TEXT NOT NULL,
					CHECK ((extraction_run_id IS NULL) <> (extraction_job_id IS NULL))
				);
				INSERT INTO memory_candidate_occurrences (
					id, candidate_id, extraction_run_id, extraction_job_id, source_session_id, source_entry_id,
					source_excerpt, source_response_timestamp, source_response_fingerprint, created_at, expires_at
				)
				SELECT id, candidate_id, extraction_run_id, NULL, source_session_id, source_entry_id,
					source_excerpt, source_response_timestamp, source_response_fingerprint, created_at, expires_at
				FROM memory_candidate_occurrences_v7;

				CREATE TABLE memory_candidate_reviews (
					id TEXT PRIMARY KEY,
					candidate_id TEXT NOT NULL,
					extraction_run_id TEXT REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					extraction_job_id TEXT REFERENCES extraction_jobs(id) ON DELETE CASCADE,
					outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'expired')),
					reason TEXT,
					accepted_memory_id TEXT,
					created_at TEXT NOT NULL,
					CHECK ((extraction_run_id IS NULL) <> (extraction_job_id IS NULL))
				);
				INSERT INTO memory_candidate_reviews (
					id, candidate_id, extraction_run_id, extraction_job_id, outcome, reason, accepted_memory_id, created_at
				)
				SELECT id, candidate_id, extraction_run_id, NULL, outcome, reason, accepted_memory_id, created_at
				FROM memory_candidate_reviews_v7;

				DROP TABLE memory_candidate_occurrences_v7;
				DROP TABLE memory_candidate_reviews_v7;
				DROP TABLE memory_candidates_v7;

				CREATE INDEX memory_candidates_status_created ON memory_candidates(status, created_at);
				CREATE INDEX memory_candidates_fingerprint ON memory_candidates(normalized_fingerprint, status);
				CREATE INDEX memory_candidates_source_response
					ON memory_candidates(source_session_id, source_response_fingerprint);
				CREATE UNIQUE INDEX memory_candidates_pending_fingerprint
					ON memory_candidates(normalized_fingerprint) WHERE status = 'pending';
				CREATE INDEX memory_candidate_occurrences_candidate
					ON memory_candidate_occurrences(candidate_id, created_at DESC);

				CREATE TABLE memory_evidence_occurrences (
					id TEXT PRIMARY KEY,
					memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
					extraction_job_id TEXT NOT NULL,
					source_session_id TEXT NOT NULL,
					source_entry_id TEXT NOT NULL,
					created_at TEXT NOT NULL,
					UNIQUE (memory_id, extraction_job_id, source_entry_id)
				);
				CREATE INDEX memory_evidence_occurrences_memory
					ON memory_evidence_occurrences(memory_id, created_at DESC);
			`);
			const violations = db.prepare("PRAGMA foreign_key_check").all();
			if (violations.length > 0) throw new Error("Schema v8 migration failed foreign-key validation");
			beforeVersionCommit?.();
			db.exec("PRAGMA user_version = 8");
		});
	} finally {
		if (foreignKeysEnabled) db.exec("PRAGMA foreign_keys = ON");
	}
}

export function migrateToVersionNine(db: DatabaseSync, beforeVersionCommit?: () => void): void {
	const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version >= 9) return;
	if (version !== 8) throw new Error(`Schema v9 migration requires schema v8, received v${version}`);

	withImmediateTransaction(db, () => {
		db.exec(`
			CREATE TABLE memory_change_sets (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL CHECK (status IN (
					'draft', 'awaiting-confirmation', 'committed', 'rejected', 'stale', 'failed'
				)),
				risk_level TEXT NOT NULL CHECK (risk_level IN ('normal', 'strong')),
				created_by TEXT NOT NULL CHECK (created_by IN ('user', 'memory-llm', 'manual-ui')),
				summary TEXT NOT NULL CHECK (length(trim(summary)) > 0 AND length(summary) <= 2000),
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				confirmed_at TEXT,
				completed_at TEXT
			);
			CREATE INDEX memory_change_sets_status_updated
				ON memory_change_sets(status, updated_at DESC);

			CREATE TABLE memory_change_operations (
				operation_id TEXT PRIMARY KEY,
				change_set_id TEXT NOT NULL REFERENCES memory_change_sets(id) ON DELETE CASCADE,
				operation_index INTEGER NOT NULL CHECK (operation_index >= 0),
				operation_type TEXT NOT NULL CHECK (length(trim(operation_type)) > 0),
				typed_operation_json TEXT NOT NULL CHECK (
					json_valid(typed_operation_json) AND json_type(typed_operation_json) = 'object'
				),
				before_hash TEXT,
				before_version INTEGER CHECK (before_version IS NULL OR before_version >= 0),
				before_snapshot_json TEXT CHECK (
					before_snapshot_json IS NULL OR (
						json_valid(before_snapshot_json) AND json_type(before_snapshot_json) = 'object'
					)
				),
				after_preview_json TEXT NOT NULL CHECK (
					json_valid(after_preview_json) AND json_type(after_preview_json) = 'object'
				),
				CHECK ((before_hash IS NULL) = (before_version IS NULL)),
				UNIQUE (change_set_id, operation_index)
			);
			CREATE INDEX memory_change_operations_change_set
				ON memory_change_operations(change_set_id, operation_index);

			CREATE TABLE memory_management_audit (
				id TEXT PRIMARY KEY,
				change_set_id TEXT NOT NULL REFERENCES memory_change_sets(id) ON DELETE CASCADE,
				event_type TEXT NOT NULL CHECK (event_type IN (
					'awaiting-confirmation', 'committed', 'rejected', 'stale', 'failed'
				)),
				actor TEXT NOT NULL CHECK (actor IN ('user', 'memory-llm', 'manual-ui')),
				summary TEXT NOT NULL CHECK (length(trim(summary)) > 0 AND length(summary) <= 2000),
				created_at TEXT NOT NULL
			);
			CREATE INDEX memory_management_audit_change_set
				ON memory_management_audit(change_set_id, created_at DESC, id DESC);
		`);
		const violations = db.prepare("PRAGMA foreign_key_check").all();
		if (violations.length > 0) throw new Error("Schema v9 migration failed foreign-key validation");
		beforeVersionCommit?.();
		db.exec("PRAGMA user_version = 9");
	});
}

export function migrateToVersionTen(db: DatabaseSync, beforeVersionCommit?: () => void): void {
	const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version >= 10) return;
	if (version !== 9) throw new Error(`Schema v10 migration requires schema v9, received v${version}`);

	withImmediateTransaction(db, () => {
		db.exec(`
			CREATE TABLE session_capsules (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
				branch_id TEXT NOT NULL CHECK (length(trim(branch_id)) > 0),
				mode TEXT NOT NULL CHECK (mode IN ('entry', 'range')),
				reason TEXT NOT NULL CHECK (reason IN ('normal', 'emergency')),
				source_quality TEXT NOT NULL CHECK (source_quality IN ('raw', 'summary-derived')),
				memory_coverage TEXT NOT NULL CHECK (memory_coverage IN ('complete', 'pending')),
				status TEXT NOT NULL CHECK (status IN ('generated', 'active', 'inactive', 'failed')),
				start_entry_id TEXT NOT NULL CHECK (length(trim(start_entry_id)) > 0),
				end_entry_id TEXT NOT NULL CHECK (length(trim(end_entry_id)) > 0),
				start_sequence INTEGER NOT NULL CHECK (start_sequence >= 0),
				end_sequence INTEGER NOT NULL CHECK (end_sequence >= start_sequence),
				content TEXT,
				content_fingerprint TEXT NOT NULL CHECK (length(trim(content_fingerprint)) > 0),
				pipeline_version TEXT NOT NULL CHECK (length(trim(pipeline_version)) > 0),
				model_provider TEXT,
				model_id TEXT,
				input_estimated_tokens INTEGER NOT NULL CHECK (input_estimated_tokens >= 0),
				output_estimated_tokens INTEGER NOT NULL CHECK (output_estimated_tokens >= 0),
				requires_review INTEGER NOT NULL DEFAULT 0 CHECK (requires_review IN (0, 1)),
				created_at TEXT NOT NULL,
				activated_at TEXT,
				deactivated_at TEXT,
				recovered_at TEXT,
				error_category TEXT,
				error_message TEXT,
				CHECK (
					(mode = 'entry' AND start_entry_id = end_entry_id AND start_sequence = end_sequence) OR
					(mode = 'range' AND start_entry_id <> end_entry_id AND end_sequence > start_sequence)
				),
				CHECK (reason <> 'normal' OR (memory_coverage = 'complete' AND requires_review = 0)),
				CHECK (reason <> 'emergency' OR memory_coverage <> 'pending' OR requires_review = 1),
				CHECK (
					(status = 'failed' AND content IS NULL AND length(trim(error_category)) > 0 AND length(trim(error_message)) > 0) OR
					(status <> 'failed' AND length(trim(content)) > 0 AND error_category IS NULL AND error_message IS NULL)
				),
				CHECK (
					(status IN ('generated', 'failed') AND activated_at IS NULL AND deactivated_at IS NULL) OR
					(status = 'active' AND activated_at IS NOT NULL AND deactivated_at IS NULL) OR
					(status = 'inactive' AND activated_at IS NOT NULL AND deactivated_at IS NOT NULL)
				),
				CHECK (recovered_at IS NULL OR (reason = 'emergency' AND memory_coverage = 'complete'))
			);
			CREATE UNIQUE INDEX session_capsules_fingerprint ON session_capsules(
				session_id, branch_id, start_sequence, end_sequence, mode, reason, content_fingerprint, pipeline_version
			);
			CREATE INDEX session_capsules_active_range ON session_capsules(
				session_id, branch_id, status, start_sequence, end_sequence
			);

			CREATE TABLE capsule_sources (
				capsule_id TEXT NOT NULL REFERENCES session_capsules(id) ON DELETE CASCADE,
				source_index INTEGER NOT NULL CHECK (source_index >= 0),
				source_kind TEXT NOT NULL CHECK (source_kind IN (
					'direct-entry', 'effective-entry', 'included-capsule', 'parent-capsule'
				)),
				entry_id TEXT,
				entry_sequence INTEGER CHECK (entry_sequence IS NULL OR entry_sequence >= 0),
				source_capsule_id TEXT REFERENCES session_capsules(id) ON DELETE RESTRICT,
				PRIMARY KEY (capsule_id, source_index),
				CHECK (
					(source_kind IN ('direct-entry', 'effective-entry') AND length(trim(entry_id)) > 0 AND entry_sequence IS NOT NULL AND source_capsule_id IS NULL) OR
					(source_kind IN ('included-capsule', 'parent-capsule') AND entry_id IS NULL AND entry_sequence IS NULL AND source_capsule_id IS NOT NULL)
				),
				CHECK (source_capsule_id IS NULL OR source_capsule_id <> capsule_id),
				UNIQUE (capsule_id, source_kind, entry_id),
				UNIQUE (capsule_id, source_kind, source_capsule_id)
			);
			CREATE INDEX capsule_sources_capsule ON capsule_sources(capsule_id, source_index);
			CREATE UNIQUE INDEX capsule_sources_one_parent ON capsule_sources(capsule_id)
				WHERE source_kind = 'parent-capsule';

			CREATE TABLE capsule_coverage (
				capsule_id TEXT NOT NULL REFERENCES session_capsules(id) ON DELETE CASCADE,
				coverage_index INTEGER NOT NULL CHECK (coverage_index >= 0),
				entry_id TEXT NOT NULL CHECK (length(trim(entry_id)) > 0),
				entry_sequence INTEGER NOT NULL CHECK (entry_sequence >= 0),
				PRIMARY KEY (capsule_id, entry_id),
				UNIQUE (capsule_id, coverage_index),
				UNIQUE (capsule_id, entry_sequence)
			);
			CREATE INDEX capsule_coverage_capsule_sequence
				ON capsule_coverage(capsule_id, entry_sequence);

			CREATE TABLE capsule_activation_audit (
				id TEXT PRIMARY KEY,
				capsule_id TEXT NOT NULL REFERENCES session_capsules(id) ON DELETE RESTRICT,
				event_type TEXT NOT NULL CHECK (event_type IN ('activated', 'deactivated', 'recovered')),
				actor TEXT NOT NULL CHECK (actor IN ('system', 'user', 'memory-llm')),
				related_capsule_id TEXT REFERENCES session_capsules(id) ON DELETE RESTRICT,
				summary TEXT NOT NULL CHECK (length(trim(summary)) > 0 AND length(summary) <= 2000),
				created_at TEXT NOT NULL
			);
			CREATE INDEX capsule_activation_audit_capsule
				ON capsule_activation_audit(capsule_id, created_at, id);
		`);
		const violations = db.prepare("PRAGMA foreign_key_check").all();
		if (violations.length > 0) throw new Error("Schema v10 migration failed foreign-key validation");
		beforeVersionCommit?.();
		db.exec("PRAGMA user_version = 10");
	});
}

export function migrateToVersionEleven(db: DatabaseSync, beforeVersionCommit?: () => void): void {
	const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	if (version >= 11) return;
	if (version !== 10) throw new Error(`Schema v11 migration requires schema v10, received v${version}`);

	withImmediateTransaction(db, () => {
		db.exec("ALTER TABLE memory_operations ADD COLUMN decision_code TEXT");
		const violations = db.prepare("PRAGMA foreign_key_check").all();
		if (violations.length > 0) throw new Error("Schema v11 migration failed foreign-key validation");
		beforeVersionCommit?.();
		db.exec("PRAGMA user_version = 11");
	});
}
