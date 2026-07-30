import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_TOKEN_BUDGET, isMemoryTokenBudget, type MemoryTokenBudget } from "./retrieval.ts";
import {
	candidateFingerprint,
	findLikelySecrets,
	redactLikelySecrets,
	reinforceCandidateFingerprint,
} from "./candidate-consolidator.ts";
import {
	IGNORED_MEMORY_DECISION_CODES,
	REJECTED_MEMORY_DECISION_CODES,
} from "./domain/memory-decision.ts";
import {
	ExtractionStore,
	type ExtractionJob,
	type ExtractionJobIdentity,
	type ExtractionOperationCommit,
} from "./storage/extraction-store.ts";
import {
	ManagementStore,
	type CreateMemoryChangeSetInput,
	type MemoryChangeCreator,
	type MemoryChangeOperation,
	type MemoryChangeSetStatus,
	type TransitionMemoryChangeSetInput,
} from "./storage/management-store.ts";
import {
	CapsuleStore,
	type CapsuleAuditActor,
	type CreateCapsuleInput,
	type CreateFailedCapsuleInput,
	type SessionCapsule,
} from "./storage/capsule-store.ts";
import {
	LATEST_MEMORY_SCHEMA_VERSION,
	migrateToVersionEleven,
	migrateToVersionEight,
	migrateToVersionNine,
	migrateToVersionTen,
	migrateToVersionSeven,
} from "./storage/migrations.ts";
import type { ExtractionProgress } from "./domain/extraction-progress.ts";
import type { ProposedMemoryOperation } from "./extraction/memory-extractor.ts";

export const MEMORY_TYPES = [
	"general",
	"architecture_decision",
	"technical_constraint",
	"failure",
	"project_state",
	"workflow",
] as const;

export const MEMORY_STATUSES = ["active", "disabled", "superseded"] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type MemoryScope = "project" | "global";
export type CandidateAction = "create" | "reinforce" | "supersede";
export type ExtractionRunStatus = "gated" | "skipped" | "running" | "completed" | "failed" | "cancelled";

export interface MemoryRecord {
	id: string;
	type: MemoryType;
	content: string;
	status: MemoryStatus;
	pinned: boolean;
	repositoryPath: string;
	branch?: string;
	sourceSessionId?: string;
	sourceEntryId?: string;
	createdBy: "user";
	createdAt: string;
	updatedAt: string;
	supersedesId?: string;
	keywords: string[];
	scope: MemoryScope;
}

export interface MemorySource {
	sessionId?: string;
	entryId?: string;
}

export interface TrustedExtractionHistoryRecoveryRecord {
	readonly job: ExtractionJob;
	readonly operation: ExtractionOperationCommit;
	readonly proposalPresent: boolean;
	readonly proposal?: unknown;
}

export interface AddMemoryInput {
	type: MemoryType;
	content: string;
	branch?: string;
	source: MemorySource;
	supersedesId?: string;
}

export interface FtsMatch {
	memoryId: string;
	rank: number;
	scope: MemoryScope;
}

export interface InjectionItemInput {
	memory: MemoryRecord;
	position: number;
	score: number;
	reasons: string[];
	estimatedTokens: number;
}

export interface InjectionAuditInput {
	sessionId: string;
	sessionEntryId?: string;
	promptExcerpt: string;
	tokenBudget: number;
	estimatedTokens: number;
	candidateCount: number;
	omittedCount: number;
	items: InjectionItemInput[];
}

export interface MemoryUsage {
	memoryId: string;
	lastUsedAt: string;
	usedInSession: boolean;
}

export interface MemoryInjectionOccurrence {
	injectionId: string;
	memoryId: string;
	scope: MemoryScope;
	sessionId: string;
	sessionEntryId?: string;
	createdAt: string;
	position: number;
	score: number;
	reasons: readonly string[];
	estimatedTokens: number;
}

export interface MemoryCandidate {
	id: string;
	extractionRunId?: string;
	extractionJobId?: string;
	proposedType: MemoryType;
	proposedScope: MemoryScope;
	proposedAction: CandidateAction;
	targetMemoryId?: string;
	content: string;
	normalizedFingerprint: string;
	confidence: number;
	rationale: string;
	sourceSessionId: string;
	sourceEntryId?: string;
	sourceExcerpt: string;
	relatedMemoryId?: string;
	similarity?: number;
	status: "pending" | "accepted";
	createdAt: string;
	updatedAt: string;
	expiresAt: string;
	acceptedMemoryId?: string;
	occurrences: MemoryCandidateOccurrence[];
}

export interface MemoryCandidateOccurrence {
	id: string;
	candidateId: string;
	extractionRunId?: string;
	extractionJobId?: string;
	sourceSessionId: string;
	sourceEntryId?: string;
	sourceExcerpt: string;
	createdAt: string;
	expiresAt: string;
}

export interface MemoryEvidenceOccurrence {
	id: string;
	memoryId: string;
	extractionJobId: string;
	sourceSessionId: string;
	sourceEntryId: string;
	createdAt: string;
}

export interface AddMemoryEvidenceOccurrenceInput {
	memoryId: string;
	extractionJobId: string;
	sourceSessionId: string;
	sourceEntryId: string;
}

export interface MemoryArtifactExtractionOperation {
	readonly jobId: string;
	readonly operationType: ExtractionOperationCommit["operationType"];
	readonly resultKind: ExtractionOperationCommit["resultKind"];
	readonly artifactId: string;
	readonly evidenceEntryIds: readonly string[];
}

type CreateMemoryOperation = Extract<ProposedMemoryOperation, { action: "create" }>;
type ReinforceMemoryOperation = Extract<ProposedMemoryOperation, { action: "reinforce" }>;
type MutableMemoryOperation = Exclude<ProposedMemoryOperation, { action: "ignore" }>;

export type ExtractionArtifactEffect =
	| {
		readonly kind: "active-create";
		readonly artifactId: string;
		readonly operation: CreateMemoryOperation;
		readonly sourceSessionId: string;
		readonly sourceEntryId: string;
	}
	| {
		readonly kind: "evidence-add";
		readonly artifactId: string;
		readonly operation: ReinforceMemoryOperation;
		readonly sourceSessionId: string;
	}
	| {
		readonly kind: "candidate-add";
		readonly artifactId: string;
		readonly operation: MutableMemoryOperation;
		readonly preview: { readonly type: MemoryType; readonly scope: MemoryScope; readonly content: string };
		readonly sourceSessionId: string;
		readonly expiresAt: string;
		readonly evidence: readonly { readonly entryId: string; readonly excerpt: string }[];
	};

export interface MemoryRecoveryOperation {
	id: string;
	operationType: "accept_global_candidate" | "move_memory";
	state: "pending" | "resolved";
	sourceScope: MemoryScope;
	sourceId: string;
	destinationScope: MemoryScope;
	destinationId?: string;
	steps: string[];
	errorMessage: string;
	createdAt: string;
	updatedAt: string;
}

export interface AddMemoryCandidateInput {
	proposedType: MemoryType;
	proposedScope: MemoryScope;
	proposedAction: CandidateAction;
	targetMemoryId?: string;
	content: string;
	normalizedFingerprint: string;
	confidence: number;
	rationale: string;
	sourceSessionId: string;
	sourceEntryId?: string;
	sourceExcerpt: string;
	relatedMemoryId?: string;
	similarity?: number;
	expiresAt: string;
}

export interface AddManagedMemoryCandidateInput {
	operationId: string;
	proposedType: MemoryType;
	proposedScope: MemoryScope;
	content: string;
	rationale: string;
	source: MemorySource;
}

export interface CreateRecoveredHistoryCandidateInput {
	changeSetId: string;
	managedOperationId: string;
	jobId: string;
	operationId: string;
	proposalFingerprint: string;
	sessionId: string;
	type: MemoryType;
	scope: MemoryScope;
	content: string;
	rationale: string;
}

export interface ExtractionRun {
	id: string;
	sessionId: string;
	sourceEntryId?: string;
	turnFingerprint: string;
	gateScore: number;
	gateReasons: string[];
	status: ExtractionRunStatus;
	modelProvider?: string;
	modelId?: string;
	inputCharacters: number;
	outputCharacters: number;
	candidateCount: number;
	errorMessage?: string;
	createdAt: string;
	completedAt?: string;
}

interface MemoryRow {
	id: string;
	type: MemoryType;
	content: string;
	status: MemoryStatus;
	pinned: number;
	repository_path: string;
	branch: string | null;
	source_session_id: string | null;
	source_entry_id: string | null;
	created_by: "user";
	created_at: string;
	updated_at: string;
	supersedes_id: string | null;
}

interface KeywordRow {
	keyword: string;
}

interface FtsRow {
	memory_id: string;
	rank: number;
}

interface MemoryCandidateRow {
	id: string;
	extraction_run_id: string | null;
	extraction_job_id: string | null;
	proposed_type: MemoryType;
	proposed_scope: MemoryScope;
	proposed_action: CandidateAction;
	target_memory_id: string | null;
	content: string;
	normalized_fingerprint: string;
	confidence: number;
	rationale: string;
	source_session_id: string;
	source_entry_id: string | null;
	source_excerpt: string;
	related_memory_id: string | null;
	similarity: number | null;
	status: "pending" | "accepted";
	created_at: string;
	updated_at: string;
	expires_at: string;
	accepted_memory_id: string | null;
	generation_mode: "manual" | "inline";
	source_response_timestamp: number | null;
	source_response_fingerprint: string | null;
}

interface ExtractionRunRow {
	id: string;
	session_id: string;
	source_entry_id: string | null;
	turn_fingerprint: string;
	gate_score: number;
	gate_reasons_json: string;
	status: ExtractionRunStatus;
	model_provider: string | null;
	model_id: string | null;
	input_characters: number;
	output_characters: number;
	candidate_count: number;
	error_message: string | null;
	created_at: string;
	completed_at: string | null;
	generation_mode: "manual" | "inline";
	capture_status: "completed" | "missing" | "invalid" | "truncated" | null;
	source_response_timestamp: number | null;
	source_response_fingerprint: string | null;
}

interface MemoryCandidateOccurrenceRow {
	id: string;
	candidate_id: string;
	extraction_run_id: string | null;
	extraction_job_id: string | null;
	source_session_id: string;
	source_entry_id: string | null;
	source_excerpt: string;
	source_response_timestamp: number | null;
	source_response_fingerprint: string | null;
	created_at: string;
	expires_at: string;
}

interface MemoryEvidenceOccurrenceRow {
	id: string;
	memory_id: string;
	extraction_job_id: string;
	source_session_id: string;
	source_entry_id: string;
	created_at: string;
}

interface MemoryInjectionOccurrenceRow {
	injection_id: string;
	memory_id_snapshot: string;
	scope_snapshot: MemoryScope;
	session_id: string;
	session_entry_id: string | null;
	created_at: string;
	position: number;
	score: number;
	reasons_json: string;
	estimated_tokens: number;
}

interface MemoryArtifactExtractionOperationRow {
	job_id: string;
	operation_type: ExtractionOperationCommit["operationType"];
	result_kind: ExtractionOperationCommit["resultKind"];
	artifact_id: string;
	evidence_entry_ids_json: string;
}

interface MemoryRecoveryOperationRow {
	id: string;
	operation_type: MemoryRecoveryOperation["operationType"];
	state: MemoryRecoveryOperation["state"];
	source_scope: MemoryScope;
	source_id: string;
	destination_scope: MemoryScope;
	destination_id: string | null;
	steps_json: string;
	error_message: string;
	created_at: string;
	updated_at: string;
}

export interface MemoryStoreOptions {
	databasePath?: string;
	now?: () => Date;
	createId?: (prefix: MemoryStoreIdPrefix) => string;
	scope?: MemoryScope;
}

export type MemoryStoreIdPrefix =
	| "mem" | "inj" | "ext" | "cand" | "occ" | "evid" | "rec" | "rev"
	| "job" | "att" | "mcs" | "maud" | "cap" | "caa";

function normalizeContent(content: string): string {
	const normalized = content.trim();
	if (!normalized) throw new Error("Memory content must not be empty");
	return normalized;
}

function normalizeKeywords(keywords: string[]): string[] {
	return [...new Set(keywords.map((keyword) => keyword.trim()).filter(Boolean))].sort((left, right) =>
		left.localeCompare(right),
	);
}

export function isMemoryType(value: string): value is MemoryType {
	return MEMORY_TYPES.includes(value as MemoryType);
}

export function isMemoryStatus(value: string): value is MemoryStatus {
	return MEMORY_STATUSES.includes(value as MemoryStatus);
}

export class MemoryStore {
	private readonly db: DatabaseSync;
	private readonly repositoryPath: string;
	private readonly now: () => Date;
	private readonly createId: (prefix: MemoryStoreIdPrefix) => string;
	private readonly extractionStore: ExtractionStore;
	private readonly managementStore: ManagementStore;
	private readonly capsuleStore: CapsuleStore;
	private activeManagedCommit?: {
		readonly changeSetId: string;
		readonly actor: MemoryChangeCreator;
		readonly operations: readonly MemoryChangeOperation[];
	};
	readonly scope: MemoryScope;
	private closed = false;

	constructor(repositoryPath: string, options: MemoryStoreOptions = {}) {
		this.repositoryPath = resolve(repositoryPath);
		this.now = options.now ?? (() => new Date());
		this.createId = options.createId ?? ((prefix) => `${prefix}_${randomUUID()}`);
		this.scope = options.scope ?? "project";
		const databasePath = options.databasePath ?? resolve(this.repositoryPath, ".pi", "memory", "memory.sqlite3");
		if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
		this.db = new DatabaseSync(databasePath);
		try {
			this.initialize();
			this.extractionStore = new ExtractionStore(this.db, { now: this.now, createId: this.createId });
			this.managementStore = new ManagementStore(this.db, { now: this.now, createId: this.createId });
			this.capsuleStore = new CapsuleStore(this.db, { now: this.now, createId: this.createId });
		} catch (error) {
			this.db.close();
			this.closed = true;
			throw error;
		}
	}

	private initialize(): void {
		const versionRow = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
		if (versionRow.user_version > LATEST_MEMORY_SCHEMA_VERSION) {
			throw new Error(
				`Memory database schema ${versionRow.user_version} is newer than supported schema ${LATEST_MEMORY_SCHEMA_VERSION}`,
			);
		}
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA foreign_keys = ON");
		this.db.exec("PRAGMA busy_timeout = 3000");
		if (versionRow.user_version === 0) this.migrateToVersionOne();
		if (versionRow.user_version < 2) this.migrateToVersionTwo();
		if (versionRow.user_version < 3) this.migrateToVersionThree();
		if (versionRow.user_version < 4) this.migrateToVersionFour();
		if (versionRow.user_version < 5) this.migrateToVersionFive();
		if (versionRow.user_version < 6) this.migrateToVersionSix();
		if (versionRow.user_version < 7) migrateToVersionSeven(this.db);
		if (versionRow.user_version < 8) migrateToVersionEight(this.db);
		if (versionRow.user_version < 9) migrateToVersionNine(this.db);
		if (versionRow.user_version < 10) migrateToVersionTen(this.db);
		if (versionRow.user_version < 11) migrateToVersionEleven(this.db);
	}

	private migrateToVersionOne(): void {
		this.withTransaction(() => {
			this.db.exec(`
				CREATE TABLE memories (
					id TEXT PRIMARY KEY,
					type TEXT NOT NULL CHECK (type IN (
						'architecture_decision', 'technical_constraint', 'failure', 'project_state', 'workflow'
					)),
					content TEXT NOT NULL CHECK (length(trim(content)) > 0),
					status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'superseded')),
					pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
					repository_path TEXT NOT NULL,
					branch TEXT,
					source_session_id TEXT,
					source_entry_id TEXT,
					created_by TEXT NOT NULL CHECK (created_by = 'user'),
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					supersedes_id TEXT REFERENCES memories(id) ON DELETE SET NULL
				);
				CREATE INDEX memories_scope_status ON memories(repository_path, branch, status);
				CREATE TABLE memory_keywords (
					memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
					keyword TEXT NOT NULL,
					PRIMARY KEY (memory_id, keyword)
				);
				CREATE VIRTUAL TABLE memory_fts USING fts5(
					memory_id UNINDEXED,
					content,
					keywords,
					tokenize='trigram'
				);
				CREATE TABLE injections (
					id TEXT PRIMARY KEY,
					session_id TEXT NOT NULL,
					session_entry_id TEXT,
					prompt_excerpt TEXT NOT NULL,
					token_budget INTEGER NOT NULL,
					estimated_tokens INTEGER NOT NULL,
					candidate_count INTEGER NOT NULL,
					injected_count INTEGER NOT NULL,
					omitted_count INTEGER NOT NULL,
					created_at TEXT NOT NULL
				);
				CREATE TABLE injection_items (
					injection_id TEXT NOT NULL REFERENCES injections(id) ON DELETE CASCADE,
					memory_id_snapshot TEXT NOT NULL,
					position INTEGER NOT NULL,
					score REAL NOT NULL,
					reasons_json TEXT NOT NULL,
					estimated_tokens INTEGER NOT NULL,
					type_snapshot TEXT NOT NULL,
					content_snapshot TEXT NOT NULL,
					keywords_snapshot TEXT NOT NULL,
					PRIMARY KEY (injection_id, position)
				);
				PRAGMA user_version = 1;
			`);
		});
	}

	private migrateToVersionTwo(): void {
		this.db.exec("PRAGMA foreign_keys = OFF");
		try {
			this.withTransaction(() => {
				this.db.exec(`
					ALTER TABLE memory_keywords RENAME TO memory_keywords_v1;
					ALTER TABLE memories RENAME TO memories_v1;
					DROP INDEX IF EXISTS memories_scope_status;

					CREATE TABLE memories (
						id TEXT PRIMARY KEY,
						type TEXT NOT NULL CHECK (type IN (
							'general', 'architecture_decision', 'technical_constraint', 'failure',
							'project_state', 'workflow'
						)),
						content TEXT NOT NULL CHECK (length(trim(content)) > 0),
						status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'superseded')),
						pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
						repository_path TEXT NOT NULL,
						branch TEXT,
						source_session_id TEXT,
						source_entry_id TEXT,
						created_by TEXT NOT NULL CHECK (created_by = 'user'),
						created_at TEXT NOT NULL,
						updated_at TEXT NOT NULL,
						supersedes_id TEXT REFERENCES memories(id) ON DELETE SET NULL
					);

					INSERT INTO memories SELECT * FROM memories_v1;

					CREATE TABLE memory_keywords (
						memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
						keyword TEXT NOT NULL,
						PRIMARY KEY (memory_id, keyword)
					);

					INSERT INTO memory_keywords SELECT * FROM memory_keywords_v1;
					DROP TABLE memory_keywords_v1;
					DROP TABLE memories_v1;
					CREATE INDEX memories_scope_status ON memories(repository_path, branch, status);
					ALTER TABLE injection_items ADD COLUMN scope_snapshot TEXT NOT NULL DEFAULT 'project'
						CHECK (scope_snapshot IN ('project', 'global'));
				`);
				const violations = this.db.prepare("PRAGMA foreign_key_check").all();
				if (violations.length > 0) throw new Error("Memory database migration failed foreign-key validation");
				this.db.exec("PRAGMA user_version = 2");
			});
		} finally {
			this.db.exec("PRAGMA foreign_keys = ON");
		}
	}

	private migrateToVersionThree(): void {
		this.withTransaction(() => {
			this.db.exec(`
				CREATE TABLE memory_extraction_runs (
					id TEXT PRIMARY KEY,
					session_id TEXT NOT NULL,
					source_entry_id TEXT,
					turn_fingerprint TEXT NOT NULL UNIQUE,
					gate_score INTEGER NOT NULL,
					gate_reasons_json TEXT NOT NULL,
					status TEXT NOT NULL CHECK (status IN (
						'gated', 'skipped', 'running', 'completed', 'failed', 'cancelled'
					)),
					model_provider TEXT,
					model_id TEXT,
					input_characters INTEGER NOT NULL DEFAULT 0,
					output_characters INTEGER NOT NULL DEFAULT 0,
					candidate_count INTEGER NOT NULL DEFAULT 0,
					error_message TEXT,
					created_at TEXT NOT NULL,
					completed_at TEXT
				);

				CREATE TABLE memory_candidates (
					id TEXT PRIMARY KEY,
					extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					proposed_type TEXT NOT NULL CHECK (proposed_type IN (
						'general', 'architecture_decision', 'technical_constraint', 'failure',
						'project_state', 'workflow'
					)),
					proposed_scope TEXT NOT NULL CHECK (proposed_scope IN ('project', 'global')),
					proposed_action TEXT NOT NULL CHECK (proposed_action IN ('create', 'supersede')),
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
					accepted_memory_id TEXT
				);
				CREATE INDEX memory_candidates_status_created ON memory_candidates(status, created_at);
				CREATE INDEX memory_candidates_fingerprint ON memory_candidates(normalized_fingerprint, status);

				CREATE TABLE memory_candidate_reviews (
					id TEXT PRIMARY KEY,
					candidate_id TEXT NOT NULL,
					extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'expired')),
					reason TEXT,
					accepted_memory_id TEXT,
					created_at TEXT NOT NULL
				);

				CREATE TABLE memory_settings (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);

				INSERT INTO memory_settings (key, value, updated_at) VALUES
					('auto_extract', 'true', datetime('now')),
					('candidate_ttl_days', '7', datetime('now')),
					('gate_threshold', '3', datetime('now'));
				PRAGMA user_version = 3;
			`);
		});
	}

	private migrateToVersionFour(): void {
		this.withTransaction(() => {
			this.db.exec(`
				ALTER TABLE memory_extraction_runs ADD COLUMN generation_mode TEXT NOT NULL DEFAULT 'manual'
					CHECK (generation_mode IN ('manual', 'inline'));
				ALTER TABLE memory_extraction_runs ADD COLUMN capture_status TEXT
					CHECK (capture_status IS NULL OR capture_status IN ('completed', 'missing', 'invalid', 'truncated'));
				ALTER TABLE memory_extraction_runs ADD COLUMN source_response_timestamp INTEGER;
				ALTER TABLE memory_extraction_runs ADD COLUMN source_response_fingerprint TEXT;

				ALTER TABLE memory_candidates ADD COLUMN generation_mode TEXT NOT NULL DEFAULT 'manual'
					CHECK (generation_mode IN ('manual', 'inline'));
				ALTER TABLE memory_candidates ADD COLUMN source_response_timestamp INTEGER;
				ALTER TABLE memory_candidates ADD COLUMN source_response_fingerprint TEXT;
				CREATE INDEX memory_candidates_source_response
					ON memory_candidates(source_session_id, source_response_fingerprint);

				INSERT OR IGNORE INTO memory_settings (key, value, updated_at)
					VALUES ('candidate_max_pending', '50', datetime('now'));
				PRAGMA user_version = 4;
			`);
		});
	}

	private migrateToVersionFive(): void {
		this.withTransaction(() => {
			this.db.exec(`
				INSERT INTO memory_settings (key, value, updated_at)
				VALUES ('candidate_max_pending', '20', datetime('now'))
				ON CONFLICT(key) DO UPDATE SET value = '20', updated_at = datetime('now');
				DELETE FROM memory_settings WHERE key = 'gate_threshold';
				PRAGMA user_version = 5;
			`);
		});
		this.enforcePendingCandidateLimit(20);
	}

	private migrateToVersionSix(): void {
		this.withTransaction(() => {
			this.db.exec(`
				CREATE TABLE memory_candidate_occurrences (
					id TEXT PRIMARY KEY,
					candidate_id TEXT NOT NULL REFERENCES memory_candidates(id) ON DELETE CASCADE,
					extraction_run_id TEXT NOT NULL REFERENCES memory_extraction_runs(id) ON DELETE CASCADE,
					source_session_id TEXT NOT NULL,
					source_entry_id TEXT,
					source_excerpt TEXT NOT NULL,
					source_response_timestamp INTEGER,
					source_response_fingerprint TEXT,
					created_at TEXT NOT NULL,
					expires_at TEXT NOT NULL
				);
				CREATE INDEX memory_candidate_occurrences_candidate
					ON memory_candidate_occurrences(candidate_id, created_at DESC);

				CREATE TABLE memory_recovery_operations (
					id TEXT PRIMARY KEY,
					operation_type TEXT NOT NULL CHECK (operation_type IN ('accept_global_candidate', 'move_memory')),
					state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'resolved')),
					source_scope TEXT NOT NULL CHECK (source_scope IN ('project', 'global')),
					source_id TEXT NOT NULL,
					destination_scope TEXT NOT NULL CHECK (destination_scope IN ('project', 'global')),
					destination_id TEXT,
					steps_json TEXT NOT NULL,
					error_message TEXT NOT NULL,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);
			`);
			const candidates = this.db
				.prepare("SELECT * FROM memory_candidates ORDER BY updated_at DESC, id DESC")
				.all() as unknown as MemoryCandidateRow[];
			const keepers = new Map<string, string>();
			for (const row of candidates) {
				const key = row.status === "pending" ? row.normalized_fingerprint : `accepted:${row.id}`;
				const keeperId = keepers.get(key) ?? row.id;
				keepers.set(key, keeperId);
				this.db
					.prepare(`
					INSERT INTO memory_candidate_occurrences (
						id, candidate_id, extraction_run_id, source_session_id, source_entry_id, source_excerpt,
						source_response_timestamp, source_response_fingerprint, created_at, expires_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				`)
					.run(
						this.createId("occ"),
						keeperId,
						row.extraction_run_id,
						row.source_session_id,
						row.source_entry_id,
						row.source_excerpt,
						row.source_response_timestamp,
						row.source_response_fingerprint,
						row.created_at,
						row.expires_at,
					);
				if (keeperId !== row.id) this.db.prepare("DELETE FROM memory_candidates WHERE id = ?").run(row.id);
			}
			this.db.exec(`
				CREATE UNIQUE INDEX memory_candidates_pending_fingerprint
					ON memory_candidates(normalized_fingerprint) WHERE status = 'pending';
				PRAGMA user_version = 6;
			`);
		});
		this.enforcePendingCandidateLimit(20);
	}

	private withTransaction<T>(operation: () => T): T {
		if (this.db.isTransaction) return operation();
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Preserve the original error.
			}
			throw error;
		}
	}

	private insertMemory(input: AddMemoryInput, id = this.createId("mem")): MemoryRecord {
		const timestamp = this.now().toISOString();
		const record: MemoryRecord = {
			id,
			type: input.type,
			content: normalizeContent(input.content),
			status: "active",
			pinned: false,
			repositoryPath: this.repositoryPath,
			branch: input.branch,
			sourceSessionId: input.source.sessionId,
			sourceEntryId: input.source.entryId,
			createdBy: "user",
			createdAt: timestamp,
			updatedAt: timestamp,
			supersedesId: input.supersedesId,
			keywords: [],
			scope: this.scope,
		};
		this.db
			.prepare(`
				INSERT INTO memories (
					id, type, content, status, pinned, repository_path, branch, source_session_id,
					source_entry_id, created_by, created_at, updated_at, supersedes_id
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				record.id,
				record.type,
				record.content,
				record.status,
				0,
				record.repositoryPath,
				record.branch ?? null,
				record.sourceSessionId ?? null,
				record.sourceEntryId ?? null,
				record.createdBy,
				record.createdAt,
				record.updatedAt,
				record.supersedesId ?? null,
			);
		this.syncFts(record.id, record.content, []);
		return record;
	}

	private syncFts(memoryId: string, content: string, keywords: string[]): void {
		this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ?").run(memoryId);
		this.db
			.prepare("INSERT INTO memory_fts (memory_id, content, keywords) VALUES (?, ?, ?)")
			.run(memoryId, content, keywords.join(" "));
	}

	private requireMemory(id: string): MemoryRecord {
		const memory = this.getMemory(id);
		if (!memory) throw new Error(`Memory not found: ${id}`);
		return memory;
	}

	private toMemoryRecord(row: MemoryRow): MemoryRecord {
		const keywordRows = this.db
			.prepare("SELECT keyword FROM memory_keywords WHERE memory_id = ? ORDER BY keyword")
			.all(row.id) as unknown as KeywordRow[];
		return {
			id: row.id,
			type: row.type,
			content: row.content,
			status: row.status,
			pinned: row.pinned === 1,
			repositoryPath: row.repository_path,
			branch: row.branch ?? undefined,
			sourceSessionId: row.source_session_id ?? undefined,
			sourceEntryId: row.source_entry_id ?? undefined,
			createdBy: row.created_by,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			supersedesId: row.supersedes_id ?? undefined,
			keywords: keywordRows.map((keywordRow) => keywordRow.keyword),
			scope: this.scope,
		};
	}

	private toMemoryCandidate(row: MemoryCandidateRow): MemoryCandidate {
		const occurrenceRows = this.db
			.prepare("SELECT * FROM memory_candidate_occurrences WHERE candidate_id = ? ORDER BY created_at DESC, id DESC")
			.all(row.id) as unknown as MemoryCandidateOccurrenceRow[];
		return {
			id: row.id,
			extractionRunId: row.extraction_run_id ?? undefined,
			extractionJobId: row.extraction_job_id ?? undefined,
			proposedType: row.proposed_type,
			proposedScope: row.proposed_scope,
			proposedAction: row.proposed_action,
			targetMemoryId: row.target_memory_id ?? undefined,
			content: row.content,
			normalizedFingerprint: row.normalized_fingerprint,
			confidence: row.confidence,
			rationale: row.rationale,
			sourceSessionId: row.source_session_id,
			sourceEntryId: row.source_entry_id ?? undefined,
			sourceExcerpt: row.source_excerpt,
			relatedMemoryId: row.related_memory_id ?? undefined,
			similarity: row.similarity ?? undefined,
			status: row.status,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			expiresAt: row.expires_at,
			acceptedMemoryId: row.accepted_memory_id ?? undefined,
			occurrences: occurrenceRows.map((occurrence) => ({
				id: occurrence.id,
				candidateId: occurrence.candidate_id,
				extractionRunId: occurrence.extraction_run_id ?? undefined,
				extractionJobId: occurrence.extraction_job_id ?? undefined,
				sourceSessionId: occurrence.source_session_id,
				sourceEntryId: occurrence.source_entry_id ?? undefined,
				sourceExcerpt: occurrence.source_excerpt,
				createdAt: occurrence.created_at,
				expiresAt: occurrence.expires_at,
			})),
		};
	}

	private toExtractionRun(row: ExtractionRunRow): ExtractionRun {
		let gateReasons: string[] = [];
		try {
			const parsed: unknown = JSON.parse(row.gate_reasons_json);
			if (Array.isArray(parsed)) gateReasons = parsed.filter((value): value is string => typeof value === "string");
		} catch {
			// Preserve the run even if an older diagnostic payload is malformed.
		}
		return {
			id: row.id,
			sessionId: row.session_id,
			sourceEntryId: row.source_entry_id ?? undefined,
			turnFingerprint: row.turn_fingerprint,
			gateScore: row.gate_score,
			gateReasons,
			status: row.status,
			modelProvider: row.model_provider ?? undefined,
			modelId: row.model_id ?? undefined,
			inputCharacters: row.input_characters,
			outputCharacters: row.output_characters,
			candidateCount: row.candidate_count,
			errorMessage: row.error_message ?? undefined,
			createdAt: row.created_at,
			completedAt: row.completed_at ?? undefined,
		};
	}

	addMemory(input: AddMemoryInput): MemoryRecord {
		return this.withTransaction(() => this.insertMemory(input));
	}

	getMemory(id: string): MemoryRecord | undefined {
		const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow | undefined;
		return row ? this.toMemoryRecord(row) : undefined;
	}

	listMemories(status?: MemoryStatus): MemoryRecord[] {
		const rows = (status
			? this.db
					.prepare("SELECT * FROM memories WHERE repository_path = ? AND status = ? ORDER BY updated_at DESC, id")
					.all(this.repositoryPath, status)
			: this.db
					.prepare("SELECT * FROM memories WHERE repository_path = ? ORDER BY updated_at DESC, id")
					.all(this.repositoryPath)) as unknown as MemoryRow[];
		return rows.map((row) => this.toMemoryRecord(row));
	}

	listActiveMemories(branch?: string): MemoryRecord[] {
		const rows = (branch
			? this.db
					.prepare(`
						SELECT * FROM memories
						WHERE repository_path = ? AND status = 'active' AND (branch IS NULL OR branch = ?)
					`)
					.all(this.repositoryPath, branch)
			: this.db
					.prepare(`
						SELECT * FROM memories
						WHERE repository_path = ? AND status = 'active' AND branch IS NULL
					`)
					.all(this.repositoryPath)) as unknown as MemoryRow[];
		return rows.map((row) => this.toMemoryRecord(row));
	}

	editMemory(id: string, content: string): MemoryRecord {
		return this.withTransaction(() => {
			const memory = this.requireMemory(id);
			const normalized = normalizeContent(content);
			const updatedAt = this.now().toISOString();
			this.db.prepare("UPDATE memories SET content = ?, updated_at = ? WHERE id = ?").run(normalized, updatedAt, id);
			this.syncFts(id, normalized, memory.keywords);
			return { ...memory, content: normalized, updatedAt };
		});
	}

	setPinned(id: string, pinned: boolean): MemoryRecord {
		return this.withTransaction(() => {
			const memory = this.requireMemory(id);
			const updatedAt = this.now().toISOString();
			this.db
				.prepare("UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ?")
				.run(pinned ? 1 : 0, updatedAt, id);
			return { ...memory, pinned, updatedAt };
		});
	}

	setStatus(id: string, status: Extract<MemoryStatus, "active" | "disabled">): MemoryRecord {
		return this.withTransaction(() => {
			const memory = this.requireMemory(id);
			if (memory.status === "superseded") throw new Error(`Superseded memory cannot be changed to ${status}: ${id}`);
			const updatedAt = this.now().toISOString();
			this.db.prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?").run(status, updatedAt, id);
			return { ...memory, status, updatedAt };
		});
	}

	supersedeMemory(id: string, input: Omit<AddMemoryInput, "supersedesId">): MemoryRecord {
		return this.withTransaction(() => {
			const previous = this.requireMemory(id);
			if (previous.status === "superseded") throw new Error(`Memory is already superseded: ${id}`);
			const replacement = this.insertMemory({ ...input, supersedesId: id });
			this.db
				.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?")
				.run(this.now().toISOString(), id);
			return replacement;
		});
	}

	replaceMemoryWithExisting(id: string, replacementId: string): MemoryRecord {
		return this.withTransaction(() => {
			if (id === replacementId) throw new Error("A memory cannot replace itself");
			const previous = this.requireMemory(id);
			if (previous.status === "superseded") throw new Error(`Memory is already superseded: ${id}`);
			const replacement = this.requireMemory(replacementId);
			if (replacement.status !== "active") throw new Error(`Replacement memory must be active: ${replacementId}`);
			this.db
				.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?")
				.run(this.now().toISOString(), id);
			return replacement;
		});
	}

	markMemorySuperseded(id: string): MemoryRecord {
		return this.withTransaction(() => {
			const memory = this.requireMemory(id);
			if (memory.status === "superseded") throw new Error(`Memory is already superseded: ${id}`);
			const updatedAt = this.now().toISOString();
			this.db.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?").run(updatedAt, id);
			return { ...memory, status: "superseded", updatedAt };
		});
	}

	deleteMemory(id: string): void {
		this.withTransaction(() => {
			this.requireMemory(id);
			this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ?").run(id);
			this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
		});
	}

	rollbackSupersede(replacementId: string, previousId: string): void {
		this.withTransaction(() => {
			const replacement = this.requireMemory(replacementId);
			if (replacement.supersedesId !== previousId)
				throw new Error("Replacement does not supersede the expected memory");
			this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ?").run(replacementId);
			this.db.prepare("DELETE FROM memories WHERE id = ?").run(replacementId);
			this.db
				.prepare("UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?")
				.run(this.now().toISOString(), previousId);
		});
	}

	setKeywords(id: string, keywords: string[]): MemoryRecord {
		return this.withTransaction(() => {
			const memory = this.requireMemory(id);
			const normalized = normalizeKeywords(keywords);
			this.db.prepare("DELETE FROM memory_keywords WHERE memory_id = ?").run(id);
			const insert = this.db.prepare("INSERT INTO memory_keywords (memory_id, keyword) VALUES (?, ?)");
			for (const keyword of normalized) insert.run(id, keyword);
			const updatedAt = this.now().toISOString();
			this.db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(updatedAt, id);
			this.syncFts(id, memory.content, normalized);
			return { ...memory, keywords: normalized, updatedAt };
		});
	}

	searchFts(query: string): FtsMatch[] {
		if (!query) return [];
		const rows = this.db
			.prepare("SELECT memory_id, bm25(memory_fts) AS rank FROM memory_fts WHERE memory_fts MATCH ?")
			.all(query) as unknown as FtsRow[];
		return rows.map((row) => ({ memoryId: row.memory_id, rank: row.rank, scope: this.scope }));
	}

	writeInjectionAudit(input: InjectionAuditInput): string {
		return this.withTransaction(() => {
			const injectionId = this.createId("inj");
			this.db
				.prepare(`
					INSERT INTO injections (
						id, session_id, session_entry_id, prompt_excerpt, token_budget, estimated_tokens, candidate_count,
						injected_count, omitted_count, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				`)
				.run(
					injectionId,
					input.sessionId,
					input.sessionEntryId ?? null,
					input.promptExcerpt,
					input.tokenBudget,
					input.estimatedTokens,
					input.candidateCount,
					input.items.length,
					input.omittedCount,
					this.now().toISOString(),
				);
			const insertItem = this.db.prepare(`
				INSERT INTO injection_items (
					injection_id, memory_id_snapshot, position, score, reasons_json, estimated_tokens,
					type_snapshot, content_snapshot, keywords_snapshot, scope_snapshot
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const item of input.items) {
				insertItem.run(
					injectionId,
					item.memory.id,
					item.position,
					item.score,
					JSON.stringify(item.reasons),
					item.estimatedTokens,
					item.memory.type,
					item.memory.content,
					JSON.stringify(item.memory.keywords),
					item.memory.scope,
				);
			}
			return injectionId;
		});
	}

	getMemoryUsage(scope: MemoryScope, sessionId: string): MemoryUsage[] {
		const rows = this.db
			.prepare(`
				SELECT
					ii.memory_id_snapshot AS memory_id,
					MAX(i.created_at) AS last_used_at,
					MAX(CASE WHEN i.session_id = ? THEN 1 ELSE 0 END) AS used_in_session
				FROM injection_items ii
				JOIN injections i ON i.id = ii.injection_id
				WHERE ii.scope_snapshot = ?
				GROUP BY ii.memory_id_snapshot
			`)
			.all(sessionId, scope) as unknown as Array<{
			memory_id: string;
			last_used_at: string;
			used_in_session: number;
		}>;
		return rows.map((row) => ({
			memoryId: row.memory_id,
			lastUsedAt: row.last_used_at,
			usedInSession: row.used_in_session === 1,
		}));
	}

	listMemoryInjectionOccurrences(memoryId: string, scope: MemoryScope): MemoryInjectionOccurrence[] {
		const rows = this.db.prepare(`
			SELECT ii.injection_id, ii.memory_id_snapshot, ii.scope_snapshot, i.session_id,
				i.session_entry_id, i.created_at, ii.position, ii.score, ii.reasons_json, ii.estimated_tokens
			FROM injection_items ii
			JOIN injections i ON i.id = ii.injection_id
			WHERE ii.memory_id_snapshot = ? AND ii.scope_snapshot = ?
			ORDER BY i.created_at, ii.injection_id, ii.position
		`).all(memoryId, scope) as unknown as MemoryInjectionOccurrenceRow[];
		return rows.map((row) => Object.freeze({
			injectionId: row.injection_id,
			memoryId: row.memory_id_snapshot,
			scope: row.scope_snapshot,
			sessionId: row.session_id,
			sessionEntryId: row.session_entry_id ?? undefined,
			createdAt: row.created_at,
			position: row.position,
			score: row.score,
			reasons: Object.freeze(JSON.parse(row.reasons_json) as string[]),
			estimatedTokens: row.estimated_tokens,
		}));
	}

	/** @deprecated Read-only compatibility for migration and audit of schema v1-v6 data. */
	getExtractionRun(id: string): ExtractionRun | undefined {
		const row = this.db.prepare("SELECT * FROM memory_extraction_runs WHERE id = ?").get(id) as
			| ExtractionRunRow
			| undefined;
		return row ? this.toExtractionRun(row) : undefined;
	}

	/** @deprecated Read-only compatibility for migration and audit of schema v1-v6 data. */
	getLatestExtractionRun(): ExtractionRun | undefined {
		const row = this.db
			.prepare("SELECT * FROM memory_extraction_runs ORDER BY created_at DESC, id DESC LIMIT 1")
			.get() as ExtractionRunRow | undefined;
		return row ? this.toExtractionRun(row) : undefined;
	}

	insertJobMemoryCandidates(extractionJobId: string, inputs: AddMemoryCandidateInput[]): MemoryCandidate[] {
		return this.insertMemoryCandidatesForLineage({ extractionJobId }, inputs);
	}

	private insertMemoryCandidatesForLineage(
		lineage: { extractionJobId: string },
		inputs: AddMemoryCandidateInput[],
		candidateIds?: readonly string[],
		occurrenceIds?: readonly string[],
	): MemoryCandidate[] {
		const inserted = this.withTransaction(() => {
			if (!this.getExtractionJob(lineage.extractionJobId)) {
				throw new Error(`Extraction Job not found: ${lineage.extractionJobId}`);
			}
			const insert = this.db.prepare(`
				INSERT INTO memory_candidates (
					id, extraction_run_id, extraction_job_id, proposed_type, proposed_scope, proposed_action, target_memory_id,
					content, normalized_fingerprint, confidence, rationale, source_session_id, source_entry_id,
					source_excerpt, related_memory_id, similarity, status, created_at, updated_at, expires_at,
					generation_mode, source_response_timestamp, source_response_fingerprint
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
			`);
			const result: MemoryCandidate[] = [];
			const insertOccurrence = this.db.prepare(`
				INSERT INTO memory_candidate_occurrences (
					id, candidate_id, extraction_run_id, extraction_job_id, source_session_id, source_entry_id, source_excerpt,
					source_response_timestamp, source_response_fingerprint, created_at, expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const [inputIndex, input] of inputs.entries()) {
				if (input.proposedAction === "reinforce" && input.proposedScope === this.scope) {
					const target = input.targetMemoryId ? this.getMemory(input.targetMemoryId) : undefined;
					if (!target || target.status !== "active" || target.scope !== this.scope) {
						throw new Error(`Reinforce Candidate requires an active target in the same store: ${input.targetMemoryId ?? "missing"}`);
					}
					if (input.proposedType !== target.type || input.proposedScope !== target.scope || input.content.trim() !== target.content) {
						throw new Error("Reinforce Candidate preview must match its active target");
					}
				}
				const timestamp = this.now().toISOString();
				const existing = this.db
					.prepare("SELECT * FROM memory_candidates WHERE normalized_fingerprint = ? AND status = 'pending'")
					.get(input.normalizedFingerprint) as MemoryCandidateRow | undefined;
				const id = existing?.id ?? candidateIds?.[inputIndex] ?? this.createId("cand");
				if (existing) {
					this.db
						.prepare(`
						UPDATE memory_candidates SET extraction_run_id = ?, extraction_job_id = ?, confidence = ?, rationale = ?,
							source_session_id = ?, source_entry_id = ?, source_excerpt = ?, related_memory_id = ?,
							similarity = ?, updated_at = ?, expires_at = ?, generation_mode = ?,
							source_response_timestamp = ?, source_response_fingerprint = ? WHERE id = ?
					`)
						.run(
							null,
							lineage.extractionJobId ?? null,
							input.confidence,
							input.rationale,
							input.sourceSessionId,
							input.sourceEntryId ?? null,
							input.sourceExcerpt,
							input.relatedMemoryId ?? null,
							input.similarity ?? null,
							timestamp,
							input.expiresAt,
							"manual",
							null,
							null,
							id,
						);
				} else {
					insert.run(
						id,
						null,
						lineage.extractionJobId ?? null,
						input.proposedType,
						input.proposedScope,
						input.proposedAction,
						input.targetMemoryId ?? null,
						normalizeContent(input.content),
						input.normalizedFingerprint,
						input.confidence,
						input.rationale,
						input.sourceSessionId,
						input.sourceEntryId ?? null,
						input.sourceExcerpt,
						input.relatedMemoryId ?? null,
						input.similarity ?? null,
						timestamp,
						timestamp,
						input.expiresAt,
						"manual",
						null,
						null,
					);
				}
				insertOccurrence.run(
					occurrenceIds?.[inputIndex] ?? this.createId("occ"),
					id,
					null,
					lineage.extractionJobId ?? null,
					input.sourceSessionId,
					input.sourceEntryId ?? null,
					input.sourceExcerpt,
					null,
					null,
					timestamp,
					input.expiresAt,
				);
				result.push(this.getMemoryCandidate(id)!);
			}
			return result;
		});
		this.enforcePendingCandidateLimit();
		return inserted;
	}

	getMemoryCandidate(id: string): MemoryCandidate | undefined {
		const row = this.db.prepare("SELECT * FROM memory_candidates WHERE id = ?").get(id) as
			| MemoryCandidateRow
			| undefined;
		return row ? this.toMemoryCandidate(row) : undefined;
	}

	listAcceptedMemoryCandidates(memoryId: string, scope: MemoryScope): MemoryCandidate[] {
		const rows = this.db.prepare(`
			SELECT * FROM memory_candidates
			WHERE status = 'accepted' AND accepted_memory_id = ? AND proposed_scope = ?
			ORDER BY created_at, id
		`).all(memoryId, scope) as unknown as MemoryCandidateRow[];
		return rows.map((row) => this.toMemoryCandidate(row));
	}

	listPendingCandidates(): MemoryCandidate[] {
		const rows = this.db
			.prepare("SELECT * FROM memory_candidates WHERE status = 'pending' ORDER BY created_at, id")
			.all() as unknown as MemoryCandidateRow[];
		return rows.map((row) => this.toMemoryCandidate(row));
	}

	createManagedMemoryCandidate(input: AddManagedMemoryCandidateInput): MemoryCandidate {
		const operationId = input.operationId.trim();
		if (!operationId) throw new TypeError("Managed Candidate operation ID must be non-empty");
		const content = normalizeContent(input.content);
		const rationale = input.rationale.trim();
		if (!rationale) throw new TypeError("Managed Candidate rationale must be non-empty");
		const fingerprint = candidateFingerprint(input.proposedScope, input.proposedType, content);
		const existing = this.findPendingCandidateByFingerprint(fingerprint);
		const sourceSessionId = input.source.sessionId?.trim() || "memory-management";
		const sourceEntryId = input.source.entryId?.trim() || `management:${operationId}`;
		const candidateId = existing?.id ?? `cand_managed_${createHash("sha256").update(operationId).digest("hex").slice(0, 32)}`;
		const proposal = {
			action: "create" as const,
			type: input.proposedType,
			scope: input.proposedScope,
			content,
			rationale,
			source: { sessionId: sourceSessionId, entryId: sourceEntryId },
		};
		const contentFingerprint = createHash("sha256").update(JSON.stringify({ operationId, proposal })).digest("hex");
		const identity: ExtractionJobIdentity = {
			sessionId: sourceSessionId,
			branchId: "memory-management",
			startEntryId: sourceEntryId,
			endEntryId: sourceEntryId,
			startSequence: 0,
			endSequence: 0,
			mode: "manual-review",
			contentFingerprint,
			pipelineVersion: "memory-management-v1",
		};
		const expiresAt = new Date(this.now().getTime() + this.getCandidateTtlDays() * 86_400_000).toISOString();
		this.extractionStore.commitPreparedJob({
			identity,
			normalizedProposals: [proposal],
			operations: [{
				operationId,
				proposalIndex: 0,
				proposalFingerprint: fingerprint,
				operationType: "create",
				resultKind: "candidate",
				artifactId: candidateId,
				evidenceEntryIds: input.source.entryId ? Object.freeze([sourceEntryId]) : Object.freeze([]),
			}],
			applyEffects: (jobId) => {
				this.insertMemoryCandidatesForLineage({ extractionJobId: jobId }, [{
					proposedType: input.proposedType,
					proposedScope: input.proposedScope,
					proposedAction: "create",
					content,
					normalizedFingerprint: fingerprint,
					confidence: 1,
					rationale,
					sourceSessionId,
					sourceEntryId: input.source.entryId,
					sourceExcerpt: "Explicit management proposal",
					expiresAt,
				}], [candidateId]);
			},
		});
		return this.getMemoryCandidate(candidateId)!;
	}

	createRecoveredHistoryCandidate(input: CreateRecoveredHistoryCandidateInput): MemoryCandidate {
		const context = this.activeManagedCommit;
		if (!context || context.actor !== "user" || context.changeSetId !== input.changeSetId) {
			throw new Error("Recovered history Candidate requires an active confirmed managed-operation commit");
		}
		const managedOperation = context.operations.find((item) => item.operationId === input.managedOperationId);
		const typed = managedOperation?.typedOperation;
		const expectedFields = [
			"kind", "jobId", "operationId", "proposalFingerprint", "content", "type", "scope",
		].sort();
		const actualFields = typed ? Object.keys(typed).sort() : [];
		if (
			managedOperation?.operationType !== "recover-history-result" ||
			typed?.kind !== "recover-history-result" ||
			actualFields.length !== expectedFields.length ||
			!expectedFields.every((field, index) => field === actualFields[index]) ||
			typed.jobId !== input.jobId || typed.operationId !== input.operationId ||
			typed.proposalFingerprint !== input.proposalFingerprint || typed.content !== input.content ||
			typed.type !== input.type || typed.scope !== input.scope
		) {
			throw new Error("Recovered history Candidate input does not match its managed operation");
		}
		const jobId = input.jobId.trim();
		const operationId = input.operationId.trim();
		const proposalFingerprint = input.proposalFingerprint.trim();
		const sessionId = input.sessionId.trim();
		const content = normalizeContent(input.content);
		const rationale = input.rationale.trim();
		if (!jobId || !operationId || !proposalFingerprint || !sessionId) {
			throw new TypeError("Recovered history Candidate lineage must be non-empty");
		}
		if (!isMemoryType(input.type) || (input.scope !== "project" && input.scope !== "global")) {
			throw new TypeError("Recovered history Candidate type and scope must be valid");
		}
		if (!rationale) throw new TypeError("Recovered history Candidate rationale must be non-empty");
		if (findLikelySecrets(content).length > 0) {
			throw new TypeError("Recovered history Candidate content contains a likely secret");
		}
		const job = this.getExtractionJob(jobId);
		if (!job || job.status !== "committed" || job.sessionId !== sessionId) {
			throw new Error("Recovered history Candidate Extraction Job lineage is invalid");
		}
		const operation = this.listExtractionOperations(jobId).find((item) => item.operationId === operationId);
		const decisionCompatible = operation?.decisionCode === undefined ||
			(operation.resultKind === "ignored" && operation.decisionCode !== "confirmed-skip" &&
				IGNORED_MEMORY_DECISION_CODES.includes(operation.decisionCode as typeof IGNORED_MEMORY_DECISION_CODES[number])) ||
			(operation.resultKind === "rejected" &&
				REJECTED_MEMORY_DECISION_CODES.includes(operation.decisionCode as typeof REJECTED_MEMORY_DECISION_CODES[number]));
		const proposalPresent = Boolean(job.normalizedProposals && Object.hasOwn(job.normalizedProposals, operation?.proposalIndex ?? -1));
		if (
			!operation || operation.operationType !== "ignore" ||
			(operation.resultKind !== "ignored" && operation.resultKind !== "rejected") ||
			!decisionCompatible || !proposalPresent || operation.proposalFingerprint !== proposalFingerprint
		) {
			throw new Error("Recovered history Candidate operation lineage is invalid");
		}
		const expiresAt = new Date(this.now().getTime() + this.getCandidateTtlDays() * 86_400_000).toISOString();
		const recoveredOccurrenceId = this.createId("occ");
		const candidate = this.insertMemoryCandidatesForLineage({ extractionJobId: jobId }, [{
			proposedType: input.type,
			proposedScope: input.scope,
			proposedAction: "create",
			content,
			normalizedFingerprint: candidateFingerprint(input.scope, input.type, content),
			confidence: 1,
			rationale,
			sourceSessionId: sessionId,
			sourceEntryId: `history:${operationId}`,
			sourceExcerpt: "User recovered an Extraction History result",
			expiresAt,
		}], undefined, [recoveredOccurrenceId])[0]!;
		return { ...candidate, recoveredOccurrenceId };
	}

	findPendingCandidateByFingerprint(fingerprint: string): MemoryCandidate | undefined {
		const row = this.db
			.prepare(`
				SELECT * FROM memory_candidates
				WHERE normalized_fingerprint = ? AND status = 'pending'
				ORDER BY created_at DESC LIMIT 1
			`)
			.get(fingerprint) as MemoryCandidateRow | undefined;
		return row ? this.toMemoryCandidate(row) : undefined;
	}

	updateMemoryCandidate(
		id: string,
		update: Partial<
			Pick<
				MemoryCandidate,
				| "proposedType"
				| "proposedScope"
				| "proposedAction"
				| "targetMemoryId"
				| "content"
				| "normalizedFingerprint"
				| "relatedMemoryId"
				| "similarity"
			>
		>,
	): MemoryCandidate {
		const candidate = this.getMemoryCandidate(id);
		if (!candidate || candidate.status !== "pending") throw new Error(`Pending memory candidate not found: ${id}`);
		const next = { ...candidate, ...update, updatedAt: this.now().toISOString() };
		this.db
			.prepare(`
				UPDATE memory_candidates SET proposed_type = ?, proposed_scope = ?, proposed_action = ?,
					target_memory_id = ?, content = ?, normalized_fingerprint = ?, related_memory_id = ?,
					similarity = ?, updated_at = ? WHERE id = ? AND status = 'pending'
			`)
			.run(
				next.proposedType,
				next.proposedScope,
				next.proposedAction,
				next.targetMemoryId ?? null,
				normalizeContent(next.content),
				next.normalizedFingerprint,
				next.relatedMemoryId ?? null,
				next.similarity ?? null,
				next.updatedAt,
				id,
			);
		return this.getMemoryCandidate(id)!;
	}

	private insertCandidateReview(
		candidate: MemoryCandidate,
		outcome: "accepted" | "rejected" | "expired",
		reason?: string,
		acceptedMemoryId?: string,
	): void {
		this.db
			.prepare(`
				INSERT INTO memory_candidate_reviews (
					id, candidate_id, extraction_run_id, extraction_job_id, outcome, reason, accepted_memory_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				this.createId("rev"),
				candidate.id,
				candidate.extractionRunId ?? null,
				candidate.extractionJobId ?? null,
				outcome,
				reason ?? null,
				acceptedMemoryId ?? null,
				this.now().toISOString(),
			);
	}

	private evidenceFromRow(row: MemoryEvidenceOccurrenceRow): MemoryEvidenceOccurrence {
		return {
			id: row.id,
			memoryId: row.memory_id,
			extractionJobId: row.extraction_job_id,
			sourceSessionId: row.source_session_id,
			sourceEntryId: row.source_entry_id,
			createdAt: row.created_at,
		};
	}

	private insertMemoryEvidenceOccurrence(input: AddMemoryEvidenceOccurrenceInput): MemoryEvidenceOccurrence {
		const memory = this.getMemory(input.memoryId);
		if (!memory || memory.status !== "active") throw new Error(`Active Memory not found: ${input.memoryId}`);
		const id = this.createId("evid");
		this.db.prepare(`
			INSERT OR IGNORE INTO memory_evidence_occurrences (
				id, memory_id, extraction_job_id, source_session_id, source_entry_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?)
		`).run(
			id,
			input.memoryId,
			input.extractionJobId,
			input.sourceSessionId.trim(),
			input.sourceEntryId.trim(),
			this.now().toISOString(),
		);
		const row = this.db.prepare(`
			SELECT * FROM memory_evidence_occurrences
			WHERE memory_id = ? AND extraction_job_id = ? AND source_entry_id = ?
		`).get(input.memoryId, input.extractionJobId, input.sourceEntryId.trim()) as MemoryEvidenceOccurrenceRow;
		return this.evidenceFromRow(row);
	}

	addMemoryEvidenceOccurrence(input: AddMemoryEvidenceOccurrenceInput): MemoryEvidenceOccurrence {
		return this.withTransaction(() => this.insertMemoryEvidenceOccurrence(input));
	}

	listMemoryEvidenceOccurrences(memoryId: string): MemoryEvidenceOccurrence[] {
		const rows = this.db.prepare(`
			SELECT * FROM memory_evidence_occurrences WHERE memory_id = ? ORDER BY created_at DESC, id DESC
		`).all(memoryId) as unknown as MemoryEvidenceOccurrenceRow[];
		return rows.map((row) => this.evidenceFromRow(row));
	}

	rejectMemoryCandidate(id: string, reason?: string, outcome: "rejected" | "expired" = "rejected"): void {
		this.withTransaction(() => {
			const candidate = this.getMemoryCandidate(id);
			if (!candidate || candidate.status !== "pending") throw new Error(`Pending memory candidate not found: ${id}`);
			this.insertCandidateReview(candidate, outcome, reason);
			this.db.prepare("DELETE FROM memory_candidates WHERE id = ?").run(id);
		});
	}

	cleanupExpiredCandidates(): number {
		const now = this.now().toISOString();
		this.db
			.prepare(`
			DELETE FROM memory_candidate_occurrences
			WHERE expires_at <= ? AND candidate_id IN (
				SELECT id FROM memory_candidates WHERE status = 'pending'
			)
		`)
			.run(now);
		const rows = this.db
			.prepare(`
			SELECT * FROM memory_candidates
			WHERE status = 'pending' AND NOT EXISTS (
				SELECT 1 FROM memory_candidate_occurrences occurrence WHERE occurrence.candidate_id = memory_candidates.id
			)
		`)
			.all() as unknown as MemoryCandidateRow[];
		for (const row of rows) this.rejectMemoryCandidate(row.id, "candidate_ttl_elapsed", "expired");
		return rows.length;
	}

	enforcePendingCandidateLimit(limit = this.getCandidateMaxPending()): number {
		if (!Number.isInteger(limit) || limit < 1) throw new Error("Pending candidate limit must be a positive integer");
		const count = (
			this.db.prepare("SELECT count(*) AS count FROM memory_candidates WHERE status = 'pending'").get() as {
				count: number;
			}
		).count;
		const overflow = Math.max(0, count - limit);
		if (overflow === 0) return 0;
		const rows = this.db
			.prepare("SELECT id FROM memory_candidates WHERE status = 'pending' ORDER BY created_at, id LIMIT ?")
			.all(overflow) as unknown as Array<{ id: string }>;
		for (const row of rows) this.rejectMemoryCandidate(row.id, "candidate_limit_exceeded", "expired");
		return rows.length;
	}

	markMemoryCandidateAccepted(id: string, acceptedMemoryId: string): MemoryCandidate {
		return this.withTransaction(() => {
			const candidate = this.getMemoryCandidate(id);
			if (!candidate || candidate.status !== "pending") throw new Error(`Pending memory candidate not found: ${id}`);
			const updatedAt = this.now().toISOString();
			this.db
				.prepare(
					"UPDATE memory_candidates SET status = 'accepted', accepted_memory_id = ?, updated_at = ? WHERE id = ?",
				)
				.run(acceptedMemoryId, updatedAt, id);
			this.insertCandidateReview(candidate, "accepted", undefined, acceptedMemoryId);
			return this.getMemoryCandidate(id)!;
		});
	}

	acceptProjectMemoryCandidate(id: string): MemoryRecord {
		return this.withTransaction(() => {
			const candidate = this.getMemoryCandidate(id);
			if (!candidate || candidate.status !== "pending") throw new Error(`Pending memory candidate not found: ${id}`);
			if (candidate.proposedScope !== "project") throw new Error(`Candidate ${id} does not target project memory`);
			if (candidate.proposedAction === "reinforce") {
				const target = candidate.targetMemoryId ? this.getMemory(candidate.targetMemoryId) : undefined;
				if (!target || target.status !== "active") {
					throw new Error(`Reinforce Candidate requires an active target: ${candidate.targetMemoryId ?? "missing"}`);
				}
				if (!candidate.extractionJobId) throw new Error("Reinforce Candidate must reference an Extraction Job");
				for (const occurrence of candidate.occurrences) {
					if (!occurrence.sourceEntryId || !occurrence.extractionJobId) {
						throw new Error("Reinforce Candidate occurrence has invalid Job evidence lineage");
					}
					this.insertMemoryEvidenceOccurrence({
						memoryId: target.id,
						extractionJobId: occurrence.extractionJobId,
						sourceSessionId: occurrence.sourceSessionId,
						sourceEntryId: occurrence.sourceEntryId,
					});
				}
				const updatedAt = this.now().toISOString();
				this.db.prepare(
					"UPDATE memory_candidates SET status = 'accepted', accepted_memory_id = ?, updated_at = ? WHERE id = ?",
				).run(target.id, updatedAt, candidate.id);
				this.insertCandidateReview(candidate, "accepted", undefined, target.id);
				return target;
			}
			const source = { sessionId: candidate.sourceSessionId, entryId: candidate.sourceEntryId };
			const memory =
				candidate.proposedAction === "supersede" && candidate.targetMemoryId
					? (() => {
							const previous = this.requireMemory(candidate.targetMemoryId!);
							if (previous.status === "superseded")
								throw new Error(`Memory is already superseded: ${candidate.targetMemoryId}`);
							const replacement = this.insertMemory({
								type: candidate.proposedType,
								content: candidate.content,
								source,
								supersedesId: previous.id,
							});
							this.db
								.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?")
								.run(this.now().toISOString(), previous.id);
							return replacement;
						})()
					: this.insertMemory({ type: candidate.proposedType, content: candidate.content, source });
			const updatedAt = this.now().toISOString();
			this.db
				.prepare(
					"UPDATE memory_candidates SET status = 'accepted', accepted_memory_id = ?, updated_at = ? WHERE id = ?",
				)
				.run(memory.id, updatedAt, candidate.id);
			this.insertCandidateReview(candidate, "accepted", undefined, memory.id);
			return memory;
		});
	}

	getSetting(key: string): string | undefined {
		return (
			this.db.prepare("SELECT value FROM memory_settings WHERE key = ?").get(key) as { value: string } | undefined
		)?.value;
	}

	setSetting(key: string, value: string): void {
		this.db
			.prepare(`
				INSERT INTO memory_settings (key, value, updated_at) VALUES (?, ?, ?)
				ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			`)
			.run(key, value, this.now().toISOString());
	}

	isAutoExtractEnabled(): boolean {
		return this.getSetting("auto_extract") !== "false";
	}

	getCandidateTtlDays(): number {
		const value = Number(this.getSetting("candidate_ttl_days"));
		return Number.isFinite(value) && value > 0 ? value : 7;
	}

	getCandidateMaxPending(): number {
		const value = Number(this.getSetting("candidate_max_pending"));
		return Number.isInteger(value) && value > 0 ? Math.min(value, 20) : 20;
	}

	getMemoryTokenBudget(): MemoryTokenBudget {
		const value = Number(this.getSetting("memory_token_budget"));
		return isMemoryTokenBudget(value) ? value : DEFAULT_TOKEN_BUDGET;
	}

	setMemoryTokenBudget(tokenBudget: MemoryTokenBudget): void {
		if (!isMemoryTokenBudget(tokenBudget)) throw new Error("Unsupported memory token budget");
		this.setSetting("memory_token_budget", String(tokenBudget));
	}

	recordRecoveryOperation(input: {
		operationType: MemoryRecoveryOperation["operationType"];
		sourceScope: MemoryScope;
		sourceId: string;
		destinationScope: MemoryScope;
		destinationId?: string;
		steps: string[];
		errorMessage: string;
	}): MemoryRecoveryOperation {
		const id = this.createId("rec");
		const timestamp = this.now().toISOString();
		this.db
			.prepare(`
			INSERT INTO memory_recovery_operations (
				id, operation_type, state, source_scope, source_id, destination_scope, destination_id,
				steps_json, error_message, created_at, updated_at
			) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
		`)
			.run(
				id,
				input.operationType,
				input.sourceScope,
				input.sourceId,
				input.destinationScope,
				input.destinationId ?? null,
				JSON.stringify(input.steps),
				input.errorMessage.slice(0, 2000),
				timestamp,
				timestamp,
			);
		return this.getRecoveryOperation(id)!;
	}

	getRecoveryOperation(id: string): MemoryRecoveryOperation | undefined {
		const row = this.db.prepare("SELECT * FROM memory_recovery_operations WHERE id = ?").get(id) as
			| MemoryRecoveryOperationRow
			| undefined;
		if (!row) return undefined;
		let steps: string[] = [];
		try {
			const parsed: unknown = JSON.parse(row.steps_json);
			if (Array.isArray(parsed)) steps = parsed.filter((step): step is string => typeof step === "string");
		} catch {}
		return {
			id: row.id,
			operationType: row.operation_type,
			state: row.state,
			sourceScope: row.source_scope,
			sourceId: row.source_id,
			destinationScope: row.destination_scope,
			destinationId: row.destination_id ?? undefined,
			steps,
			errorMessage: row.error_message,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	listPendingRecoveryOperations(): MemoryRecoveryOperation[] {
		const rows = this.db
			.prepare("SELECT id FROM memory_recovery_operations WHERE state = 'pending' ORDER BY created_at DESC")
			.all() as unknown as Array<{ id: string }>;
		return rows.flatMap((row) => {
			const operation = this.getRecoveryOperation(row.id);
			return operation ? [operation] : [];
		});
	}

	resolveRecoveryOperation(id: string): MemoryRecoveryOperation {
		const timestamp = this.now().toISOString();
		const result = this.db
			.prepare(
				"UPDATE memory_recovery_operations SET state = 'resolved', updated_at = ? WHERE id = ? AND state = 'pending'",
			)
			.run(timestamp, id);
		if (result.changes === 0) throw new Error(`Pending recovery operation not found: ${id}`);
		return this.getRecoveryOperation(id)!;
	}

	claimExtractionJob(identity: ExtractionJobIdentity) {
		return this.extractionStore.claimJob(identity);
	}

	getExtractionJob(id: string) {
		return this.extractionStore.getJob(id);
	}

	getExtractionJobByKey(key: string) {
		return this.extractionStore.getJobByKey(key);
	}

	listRecentExtractionJobs(limit = 20) {
		return this.extractionStore.listRecentJobs(limit);
	}

	listRecentSessionExtractionJobs(limit = 20) {
		return this.extractionStore.listRecentSessionJobs(limit);
	}

	listRecoverableExtractionJobs(sessionId: string, branchId: string, limit = 100) {
		return this.extractionStore.listRecoverableJobs(sessionId, branchId, limit);
	}

	listExtractionOperations(jobId?: string) {
		return this.extractionStore.listOperations(jobId);
	}

	getTrustedExtractionHistoryRecoveryRecord(
		jobId: string,
		operationId: string,
	): TrustedExtractionHistoryRecoveryRecord | undefined {
		const job = this.extractionStore.getJob(jobId);
		if (!job) return undefined;
		const operation = this.extractionStore.listOperations(jobId)
			.find((value) => value.operationId === operationId);
		if (!operation) return undefined;
		const proposals = job.normalizedProposals;
		const proposalPresent = Boolean(proposals && Object.hasOwn(proposals, operation.proposalIndex));
		return Object.freeze({
			job,
			operation,
			proposalPresent,
			...(proposalPresent ? { proposal: proposals![operation.proposalIndex] } : {}),
		});
	}

	listArtifactExtractionOperations(artifactId: string): readonly MemoryArtifactExtractionOperation[] {
		const rows = this.db.prepare(`
			SELECT job_id, operation_type, result_kind, artifact_id, evidence_entry_ids_json
			FROM memory_operations
			WHERE artifact_id = ?
			ORDER BY job_id, proposal_index, operation_id
		`).all(artifactId) as unknown as MemoryArtifactExtractionOperationRow[];
		return rows.map((row) => Object.freeze({
			jobId: row.job_id,
			operationType: row.operation_type,
			resultKind: row.result_kind,
			artifactId: row.artifact_id,
			evidenceEntryIds: Object.freeze(JSON.parse(row.evidence_entry_ids_json) as string[]),
		}));
	}

	markExtractionJobRunning(id: string) {
		return this.extractionStore.markJobRunning(id);
	}

	saveGeneratedExtractionProposals(id: string, proposals: readonly unknown[]) {
		return this.extractionStore.saveGeneratedProposals(id, proposals);
	}

	markExtractionJobFailed(id: string, category: string, redactedMessage: string) {
		return this.extractionStore.markJobFailed(id, category, redactedMessage);
	}

	startExtractionAttempt(jobId: string, metadata: { provider?: string; model?: string } = {}) {
		return this.extractionStore.startAttempt(jobId, metadata);
	}

	finishExtractionAttempt(
		id: string,
		input:
			| { status: "llm-succeeded" }
			| { status: "failed" | "interrupted"; errorCategory: string; redactedError: string },
	) {
		return this.extractionStore.finishAttempt(id, input);
	}

	listExtractionAttempts(jobId: string) {
		return this.extractionStore.listAttempts(jobId);
	}

	interruptIncompleteExtractionJob(id: string, redactedMessage: string) {
		return this.extractionStore.interruptIncompleteJob(id, redactedMessage);
	}

	getExtractionProgress(sessionId: string, branchId: string) {
		return this.extractionStore.getProgress(sessionId, branchId);
	}

	putExtractionProgress(progress: ExtractionProgress) {
		return this.extractionStore.putProgress(progress);
	}

	commitConfirmedSkip(input: Parameters<ExtractionStore["commitConfirmedSkip"]>[0]) {
		return this.extractionStore.commitConfirmedSkip(input);
	}

	private candidateFingerprint(effect: Extract<ExtractionArtifactEffect, { kind: "candidate-add" }>): string {
		return effect.operation.action === "reinforce"
			? reinforceCandidateFingerprint(effect.preview.scope, effect.operation.targetMemoryId)
			: candidateFingerprint(effect.preview.scope, effect.preview.type, effect.preview.content);
	}

	private insertExtractionCandidate(
		jobId: string,
		effect: Extract<ExtractionArtifactEffect, { kind: "candidate-add" }>,
	): void {
		if (effect.evidence.length === 0) throw new Error("Extraction Candidate requires evidence");
		if (effect.operation.action === "reinforce" && effect.preview.scope === this.scope) {
			const target = this.getMemory(effect.operation.targetMemoryId);
			if (!target || target.status !== "active") {
				throw new Error(`Reinforce Candidate requires an active target: ${effect.operation.targetMemoryId}`);
			}
			if (target.type !== effect.preview.type || target.content !== effect.preview.content.trim()) {
				throw new Error("Reinforce Candidate preview must match its active target");
			}
		}
		const timestamp = this.now().toISOString();
		const firstEvidence = effect.evidence[0];
		const confidence = effect.operation.action === "create" ? effect.operation.confidence : 1;
		const rationale = effect.operation.rationale;
		const targetMemoryId = "targetMemoryId" in effect.operation ? effect.operation.targetMemoryId : null;
		const fingerprint = this.candidateFingerprint(effect);
		const existing = this.findPendingCandidateByFingerprint(fingerprint);
		const candidateId = existing?.id ?? effect.artifactId;
		if (existing && candidateId !== effect.artifactId) {
			throw new Error(`Candidate artifact does not match existing fingerprint: ${effect.artifactId}`);
		}
		if (existing) {
			this.db.prepare(`
				UPDATE memory_candidates SET extraction_run_id = NULL, extraction_job_id = ?, confidence = ?,
					rationale = ?, source_session_id = ?, source_entry_id = ?, source_excerpt = ?,
					updated_at = ?, expires_at = ?, generation_mode = 'manual' WHERE id = ?
			`).run(
				jobId, confidence, rationale, effect.sourceSessionId.trim(), firstEvidence.entryId.trim(),
				firstEvidence.excerpt.trim(), timestamp, effect.expiresAt, candidateId,
			);
		} else this.db.prepare(`
			INSERT INTO memory_candidates (
				id, extraction_run_id, extraction_job_id, proposed_type, proposed_scope, proposed_action,
				target_memory_id, content, normalized_fingerprint, confidence, rationale, source_session_id,
				source_entry_id, source_excerpt, related_memory_id, similarity, status, created_at, updated_at,
				expires_at, generation_mode, source_response_timestamp, source_response_fingerprint
			) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?, 'manual', NULL, NULL)
		`).run(
			candidateId,
			jobId,
			effect.preview.type,
			effect.preview.scope,
			effect.operation.action,
			targetMemoryId,
			normalizeContent(effect.preview.content),
			fingerprint,
			confidence,
			rationale,
			effect.sourceSessionId.trim(),
			firstEvidence.entryId.trim(),
			firstEvidence.excerpt.trim(),
			timestamp,
			timestamp,
			effect.expiresAt,
		);
		const insertOccurrence = this.db.prepare(`
			INSERT INTO memory_candidate_occurrences (
				id, candidate_id, extraction_run_id, extraction_job_id, source_session_id, source_entry_id,
				source_excerpt, source_response_timestamp, source_response_fingerprint, created_at, expires_at
			) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?)
		`);
		for (const evidence of effect.evidence) {
			insertOccurrence.run(
				this.createId("occ"), candidateId, jobId, effect.sourceSessionId.trim(),
				evidence.entryId.trim(), evidence.excerpt.trim(), timestamp, effect.expiresAt,
			);
		}
	}

	private applyExtractionEffects(jobId: string, effects: readonly ExtractionArtifactEffect[]): void {
		for (const effect of effects) {
			if (effect.kind === "active-create") {
				if (effect.operation.scope !== "project" || this.scope !== "project") {
					throw new Error("Automatic Active creation is restricted to project scope");
				}
				this.insertMemory({
					type: effect.operation.type,
					content: effect.operation.content,
					source: { sessionId: effect.sourceSessionId, entryId: effect.sourceEntryId },
				}, effect.artifactId);
				continue;
			}
			if (effect.kind === "evidence-add") {
				if (effect.operation.targetMemoryId !== effect.artifactId) {
					throw new Error("Evidence artifact does not match the reinforce target");
				}
				for (const sourceEntryId of effect.operation.evidenceEntryIds) {
					this.insertMemoryEvidenceOccurrence({
						memoryId: effect.artifactId,
						extractionJobId: jobId,
						sourceSessionId: effect.sourceSessionId,
						sourceEntryId,
					});
				}
				continue;
			}
			this.insertExtractionCandidate(jobId, effect);
		}
	}

	commitExtractionResult(input: {
		jobId: string;
		progress: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
		effects: readonly ExtractionArtifactEffect[];
		beforeCommitStep?: (step: "operations" | "effects" | "progress" | "job") => void;
	}) {
		return this.extractionStore.commitJob({
			jobId: input.jobId,
			progress: input.progress,
			operations: input.operations,
			applyEffects: () => {
				this.applyExtractionEffects(input.jobId, input.effects);
				if (this.scope === "project" && input.progress.processedThroughSequence >= 0) {
					this.capsuleStore.recoverPendingEmergencyCapsulesThrough({
						sessionId: input.progress.sessionId,
						branchId: input.progress.branchId,
						endSequence: input.progress.processedThroughSequence,
						actor: "system",
						summary: `Raw Memory Extraction recovered through sequence ${input.progress.processedThroughSequence}`,
					});
				}
			},
			beforeCommitStep: input.beforeCommitStep,
		});
	}

	commitExtractionJob(input: {
		jobId: string;
		progress: ExtractionProgress;
		operations: readonly ExtractionOperationCommit[];
	}) {
		return this.extractionStore.commitJob(input);
	}

	createMemoryChangeSet(input: CreateMemoryChangeSetInput) {
		return this.managementStore.createChangeSet(input);
	}

	getMemoryChangeSet(id: string) {
		return this.managementStore.getChangeSet(id);
	}

	listMemoryChangeSets(options?: { status?: MemoryChangeSetStatus; limit?: number }) {
		return this.managementStore.listChangeSets(options);
	}

	transitionMemoryChangeSet(input: TransitionMemoryChangeSetInput) {
		return this.managementStore.transitionChangeSet(input);
	}

	listMemoryManagementAudit(changeSetId?: string, limit?: number) {
		return this.managementStore.listAudit(changeSetId, limit);
	}

	commitManagedOperations<T>(input: {
		changeSetId: string;
		actor: "user" | "memory-llm" | "manual-ui";
		summary: string | ((result: T) => string);
		apply: () => T;
	}) {
		return this.withTransaction(() => {
			if (this.activeManagedCommit) throw new Error("Nested managed-operation commits are not supported");
			const pending = this.managementStore.getChangeSet(input.changeSetId);
			if (!pending || pending.status !== "awaiting-confirmation") {
				throw new Error(`ChangeSet is not awaiting confirmation: ${input.changeSetId}`);
			}
			this.activeManagedCommit = {
				changeSetId: pending.id,
				actor: input.actor,
				operations: pending.operations,
			};
			let result: T;
			try {
				result = input.apply();
			} finally {
				this.activeManagedCommit = undefined;
			}
			const derivedSummary = typeof input.summary === "function" ? input.summary(result) : input.summary;
			const summary = typeof input.summary === "function"
				? (redactLikelySecrets(derivedSummary).trim() || "Confirmed ChangeSet committed").slice(0, 2_000)
				: derivedSummary;
			const changeSet = this.managementStore.transitionChangeSet({
				id: input.changeSetId,
				expectedStatus: "awaiting-confirmation",
				status: "committed",
				actor: input.actor,
				summary,
			});
			return { result, changeSet };
		});
	}

	deleteInjectionAudit(id: string): void {
		this.withTransaction(() => {
			this.db.prepare("DELETE FROM injections WHERE id = ?").run(id);
		});
	}

	private requireProjectCapsules(): CapsuleStore {
		if (this.scope !== "project") throw new Error("Only the project MemoryStore can manage Session Capsules");
		return this.capsuleStore;
	}

	createCapsule(input: CreateCapsuleInput): SessionCapsule {
		return this.requireProjectCapsules().createCapsule(input);
	}

	createFailedCapsule(input: CreateFailedCapsuleInput): SessionCapsule {
		return this.requireProjectCapsules().createFailedCapsule(input);
	}

	getCapsule(id: string): SessionCapsule | undefined {
		return this.requireProjectCapsules().getCapsule(id);
	}

	listCapsules(options: Parameters<CapsuleStore["listCapsules"]>[0] = {}): SessionCapsule[] {
		return this.requireProjectCapsules().listCapsules(options);
	}

	listActiveCapsules(sessionId: string, branchId: string): SessionCapsule[] {
		return this.requireProjectCapsules().listActiveCapsules(sessionId, branchId);
	}

	activateCapsule(id: string, actor: CapsuleAuditActor, summary: string): SessionCapsule {
		return this.requireProjectCapsules().activateCapsule(id, actor, summary);
	}

	deactivateCapsule(id: string, actor: CapsuleAuditActor, summary: string): SessionCapsule {
		return this.requireProjectCapsules().deactivateCapsule(id, actor, summary);
	}

	markCapsuleMemoryCoverageComplete(id: string, actor: CapsuleAuditActor, summary: string): SessionCapsule {
		return this.requireProjectCapsules().markMemoryCoverageComplete(id, actor, summary);
	}

	recoverPendingEmergencyCapsulesThrough(input: Parameters<CapsuleStore["recoverPendingEmergencyCapsulesThrough"]>[0]) {
		return this.requireProjectCapsules().recoverPendingEmergencyCapsulesThrough(input);
	}

	listCapsuleActivationAudit(capsuleId?: string, limit?: number) {
		return this.requireProjectCapsules().listActivationAudit(capsuleId, limit);
	}

	getSchemaVersion(): number {
		return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
	}

	close(): void {
		if (this.closed) return;
		this.db.close();
		this.closed = true;
	}
}
