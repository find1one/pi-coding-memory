import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	resolveNormalCapsulePolicy,
	CapsulePolicyError,
	type CapsulePolicyInput,
} from "../extensions/coding-memory/domain/capsule-policy.ts";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";

function message(id: string, parentId: string | null, role: "user" | "assistant", content: unknown): SessionEntry {
	const base = { type: "message" as const, id, parentId, timestamp: `2026-07-29T00:00:${id.slice(1)}.000Z` };
	if (role === "user") return { ...base, message: { role, content: String(content), timestamp: 1 } };
	return {
		...base,
		message: {
			role,
			content: Array.isArray(content) ? content : [{ type: "text", text: String(content) }],
			api: "anthropic-messages", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 1,
		},
	} as SessionEntry;
}

function toolResult(id: string, parentId: string, toolCallId: string): SessionEntry {
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "toolResult", toolCallId, toolName: "read", content: [], isError: false, timestamp: 1 },
	} as SessionEntry;
}

function branch(entries?: readonly SessionEntry[]) {
	const defaults = [
		message("e1", null, "user", "one"),
		message("e2", "e1", "assistant", "work"),
		message("e3", "e2", "assistant", "done"),
		message("e4", "e3", "user", "two"),
		message("e5", "e4", "assistant", "work"),
		message("e6", "e5", "assistant", "more"),
		message("e7", "e6", "assistant", "done"),
		message("e8", "e7", "user", "three"),
		message("e9", "e8", "assistant", "done"),
	];
	return indexSessionBranch({ sessionId: "s1", branchId: "b1", entries: entries ?? defaults });
}

function progress(sequence: number, entryId: string | null): ExtractionProgress {
	return Object.freeze({
		sessionId: "s1", branchId: "b1", processedThroughEntryId: entryId,
		processedThroughSequence: sequence, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
	});
}

function decide(overrides: Partial<CapsulePolicyInput> = {}) {
	return resolveNormalCapsulePolicy({
		branch: branch(),
		progress: progress(6, "e7"),
		request: { mode: "range", startEntryId: "e4", endEntryId: "e7" },
		recentProtectionEntries: 0,
		...overrides,
	});
}

function capsule(overrides: Partial<SessionCapsule>): SessionCapsule {
	return {
		id: "cap-1", sessionId: "s1", branchId: "b1", mode: "range", reason: "normal",
		sourceQuality: "raw", memoryCoverage: "complete", status: "active",
		startEntryId: "e4", endEntryId: "e5", startSequence: 3, endSequence: 4,
		content: "summary", contentFingerprint: "sha256:test", pipelineVersion: "v1",
		inputEstimatedTokens: 2, outputEstimatedTokens: 1, requiresReview: false,
		createdAt: "2026-07-29T00:00:00.000Z", coverage: [], sources: [],
		...overrides,
	};
}

test("processed normal requests are ready and may end exactly at the cursor", () => {
	const decision = decide();
	assert.equal(decision.kind, "ready");
	if (decision.kind !== "ready") return;
	assert.deepEqual([decision.range.startSequence, decision.range.endSequence], [3, 6]);
	assert.equal(decision.range.endSequence <= 6, true);
	assert.deepEqual(decision.includedCapsuleIds, []);
	assert.equal(Object.isFrozen(decision), true);
});

test("a range crossing the cursor returns a complete safe prefix and extraction barrier", () => {
	const decision = decide({ request: { mode: "range", startEntryId: "e5", endEntryId: "e8" } });
	assert.equal(decision.kind, "safe-prefix");
	if (decision.kind !== "safe-prefix") return;
	assert.deepEqual([decision.range.startEntryId, decision.range.endEntryId], ["e4", "e7"]);
	assert.deepEqual([decision.extractionBarrier.startEntryId, decision.extractionBarrier.endEntryId], ["e8", "e9"]);
	assert.equal(decision.range.endSequence <= 6, true);
});

test("a request with no processed prefix waits for extraction without a Capsule range", () => {
	const decision = decide({
		progress: progress(2, "e3"),
		request: { mode: "range", startEntryId: "e5", endEntryId: "e8" },
	});
	assert.deepEqual(decision, {
		kind: "waiting-for-extraction",
		extractionBarrier: {
			sessionId: "s1", branchId: "b1", startEntryId: "e4", endEntryId: "e9", startSequence: 3, endSequence: 8,
		},
	});
});

test("entry mode remains exact and uses its containing turn as the barrier", () => {
	const ready = decide({ request: { mode: "entry", entryId: "e5" } });
	assert.equal(ready.kind, "ready");
	if (ready.kind === "ready") assert.deepEqual(ready.range.entries.map((entry) => entry.entryId), ["e5"]);
	const waiting = decide({ progress: progress(2, "e3"), request: { mode: "entry", entryId: "e5" } });
	assert.equal(waiting.kind, "waiting-for-extraction");
	if (waiting.kind === "waiting-for-extraction") {
		assert.deepEqual([waiting.extractionBarrier.startEntryId, waiting.extractionBarrier.endEntryId], ["e4", "e7"]);
	}
});

test("identity, stale cursor, invalid protection, and invalid benefit fail with typed errors", () => {
	const expectCode = (action: () => unknown, code: CapsulePolicyError["code"]) => {
		assert.throws(action, (error: unknown) => error instanceof CapsulePolicyError && error.code === code);
	};
	expectCode(() => decide({ progress: { ...progress(6, "e7"), branchId: "other" } }), "identity-mismatch");
	expectCode(() => decide({ progress: progress(100, "missing") }), "stale-cursor");
	expectCode(() => decide({ recentProtectionEntries: -1 }), "invalid-configuration");
	expectCode(() => decide({ benefit: { rawTokens: 1, expectedCapsuleTokens: -1, minimumSavingsTokens: 1 } }), "invalid-configuration");
});

test("protected and unsafe entries fail closed with stable precedence", () => {
	assert.deepEqual(decide({ recentProtectionEntries: 6 }), {
		kind: "no-op", reason: "recent-protection", blockedEntryIds: ["e4", "e5", "e6", "e7"],
	});
	for (const reason of ["waiting-for-confirmation", "active-recovery", "current-run"] as const) {
		assert.deepEqual(decide({ blockedEntries: [{ entryId: "e5", reason }] }), {
			kind: "no-op", reason, blockedEntryIds: ["e5"],
		});
	}

	const entries = [
		message("e1", null, "user", "one"),
		message("e2", "e1", "assistant", [{ type: "toolCall", id: "open", name: "read", arguments: {} }]),
		message("e3", "e2", "assistant", "still waiting"),
	];
	assert.deepEqual(decide({ branch: branch(entries), progress: progress(2, "e3"), request: { mode: "range", startEntryId: "e1", endEntryId: "e3" } }), {
		kind: "no-op", reason: "unsafe-tool-chain", blockedEntryIds: ["e2"],
	});
	const completed = [...entries.slice(0, 2), toolResult("e3", "e2", "open")];
	assert.equal(decide({ branch: branch(completed), progress: progress(2, "e3"), request: { mode: "range", startEntryId: "e1", endEntryId: "e3" } }).kind, "ready");
	const orphan = [message("e1", null, "user", "one"), toolResult("e2", "e1", "missing")];
	assert.deepEqual(decide({ branch: branch(orphan), progress: progress(1, "e2"), request: { mode: "range", startEntryId: "e1", endEntryId: "e2" } }), {
		kind: "no-op", reason: "unsafe-tool-chain", blockedEntryIds: ["e2"],
	});
	const duplicate = [...completed, toolResult("e4", "e3", "open")];
	assert.deepEqual(decide({ branch: branch(duplicate), progress: progress(3, "e4"), request: { mode: "range", startEntryId: "e1", endEntryId: "e4" } }), {
		kind: "no-op", reason: "unsafe-tool-chain", blockedEntryIds: ["e4"],
	});
});

test("active Capsules are included only when fully contained and memory-complete", () => {
	const included = decide({ activeCapsules: [capsule({ id: "cap-z" }), capsule({ id: "cap-a" }), capsule({ id: "cap-a" })] });
	assert.equal(included.kind, "ready");
	if (included.kind === "ready") assert.deepEqual(included.includedCapsuleIds, ["cap-a", "cap-z"]);
	assert.deepEqual(decide({ activeCapsules: [capsule({ startSequence: 1, endSequence: 4 })] }), {
		kind: "no-op", reason: "active-capsule-conflict", blockedEntryIds: ["cap-1"],
	});
	assert.deepEqual(decide({ activeCapsules: [capsule({ memoryCoverage: "pending", reason: "emergency" })] }), {
		kind: "no-op", reason: "pending-emergency-capsule", blockedEntryIds: ["cap-1"],
	});
	assert.deepEqual(decide({ activeCapsules: [capsule({ branchId: "other" })] }), {
		kind: "no-op", reason: "active-capsule-conflict", blockedEntryIds: ["cap-1"],
	});
});

test("benefit estimate rejects below-threshold savings and accepts equality", () => {
	assert.deepEqual(decide({ benefit: { rawTokens: 100, expectedCapsuleTokens: 91, minimumSavingsTokens: 10 } }), {
		kind: "no-op", reason: "insufficient-benefit", blockedEntryIds: [],
	});
	assert.equal(decide({ benefit: { rawTokens: 100, expectedCapsuleTokens: 90, minimumSavingsTokens: 10 } }).kind, "ready");
});
