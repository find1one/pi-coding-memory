import type { DatabaseSync } from "node:sqlite";

export const LATEST_MEMORY_SCHEMA_VERSION = 7;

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
