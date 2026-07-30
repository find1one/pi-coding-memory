import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CapsuleRunner } from "../extensions/coding-memory/capsule/capsule-runner.ts";
import type { CapsuleExtractionResult, CapsuleSummary } from "../extensions/coding-memory/capsule/capsule-extractor.ts";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { indexSessionBranch, type SessionBranchIndex } from "../extensions/coding-memory/domain/session-turns.ts";
import type { CapsuleTask } from "../extensions/coding-memory/domain/task-types.ts";
import { CapsuleStore, type CreateCapsuleInput } from "../extensions/coding-memory/storage/capsule-store.ts";
import { migrateToVersionTen } from "../extensions/coding-memory/storage/migrations.ts";

function message(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionEntry {
	if (role === "user") return { type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role, content: text, timestamp: 1 } };
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role, content: [{ type: "text", text }], api: "test", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
		},
	} as SessionEntry;
}

function makeBranch(lastAnswer = "answer three", secondAnswer = "answer two"): SessionBranchIndex {
	return indexSessionBranch({ sessionId: "s1", branchId: "b1", entries: [
		message("u1", null, "user", "request one"), message("a1", "u1", "assistant", "answer one"),
		message("u2", "a1", "user", "request two"), message("a2", "u2", "assistant", secondAnswer),
		message("u3", "a2", "user", "request three"), message("a3", "u3", "assistant", lastAnswer),
	] });
}

function progress(sequence: number): ExtractionProgress {
	const ids = ["u1", "a1", "u2", "a2", "u3", "a3"];
	return {
		sessionId: "s1", branchId: "b1", processedThroughEntryId: sequence < 0 ? null : ids[sequence],
		processedThroughSequence: sequence, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
	};
}

function task(start = 0, end = 3): CapsuleTask {
	const ids = ["u1", "a1", "u2", "a2", "u3", "a3"];
	return {
		id: "task-cap", type: "capsule", status: "queued", reason: "agent",
		range: { sessionId: "s1", branchId: "b1", startEntryId: ids[start], endEntryId: ids[end], startSequence: start, endSequence: end },
	};
}

const summary: CapsuleSummary = {
	goal: "Implement Capsule generation", currentState: "Policy and runner are green",
	decisions: ["Use raw entries"], constraints: ["Stay behind cursor"],
	verification: ["Tests pass"], openItems: ["Compose context"], sourceEntryIds: ["u1", "a2"],
};

function extracted(overrides: Partial<CapsuleExtractionResult> = {}): CapsuleExtractionResult {
	return {
		summary, modelProvider: "test-provider", modelId: "test-model",
		inputEstimatedTokens: 100, outputEstimatedTokens: 20, ...overrides,
	};
}

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 9");
	migrateToVersionTen(db);
	let storeId = 0;
	const store = new CapsuleStore(db, { now: () => new Date("2026-07-29T12:00:00.000Z"), createId: (prefix) => `${prefix}-${++storeId}` });
	let currentBranch = makeBranch();
	let currentProgress = progress(5);
	let extractCalls = 0;
	const runner = new CapsuleRunner({
		store,
		getBranch: () => currentBranch,
		getProgress: () => currentProgress,
		extract: async () => { extractCalls += 1; return extracted(); },
		pipelineVersion: "capsule-v1",
	});
	return {
		db, store, runner,
		get extractCalls() { return extractCalls; },
		setBranch(value: SessionBranchIndex) { currentBranch = value; },
		setProgress(value: ExtractionProgress) { currentProgress = value; },
	};
}

function oldCapsuleInput(overrides: Partial<CreateCapsuleInput> = {}): CreateCapsuleInput {
	return {
		id: "old-cap", sessionId: "s1", branchId: "b1", mode: "range", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", startEntryId: "u1", endEntryId: "u2",
		startSequence: 0, endSequence: 2, content: "old summary", contentFingerprint: "old-fingerprint",
		pipelineVersion: "old-v1", inputEstimatedTokens: 50, outputEstimatedTokens: 10, requiresReview: false,
		coverage: [{ entryId: "u1", sequence: 0 }, { entryId: "a1", sequence: 1 }, { entryId: "u2", sequence: 2 }],
		sources: [{ kind: "direct-entry", entryId: "u1", sequence: 0 }], ...overrides,
	};
}

function pressure(estimatedContextTokens = 850) {
	return {
		estimatedContextTokens,
		contextWindowTokens: 1_000,
		nextCallReserveTokens: 50,
		estimationErrorRatio: 0,
		softThresholdRatio: 0.7,
		hardThresholdRatio: 0.9,
		estimateMessageTokens: (item: AgentMessage) => item.role === "custom" ? 10 : 100,
	};
}

test("below-soft pressure skips the Capsule LLM with stable diagnostics", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const result = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure(500));
	assert.equal(result.status, "completed-without-change");
	assert.equal(result.code, "context-pressure-below-soft");
	assert.equal(result.pressure?.level, "normal");
	assert.equal(f.extractCalls, 0);
});

test("soft pressure also runs the Normal Capsule path before continuing", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const result = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure(650));
	assert.equal(result.status, "completed");
	assert.equal(result.pressure?.level, "normal");
	assert.equal(f.extractCalls, 1);
});

test("hard pressure first creates a safe-prefix Normal Capsule and recomputes relief", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.setProgress(progress(3));
	const result = await f.runner.runForContextPressure(task(0, 5), AbortSignal.timeout(1_000), pressure());
	assert.equal(result.status, "completed");
	assert.equal(result.policyKind, "safe-prefix");
	assert.equal(result.pressure?.level, "normal");
	assert.equal(result.pressure?.estimatedContextTokens, 460);
	assert.deepEqual(f.store.getCapsule(result.capsuleId!)?.coverage.map((item) => item.entryId), ["u1", "a1", "u2", "a2"]);
	assert.equal(f.extractCalls, 1);
});

test("hard pressure requests authorization only after Normal Capsule remains insufficient", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const insufficient = { ...pressure(), estimateMessageTokens: (item: AgentMessage) => item.role === "custom" ? 500 : 100 };
	const result = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), insufficient);
	assert.equal(result.status, "authorization-required");
	assert.equal(result.code, "emergency-authorization-required");
	assert.equal(result.pressure?.level, "hard-overflow");
	assert.equal(result.pressure?.estimatedContextTokens, 950);
	assert.equal(f.extractCalls, 1);

	const control = {
		signal: AbortSignal.timeout(1_000), candidateOnlyRanges: () => [],
		enterCommitGate: () => {}, leaveCommitGate: () => {},
	};
	const scheduled = await f.runner.runScheduledForContextPressure(task(), control, insufficient);
	assert.deepEqual(scheduled, { taskId: "task-cap", status: "failed", code: "emergency-authorization-required" });
});

test("hard pressure with no processed safe prefix requests authorization without LLM work", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.setProgress(progress(-1));
	const result = await f.runner.runForContextPressure(task(2, 5), AbortSignal.timeout(1_000), pressure());
	assert.equal(result.status, "authorization-required");
	assert.equal(result.code, "emergency-authorization-required");
	assert.equal(result.policyKind, "waiting-for-extraction");
	assert.equal(f.extractCalls, 0);
});

test("ready policy creates and activates one complete Normal Capsule from raw Entries", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const result = await f.runner.run(task(), AbortSignal.timeout(1_000));
	assert.equal(result.status, "completed");
	assert.equal(result.policyKind, "ready");
	assert.ok(result.capsuleId);
	const capsule = f.store.getCapsule(result.capsuleId!);
	assert.deepEqual({
		status: capsule?.status, mode: capsule?.mode, reason: capsule?.reason, quality: capsule?.sourceQuality,
		coverage: capsule?.coverage, content: capsule?.content, provider: capsule?.modelProvider,
	}, {
		status: "active", mode: "range", reason: "normal", quality: "raw",
		coverage: [
			{ entryId: "u1", sequence: 0 }, { entryId: "a1", sequence: 1 },
			{ entryId: "u2", sequence: 2 }, { entryId: "a2", sequence: 3 },
		],
		content: JSON.stringify(summary), provider: "test-provider",
	});
	assert.deepEqual(capsule?.sources, [
		{ kind: "direct-entry", entryId: "u1", sequence: 0 },
		{ kind: "effective-entry", entryId: "a1", sequence: 1 },
		{ kind: "effective-entry", entryId: "u2", sequence: 2 },
		{ kind: "direct-entry", entryId: "a2", sequence: 3 },
	]);
	assert.equal(f.extractCalls, 1);
	assert.equal(Object.isFrozen(result), true);
});

test("safe-prefix generates only processed turns while waiting and no-op never call the LLM", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.setProgress(progress(3));
	const prefix = await f.runner.run(task(0, 5), AbortSignal.timeout(1_000));
	assert.equal(prefix.status, "completed");
	assert.equal(prefix.policyKind, "safe-prefix");
	assert.deepEqual(f.store.getCapsule(prefix.capsuleId!)?.coverage.map((item) => item.entryId), ["u1", "a1", "u2", "a2"]);

	const waitingFixture = fixture();
	t.after(() => waitingFixture.db.close());
	waitingFixture.setProgress(progress(-1));
	assert.deepEqual(await waitingFixture.runner.run(task(2, 5), AbortSignal.timeout(1_000)), {
		taskId: "task-cap", status: "waiting-for-extraction", code: "extraction-required", policyKind: "waiting-for-extraction",
	});
	assert.equal(waitingFixture.extractCalls, 0);

	const noOpFixture = fixture();
	t.after(() => noOpFixture.db.close());
	const protectedRunner = new CapsuleRunner({
		store: noOpFixture.store, getBranch: () => makeBranch(), getProgress: () => progress(5),
		extract: async () => { throw new Error("must not run"); }, pipelineVersion: "capsule-v1",
		policyOptions: () => ({ recentProtectionEntries: 6 }),
	});
	assert.deepEqual(await protectedRunner.run(task(), AbortSignal.timeout(1_000)), {
		taskId: "task-cap", status: "completed-without-change", code: "recent-protection", policyKind: "no-op",
	});
});

test("included Capsules prefer raw coverage and summary fallback is explicit", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.store.createCapsule(oldCapsuleInput());
	f.store.activateCapsule("old-cap", "system", "old active");
	const raw = await f.runner.run(task(), AbortSignal.timeout(1_000));
	const rawCapsule = f.store.getCapsule(raw.capsuleId!);
	assert.equal(rawCapsule?.sourceQuality, "raw");
	assert.equal(rawCapsule?.sources.some((source) => source.kind === "included-capsule" && source.capsuleId === "old-cap"), true);
	assert.equal(f.store.getCapsule("old-cap")?.status, "inactive");

	const fallback = fixture();
	t.after(() => fallback.db.close());
	fallback.store.createCapsule(oldCapsuleInput({ coverage: [
		{ entryId: "u1", sequence: 0 }, { entryId: "missing-raw", sequence: 1 }, { entryId: "u2", sequence: 2 },
	] }));
	fallback.store.activateCapsule("old-cap", "system", "old active");
	const derived = await fallback.runner.run(task(), AbortSignal.timeout(1_000));
	assert.equal(fallback.store.getCapsule(derived.capsuleId!)?.sourceQuality, "summary-derived");
});

test("replay is idempotent and does not append another activation audit", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const first = await f.runner.run(task(), AbortSignal.timeout(1_000));
	const auditCount = f.store.listActivationAudit().length;
	const second = await f.runner.run(task(), AbortSignal.timeout(1_000));
	assert.equal(second.capsuleId, first.capsuleId);
	assert.equal(second.reused, true);
	assert.equal(f.store.listActivationAudit().length, auditCount);
});

test("cursor or raw source changes during generation fails stale before Store mutation", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.store.createCapsule(oldCapsuleInput());
	f.store.activateCapsule("old-cap", "system", "old active");
	const staleRunner = new CapsuleRunner({
		store: f.store, getBranch: () => makeBranch(), getProgress: (() => {
			let calls = 0;
			return () => calls++ === 0 ? progress(5) : progress(3);
		})(),
		extract: async () => extracted(), pipelineVersion: "capsule-v1",
	});
	assert.deepEqual(await staleRunner.run(task(), AbortSignal.timeout(1_000)), {
		taskId: "task-cap", status: "failed", code: "stale-capsule-range", policyKind: "ready",
	});
	assert.equal(f.store.listCapsules().length, 1);
	assert.equal(f.store.getCapsule("old-cap")?.status, "active");

	const sourceFixture = fixture();
	t.after(() => sourceFixture.db.close());
	const sourceRunner = new CapsuleRunner({
		store: sourceFixture.store,
		getBranch: (() => { let calls = 0; return () => calls++ === 0 ? makeBranch() : makeBranch("answer three", "changed answer"); })(),
		getProgress: () => progress(5), extract: async () => extracted(), pipelineVersion: "capsule-v1",
	});
	assert.equal((await sourceRunner.run(task(), AbortSignal.timeout(1_000))).code, "stale-capsule-range");
	assert.equal(sourceFixture.store.listCapsules().length, 0);
});

test("abort and generation failures are bounded and preserve the old active Capsule", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	f.store.createCapsule(oldCapsuleInput());
	f.store.activateCapsule("old-cap", "system", "old active");
	const failed = new CapsuleRunner({
		store: f.store, getBranch: () => makeBranch(), getProgress: () => progress(5), pipelineVersion: "capsule-v1",
		extract: async () => { throw new Error("token=abcdefghijklmnopqrstuvwxyz123456"); },
	});
	assert.deepEqual(await failed.run(task(), AbortSignal.timeout(1_000)), {
		taskId: "task-cap", status: "failed", code: "capsule-generation-failed", policyKind: "ready",
	});
	assert.equal(f.store.getCapsule("old-cap")?.status, "active");
	const failedRecords = f.store.listCapsules().filter((capsule) => capsule.status === "failed");
	assert.equal(failedRecords.length, 1);
	assert.equal(failedRecords[0].content, undefined);
	assert.doesNotMatch(failedRecords[0].errorMessage ?? "", /abcdefghijklmnopqrstuvwxyz/u);
	const controller = new AbortController();
	controller.abort();
	assert.equal((await failed.run(task(), controller.signal)).status, "cancelled");
	assert.equal(f.store.listCapsules().filter((capsule) => capsule.status === "failed").length, 1);
});

test("LLM work stays outside the mutation lock and Store activation stays inside the commit gate", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	let insideLock = false;
	let entered = 0;
	let left = 0;
	const wrappedStore = {
		listActiveCapsules: (sessionId: string, branchId: string) => f.store.listActiveCapsules(sessionId, branchId),
		createCapsule: (input: CreateCapsuleInput) => {
			assert.equal(insideLock, true);
			assert.equal(entered, 1);
			return f.store.createCapsule(input);
		},
		activateCapsule: (...args: Parameters<CapsuleStore["activateCapsule"]>) => {
			assert.equal(insideLock, true);
			return f.store.activateCapsule(...args);
		},
	};
	const runner = new CapsuleRunner({
		store: wrappedStore,
		getBranch: () => makeBranch(), getProgress: () => progress(5), pipelineVersion: "capsule-v1",
		extract: async () => { assert.equal(insideLock, false); return extracted(); },
		mutationLock: {
			runExclusive: async (operation) => {
				insideLock = true;
				try { return await operation(); } finally { insideLock = false; }
			},
		},
	});
	const result = await runner.run(task(), AbortSignal.timeout(1_000), {
		enterCommitGate: () => { entered += 1; },
		leaveCommitGate: () => { left += 1; },
	});
	assert.equal(result.status, "completed");
	assert.deepEqual([entered, left, insideLock], [1, 1, false]);
});
