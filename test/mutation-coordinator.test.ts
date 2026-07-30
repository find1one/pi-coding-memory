import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { MemoryDecisionCode } from "../extensions/coding-memory/domain/memory-decision.ts";
import {
	buildHistoryResultRecoveryDraft,
	resolveHistoryResultRecovery,
} from "../extensions/coding-memory/extraction/history-result-recovery.ts";
import {
	MemoryMutationCoordinator,
	SerialMemoryMutationLock,
} from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { buildCapsuleSnapshot } from "../extensions/coding-memory/management/memory-change-set.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { extractionProposalFingerprint } from "../extensions/coding-memory/storage/extraction-store.ts";
import { createHistoryResultFixture, createTestMemoryStore } from "./helpers.ts";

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

function coordinatorHistoryFixture(resultKind: "ignored" | "rejected", decisionCode: MemoryDecisionCode) {
	const seeded = createHistoryResultFixture({
		resultKind,
		decisionCode,
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	const coordinator = new MemoryMutationCoordinator({
		store: seeded.store,
		lock: new SerialMemoryMutationLock(),
		createOperationId: () => "managed-history-recovery",
		createChangeSetId: () => "change-history-recovery",
	});
	const source = resolveHistoryResultRecovery(seeded.store, seeded.jobId, seeded.operationId);
	const draft = buildHistoryResultRecoveryDraft(source, source.recoverability === "direct-candidate" ? {} : {
		content: "Nebula uses FastAPI", type: "project_state", scope: "project",
	});
	return {
		...seeded,
		coordinator,
		recoveryOperation: {
			kind: "recover-history-result" as const,
			jobId: draft.jobId,
			operationId: draft.operationId,
			proposalFingerprint: draft.proposalFingerprint,
			content: draft.content,
			type: draft.type,
			scope: draft.scope,
		},
	};
}

test("confirmed history recovery creates a Candidate and leaves the original operation immutable", async (t) => {
	const value = coordinatorHistoryFixture("ignored", "project-state");
	t.after(value.close);
	const before = value.project.listExtractionOperations(value.jobId)[0];
	const draft = value.coordinator.createDraft([value.recoveryOperation], "manual-ui");
	assert.equal(draft.riskLevel, "normal");
	assert.equal(value.project.listPendingCandidates().length, 0);
	const committed = await confirmAndCommit(value.coordinator, draft.id);
	assert.equal(committed.status, "committed");
	const candidate = value.project.listPendingCandidates()[0]!;
	assert.equal(candidate.content, "Nebula uses FastAPI");
	assert.equal(candidate.proposedAction, "create");
	assert.equal(candidate.extractionJobId, value.jobId);
	assert.equal(candidate.sourceEntryId, `history:${value.operationId}`);
	assert.equal(candidate.sourceExcerpt, "User recovered an Extraction History result");
	const occurrence = candidate.occurrences[0]!;
	assert.deepEqual(value.project.listExtractionOperations(value.jobId)[0], before);
	assert.equal(value.project.listMemories().length, 0);
	const committedAudit = value.project.listMemoryManagementAudit(draft.id)
		.find((item) => item.eventType === "committed")!;
	assert.match(committedAudit.summary, new RegExp(candidate.id, "u"));
	assert.match(committedAudit.summary, new RegExp(occurrence.id, "u"));
	assert.match(committedAudit.summary, new RegExp(value.operationId, "u"));
	const replay = await value.coordinator.commit(draft.id, { level: "normal", actor: "user" });
	assert.equal(replay.status, "committed");
	assert.equal(replay.reused, true);
	assert.equal(value.project.listPendingCandidates()[0]?.occurrences.length, 1);
	assert.equal(
		value.project.listMemoryManagementAudit(draft.id).filter((item) => item.eventType === "committed").length,
		1,
	);
});

test("history recovery stale-checks source and repeated recovery consolidates occurrences", async (t) => {
	const stale = coordinatorHistoryFixture("ignored", "project-state");
	t.after(stale.close);
	const staleDraft = stale.coordinator.createDraft([stale.recoveryOperation], "manual-ui");
	stale.coordinator.requestConfirmation(staleDraft.id, "manual-ui");
	const db = (stale.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run("changed-fingerprint", stale.operationId);
	const staleResult = await stale.coordinator.commit(staleDraft.id, { level: "normal", actor: "user" });
	assert.equal(staleResult.status, "stale");
	assert.equal(stale.project.listPendingCandidates().length, 0);

	const repeated = coordinatorHistoryFixture("ignored", "project-state");
	t.after(repeated.close);
	const first = repeated.coordinator.createDraft([repeated.recoveryOperation], "manual-ui");
	assert.equal((await confirmAndCommit(repeated.coordinator, first.id)).status, "committed");
	const firstCandidate = repeated.project.listPendingCandidates()[0]!;
	const firstOccurrence = firstCandidate.occurrences[0]!;
	const firstAudit = repeated.project.listMemoryManagementAudit(first.id)
		.find((item) => item.eventType === "committed")!;
	const secondCoordinator = new MemoryMutationCoordinator({
		store: repeated.store,
		lock: new SerialMemoryMutationLock(),
		createOperationId: () => "managed-history-recovery-2",
		createChangeSetId: () => "change-history-recovery-2",
	});
	const second = secondCoordinator.createDraft([repeated.recoveryOperation], "manual-ui");
	assert.equal((await confirmAndCommit(secondCoordinator, second.id)).status, "committed");
	assert.equal(repeated.project.listPendingCandidates().length, 1);
	const consolidated = repeated.project.listPendingCandidates()[0]!;
	assert.equal(consolidated.occurrences.length, 2);
	const secondOccurrence = consolidated.occurrences.find((item) => item.id !== firstOccurrence.id)!;
	const secondAudit = repeated.project.listMemoryManagementAudit(second.id)
		.find((item) => item.eventType === "committed")!;
	assert.match(firstAudit.summary, new RegExp(firstCandidate.id, "u"));
	assert.match(firstAudit.summary, new RegExp(firstOccurrence.id, "u"));
	assert.match(secondAudit.summary, new RegExp(consolidated.id, "u"));
	assert.match(secondAudit.summary, new RegExp(secondOccurrence.id, "u"));
	assert.notEqual(firstAudit.summary, secondAudit.summary);
});

test("recovered Candidate creation requires its exact active confirmed managed operation", (t) => {
	const direct = coordinatorHistoryFixture("ignored", "project-state");
	t.after(direct.close);
	const directInput = {
		changeSetId: "missing-change-set",
		managedOperationId: "missing-managed-operation",
		jobId: direct.jobId,
		operationId: direct.operationId,
		proposalFingerprint: direct.proposalFingerprint,
		sessionId: "session-history-recovery",
		type: "project_state" as const,
		scope: "project" as const,
		content: "Nebula uses FastAPI",
		rationale: "Recovered by user from Ignored project-state result",
	};
	assert.throws(() => direct.project.createRecoveredHistoryCandidate(directInput), /confirmed|managed|context/iu);
	assert.equal(direct.project.listPendingCandidates().length, 0);

	const scoped = coordinatorHistoryFixture("ignored", "project-state");
	t.after(scoped.close);
	assert.throws(() => scoped.store.createRecoveredHistoryCandidate({
		...directInput,
		jobId: scoped.jobId,
		operationId: scoped.operationId,
		proposalFingerprint: scoped.proposalFingerprint,
	}), /confirmed|managed|context/iu);
	assert.equal(scoped.project.listPendingCandidates().length, 0);

	const tampered = coordinatorHistoryFixture("ignored", "project-state");
	t.after(tampered.close);
	const changeSet = tampered.coordinator.createDraft([tampered.recoveryOperation], "manual-ui");
	tampered.coordinator.requestConfirmation(changeSet.id, "manual-ui");
	assert.throws(() => tampered.project.commitManagedOperations({
		changeSetId: changeSet.id,
		actor: "user",
		summary: "should roll back",
		apply: () => tampered.project.createRecoveredHistoryCandidate({
			...directInput,
			changeSetId: changeSet.id,
			managedOperationId: "wrong-managed-operation",
			jobId: tampered.jobId,
			operationId: tampered.operationId,
			proposalFingerprint: tampered.proposalFingerprint,
		}),
	}), /match|managed|operation/iu);
	assert.equal(tampered.project.listPendingCandidates().length, 0);
	assert.throws(() => tampered.project.commitManagedOperations({
		changeSetId: changeSet.id,
		actor: "user",
		summary: "should roll back",
		apply: () => tampered.project.createRecoveredHistoryCandidate({
			...directInput,
			changeSetId: changeSet.id,
			managedOperationId: changeSet.operations[0]!.operationId,
			jobId: tampered.jobId,
			operationId: tampered.operationId,
			proposalFingerprint: tampered.proposalFingerprint,
			content: "tampered content",
		}),
	}), /match|managed|operation/iu);
	assert.equal(tampered.project.listPendingCandidates().length, 0);
	assert.equal(tampered.project.getMemoryChangeSet(changeSet.id)?.status, "awaiting-confirmation");
	assert.throws(() => tampered.project.createRecoveredHistoryCandidate({
		...directInput,
		changeSetId: changeSet.id,
		managedOperationId: changeSet.operations[0]!.operationId,
		jobId: tampered.jobId,
		operationId: tampered.operationId,
		proposalFingerprint: tampered.proposalFingerprint,
	}), /confirmed|managed|context/iu);
});

test("confirmed Skip cannot create a recovered Candidate even inside a managed commit", (t) => {
	const project = createTestMemoryStore();
	t.after(() => project.close());
	const job = project.commitConfirmedSkip({
		identity: {
			sessionId: "skip-recovery-session", branchId: "root", startEntryId: "entry-1", endEntryId: "entry-1",
			startSequence: 0, endSequence: 0,
		},
		progress: {
			sessionId: "skip-recovery-session", branchId: "root", processedThroughEntryId: "entry-1",
			processedThroughSequence: 0, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
		},
	});
	const sourceOperation = project.listExtractionOperations(job.id)[0]!;
	const recoveryOperation = {
		kind: "recover-history-result",
		jobId: job.id,
		operationId: sourceOperation.operationId,
		proposalFingerprint: sourceOperation.proposalFingerprint,
		content: "Should not recover",
		type: "workflow",
		scope: "project",
	} as const;
	const changeSet = project.createMemoryChangeSet({
		riskLevel: "normal",
		createdBy: "manual-ui",
		summary: "invalid Skip recovery",
		operations: [{
			operationId: "managed-skip-recovery",
			operationType: recoveryOperation.kind,
			typedOperation: recoveryOperation,
			afterPreview: { status: "pending" },
		}],
	});
	project.transitionMemoryChangeSet({
		id: changeSet.id,
		expectedStatus: "draft",
		status: "awaiting-confirmation",
		actor: "manual-ui",
		summary: "presented",
	});
	assert.throws(() => project.commitManagedOperations({
		changeSetId: changeSet.id,
		actor: "user",
		summary: "should roll back",
		apply: () => project.createRecoveredHistoryCandidate({
			changeSetId: changeSet.id,
			managedOperationId: "managed-skip-recovery",
			jobId: job.id,
			operationId: sourceOperation.operationId,
			proposalFingerprint: sourceOperation.proposalFingerprint,
			sessionId: job.sessionId,
			type: "workflow",
			scope: "project",
			content: "Should not recover",
			rationale: "invalid",
		}),
	}), /skip|recover|operation|source/iu);
	assert.equal(project.listPendingCandidates().length, 0);
	assert.equal(project.getMemoryChangeSet(changeSet.id)?.status, "awaiting-confirmation");
});

test("commit-gate revalidation turns secret-bearing source drift stale without leaking it", async (t) => {
	const value = coordinatorHistoryFixture("ignored", "project-state");
	t.after(value.close);
	const draft = value.coordinator.createDraft([value.recoveryOperation], "manual-ui");
	value.coordinator.requestConfirmation(draft.id, "manual-ui");
	const secret = "sk-123456789012345678901234";
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE extraction_jobs SET normalized_proposals_json = ? WHERE id = ?").run(JSON.stringify([{
		action: "create", type: "project_state", scope: "project", content: `unsafe ${secret}`,
		evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
	}]), value.jobId);
	const result = await value.coordinator.commit(draft.id, { level: "normal", actor: "user" });
	assert.equal(result.status, "stale");
	assert.equal(value.project.listPendingCandidates().length, 0);
	assert.equal(JSON.stringify(result).includes(secret), false);
	assert.equal(value.project.listMemoryManagementAudit(draft.id).some((item) => item.summary.includes(secret)), false);
});

test("Rejected recovery drops evidence and target authority and blocks secrets before persistence", async (t) => {
	const value = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "target-not-found",
		proposal: {
			action: "supersede", targetMemoryId: "memory-old", content: "Replacement workflow",
			evidenceEntryIds: ["entry-1"], rationale: "target missing",
		},
	});
	t.after(value.close);
	const coordinator = new MemoryMutationCoordinator({ store: value.store, lock: new SerialMemoryMutationLock() });
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const recovery = buildHistoryResultRecoveryDraft(source, {
		content: "Replacement workflow", type: "workflow", scope: "project",
	});
	const recoveryOperation = {
		kind: "recover-history-result" as const,
		jobId: recovery.jobId,
		operationId: recovery.operationId,
		proposalFingerprint: recovery.proposalFingerprint,
		content: recovery.content,
		type: recovery.type,
		scope: recovery.scope,
	};
	const draft = coordinator.createDraft([recoveryOperation], "manual-ui");
	assert.equal((await confirmAndCommit(coordinator, draft.id)).status, "committed");
	const candidate = value.project.listPendingCandidates()[0]!;
	assert.equal(candidate.targetMemoryId, undefined);
	assert.equal(candidate.confidence, 1);
	assert.equal(candidate.sourceEntryId, `history:${value.operationId}`);
	assert.deepEqual(candidate.occurrences.map((item) => item.sourceEntryId), [`history:${value.operationId}`]);
	assert.equal(candidate.occurrences.some((item) => item.sourceEntryId === "entry-1"), false);

	const secret = "sk-123456789012345678901234";
	assert.throws(() => coordinator.createDraft([{
		...recoveryOperation, content: `unsafe ${secret}`,
	}], "manual-ui"), /secret|秘密/iu);
	assert.equal(value.project.listMemoryChangeSets().some((item) => JSON.stringify(item).includes(secret)), false);
});

test("global, legacy-fingerprint, and target-only recovery stay in the Candidate workflow", async (t) => {
	const globalValue = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "global", content: "Global architecture state",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(globalValue.close);
	const globalCoordinator = new MemoryMutationCoordinator({
		store: globalValue.store, lock: new SerialMemoryMutationLock(),
	});
	const globalSource = resolveHistoryResultRecovery(globalValue.store, globalValue.jobId, globalValue.operationId);
	const globalDraft = buildHistoryResultRecoveryDraft(globalSource, {});
	const globalChangeSet = globalCoordinator.createDraft([{
		kind: "recover-history-result",
		jobId: globalDraft.jobId,
		operationId: globalDraft.operationId,
		proposalFingerprint: globalDraft.proposalFingerprint,
		content: globalDraft.content,
		type: globalDraft.type,
		scope: globalDraft.scope,
	}], "manual-ui");
	assert.equal(globalChangeSet.riskLevel, "normal");
	assert.equal((await confirmAndCommit(globalCoordinator, globalChangeSet.id)).status, "committed");
	assert.equal(globalValue.project.listPendingCandidates()[0]?.proposedScope, "global");
	assert.equal(globalValue.project.listMemories().length, 0);

	const legacy = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Legacy state",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(legacy.close);
	const legacyDb = (legacy.project as unknown as { db: DatabaseSync }).db;
	const legacyFingerprint = extractionProposalFingerprint({
		kind: "ignored", proposalIndex: 0, reason: "project-state",
	});
	legacyDb.prepare("UPDATE memory_operations SET decision_code = NULL, proposal_fingerprint = ? WHERE operation_id = ?")
		.run(legacyFingerprint, legacy.operationId);
	const legacySource = resolveHistoryResultRecovery(legacy.store, legacy.jobId, legacy.operationId);
	assert.equal(legacySource.recoverability, "rebuild-candidate");
	const legacyDraft = buildHistoryResultRecoveryDraft(legacySource, {
		content: "Legacy state", type: "project_state", scope: "project",
	});
	const legacyCoordinator = new MemoryMutationCoordinator({ store: legacy.store, lock: new SerialMemoryMutationLock() });
	const legacyChangeSet = legacyCoordinator.createDraft([{
		kind: "recover-history-result",
		jobId: legacyDraft.jobId,
		operationId: legacyDraft.operationId,
		proposalFingerprint: legacyDraft.proposalFingerprint,
		content: legacyDraft.content,
		type: legacyDraft.type,
		scope: legacyDraft.scope,
	}], "manual-ui");
	assert.equal((await confirmAndCommit(legacyCoordinator, legacyChangeSet.id)).status, "committed");
	assert.equal(legacy.project.listPendingCandidates()[0]?.extractionJobId, legacy.jobId);

	const targetOnly = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "target-not-found",
		proposal: { action: "reinforce", targetMemoryId: "missing-target", evidenceEntryIds: ["entry-1"] },
	});
	t.after(targetOnly.close);
	const targetSource = resolveHistoryResultRecovery(targetOnly.store, targetOnly.jobId, targetOnly.operationId);
	assert.equal(targetSource.recoverability, "blank-candidate");
	const targetDraft = buildHistoryResultRecoveryDraft(targetSource, {
		content: "Rebuilt without target", type: "workflow", scope: "project",
	});
	const targetCoordinator = new MemoryMutationCoordinator({ store: targetOnly.store, lock: new SerialMemoryMutationLock() });
	const targetChangeSet = targetCoordinator.createDraft([{
		kind: "recover-history-result",
		jobId: targetDraft.jobId,
		operationId: targetDraft.operationId,
		proposalFingerprint: targetDraft.proposalFingerprint,
		content: targetDraft.content,
		type: targetDraft.type,
		scope: targetDraft.scope,
	}], "manual-ui");
	assert.equal((await confirmAndCommit(targetCoordinator, targetChangeSet.id)).status, "committed");
	assert.equal(targetOnly.project.listPendingCandidates()[0]?.targetMemoryId, undefined);
});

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
