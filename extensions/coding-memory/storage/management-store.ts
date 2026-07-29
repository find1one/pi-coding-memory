import type { DatabaseSync } from "node:sqlite";

export const MEMORY_CHANGE_SET_STATUSES = [
	"draft",
	"awaiting-confirmation",
	"committed",
	"rejected",
	"stale",
	"failed",
] as const;
export const MEMORY_CHANGE_RISK_LEVELS = ["normal", "strong"] as const;
export const MEMORY_CHANGE_CREATORS = ["user", "memory-llm", "manual-ui"] as const;

export type MemoryChangeSetStatus = (typeof MEMORY_CHANGE_SET_STATUSES)[number];
export type MemoryChangeRiskLevel = (typeof MEMORY_CHANGE_RISK_LEVELS)[number];
export type MemoryChangeCreator = (typeof MEMORY_CHANGE_CREATORS)[number];
export type ManagementIdFactory = (prefix: "mcs" | "maud") => string;

export interface MemoryChangeOperationInput {
	readonly operationId: string;
	readonly operationType: string;
	readonly typedOperation: Readonly<Record<string, unknown>>;
	readonly beforeHash?: string;
	readonly beforeVersion?: number;
	readonly beforeSnapshot?: Readonly<Record<string, unknown>>;
	readonly afterPreview: Readonly<Record<string, unknown>>;
}

export interface MemoryChangeOperation extends MemoryChangeOperationInput {
	readonly operationIndex: number;
}

export interface CreateMemoryChangeSetInput {
	readonly id?: string;
	readonly riskLevel: MemoryChangeRiskLevel;
	readonly createdBy: MemoryChangeCreator;
	readonly summary: string;
	readonly operations: readonly MemoryChangeOperationInput[];
}

export interface MemoryChangeSet {
	readonly id: string;
	readonly status: MemoryChangeSetStatus;
	readonly riskLevel: MemoryChangeRiskLevel;
	readonly createdBy: MemoryChangeCreator;
	readonly summary: string;
	readonly operations: readonly MemoryChangeOperation[];
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly confirmedAt?: string;
	readonly completedAt?: string;
}

export type MemoryManagementAuditEvent = Exclude<MemoryChangeSetStatus, "draft">;

export interface MemoryManagementAudit {
	readonly id: string;
	readonly changeSetId: string;
	readonly eventType: MemoryManagementAuditEvent;
	readonly actor: MemoryChangeCreator;
	readonly summary: string;
	readonly createdAt: string;
}

export interface TransitionMemoryChangeSetInput {
	readonly id: string;
	readonly expectedStatus: MemoryChangeSetStatus;
	readonly status: MemoryManagementAuditEvent;
	readonly actor: MemoryChangeCreator;
	readonly summary: string;
}

interface ChangeSetRow {
	id: string;
	status: MemoryChangeSetStatus;
	risk_level: MemoryChangeRiskLevel;
	created_by: MemoryChangeCreator;
	summary: string;
	created_at: string;
	updated_at: string;
	confirmed_at: string | null;
	completed_at: string | null;
}

interface OperationRow {
	operation_id: string;
	change_set_id: string;
	operation_index: number;
	operation_type: string;
	typed_operation_json: string;
	before_hash: string | null;
	before_version: number | null;
	before_snapshot_json: string | null;
	after_preview_json: string;
}

interface AuditRow {
	id: string;
	change_set_id: string;
	event_type: MemoryManagementAuditEvent;
	actor: MemoryChangeCreator;
	summary: string;
	created_at: string;
}

interface NormalizedOperation {
	readonly operationId: string;
	readonly operationIndex: number;
	readonly operationType: string;
	readonly typedOperationJson: string;
	readonly beforeHash?: string;
	readonly beforeVersion?: number;
	readonly beforeSnapshotJson?: string;
	readonly afterPreviewJson: string;
}

interface NormalizedCreateInput {
	readonly id: string;
	readonly riskLevel: MemoryChangeRiskLevel;
	readonly createdBy: MemoryChangeCreator;
	readonly summary: string;
	readonly operations: readonly NormalizedOperation[];
}

const MAX_JSON_CHARACTERS = 100_000;
const MAX_SUMMARY_CHARACTERS = 2_000;
const TERMINAL_CHANGE_SET_STATUSES = new Set<MemoryChangeSetStatus>(["committed", "rejected", "stale", "failed"]);
const ALLOWED_TRANSITIONS: Readonly<Record<MemoryChangeSetStatus, readonly MemoryManagementAuditEvent[]>> = {
	draft: ["awaiting-confirmation", "rejected", "failed"],
	"awaiting-confirmation": ["committed", "rejected", "stale", "failed"],
	committed: [],
	rejected: [],
	stale: [],
	failed: [],
};

function required(value: string, label: string, max = Number.POSITIVE_INFINITY): string {
	if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`${label} must be non-empty`);
	if (normalized.length > max) throw new TypeError(`${label} exceeds storage limit`);
	return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function canonicalValue(value: unknown, ancestors: Set<object>): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("Structured JSON values must contain finite numbers");
		return value;
	}
	if (typeof value !== "object") throw new TypeError("Structured values must be JSON-safe");
	if (ancestors.has(value)) throw new TypeError("Structured values must be JSON-safe and acyclic");
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => canonicalValue(item, ancestors));
		if (!isPlainObject(value)) throw new TypeError("Structured values must contain plain JSON objects only");
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) result[key] = canonicalValue(value[key], ancestors);
		return result;
	} finally {
		ancestors.delete(value);
	}
}

function canonicalObjectJson(value: unknown, label: string): string {
	if (!isPlainObject(value)) throw new TypeError(`${label} must be a JSON object`);
	const serialized = JSON.stringify(canonicalValue(value, new Set()));
	if (serialized.length > MAX_JSON_CHARACTERS) throw new TypeError(`${label} exceeds storage limit`);
	return serialized;
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function parseObject(json: string): Readonly<Record<string, unknown>> {
	return deepFreeze(JSON.parse(json) as Record<string, unknown>);
}

export class ManagementStore {
	private readonly db: DatabaseSync;
	private readonly now: () => Date;
	private readonly createId: ManagementIdFactory;

	constructor(db: DatabaseSync, options: { now: () => Date; createId: ManagementIdFactory }) {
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

	private normalizeCreateInput(input: CreateMemoryChangeSetInput): NormalizedCreateInput {
		if (!MEMORY_CHANGE_RISK_LEVELS.includes(input.riskLevel)) throw new TypeError("Invalid ChangeSet risk level");
		if (!MEMORY_CHANGE_CREATORS.includes(input.createdBy)) throw new TypeError("Invalid ChangeSet creator");
		if (!Array.isArray(input.operations) || input.operations.length === 0) {
			throw new TypeError("ChangeSet must contain at least one operation");
		}
		const operationIds = new Set<string>();
		const operations = input.operations.map((operation, operationIndex): NormalizedOperation => {
			const operationId = required(operation.operationId, "Operation ID");
			if (operationIds.has(operationId)) throw new TypeError(`Duplicate Operation ID: ${operationId}`);
			operationIds.add(operationId);
			const hasHash = operation.beforeHash !== undefined;
			const hasVersion = operation.beforeVersion !== undefined;
			if (hasHash !== hasVersion) throw new TypeError("Before hash and before version must be provided together");
			if (hasVersion && (!Number.isInteger(operation.beforeVersion) || operation.beforeVersion! < 0)) {
				throw new TypeError("Before version must be a non-negative integer");
			}
			return {
				operationId,
				operationIndex,
				operationType: required(operation.operationType, "Operation type"),
				typedOperationJson: canonicalObjectJson(operation.typedOperation, "Typed operation"),
				beforeHash: operation.beforeHash === undefined ? undefined : required(operation.beforeHash, "Before hash"),
				beforeVersion: operation.beforeVersion,
				beforeSnapshotJson: operation.beforeSnapshot === undefined
					? undefined
					: canonicalObjectJson(operation.beforeSnapshot, "Before snapshot"),
				afterPreviewJson: canonicalObjectJson(operation.afterPreview, "After preview"),
			};
		});
		return {
			id: input.id === undefined ? required(this.createId("mcs"), "ChangeSet ID") : required(input.id, "ChangeSet ID"),
			riskLevel: input.riskLevel,
			createdBy: input.createdBy,
			summary: required(input.summary, "ChangeSet summary", MAX_SUMMARY_CHARACTERS),
			operations,
		};
	}

	private operationsFor(changeSetId: string): readonly MemoryChangeOperation[] {
		const rows = this.db.prepare(`
			SELECT * FROM memory_change_operations
			WHERE change_set_id = ? ORDER BY operation_index
		`).all(changeSetId) as unknown as OperationRow[];
		return deepFreeze(rows.map((row) => deepFreeze({
			operationId: row.operation_id,
			operationIndex: row.operation_index,
			operationType: row.operation_type,
			typedOperation: parseObject(row.typed_operation_json),
			beforeHash: row.before_hash ?? undefined,
			beforeVersion: row.before_version ?? undefined,
			beforeSnapshot: row.before_snapshot_json ? parseObject(row.before_snapshot_json) : undefined,
			afterPreview: parseObject(row.after_preview_json),
		})));
	}

	private fromRow(row: ChangeSetRow): MemoryChangeSet {
		return deepFreeze({
			id: row.id,
			status: row.status,
			riskLevel: row.risk_level,
			createdBy: row.created_by,
			summary: row.summary,
			operations: this.operationsFor(row.id),
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			confirmedAt: row.confirmed_at ?? undefined,
			completedAt: row.completed_at ?? undefined,
		});
	}

	getChangeSet(id: string): MemoryChangeSet | undefined {
		const row = this.db.prepare("SELECT * FROM memory_change_sets WHERE id = ?").get(id) as ChangeSetRow | undefined;
		return row ? this.fromRow(row) : undefined;
	}

	listChangeSets(options: { status?: MemoryChangeSetStatus; limit?: number } = {}): readonly MemoryChangeSet[] {
		const limit = options.limit ?? 20;
		if (!Number.isInteger(limit) || limit <= 0 || limit > 100) throw new TypeError("ChangeSet limit must be between 1 and 100");
		if (options.status !== undefined && !MEMORY_CHANGE_SET_STATUSES.includes(options.status)) {
			throw new TypeError("Invalid ChangeSet status");
		}
		const rows = (options.status === undefined
			? this.db.prepare("SELECT * FROM memory_change_sets ORDER BY updated_at DESC, id DESC LIMIT ?").all(limit)
			: this.db.prepare("SELECT * FROM memory_change_sets WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ?")
				.all(options.status, limit)) as unknown as ChangeSetRow[];
		return deepFreeze(rows.map((row) => this.fromRow(row)));
	}

	private replayMatches(input: NormalizedCreateInput): boolean {
		const row = this.db.prepare("SELECT * FROM memory_change_sets WHERE id = ?").get(input.id) as ChangeSetRow | undefined;
		if (!row || row.status !== "draft" || row.risk_level !== input.riskLevel || row.created_by !== input.createdBy || row.summary !== input.summary) {
			return false;
		}
		const rows = this.db.prepare(`
			SELECT * FROM memory_change_operations WHERE change_set_id = ? ORDER BY operation_index
		`).all(input.id) as unknown as OperationRow[];
		return rows.length === input.operations.length && rows.every((stored, index) => {
			const expected = input.operations[index];
			return stored.operation_id === expected.operationId
				&& stored.operation_index === expected.operationIndex
				&& stored.operation_type === expected.operationType
				&& stored.typed_operation_json === expected.typedOperationJson
				&& (stored.before_hash ?? undefined) === expected.beforeHash
				&& (stored.before_version ?? undefined) === expected.beforeVersion
				&& (stored.before_snapshot_json ?? undefined) === expected.beforeSnapshotJson
				&& stored.after_preview_json === expected.afterPreviewJson;
		});
	}

	createChangeSet(input: CreateMemoryChangeSetInput): MemoryChangeSet {
		const value = this.normalizeCreateInput(input);
		return this.transaction(() => {
			if (this.getChangeSet(value.id)) {
				if (!this.replayMatches(value)) throw new Error(`Conflicting ChangeSet replay: ${value.id}`);
				return this.getChangeSet(value.id)!;
			}
			for (const operation of value.operations) {
				const owner = this.db.prepare("SELECT change_set_id FROM memory_change_operations WHERE operation_id = ?")
					.get(operation.operationId) as { change_set_id: string } | undefined;
				if (owner) throw new Error(`Operation ID already belongs to ChangeSet ${owner.change_set_id}: ${operation.operationId}`);
			}
			const timestamp = this.now().toISOString();
			this.db.prepare(`
				INSERT INTO memory_change_sets (
					id, status, risk_level, created_by, summary, created_at, updated_at
				) VALUES (?, 'draft', ?, ?, ?, ?, ?)
			`).run(value.id, value.riskLevel, value.createdBy, value.summary, timestamp, timestamp);
			const insert = this.db.prepare(`
				INSERT INTO memory_change_operations (
					operation_id, change_set_id, operation_index, operation_type, typed_operation_json,
					before_hash, before_version, before_snapshot_json, after_preview_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const operation of value.operations) {
				insert.run(
					operation.operationId,
					value.id,
					operation.operationIndex,
					operation.operationType,
					operation.typedOperationJson,
					operation.beforeHash ?? null,
					operation.beforeVersion ?? null,
					operation.beforeSnapshotJson ?? null,
					operation.afterPreviewJson,
				);
			}
			return this.getChangeSet(value.id)!;
		});
	}

	private auditFromRow(row: AuditRow): MemoryManagementAudit {
		return deepFreeze({
			id: row.id,
			changeSetId: row.change_set_id,
			eventType: row.event_type,
			actor: row.actor,
			summary: row.summary,
			createdAt: row.created_at,
		});
	}

	listAudit(changeSetId?: string, limit = 100): readonly MemoryManagementAudit[] {
		if (!Number.isInteger(limit) || limit <= 0 || limit > 100) throw new TypeError("Audit limit must be between 1 and 100");
		const rows = (changeSetId === undefined
			? this.db.prepare("SELECT * FROM memory_management_audit ORDER BY created_at DESC, id DESC LIMIT ?").all(limit)
			: this.db.prepare(`
				SELECT * FROM memory_management_audit
				WHERE change_set_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
			`).all(required(changeSetId, "ChangeSet ID"), limit)) as unknown as AuditRow[];
		return deepFreeze(rows.map((row) => this.auditFromRow(row)));
	}

	transitionChangeSet(input: TransitionMemoryChangeSetInput): MemoryChangeSet {
		const id = required(input.id, "ChangeSet ID");
		if (!MEMORY_CHANGE_SET_STATUSES.includes(input.expectedStatus)) throw new TypeError("Invalid expected ChangeSet status");
		if (input.status === "draft" || !MEMORY_CHANGE_SET_STATUSES.includes(input.status)) {
			throw new TypeError("Invalid target ChangeSet status");
		}
		if (!MEMORY_CHANGE_CREATORS.includes(input.actor)) throw new TypeError("Invalid audit actor");
		const summary = required(input.summary, "Audit summary", MAX_SUMMARY_CHARACTERS);
		const allowed = ALLOWED_TRANSITIONS[input.expectedStatus].includes(input.status);
		if (!allowed) {
			const suffix = TERMINAL_CHANGE_SET_STATUSES.has(input.expectedStatus) ? " from terminal status" : "";
			throw new Error(`Illegal ChangeSet transition${suffix}: ${input.expectedStatus} -> ${input.status}`);
		}

		return this.transaction(() => {
			const current = this.getChangeSet(id);
			if (!current) throw new Error(`ChangeSet not found: ${id}`);
			if (current.status === input.status) {
				const last = this.db.prepare(`
					SELECT * FROM memory_management_audit
					WHERE change_set_id = ? AND event_type = ?
					ORDER BY created_at DESC, id DESC LIMIT 1
				`).get(id, input.status) as AuditRow | undefined;
				if (last?.actor === input.actor && last.summary === summary) return current;
				throw new Error(`Conflicting ChangeSet transition replay: ${id}`);
			}
			if (current.status !== input.expectedStatus) {
				throw new Error(`ChangeSet status mismatch: expected ${input.expectedStatus}, found ${current.status}`);
			}

			const timestamp = this.now().toISOString();
			const confirmedAt = input.status === "committed" ? timestamp : current.confirmedAt ?? null;
			const completedAt = TERMINAL_CHANGE_SET_STATUSES.has(input.status) ? timestamp : current.completedAt ?? null;
			const result = this.db.prepare(`
				UPDATE memory_change_sets
				SET status = ?, updated_at = ?, confirmed_at = ?, completed_at = ?
				WHERE id = ? AND status = ?
			`).run(input.status, timestamp, confirmedAt, completedAt, id, input.expectedStatus);
			if (result.changes !== 1) throw new Error(`ChangeSet status changed concurrently: ${id}`);
			this.db.prepare(`
				INSERT INTO memory_management_audit (id, change_set_id, event_type, actor, summary, created_at)
				VALUES (?, ?, ?, ?, ?, ?)
			`).run(required(this.createId("maud"), "Audit ID"), id, input.status, input.actor, summary, timestamp);
			return this.getChangeSet(id)!;
		});
	}
}
