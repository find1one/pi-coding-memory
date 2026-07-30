import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryToolRegistry } from "../extensions/coding-memory/management/memory-tools.ts";
import { ArtifactLineageService } from "../extensions/coding-memory/management/artifact-lineage.ts";
import type { MemoryManagementOperation } from "../extensions/coding-memory/management/memory-change-set.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

const expectedReadTools = [
	"list_memories", "search_memories", "get_memory", "list_candidates", "get_candidate",
	"get_artifact_source", "get_artifact_lineage", "get_extraction_progress", "list_extraction_jobs",
	"list_capsules", "get_capsule",
] as const;
const expectedMutationTools = [
	"propose_memory", "edit_memory", "pin_memory", "unpin_memory", "deactivate_memory",
	"reactivate_memory", "move_memory_scope", "accept_candidate", "ignore_candidate",
	"supersede_memory", "delete_memory", "deactivate_capsule", "regenerate_capsule",
] as const;

function fixture() {
	const project = createTestMemoryStore();
	const scoped = new ScopedMemoryStore({ project });
	let draftCount = 0;
	const drafted: MemoryManagementOperation[][] = [];
	const registry = createMemoryToolRegistry({
		store: scoped,
		createDraft: (operations, createdBy) => {
			draftCount += 1;
			drafted.push([...operations]);
			return project.createMemoryChangeSet({
				id: `tool-change-${draftCount}`,
				riskLevel: operations.length > 1 || operations.some((operation) => "scope" in operation && operation.scope === "global") ? "strong" : "normal",
				createdBy,
				summary: `Draft ${operations.map((operation) => operation.kind).join(", ")}`,
				operations: operations.map((operation, index) => ({
					operationId: `tool-operation-${draftCount}-${index}`,
					operationType: operation.kind,
					typedOperation: operation as unknown as Readonly<Record<string, unknown>>,
					afterPreview: { kind: operation.kind },
				})),
			});
		},
	});
	return { project, scoped, registry, drafted, close: () => project.close() };
}

test("publishes only the closed Memory LLM tool allowlist and closed schemas", (t) => {
	const value = fixture();
	t.after(value.close);
	assert.deepEqual(value.registry.readToolNames, expectedReadTools);
	assert.deepEqual(value.registry.mutationToolNames, expectedMutationTools);
	assert.deepEqual(value.registry.tools.map((tool) => tool.name), [...expectedReadTools, ...expectedMutationTools]);
	for (const tool of value.registry.tools) {
		assert.equal(tool.inputSchema.type, "object");
		assert.equal(tool.inputSchema.additionalProperties, false);
	}
	const supersede = value.registry.tools.find((tool) => tool.name === "supersede_memory")!;
	assert.equal(supersede.inputSchema.properties.replacement.additionalProperties, false);
	assert.deepEqual(supersede.inputSchema.properties.replacement.required, ["type", "content", "source"]);
	const names = new Set(value.registry.tools.map((tool) => tool.name));
	for (const forbidden of ["raw_sql", "set_cursor", "skip_entries", "write_file", "activate_capsule"]) {
		assert.equal(names.has(forbidden as never), false);
	}
});

test("read tools are immutable and have no Memory, Candidate, Progress, or ChangeSet side effects", async (t) => {
	const value = fixture();
	t.after(value.close);
	const memory = value.project.addMemory({
		type: "workflow", content: "Run all tests", source: { sessionId: "session-1", entryId: "entry-1" },
	});
	const before = {
		memories: value.scoped.listMemories().length,
		candidates: value.scoped.listPendingCandidates().length,
		changes: value.project.listMemoryChangeSets().length,
		progress: value.scoped.getExtractionProgress("session-1", "root"),
	};
	const listed = await value.registry.execute("list_memories", { status: "active" });
	assert.equal(listed.ok, true);
	assert.equal(Object.isFrozen(listed), true);
	assert.equal(Object.isFrozen(listed.ok ? listed.value : undefined), true);
	const fetched = await value.registry.execute("get_memory", { scope: "project", memoryId: memory.id });
	assert.equal(fetched.ok, true);
	const source = await value.registry.execute("get_artifact_source", { artifactKind: "memory", scope: "project", artifactId: memory.id });
	assert.deepEqual(source.ok ? source.value : undefined, { sessionId: "session-1", entryId: "entry-1" });
	assert.deepEqual({
		memories: value.scoped.listMemories().length,
		candidates: value.scoped.listPendingCandidates().length,
		changes: value.project.listMemoryChangeSets().length,
		progress: value.scoped.getExtractionProgress("session-1", "root"),
	}, before);
});

test("future lineage and Capsule reads fail explicitly when capabilities are unavailable", async (t) => {
	const value = fixture();
	t.after(value.close);
	for (const [name, args] of [
		["get_artifact_lineage", { artifactKind: "memory", scope: "project", artifactId: "memory-1" }],
		["list_capsules", {}],
		["get_capsule", { capsuleId: "capsule-1" }],
	] as const) {
		const result = await value.registry.execute(name, args);
		assert.deepEqual(result, {
			ok: false,
			error: { code: "capability-unavailable", message: `${name} is not available` },
		});
	}
});

test("real lineage capability is available through the same read-only tool boundary", async (t) => {
	const value = fixture();
	t.after(value.close);
	const memory = value.project.addMemory({
		type: "workflow", content: "Authenticate with OIDC", source: { sessionId: "s1", entryId: "e1" },
	});
	const registry = createMemoryToolRegistry({
		store: value.scoped,
		createDraft: () => { throw new Error("unexpected draft"); },
		lineage: new ArtifactLineageService(value.scoped),
	});

	const result = await registry.execute("get_artifact_lineage", {
		artifactKind: "memory", artifactId: memory.id, scope: "project",
	});

	assert.equal(result.ok, true);
	const lineageResult = result.ok ? result.value as { ok: boolean; lineage?: { sources: unknown[] } } : undefined;
	assert.equal(lineageResult?.ok, true);
	assert.equal(lineageResult?.lineage?.sources.length, 1);
	assert.equal(value.project.listMemoryChangeSets().length, 0);
});

test("mutation tools persist only drafts and Memory LLM proposals are Candidate-only", async (t) => {
	const value = fixture();
	t.after(value.close);
	const memory = value.project.addMemory({ type: "workflow", content: "Old", source: {} });
	const proposed = await value.registry.execute("propose_memory", {
		scope: "project", type: "workflow", content: "New preference", rationale: "User asked",
		source: { sessionId: "manager-session" },
	});
	assert.equal(proposed.ok, true);
	assert.equal(value.drafted[0][0].kind, "propose-candidate");
	assert.equal(value.project.listPendingCandidates().length, 0);
	const edited = await value.registry.execute("edit_memory", {
		scope: "project", memoryId: memory.id, content: "New",
	});
	assert.equal(edited.ok, true);
	assert.equal(value.project.getMemory(memory.id)?.content, "Old");
	assert.deepEqual(value.project.listMemoryChangeSets().map((item) => item.status), ["draft", "draft"]);
});

test("invalid arguments fail before capabilities and Capsule mutations require policy", async (t) => {
	const value = fixture();
	t.after(value.close);
	const invalid = await value.registry.execute("edit_memory", {
		scope: "project", memoryId: "memory-1", content: "New", rawSql: "DELETE",
	});
	assert.equal(invalid.ok, false);
	assert.equal(invalid.ok ? "" : invalid.error.code, "invalid-arguments");
	assert.equal(value.drafted.length, 0);
	const unavailable = await value.registry.execute("deactivate_capsule", { capsuleId: "capsule-1" });
	assert.equal(unavailable.ok ? "" : unavailable.error.code, "capability-unavailable");

	let checked = 0;
	const guarded = createMemoryToolRegistry({
		store: value.scoped,
		createDraft: (operations) => { value.drafted.push([...operations]); return { id: "change-capsule" }; },
		capsulePolicy: {
			checkMutation: (operation) => {
				checked += 1;
				return operation.kind === "regenerate-capsule" ? { allowed: true as const } : { allowed: false as const, reason: "protected" };
			},
		},
	});
	const denied = await guarded.execute("deactivate_capsule", { capsuleId: "capsule-1" });
	assert.equal(denied.ok ? "" : denied.error.code, "policy-denied");
	const allowed = await guarded.execute("regenerate_capsule", { capsuleId: "capsule-1" });
	assert.equal(allowed.ok, true);
	assert.equal(checked, 2);
	assert.equal(value.drafted.at(-1)?.[0].kind, "regenerate-capsule");
});
