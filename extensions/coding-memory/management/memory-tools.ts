import { MEMORY_STATUSES, type MemoryScope, type MemoryStatus } from "../memory-store.ts";
import { buildFtsQuery } from "../retrieval.ts";
import type { ScopedMemoryStore } from "../scoped-memory-store.ts";
import {
	parseMemoryManagementOperation,
	type MemoryManagementOperation,
} from "./memory-change-set.ts";

export const MEMORY_READ_TOOL_NAMES = [
	"list_memories", "search_memories", "get_memory", "list_candidates", "get_candidate",
	"get_artifact_source", "get_artifact_lineage", "get_extraction_progress", "list_extraction_jobs",
	"list_capsules", "get_capsule",
] as const;

export const MEMORY_MUTATION_TOOL_NAMES = [
	"propose_memory", "edit_memory", "pin_memory", "unpin_memory", "deactivate_memory",
	"reactivate_memory", "move_memory_scope", "accept_candidate", "ignore_candidate",
	"supersede_memory", "delete_memory", "deactivate_capsule", "regenerate_capsule",
] as const;

export type MemoryReadToolName = (typeof MEMORY_READ_TOOL_NAMES)[number];
export type MemoryMutationToolName = (typeof MEMORY_MUTATION_TOOL_NAMES)[number];
export type MemoryToolName = MemoryReadToolName | MemoryMutationToolName;

export interface MemoryToolSchema {
	readonly type: "object";
	readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	readonly required?: readonly string[];
	readonly additionalProperties: false;
}

export interface MemoryToolDefinition {
	readonly name: MemoryToolName;
	readonly description: string;
	readonly inputSchema: MemoryToolSchema;
}

export type MemoryToolResult =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export interface MemoryToolCapabilities {
	readonly store: ScopedMemoryStore;
	readonly createDraft: (
		operations: readonly MemoryManagementOperation[],
		createdBy: "memory-llm",
	) => unknown | Promise<unknown>;
	readonly lineage?: {
		readonly getArtifactLineage: (input: {
			readonly artifactKind: "memory" | "candidate" | "capsule";
			readonly artifactId: string;
			readonly scope?: MemoryScope;
		}) => unknown | Promise<unknown>;
	};
	readonly capsules?: {
		readonly listCapsules: () => unknown | Promise<unknown>;
		readonly getCapsule: (id: string) => unknown | Promise<unknown>;
	};
	readonly capsulePolicy?: {
		readonly checkMutation: (
			operation: Extract<MemoryManagementOperation, { kind: "deactivate-capsule" | "regenerate-capsule" }>,
		) => { readonly allowed: true } | { readonly allowed: false; readonly reason: string };
	};
}

export interface MemoryToolRegistry {
	readonly tools: readonly MemoryToolDefinition[];
	readonly readToolNames: readonly MemoryReadToolName[];
	readonly mutationToolNames: readonly MemoryMutationToolName[];
	execute(name: string, argumentsValue: unknown): Promise<MemoryToolResult>;
}

type ToolHandler = (argumentsValue: unknown) => unknown | Promise<unknown>;

const stringSchema = Object.freeze({ type: "string" });
const scopeSchema = Object.freeze({ type: "string", enum: ["project", "global"] });
const memoryTypeSchema = Object.freeze({
	type: "string",
	enum: ["general", "architecture_decision", "technical_constraint", "failure", "project_state", "workflow"],
});

function schema(
	properties: Record<string, Readonly<Record<string, unknown>>>,
	required: readonly string[] = [],
): MemoryToolSchema {
	return deepFreeze({ type: "object", properties, required, additionalProperties: false });
}

const scopedMemorySchema = { scope: scopeSchema, memoryId: stringSchema };
const sourceSchema = Object.freeze({
	type: "object",
	properties: { sessionId: stringSchema, entryId: stringSchema },
	additionalProperties: false,
});
const replacementSchema = Object.freeze({
	type: "object",
	properties: {
		type: memoryTypeSchema,
		content: stringSchema,
		branch: stringSchema,
		keywords: { type: "array", items: stringSchema },
		source: sourceSchema,
	},
	required: ["type", "content", "source"],
	additionalProperties: false,
});

const definitions: readonly MemoryToolDefinition[] = deepFreeze([
	{ name: "list_memories", description: "List memories", inputSchema: schema({ scope: scopeSchema, status: { type: "string", enum: MEMORY_STATUSES } }) },
	{ name: "search_memories", description: "Search memories", inputSchema: schema({ query: stringSchema, scope: scopeSchema }, ["query"]) },
	{ name: "get_memory", description: "Get one memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "list_candidates", description: "List pending Candidates", inputSchema: schema({}) },
	{ name: "get_candidate", description: "Get one Candidate", inputSchema: schema({ candidateId: stringSchema }, ["candidateId"]) },
	{ name: "get_artifact_source", description: "Get artifact source", inputSchema: schema({ artifactKind: { type: "string", enum: ["memory", "candidate"] }, artifactId: stringSchema, scope: scopeSchema }, ["artifactKind", "artifactId"]) },
	{ name: "get_artifact_lineage", description: "Get artifact lineage", inputSchema: schema({ artifactKind: { type: "string", enum: ["memory", "candidate", "capsule"] }, artifactId: stringSchema, scope: scopeSchema }, ["artifactKind", "artifactId"]) },
	{ name: "get_extraction_progress", description: "Get extraction progress", inputSchema: schema({ sessionId: stringSchema, branchId: stringSchema }, ["sessionId", "branchId"]) },
	{ name: "list_extraction_jobs", description: "List extraction jobs", inputSchema: schema({ limit: { type: "integer", minimum: 1, maximum: 100 } }) },
	{ name: "list_capsules", description: "List Capsules", inputSchema: schema({}) },
	{ name: "get_capsule", description: "Get one Capsule", inputSchema: schema({ capsuleId: stringSchema }, ["capsuleId"]) },
	{ name: "propose_memory", description: "Propose a Candidate", inputSchema: schema({ scope: scopeSchema, type: memoryTypeSchema, content: stringSchema, rationale: stringSchema, source: sourceSchema }, ["scope", "type", "content", "rationale", "source"]) },
	{ name: "edit_memory", description: "Draft a memory edit", inputSchema: schema({ ...scopedMemorySchema, content: stringSchema }, ["scope", "memoryId", "content"]) },
	{ name: "pin_memory", description: "Draft pinning a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "unpin_memory", description: "Draft unpinning a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "deactivate_memory", description: "Draft deactivating a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "reactivate_memory", description: "Draft reactivating a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "move_memory_scope", description: "Draft moving a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "accept_candidate", description: "Draft accepting a Candidate", inputSchema: schema({ candidateId: stringSchema }, ["candidateId"]) },
	{ name: "ignore_candidate", description: "Draft ignoring a Candidate", inputSchema: schema({ candidateId: stringSchema, reason: stringSchema }, ["candidateId"]) },
	{ name: "supersede_memory", description: "Draft superseding a memory", inputSchema: schema({ ...scopedMemorySchema, replacement: replacementSchema }, ["scope", "memoryId", "replacement"]) },
	{ name: "delete_memory", description: "Draft permanently deleting a memory", inputSchema: schema(scopedMemorySchema, ["scope", "memoryId"]) },
	{ name: "deactivate_capsule", description: "Draft deactivating a Capsule", inputSchema: schema({ capsuleId: stringSchema }, ["capsuleId"]) },
	{ name: "regenerate_capsule", description: "Draft regenerating a Capsule", inputSchema: schema({ capsuleId: stringSchema }, ["capsuleId"]) },
]);

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function args(value: unknown, allowed: readonly string[], required: readonly string[] = []): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Tool arguments must be an object");
	const result = value as Record<string, unknown>;
	const extra = Object.keys(result).find((key) => !allowed.includes(key));
	if (extra) throw new TypeError(`Unexpected field: ${extra}`);
	const missing = required.find((key) => result[key] === undefined);
	if (missing) throw new TypeError(`Missing required field: ${missing}`);
	return result;
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} must be non-empty`);
	return value.trim();
}

function optionalScope(value: unknown): MemoryScope | undefined {
	if (value === undefined) return undefined;
	if (value !== "project" && value !== "global") throw new TypeError("Scope must be project or global");
	return value;
}

function unavailable(name: string): MemoryToolResult {
	return deepFreeze({ ok: false, error: { code: "capability-unavailable", message: `${name} is not available` } });
}

export function createMemoryToolRegistry(capabilities: MemoryToolCapabilities): MemoryToolRegistry {
	const { store } = capabilities;
	const read = new Map<MemoryReadToolName, ToolHandler>();
	read.set("list_memories", (input) => {
		const value = args(input, ["scope", "status"]);
		const selectedScope = optionalScope(value.scope);
		if (value.status !== undefined && (typeof value.status !== "string" || !MEMORY_STATUSES.includes(value.status as MemoryStatus))) {
			throw new TypeError("Invalid Memory status");
		}
		return store.listMemories(value.status as MemoryStatus | undefined)
			.filter((memory) => selectedScope === undefined || memory.scope === selectedScope);
	});
	read.set("search_memories", (input) => {
		const value = args(input, ["query", "scope"], ["query"]);
		const query = buildFtsQuery(requiredString(value.query, "Search query"));
		const selectedScope = optionalScope(value.scope);
		return store.searchFts(query)
			.filter((match) => selectedScope === undefined || match.scope === selectedScope)
			.map((match) => ({ ...match, memory: store.getMemory(match.scope, match.memoryId) }))
			.filter((item) => item.memory !== undefined);
	});
	read.set("get_memory", (input) => {
		const value = args(input, ["scope", "memoryId"], ["scope", "memoryId"]);
		return store.getMemory(optionalScope(value.scope)!, requiredString(value.memoryId, "Memory ID"));
	});
	read.set("list_candidates", (input) => { args(input, []); return store.listPendingCandidates(); });
	read.set("get_candidate", (input) => {
		const value = args(input, ["candidateId"], ["candidateId"]);
		return store.getMemoryCandidate(requiredString(value.candidateId, "Candidate ID"));
	});
	read.set("get_artifact_source", (input) => {
		const value = args(input, ["artifactKind", "artifactId", "scope"], ["artifactKind", "artifactId"]);
		const id = requiredString(value.artifactId, "Artifact ID");
		if (value.artifactKind === "memory") {
			const memory = store.getMemory(optionalScope(value.scope) ?? "project", id);
			return memory ? { sessionId: memory.sourceSessionId, entryId: memory.sourceEntryId } : undefined;
		}
		if (value.artifactKind === "candidate") {
			const candidate = store.getMemoryCandidate(id);
			return candidate ? { sessionId: candidate.sourceSessionId, entryId: candidate.sourceEntryId } : undefined;
		}
		throw new TypeError("Artifact kind must be memory or candidate");
	});
	read.set("get_artifact_lineage", async (input) => {
		if (!capabilities.lineage) return unavailable("get_artifact_lineage");
		const value = args(input, ["artifactKind", "artifactId", "scope"], ["artifactKind", "artifactId"]);
		if (!["memory", "candidate", "capsule"].includes(String(value.artifactKind))) throw new TypeError("Invalid artifact kind");
		return capabilities.lineage.getArtifactLineage({
			artifactKind: value.artifactKind as "memory" | "candidate" | "capsule",
			artifactId: requiredString(value.artifactId, "Artifact ID"),
			scope: optionalScope(value.scope),
		});
	});
	read.set("get_extraction_progress", (input) => {
		const value = args(input, ["sessionId", "branchId"], ["sessionId", "branchId"]);
		return store.getExtractionProgress(requiredString(value.sessionId, "Session ID"), requiredString(value.branchId, "Branch ID"));
	});
	read.set("list_extraction_jobs", (input) => {
		const value = args(input, ["limit"]);
		const limit = value.limit ?? 20;
		if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new TypeError("Job limit must be between 1 and 100");
		return store.listRecentExtractionJobs(limit as number);
	});
	read.set("list_capsules", async (input) => {
		args(input, []);
		return capabilities.capsules ? capabilities.capsules.listCapsules() : unavailable("list_capsules");
	});
	read.set("get_capsule", async (input) => {
		const value = args(input, ["capsuleId"], ["capsuleId"]);
		return capabilities.capsules
			? capabilities.capsules.getCapsule(requiredString(value.capsuleId, "Capsule ID"))
			: unavailable("get_capsule");
	});

	const mutation = new Map<MemoryMutationToolName, ToolHandler>();
	const draft = async (operation: MemoryManagementOperation) => capabilities.createDraft([parseMemoryManagementOperation(operation)], "memory-llm");
	mutation.set("propose_memory", (input) => {
		const value = args(input, ["scope", "type", "content", "rationale", "source"], ["scope", "type", "content", "rationale", "source"]);
		return draft(parseMemoryManagementOperation({ kind: "propose-candidate", ...value }));
	});
	mutation.set("edit_memory", (input) => { const value = args(input, ["scope", "memoryId", "content"], ["scope", "memoryId", "content"]); return draft(parseMemoryManagementOperation({ kind: "edit-memory", ...value })); });
	for (const [name, kind, field, fieldValue] of [
		["pin_memory", "set-pinned", "pinned", true],
		["unpin_memory", "set-pinned", "pinned", false],
		["deactivate_memory", "set-status", "status", "disabled"],
		["reactivate_memory", "set-status", "status", "active"],
	] as const) mutation.set(name, (input) => {
		const value = args(input, ["scope", "memoryId"], ["scope", "memoryId"]);
		return draft(parseMemoryManagementOperation({ kind, ...value, [field]: fieldValue }));
	});
	mutation.set("move_memory_scope", (input) => { const value = args(input, ["scope", "memoryId"], ["scope", "memoryId"]); return draft(parseMemoryManagementOperation({ kind: "move-memory", ...value })); });
	mutation.set("accept_candidate", (input) => { const value = args(input, ["candidateId"], ["candidateId"]); return draft(parseMemoryManagementOperation({ kind: "accept-candidate", ...value })); });
	mutation.set("ignore_candidate", (input) => { const value = args(input, ["candidateId", "reason"], ["candidateId"]); return draft(parseMemoryManagementOperation({ kind: "ignore-candidate", ...value })); });
	mutation.set("supersede_memory", (input) => { const value = args(input, ["scope", "memoryId", "replacement"], ["scope", "memoryId", "replacement"]); return draft(parseMemoryManagementOperation({ kind: "supersede-memory", ...value })); });
	mutation.set("delete_memory", (input) => { const value = args(input, ["scope", "memoryId"], ["scope", "memoryId"]); return draft(parseMemoryManagementOperation({ kind: "delete-memory", ...value })); });
	for (const [name, kind] of [["deactivate_capsule", "deactivate-capsule"], ["regenerate_capsule", "regenerate-capsule"]] as const) {
		mutation.set(name, async (input) => {
			const value = args(input, ["capsuleId"], ["capsuleId"]);
			const operation = parseMemoryManagementOperation({ kind, capsuleId: value.capsuleId }) as Extract<MemoryManagementOperation, { kind: typeof kind }>;
			if (!capabilities.capsulePolicy) return unavailable(name);
			const decision = capabilities.capsulePolicy.checkMutation(operation);
			if (!decision.allowed) return deepFreeze({ ok: false, error: { code: "policy-denied", message: decision.reason } });
			return draft(operation);
		});
	}

	return deepFreeze({
		tools: definitions,
		readToolNames: [...MEMORY_READ_TOOL_NAMES],
		mutationToolNames: [...MEMORY_MUTATION_TOOL_NAMES],
		async execute(name: string, argumentsValue: unknown): Promise<MemoryToolResult> {
			const handler = read.get(name as MemoryReadToolName) ?? mutation.get(name as MemoryMutationToolName);
			if (!handler) return deepFreeze({ ok: false, error: { code: "unknown-tool", message: `Unknown Memory tool: ${name}` } });
			try {
				const value = await handler(argumentsValue);
				if (value && typeof value === "object" && "ok" in value && (value as { ok?: unknown }).ok === false) {
					return deepFreeze(value as MemoryToolResult);
				}
				return deepFreeze({ ok: true, value });
			} catch (error) {
				return deepFreeze({
					ok: false,
					error: {
						code: error instanceof TypeError ? "invalid-arguments" : "tool-failed",
						message: error instanceof Error ? error.message : "Memory tool failed",
					},
				});
			}
		},
	});
}
