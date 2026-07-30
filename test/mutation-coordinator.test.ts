import assert from "node:assert/strict";
import test from "node:test";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { buildCapsuleSnapshot } from "../extensions/coding-memory/management/memory-change-set.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { createTestMemoryStore } from "./helpers.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("the mutation lock is FIFO and never overlaps callbacks", async () => {
	const lock = new SerialMemoryMutationLock();
	const firstGate = deferred<void>();
	const order: string[] = [];
	let active = 0;
	let maximumActive = 0;
	const run = (name: string, gate?: Promise<void>) => lock.runExclusive(async () => {
		order.push(`start-${name}`);
		active += 1;
		maximumActive = Math.max(maximumActive, active);
		if (gate) await gate;
		active -= 1;
		order.push(`end-${name}`);
		return name;
	});
	const first = run("first", firstGate.promise);
	const second = run("second");
	const third = run("third");
	await Promise.resolve();
	assert.deepEqual(order, ["start-first"]);
	firstGate.resolve();
	assert.deepEqual(await Promise.all([first, second, third]), ["first", "second", "third"]);
	assert.deepEqual(order, ["start-first", "end-first", "start-second", "end-second", "start-third", "end-third"]);
	assert.equal(maximumActive, 1);
});

test("errors and pre-entry cancellation release the mutation lock", async () => {
	const lock = new SerialMemoryMutationLock();
	await assert.rejects(lock.runExclusive(() => { throw new Error("fault"); }), /fault/u);
	assert.equal(await lock.runExclusive(() => "after-fault"), "after-fault");

	const gate = deferred<void>();
	const first = lock.runExclusive(() => gate.promise);
	const controller = new AbortController();
	let entered = false;
	const cancelled = lock.runExclusive(() => { entered = true; }, controller.signal);
	controller.abort(new Error("cancelled-before-lock"));
	gate.resolve();
	await first;
	await assert.rejects(cancelled, /cancelled-before-lock|aborted/iu);
	assert.equal(entered, false);
	assert.equal(await lock.runExclusive(() => "released"), "released");
});

function coordinatorFixture(withGlobal = false) {
	const project = createTestMemoryStore();
	const global = withGlobal ? createTestMemoryStore("global") : undefined;
	const store = new ScopedMemoryStore({ project, global });
	let operationId = 0;
	const coordinator = new MemoryMutationCoordinator({
		store,
		lock: new SerialMemoryMutationLock(),
		createOperationId: () => `managed-operation-${++operationId}`,
	});
	return { project, global, store, coordinator };
}

async function confirmAndCommit(
	coordinator: MemoryMutationCoordinator,
	changeSetId: string,
	level: "normal" | "strong" = "normal",
) {
	coordinator.requestConfirmation(changeSetId, "manual-ui");
	return coordinator.commit(changeSetId, { level, actor: "user" });
}

function addPendingCandidate(
	project: ReturnType<typeof createTestMemoryStore>,
	suffix: string,
	proposedScope: "project" | "global" = "project",
) {
	const job = project.claimExtractionJob({
		sessionId: `session-${suffix}`,
		branchId: "root",
		startEntryId: `entry-${suffix}`,
		endEntryId: `entry-${suffix}`,
		startSequence: 0,
		endSequence: 0,
		mode: "manual-review",
		contentFingerprint: `fingerprint-${suffix}`,
		pipelineVersion: "test",
	}).job;
	return project.insertJobMemoryCandidates(job.id, [{
		proposedType: "workflow",
		proposedScope,
		proposedAction: "create",
		content: `Candidate ${suffix}`,
		normalizedFingerprint: `candidate-fingerprint-${suffix}`,
		confidence: 0.9,
		rationale: "explicit",
		sourceSessionId: `session-${suffix}`,
		sourceEntryId: `entry-${suffix}`,
		sourceExcerpt: "explicit preference",
		expiresAt: "2026-08-05T00:00:00.000Z",
	}])[0];
}

test("draft captures before state and normal confirmation commits exactly once", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const memory = project.addMemory({ type: "workflow", content: "Old", source: {} });
	const draft = coordinator.createDraft([{
		kind: "edit-memory", scope: "project", memoryId: memory.id, content: "New",
	}], "manual-ui");
	assert.equal(draft.status, "draft");
	assert.equal(draft.riskLevel, "normal");
	assert.equal(draft.operations[0].beforeVersion, Date.parse(memory.updatedAt));
	assert.match(draft.operations[0].beforeHash ?? "", /^[a-f0-9]{64}$/u);
	assert.equal(project.getMemory(memory.id)?.content, "Old");
	const awaiting = coordinator.requestConfirmation(draft.id, "manual-ui");
	assert.equal(awaiting.status, "awaiting-confirmation");
	const committed = await coordinator.commit(draft.id, { level: "normal", actor: "user" });
	assert.equal(committed.status, "committed");
	assert.equal(committed.reused, false);
	assert.equal(project.getMemory(memory.id)?.content, "New");
	const replay = await coordinator.commit(draft.id, { level: "normal", actor: "user" });
	assert.equal(replay.status, "committed");
	assert.equal(replay.reused, true);
	assert.equal(project.listMemoryManagementAudit(draft.id).filter((audit) => audit.eventType === "committed").length, 1);
});

test("strong and rejected confirmations gate mutations", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const first = project.addMemory({ type: "workflow", content: "First", source: {} });
	const second = project.addMemory({ type: "workflow", content: "Second", source: {} });
	const bulk = coordinator.createDraft([
		{ kind: "set-pinned", scope: "project", memoryId: first.id, pinned: true },
		{ kind: "set-pinned", scope: "project", memoryId: second.id, pinned: true },
	], "manual-ui");
	assert.equal(bulk.riskLevel, "strong");
	coordinator.requestConfirmation(bulk.id, "manual-ui");
	await assert.rejects(coordinator.commit(bulk.id, { level: "normal", actor: "user" }), /strong confirmation/iu);
	assert.equal(project.getMemory(first.id)?.pinned, false);
	coordinator.reject(bulk.id, "user", "User cancelled the bulk preview");
	assert.equal(project.getMemoryChangeSet(bulk.id)?.status, "rejected");
	assert.equal(project.getMemory(first.id)?.pinned, false);
});

test("a concurrent artifact change marks the ChangeSet stale with a refreshed preview", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const memory = project.addMemory({ type: "workflow", content: "Old", source: {} });
	const draft = coordinator.createDraft([{
		kind: "edit-memory", scope: "project", memoryId: memory.id, content: "Draft content",
	}], "manual-ui");
	coordinator.requestConfirmation(draft.id, "manual-ui");
	project.editMemory(memory.id, "Concurrent content");
	const result = await coordinator.commit(draft.id, { level: "normal", actor: "user" });
	assert.equal(result.status, "stale");
	assert.equal(result.reused, false);
	assert.equal(project.getMemory(memory.id)?.content, "Concurrent content");
	assert.equal(project.getMemoryChangeSet(draft.id)?.status, "stale");
	assert.equal(result.refreshedPreviews?.[0].before?.content, "Concurrent content");
	await assert.rejects(coordinator.commit(draft.id, { level: "normal", actor: "user" }), /stale|new ChangeSet/iu);
});

test("same-store bulk failure rolls back every artifact then records failed", async (t) => {
	const { project, store, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const first = project.addMemory({ type: "workflow", content: "First", source: {} });
	const second = project.addMemory({ type: "workflow", content: "Second", source: {} });
	const draft = coordinator.createDraft([
		{ kind: "edit-memory", scope: "project", memoryId: first.id, content: "Changed" },
		{ kind: "set-pinned", scope: "project", memoryId: second.id, pinned: true },
	], "manual-ui");
	coordinator.requestConfirmation(draft.id, "manual-ui");
	const original = store.setPinned.bind(store);
	store.setPinned = (() => { throw new Error("fault-second-operation token sk-1234567890abcdefghijkl"); }) as typeof store.setPinned;
	const result = await coordinator.commit(draft.id, { level: "strong", actor: "user" });
	store.setPinned = original;
	assert.equal(result.status, "failed");
	assert.equal(project.getMemory(first.id)?.content, "First");
	assert.equal(project.getMemory(second.id)?.pinned, false);
	assert.equal(project.getMemoryChangeSet(draft.id)?.status, "failed");
	const failure = project.listMemoryManagementAudit(draft.id).find((audit) => audit.eventType === "failed");
	assert.doesNotMatch(failure?.summary ?? "", /sk-1234567890abcdefghijkl/u);
});

test("draft validation rejects duplicate targets and unsupported cross-store bulk", (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const memory = project.addMemory({ type: "workflow", content: "First", source: {} });
	assert.throws(() => coordinator.createDraft([
		{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "One" },
		{ kind: "set-pinned", scope: "project", memoryId: memory.id, pinned: true },
	], "manual-ui"), /duplicate target/iu);
	assert.throws(() => coordinator.createDraft([
		{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: "One" },
		{ kind: "create-memory", scope: "global", type: "workflow", content: "Global", source: {} },
	], "manual-ui"), /cross-store|scope/iu);
});

test("all project Memory and Candidate operations execute only through confirmed ChangeSets", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const createdDraft = coordinator.createDraft([{
		kind: "create-memory", scope: "project", type: "workflow", content: "Created", keywords: ["managed"], source: {},
	}], "manual-ui");
	const createdResult = await confirmAndCommit(coordinator, createdDraft.id);
	const createdId = (createdResult.status === "committed" ? createdResult.results?.[0] : undefined) as { id?: string } | undefined;
	assert.equal(project.getMemory(createdId?.id ?? "")?.content, "Created");
	assert.deepEqual(project.getMemory(createdId?.id ?? "")?.keywords, ["managed"]);

	const memoryId = createdId?.id!;
	for (const operation of [
		{ kind: "set-pinned", scope: "project", memoryId, pinned: true },
		{ kind: "set-status", scope: "project", memoryId, status: "disabled" },
		{ kind: "set-status", scope: "project", memoryId, status: "active" },
	] as const) {
		const draft = coordinator.createDraft([operation], "manual-ui");
		assert.equal((await confirmAndCommit(coordinator, draft.id)).status, "committed");
	}
	assert.equal(project.getMemory(memoryId)?.pinned, true);
	assert.equal(project.getMemory(memoryId)?.status, "active");

	const supersede = coordinator.createDraft([{
		kind: "supersede-memory", scope: "project", memoryId,
		replacement: { type: "workflow", content: "Replacement", source: {} },
	}], "manual-ui");
	const superseded = await confirmAndCommit(coordinator, supersede.id, "strong");
	const replacement = (superseded.status === "committed" ? superseded.results?.[0] : undefined) as { id?: string } | undefined;
	assert.equal(project.getMemory(memoryId)?.status, "superseded");
	assert.equal(project.getMemory(replacement?.id ?? "")?.content, "Replacement");
	const deletion = coordinator.createDraft([{
		kind: "delete-memory", scope: "project", memoryId: replacement?.id!,
	}], "manual-ui");
	await confirmAndCommit(coordinator, deletion.id, "strong");
	assert.equal(project.getMemory(replacement?.id ?? ""), undefined);

	const acceptedCandidate = addPendingCandidate(project, "accept");
	const accept = coordinator.createDraft([{ kind: "accept-candidate", candidateId: acceptedCandidate.id }], "manual-ui");
	const accepted = await confirmAndCommit(coordinator, accept.id);
	assert.equal(accepted.status, "committed");
	assert.equal(project.getMemoryCandidate(acceptedCandidate.id)?.status, "accepted");
	const ignoredCandidate = addPendingCandidate(project, "ignore");
	const ignore = coordinator.createDraft([{
		kind: "ignore-candidate", candidateId: ignoredCandidate.id, reason: "Not durable",
	}], "manual-ui");
	await confirmAndCommit(coordinator, ignore.id);
	assert.equal(project.getMemoryCandidate(ignoredCandidate.id), undefined);
});

test("a confirmed Memory LLM proposal creates a Candidate and never Active Memory", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const draft = coordinator.createDraft([{
		kind: "create-memory", scope: "project", type: "workflow", content: "LLM preference",
		source: { sessionId: "manager-session" },
	}], "memory-llm");
	assert.equal(draft.operations[0].operationType, "propose-candidate");
	const result = await confirmAndCommit(coordinator, draft.id);
	assert.equal(result.status, "committed");
	assert.equal(project.listMemories().length, 0);
	assert.equal(project.listPendingCandidates().length, 1);
	const candidate = project.listPendingCandidates()[0];
	assert.equal(candidate.content, "LLM preference");
	assert.equal(candidate.sourceExcerpt, "Explicit management proposal");
	assert.equal(candidate.extractionRunId, undefined);
	assert.ok(candidate.extractionJobId);
	const job = project.getExtractionJob(candidate.extractionJobId);
	assert.equal(job?.status, "committed");
	assert.equal(job?.mode, "manual-review");
	assert.equal(job?.pipelineVersion, "memory-management-v1");
	assert.deepEqual(project.listExtractionAttempts(job!.id), []);
	assert.deepEqual(project.getExtractionProgress("manager-session", "memory-management"), undefined);
	assert.deepEqual(project.listExtractionOperations(job!.id).map((operation) => ({
		type: operation.operationType,
		result: operation.resultKind,
		artifactId: operation.artifactId,
	})), [{ type: "create", result: "candidate", artifactId: candidate.id }]);
	assert.equal(project.getLatestExtractionRun(), undefined);
});

test("managed Candidate operation replay is idempotent and conflicting reuse fails closed", (t) => {
	const { project } = coordinatorFixture();
	t.after(() => project.close());
	const input = {
		operationId: "managed-replay-1",
		proposedType: "workflow" as const,
		proposedScope: "project" as const,
		content: "Replay-safe proposal",
		rationale: "Explicit durable workflow",
		source: { sessionId: "manager-session", entryId: "manager-entry" },
	};
	const first = project.createManagedMemoryCandidate(input);
	const replay = project.createManagedMemoryCandidate(input);
	assert.equal(replay.id, first.id);
	assert.equal(project.listPendingCandidates().length, 1);
	assert.equal(project.listExtractionOperations().filter((operation) => operation.operationId === input.operationId).length, 1);
	assert.throws(() => project.createManagedMemoryCandidate({ ...input, content: "Conflicting proposal" }), /constraint|conflict/iu);
	assert.equal(project.listPendingCandidates().length, 1);
});

test("single global mutations stay atomic in the global store and require strong confirmation", async (t) => {
	const { project, global, coordinator } = coordinatorFixture(true);
	t.after(() => { project.close(); global?.close(); });
	const memory = global!.addMemory({ type: "workflow", content: "Global old", source: {} });
	const draft = coordinator.createDraft([{
		kind: "edit-memory", scope: "global", memoryId: memory.id, content: "Global new",
	}], "manual-ui");
	assert.equal(draft.riskLevel, "strong");
	assert.equal(project.getMemoryChangeSet(draft.id), undefined);
	assert.equal(global!.getMemoryChangeSet(draft.id)?.status, "draft");
	coordinator.requestConfirmation(draft.id, "manual-ui");
	await assert.rejects(coordinator.commit(draft.id, { level: "normal", actor: "user" }), /strong confirmation/iu);
	assert.equal(global!.getMemory(memory.id)?.content, "Global old");
	assert.equal((await coordinator.commit(draft.id, { level: "strong", actor: "user" })).status, "committed");
	assert.equal(global!.getMemory(memory.id)?.content, "Global new");
});

test("single move and global Candidate acceptance use strong cross-store recovery paths", async (t) => {
	const { project, global, store, coordinator } = coordinatorFixture(true);
	t.after(() => { project.close(); global?.close(); });
	const memory = project.addMemory({ type: "workflow", content: "Move me", source: {} });
	const move = coordinator.createDraft([{
		kind: "move-memory", scope: "project", memoryId: memory.id,
	}], "manual-ui");
	coordinator.requestConfirmation(move.id, "manual-ui");
	assert.equal((await coordinator.commit(move.id, { level: "strong", actor: "user" })).status, "committed");
	assert.equal(project.getMemory(memory.id), undefined);
	assert.equal(global!.listMemories().some((item) => item.content === "Move me"), true);

	const candidate = addPendingCandidate(project, "global-accept", "global");
	const accept = coordinator.createDraft([{ kind: "accept-candidate", candidateId: candidate.id }], "manual-ui");
	assert.equal(accept.riskLevel, "strong");
	coordinator.requestConfirmation(accept.id, "manual-ui");
	assert.equal((await coordinator.commit(accept.id, { level: "strong", actor: "user" })).status, "committed");
	assert.equal(global!.listMemories().some((item) => item.content === candidate.content), true);
	assert.equal(store.listPendingRecoveryOperations().length, 0);
});

test("cross-store failure marks the ChangeSet failed without claiming success", async (t) => {
	const { project, global, store, coordinator } = coordinatorFixture(true);
	t.after(() => { project.close(); global?.close(); });
	const memory = project.addMemory({ type: "workflow", content: "Move me", source: {} });
	const draft = coordinator.createDraft([{ kind: "move-memory", scope: "project", memoryId: memory.id }], "manual-ui");
	coordinator.requestConfirmation(draft.id, "manual-ui");
	const original = store.moveMemory.bind(store);
	store.moveMemory = (() => { throw new Error("cross-store-fault"); }) as typeof store.moveMemory;
	const result = await coordinator.commit(draft.id, { level: "strong", actor: "user" });
	store.moveMemory = original;
	assert.equal(result.status, "failed");
	assert.equal(project.getMemoryChangeSet(draft.id)?.status, "failed");
	assert.equal(project.getMemory(memory.id)?.content, "Move me");
});

test("Capsule operations require capability snapshots and stale revalidation", async (t) => {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	t.after(() => project.close());
	let updatedAt = "2026-07-29T10:00:00.000Z";
	let status = "active";
	let executions = 0;
	const coordinator = new MemoryMutationCoordinator({
		store,
		lock: new SerialMemoryMutationLock(),
		capsule: {
			getSnapshot: (id) => buildCapsuleSnapshot({ id, updatedAt, value: { id, status, updatedAt } }),
			execute: (operation) => { executions += 1; status = operation.kind === "deactivate-capsule" ? "inactive" : "regenerated"; return { status }; },
		},
	});
	const staleDraft = coordinator.createDraft([{ kind: "deactivate-capsule", capsuleId: "capsule-1" }], "manual-ui");
	coordinator.requestConfirmation(staleDraft.id, "manual-ui");
	updatedAt = "2026-07-29T10:01:00.000Z";
	assert.equal((await coordinator.commit(staleDraft.id, { level: "strong", actor: "user" })).status, "stale");
	assert.equal(executions, 0);
	const current = coordinator.createDraft([{ kind: "deactivate-capsule", capsuleId: "capsule-1" }], "manual-ui");
	coordinator.requestConfirmation(current.id, "manual-ui");
	assert.equal((await coordinator.commit(current.id, { level: "strong", actor: "user" })).status, "committed");
	assert.equal(executions, 1);
	assert.equal(status, "inactive");
});

test("replacement and Candidate UI operations revalidate every referenced artifact", async (t) => {
	const { project, coordinator } = coordinatorFixture();
	t.after(() => project.close());
	const sourceMemory = project.addMemory({ type: "workflow", content: "Source", source: {} });
	const replacement = project.addMemory({ type: "workflow", content: "Replacement", source: {} });
	const replace = coordinator.createDraft([{
		kind: "replace-memory", scope: "project", memoryId: sourceMemory.id,
		replacementScope: "project", replacementMemoryId: replacement.id,
	}], "manual-ui");
	coordinator.requestConfirmation(replace.id, "manual-ui");
	project.editMemory(replacement.id, "Replacement changed");
	assert.equal((await coordinator.commit(replace.id, { level: "strong", actor: "user" })).status, "stale");
	assert.equal(project.getMemory(sourceMemory.id)?.status, "active");

	const candidate = addPendingCandidate(project, "edit-ui");
	const edit = coordinator.createDraft([{
		kind: "edit-candidate", candidateId: candidate.id, patch: { content: "Edited Candidate", proposedType: "general" },
	}], "manual-ui");
	assert.equal((await confirmAndCommit(coordinator, edit.id)).status, "committed");
	assert.equal(project.getMemoryCandidate(candidate.id)?.content, "Edited Candidate");
	assert.equal(project.getMemoryCandidate(candidate.id)?.proposedType, "general");
});
