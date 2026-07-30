import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { CapsuleRunner } from "../extensions/coding-memory/capsule/capsule-runner.ts";
import type { CapsuleExtractionResult } from "../extensions/coding-memory/capsule/capsule-extractor.ts";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import type { CapsuleTask } from "../extensions/coding-memory/domain/task-types.ts";
import { CapsuleStore } from "../extensions/coding-memory/storage/capsule-store.ts";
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

function branch() {
	return indexSessionBranch({ sessionId: "s1", branchId: "b1", entries: [
		message("u1", null, "user", "request one"), message("a1", "u1", "assistant", "answer one"),
		message("u2", "a1", "user", "request two"), message("a2", "u2", "assistant", "answer two"),
		message("u3", "a2", "user", "request three"), message("a3", "u3", "assistant", "answer three"),
	] });
}

function progress(sequence: number): ExtractionProgress {
	const ids = ["u1", "a1", "u2", "a2", "u3", "a3"];
	return {
		sessionId: "s1", branchId: "b1", processedThroughEntryId: sequence < 0 ? null : ids[sequence],
		processedThroughSequence: sequence, unprocessedTurnCount: sequence >= 5 ? 0 : 1, updatedAt: "2026-07-29T00:00:00.000Z",
	};
}

function task(): CapsuleTask {
	return {
		id: "pressure-task", type: "capsule", status: "queued", reason: "context-pressure",
		range: { sessionId: "s1", branchId: "b1", startEntryId: "u1", endEntryId: "a3", startSequence: 0, endSequence: 5 },
	};
}

const extracted: CapsuleExtractionResult = {
	summary: {
		goal: "Keep working", currentState: "Context is full", decisions: ["Preserve raw history"],
		constraints: ["Recover Memory later"], verification: ["Pressure checked"], openItems: ["Finish extraction"],
		sourceEntryIds: ["u1", "a2"],
	},
	modelProvider: "test", modelId: "test", inputEstimatedTokens: 600, outputEstimatedTokens: 40,
};

function pressure() {
	return {
		estimatedContextTokens: 850, contextWindowTokens: 1_000, nextCallReserveTokens: 50,
		estimationErrorRatio: 0, softThresholdRatio: 0.7, hardThresholdRatio: 0.9,
		estimateMessageTokens: (item: AgentMessage) => item.role === "custom" ? 500 : 100,
	};
}

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 9");
	migrateToVersionTen(db);
	let id = 0;
	const store = new CapsuleStore(db, { now: () => new Date("2026-07-29T00:00:00.000Z"), createId: (prefix) => `${prefix}-${++id}` });
	let currentProgress = progress(3);
	let calls = 0;
	const runner = new CapsuleRunner({
		store, getBranch: branch, getProgress: () => currentProgress,
		extract: async () => { calls += 1; return extracted; }, pipelineVersion: "capsule-v1",
	});
	return {
		db, store, runner,
		get calls() { return calls; },
		setProgress(value: ExtractionProgress) { currentProgress = value; },
		get progress() { return currentProgress; },
	};
}

test("hard overflow signs one bounded authorization request after safe-prefix Normal Capsule", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const result = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure());
	assert.equal(result.status, "authorization-required");
	assert.equal(result.code, "emergency-authorization-required");
	assert.ok(result.authorizationRequest?.id);
	assert.deepEqual(result.authorizationRequest?.safePrefix, {
		startEntryId: "u1", endEntryId: "a2", startSequence: 0, endSequence: 3,
	});
	assert.deepEqual(result.authorizationRequest?.pendingSuffix, {
		startEntryId: "u3", endEntryId: "a3", startSequence: 4, endSequence: 5,
	});
	assert.doesNotMatch(JSON.stringify(result.authorizationRequest), /request one|answer two/u);
	assert.equal(Object.isFrozen(result.authorizationRequest), true);
});

test("one valid authorization creates an active pending Emergency without moving cursor", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const beforeProgress = structuredClone(f.progress);
	const requested = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure());
	const result = await f.runner.runEmergency(task(), requested.authorizationRequest!.id, AbortSignal.timeout(1_000));
	assert.equal(result.status, "completed");
	const capsule = f.store.getCapsule(result.capsuleId!);
	assert.deepEqual({
		reason: capsule?.reason, coverage: capsule?.memoryCoverage, review: capsule?.requiresReview,
		quality: capsule?.sourceQuality, status: capsule?.status,
	}, { reason: "emergency", coverage: "pending", review: true, quality: "raw", status: "active" });
	assert.deepEqual(capsule?.coverage.map((item) => item.entryId), ["u1", "a1", "u2", "a2", "u3", "a3"]);
	assert.deepEqual(f.progress, beforeProgress);
	assert.equal(f.calls, 2);
	assert.equal((await f.runner.runEmergency(task(), requested.authorizationRequest!.id, AbortSignal.timeout(1_000))).code, "invalid-emergency-authorization");
	assert.equal(f.calls, 2);
});

test("unknown and stale authorization fail before Emergency LLM or Store mutation", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	assert.equal((await f.runner.runEmergency(task(), "unknown", AbortSignal.timeout(1_000))).code, "invalid-emergency-authorization");
	assert.equal(f.calls, 0);
	const requested = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure());
	f.setProgress(progress(5));
	assert.equal((await f.runner.runEmergency(task(), requested.authorizationRequest!.id, AbortSignal.timeout(1_000))).code, "stale-emergency-authorization");
	assert.equal(f.calls, 1);
	assert.equal(f.store.listCapsules().filter((item) => item.reason === "emergency").length, 0);
});

test("a cancelled Emergency attempt consumes its one-time request", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const requested = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure());
	const controller = new AbortController();
	controller.abort();
	assert.equal((await f.runner.runEmergency(task(), requested.authorizationRequest!.id, controller.signal)).status, "cancelled");
	assert.equal((await f.runner.runEmergency(task(), requested.authorizationRequest!.id, AbortSignal.timeout(1_000))).code, "invalid-emergency-authorization");
	assert.equal(f.calls, 1);
});

test("discarding a rejected authorization permanently invalidates that request", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const requested = await f.runner.runForContextPressure(task(), AbortSignal.timeout(1_000), pressure());
	assert.equal(f.runner.discardEmergencyAuthorization(requested.authorizationRequest!.id), true);
	assert.equal(f.runner.discardEmergencyAuthorization(requested.authorizationRequest!.id), false);
	assert.equal((await f.runner.runEmergency(task(), requested.authorizationRequest!.id, AbortSignal.timeout(1_000))).code, "invalid-emergency-authorization");
	assert.equal(f.calls, 1);
});

test("cancelled Normal pressure handling never signs an Emergency request", async (t) => {
	const f = fixture();
	t.after(() => f.db.close());
	const controller = new AbortController();
	controller.abort();
	const result = await f.runner.runForContextPressure(task(), controller.signal, pressure());
	assert.equal(result.status, "cancelled");
	assert.equal(result.authorizationRequest, undefined);
	assert.equal(f.calls, 0);
});
