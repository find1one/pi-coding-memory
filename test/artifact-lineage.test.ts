import assert from "node:assert/strict";
import test from "node:test";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { ArtifactLineageService } from "../extensions/coding-memory/management/artifact-lineage.ts";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import type { ExtractionOperationCommit } from "../extensions/coding-memory/storage/extraction-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

const progress: ExtractionProgress = {
	sessionId: "session-1",
	branchId: "main",
	processedThroughEntryId: "entry-3",
	processedThroughSequence: 3,
	unprocessedTurnCount: 0,
	updatedAt: "2026-07-29T00:00:00.000Z",
};

function generatedJob(store: MemoryStore, suffix: string, startEntryId = "entry-1", endEntryId = "entry-3") {
	const job = store.claimExtractionJob({
		sessionId: "session-1",
		branchId: "main",
		startEntryId,
		endEntryId,
		startSequence: 0,
		endSequence: 3,
		mode: "automatic",
		contentFingerprint: `content-${suffix}`,
		pipelineVersion: "memory-v2",
	}).job;
	const attempt = store.startExtractionAttempt(job.id, { provider: "test", model: "test" });
	store.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
	return store.saveGeneratedExtractionProposals(job.id, []);
}

function operation(
	operationId: string,
	operationType: ExtractionOperationCommit["operationType"],
	resultKind: ExtractionOperationCommit["resultKind"],
	artifactId: string,
	evidenceEntryIds: readonly string[],
): ExtractionOperationCommit {
	return {
		operationId,
		proposalIndex: 0,
		proposalFingerprint: `fingerprint-${operationId}`,
		operationType,
		resultKind,
		artifactId,
		evidenceEntryIds,
	};
}

test("returns immutable direct Memory source lineage without side effects", (t) => {
	const project = createTestMemoryStore();
	t.after(() => project.close());
	const scoped = new ScopedMemoryStore({ project });
	const service = new ArtifactLineageService(scoped);
	const memory = project.addMemory({
		type: "workflow",
		content: "Run focused tests first",
		source: { sessionId: "session-direct", entryId: "entry-direct" },
	});
	const before = {
		memories: project.listMemories(),
		candidates: project.listPendingCandidates(),
		jobs: project.listRecentExtractionJobs(),
	};

	const result = service.getArtifactLineage({ artifactKind: "memory", artifactId: memory.id, scope: "project" });

	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.lineage, {
		artifact: { kind: "memory", id: memory.id, scope: "project", status: "active" },
		sources: [{ relationship: "original", sessionId: "session-direct", entryId: "entry-direct" }],
		jobs: [],
		candidates: [],
		reinforcementCount: 0,
		evidence: [],
		supersededBy: [],
		injections: [],
	});
	assert.equal(Object.isFrozen(result), true);
	assert.equal(Object.isFrozen(result.lineage), true);
	assert.equal(Object.isFrozen(result.lineage.sources), true);
	assert.equal(Object.isFrozen(result.lineage.sources[0]), true);
	assert.deepEqual(project.listMemories(), before.memories);
	assert.deepEqual(project.listPendingCandidates(), before.candidates);
	assert.deepEqual(project.listRecentExtractionJobs(), before.jobs);
});

test("connects automatic creation, reinforcement jobs, and bidirectional supersedes", (t) => {
	const project = createTestMemoryStore();
	t.after(() => project.close());
	const service = new ArtifactLineageService(new ScopedMemoryStore({ project }));
	const createJob = generatedJob(project, "create");
	project.commitExtractionResult({
		jobId: createJob.id,
		progress,
		operations: [operation("operation-create", "create", "active", "memory-created", ["entry-1"])],
		effects: [{
			kind: "active-create",
			artifactId: "memory-created",
			operation: {
				action: "create", type: "technical_constraint", scope: "project", content: "Use pnpm",
				evidenceEntryIds: ["entry-1"], confidence: 0.95, rationale: "explicit",
			},
			sourceSessionId: "session-1",
			sourceEntryId: "entry-1",
		}],
	});
	const reinforceJob = generatedJob(project, "reinforce", "entry-2", "entry-2");
	project.commitExtractionResult({
		jobId: reinforceJob.id,
		progress,
		operations: [operation("operation-reinforce", "reinforce", "evidence", "memory-created", ["entry-2"])],
		effects: [{
			kind: "evidence-add",
			artifactId: "memory-created",
			operation: { action: "reinforce", targetMemoryId: "memory-created", evidenceEntryIds: ["entry-2"], rationale: "repeated" },
			sourceSessionId: "session-1",
		}],
	});
	const replacement = project.supersedeMemory("memory-created", {
		type: "technical_constraint",
		content: "Use pnpm through Corepack",
		source: { sessionId: "session-2", entryId: "entry-4" },
	});

	const oldResult = service.getArtifactLineage({ artifactKind: "memory", artifactId: "memory-created", scope: "project" });
	assert.equal(oldResult.ok, true);
	if (!oldResult.ok) return;
	assert.equal(oldResult.lineage.reinforcementCount, 1);
	assert.deepEqual(oldResult.lineage.evidence, [{
		occurrenceId: "evid_5",
		extractionJobId: reinforceJob.id,
		sourceSessionId: "session-1",
		sourceEntryId: "entry-2",
		createdAt: "2026-07-29T00:00:00.000Z",
	}]);
	assert.deepEqual(oldResult.lineage.jobs.map((job) => ({
		id: job.id,
		relationships: job.relationships,
		available: job.available,
	})), [
		{ id: createJob.id, relationships: ["generated-artifact"], available: true },
		{ id: reinforceJob.id, relationships: ["reinforcement"], available: true },
	]);
	assert.deepEqual(oldResult.lineage.supersededBy, [
		{ kind: "memory", id: replacement.id, scope: "project", status: "active" },
	]);
	const replacementResult = service.getArtifactLineage({ artifactKind: "memory", artifactId: replacement.id, scope: "project" });
	assert.equal(replacementResult.ok, true);
	if (!replacementResult.ok) return;
	assert.deepEqual(replacementResult.lineage.supersedes, {
		kind: "memory", id: "memory-created", scope: "project", status: "superseded",
	});
});

test("connects accepted Candidate occurrences to its Memory and generation Job", (t) => {
	const project = createTestMemoryStore();
	t.after(() => project.close());
	const scoped = new ScopedMemoryStore({ project });
	const service = new ArtifactLineageService(scoped);
	const job = generatedJob(project, "candidate");
	project.commitExtractionResult({
		jobId: job.id,
		progress,
		operations: [operation("operation-candidate", "create", "candidate", "candidate-1", ["entry-1"])],
		effects: [{
			kind: "candidate-add",
			artifactId: "candidate-1",
			operation: {
				action: "create", type: "workflow", scope: "project", content: "Run the smoke script",
				evidenceEntryIds: ["entry-1"], confidence: 0.8, rationale: "explicit",
			},
			preview: { type: "workflow", scope: "project", content: "Run the smoke script" },
			sourceSessionId: "session-1",
			expiresAt: "2026-08-29T00:00:00.000Z",
			evidence: [{ entryId: "entry-1", excerpt: "Always run the smoke script" }],
		}],
	});
	const memory = scoped.acceptMemoryCandidate("candidate-1");

	const memoryResult = service.getArtifactLineage({ artifactKind: "memory", artifactId: memory.id, scope: "project" });
	assert.equal(memoryResult.ok, true);
	if (!memoryResult.ok) return;
	assert.deepEqual(memoryResult.lineage.candidates, [{
		candidateId: "candidate-1",
		status: "accepted",
		proposedAction: "create",
		relationship: "accepted-as",
	}]);
	assert.deepEqual(memoryResult.lineage.sources, [{
		relationship: "candidate-occurrence",
		sessionId: "session-1",
		entryId: "entry-1",
		excerpt: "Always run the smoke script",
		candidateId: "candidate-1",
		extractionJobId: job.id,
	}]);
	assert.deepEqual(memoryResult.lineage.jobs.map((item) => ({ id: item.id, relationships: item.relationships })), [
		{ id: job.id, relationships: ["candidate-generation"] },
	]);

	const candidateResult = service.getArtifactLineage({ artifactKind: "candidate", artifactId: "candidate-1" });
	assert.equal(candidateResult.ok, true);
	if (!candidateResult.ok) return;
	assert.deepEqual(candidateResult.lineage.artifact, { kind: "candidate", id: "candidate-1", status: "accepted" });
	assert.deepEqual(candidateResult.lineage.acceptedMemory, {
		kind: "memory", id: memory.id, scope: "project", status: "active",
	});
	assert.equal(candidateResult.lineage.sources.length, 1);
	assert.deepEqual(candidateResult.lineage.jobs.map((item) => item.id), [job.id]);
});

test("keeps project/global injection snapshots separate for colliding Memory IDs", (t) => {
	let projectSequence = 0;
	let globalSequence = 0;
	const project = new MemoryStore("/workspace/example", {
		databasePath: ":memory:",
		scope: "project",
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createId: (prefix) => prefix === "mem" ? "memory-shared" : `${prefix}_project_${++projectSequence}`,
	});
	const global = new MemoryStore("/workspace/example", {
		databasePath: ":memory:",
		scope: "global",
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createId: (prefix) => prefix === "mem" ? "memory-shared" : `${prefix}_global_${++globalSequence}`,
	});
	t.after(() => project.close());
	t.after(() => global.close());
	const scoped = new ScopedMemoryStore({ project, global });
	const service = new ArtifactLineageService(scoped);
	const projectMemory = project.addMemory({ type: "workflow", content: "Project rule", source: {} });
	const globalMemory = global.addMemory({ type: "workflow", content: "Global rule", source: {} });
	assert.equal(projectMemory.id, globalMemory.id);
	project.writeInjectionAudit({
		sessionId: "session-injection",
		sessionEntryId: "entry-injection",
		promptExcerpt: "safe prompt",
		tokenBudget: 2000,
		estimatedTokens: 20,
		candidateCount: 2,
		omittedCount: 0,
		items: [
			{ memory: globalMemory, position: 1, score: 0.8, reasons: ["global"], estimatedTokens: 10 },
			{ memory: projectMemory, position: 0, score: 0.9, reasons: ["project"], estimatedTokens: 10 },
		],
	});

	const projectResult = service.getArtifactLineage({ artifactKind: "memory", artifactId: projectMemory.id, scope: "project" });
	const globalResult = service.getArtifactLineage({ artifactKind: "memory", artifactId: globalMemory.id, scope: "global" });
	assert.equal(projectResult.ok, true);
	assert.equal(globalResult.ok, true);
	if (!projectResult.ok || !globalResult.ok) return;
	assert.deepEqual(projectResult.lineage.injections.map((item) => item.reasons), [["project"]]);
	assert.deepEqual(globalResult.lineage.injections.map((item) => item.reasons), [["global"]]);
	assert.equal(projectResult.lineage.injections[0].sessionEntryId, "entry-injection");
	assert.equal(Object.isFrozen(projectResult.lineage.injections[0].reasons), true);
});

test("returns stable errors for missing artifacts and unavailable Capsule lineage", (t) => {
	const project = createTestMemoryStore();
	t.after(() => project.close());
	const service = new ArtifactLineageService(new ScopedMemoryStore({ project }));

	assert.deepEqual(service.getArtifactLineage({ artifactKind: "memory", artifactId: "missing", scope: "project" }), {
		ok: false,
		error: { code: "not-found", message: "Memory not found: missing" },
	});
	assert.deepEqual(service.getArtifactLineage({ artifactKind: "candidate", artifactId: "missing" }), {
		ok: false,
		error: { code: "not-found", message: "Candidate not found: missing" },
	});
	assert.deepEqual(service.getArtifactLineage({ artifactKind: "memory", artifactId: "missing", scope: "global" }), {
		ok: false,
		error: { code: "capability-unavailable", message: "Global memory lineage is not available" },
	});
	assert.deepEqual(service.getArtifactLineage({ artifactKind: "capsule", artifactId: "capsule-1" }), {
		ok: false,
		error: { code: "capability-unavailable", message: "Capsule lineage is not available" },
	});
});

test("retains unresolved cross-store reinforcement Job IDs without inventing metadata", (t) => {
	const project = createTestMemoryStore("project");
	const global = createTestMemoryStore("global");
	t.after(() => project.close());
	t.after(() => global.close());
	const memory = global.addMemory({ type: "workflow", content: "Use a global workflow", source: {} });
	global.addMemoryEvidenceOccurrence({
		memoryId: memory.id,
		extractionJobId: "job-from-another-project",
		sourceSessionId: "session-cross-store",
		sourceEntryId: "entry-cross-store",
	});
	const service = new ArtifactLineageService(new ScopedMemoryStore({ project, global }));

	const result = service.getArtifactLineage({ artifactKind: "memory", artifactId: memory.id, scope: "global" });

	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.lineage.jobs, [{
		id: "job-from-another-project",
		relationships: ["reinforcement"],
		available: false,
	}]);
	assert.equal(result.lineage.reinforcementCount, 1);
});
