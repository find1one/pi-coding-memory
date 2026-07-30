import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	collectCompletedUserTurns,
	analyzeToolChains,
	indexSessionBranch,
	resolveCapsuleEntryRange,
	resolveCapsuleTurnRange,
	resolveExtractionRange,
	SessionRangeError,
} from "../extensions/coding-memory/domain/session-turns.ts";

function messageEntry(
	id: string,
	parentId: string | null,
	role: "user" | "assistant" | "toolResult",
	text: string,
): SessionEntry {
	const base = { type: "message" as const, id, parentId, timestamp: `2026-07-29T00:00:${id.slice(1)}.000Z` };
	if (role === "user") return { ...base, message: { role, content: text, timestamp: 1 } };
	if (role === "toolResult") {
		return {
			...base,
			message: {
				role,
				toolCallId: `call-${id}`,
				toolName: "test",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 1,
			},
		};
	}
	return {
		...base,
		message: {
			role,
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "test",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		},
	};
}

function customEntry(id: string, parentId: string | null): SessionEntry {
	return { type: "custom", id, parentId, timestamp: "2026-07-29T00:00:00.000Z", customType: "audit" };
}

function indexOf(entries: SessionEntry[]) {
	return indexSessionBranch({ sessionId: "s1", branchId: entries.at(-1)?.id ?? "empty", entries });
}

function expectRangeError(action: () => unknown, code: SessionRangeError["code"]): void {
	assert.throws(action, (error: unknown) => error instanceof SessionRangeError && error.code === code);
}

test("branch indexing derives sequence from array order", () => {
	const entries = [
		messageEntry("e1", null, "user", "request"),
		messageEntry("e2", "e1", "assistant", "working"),
		messageEntry("e3", "e2", "toolResult", "passed"),
	];
	const index = indexOf(entries);
	assert.deepEqual(index.entries.map((item) => item.sequence), [0, 1, 2]);
	assert.equal(index.byId.get("e2")?.entry, entries[1]);
});

test("branch indexing rejects duplicate ids and broken parent chains", () => {
	expectRangeError(
		() => indexOf([messageEntry("e1", null, "user", "a"), messageEntry("e1", "e1", "assistant", "b")]),
		"duplicate-entry-id",
	);
	expectRangeError(
		() => indexOf([
			messageEntry("e1", null, "user", "a"),
			messageEntry("e2", "e1", "assistant", "b"),
			messageEntry("e3", "e1", "assistant", "c"),
		]),
		"non-linear-branch",
	);
});

test("turn grouping keeps tools, controls, and continuations with the preceding user", () => {
	const entries = [
		customEntry("e0", null),
		messageEntry("e1", "e0", "user", "A"),
		messageEntry("e2", "e1", "assistant", "tool call"),
		messageEntry("e3", "e2", "toolResult", "result"),
		messageEntry("e4", "e3", "assistant", "final"),
		customEntry("e5", "e4"),
		messageEntry("e6", "e5", "assistant", "continuation"),
		messageEntry("e7", "e6", "user", "B"),
		messageEntry("e8", "e7", "assistant", "final"),
	];
	const turns = collectCompletedUserTurns(indexOf(entries));
	assert.deepEqual(turns.map((turn) => ({
		userEntryId: turn.userEntryId,
		startSequence: turn.startSequence,
		endSequence: turn.endSequence,
		entryIds: turn.entries.map((entry) => entry.entryId),
	})), [
		{ userEntryId: "e1", startSequence: 1, endSequence: 6, entryIds: ["e1", "e2", "e3", "e4", "e5", "e6"] },
		{ userEntryId: "e7", startSequence: 7, endSequence: 8, entryIds: ["e7", "e8"] },
	]);
});

test("control and assistant entries never start user turns", () => {
	const entries = [customEntry("e0", null), messageEntry("e1", "e0", "assistant", "continuation")];
	assert.deepEqual(collectCompletedUserTurns(indexOf(entries)), []);
});

test("adjacent user messages create distinct turns", () => {
	const entries = [messageEntry("e1", null, "user", "A"), messageEntry("e2", "e1", "user", "B")];
	const turns = collectCompletedUserTurns(indexOf(entries));
	assert.deepEqual(turns.map((turn) => turn.userEntryId), ["e1", "e2"]);
});

function threeTurnIndex() {
	return indexOf([
		customEntry("e0", null),
		messageEntry("e1", "e0", "user", "one"),
		messageEntry("e2", "e1", "assistant", "work"),
		messageEntry("e3", "e2", "assistant", "done"),
		messageEntry("e4", "e3", "user", "two"),
		messageEntry("e5", "e4", "assistant", "work"),
		messageEntry("e6", "e5", "toolResult", "pass"),
		messageEntry("e7", "e6", "assistant", "done"),
		messageEntry("e8", "e7", "user", "three"),
		messageEntry("e9", "e8", "assistant", "done"),
	]);
}

test("current, recent, and unprocessed scopes resolve consecutive complete turns", () => {
	const index = threeTurnIndex();
	assert.deepEqual(
		[resolveExtractionRange(index, { type: "current-turn" }).startSequence,
		 resolveExtractionRange(index, { type: "current-turn" }).endSequence],
		[8, 9],
	);
	assert.deepEqual(
		[resolveExtractionRange(index, { type: "recent-turns", count: 2 }).startSequence,
		 resolveExtractionRange(index, { type: "recent-turns", count: 2 }).endSequence],
		[4, 9],
	);
	assert.deepEqual(
		[resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: 3 }).startSequence,
		 resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: 3 }).endSequence],
		[4, 9],
	);
	assert.deepEqual(
		[resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: null }).startSequence,
		 resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: null }).endSequence],
		[1, 9],
	);
});

test("selected ranges expand partial selections to complete turn boundaries", () => {
	const index = threeTurnIndex();
	const middle = resolveExtractionRange(index, { type: "selected-range", startEntryId: "e5", endEntryId: "e6" });
	assert.deepEqual([middle.startSequence, middle.endSequence], [4, 7]);
	const spanning = resolveExtractionRange(index, { type: "selected-range", startEntryId: "e3", endEntryId: "e8" });
	assert.deepEqual([spanning.startSequence, spanning.endSequence], [1, 9]);
});

test("invalid range requests fail with typed errors", () => {
	const index = threeTurnIndex();
	for (const count of [0, -1, 1.5]) {
		expectRangeError(() => resolveExtractionRange(index, { type: "recent-turns", count }), "invalid-recent-count");
	}
	expectRangeError(
		() => resolveExtractionRange(index, { type: "selected-range", startEntryId: "missing", endEntryId: "e2" }),
		"entry-not-found",
	);
	expectRangeError(
		() => resolveExtractionRange(index, { type: "selected-range", startEntryId: "e8", endEntryId: "e2" }),
		"range-reversed",
	);
	expectRangeError(
		() => resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: 5 }),
		"cursor-not-at-turn-boundary",
	);
	expectRangeError(
		() => resolveExtractionRange(index, { type: "all-unprocessed", processedThroughSequence: 9 }),
		"no-user-turns",
	);
});

test("range requests fail when a branch has no user turns", () => {
	const index = indexOf([customEntry("e0", null)]);
	expectRangeError(() => resolveExtractionRange(index, { type: "current-turn" }), "no-user-turns");
});

test("Capsule Entry and turn resolvers preserve exact versus complete logical boundaries", () => {
	const index = threeTurnIndex();
	const entry = resolveCapsuleEntryRange(index, "e6");
	assert.deepEqual({
		startEntryId: entry.startEntryId,
		endEntryId: entry.endEntryId,
		startSequence: entry.startSequence,
		endSequence: entry.endSequence,
		entryIds: entry.entries.map((item) => item.entryId),
	}, {
		startEntryId: "e6", endEntryId: "e6", startSequence: 6, endSequence: 6, entryIds: ["e6"],
	});
	const turns = resolveCapsuleTurnRange(index, "e5", "e8");
	assert.deepEqual({
		startEntryId: turns.startEntryId,
		endEntryId: turns.endEntryId,
		startSequence: turns.startSequence,
		endSequence: turns.endSequence,
		turnIds: turns.turns.map((turn) => turn.userEntryId),
	}, {
		startEntryId: "e4", endEntryId: "e9", startSequence: 4, endSequence: 9, turnIds: ["e4", "e8"],
	});
	expectRangeError(() => resolveCapsuleEntryRange(index, "missing"), "entry-not-found");
	expectRangeError(() => resolveCapsuleTurnRange(index, "e8", "e2"), "range-reversed");
});

test("tool-chain analysis reports unresolved, orphaned, and duplicate results by call ID", () => {
	const assistantWithCall = (id: string, parentId: string, callId: string): SessionEntry => ({
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "read", arguments: {} }],
			api: "anthropic-messages", provider: "test", model: "test", stopReason: "toolUse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 1,
		},
	} as SessionEntry);
	const resultFor = (id: string, parentId: string, callId: string): SessionEntry => ({
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "toolResult", toolCallId: callId, toolName: "read", content: [], isError: false, timestamp: 1 },
	} as SessionEntry);
	const entries = [
		messageEntry("e1", null, "user", "request"),
		assistantWithCall("e2", "e1", "complete-call"),
		customEntry("e3", "e2"),
		resultFor("e4", "e3", "complete-call"),
		resultFor("e5", "e4", "orphan-call"),
		resultFor("e6", "e5", "complete-call"),
		assistantWithCall("e7", "e6", "pending-call"),
	];

	const analysis = analyzeToolChains(indexOf(entries));

	assert.deepEqual(analysis.unresolvedCalls, [{
		toolCallId: "pending-call", callEntryId: "e7", callSequence: 6, turnStartEntryId: "e1",
	}]);
	assert.deepEqual(analysis.orphanResults, [{
		toolCallId: "orphan-call", resultEntryId: "e5", resultSequence: 4, turnStartEntryId: "e1",
	}]);
	assert.deepEqual(analysis.duplicateResults, [{
		toolCallId: "complete-call", resultEntryId: "e6", resultSequence: 5, turnStartEntryId: "e1",
	}]);
	assert.deepEqual([...analysis.unsafeEntryIds], ["e5", "e6", "e7"]);
	assert.equal(Object.isFrozen(analysis), true);
	assert.equal(Object.isFrozen(analysis.unresolvedCalls), true);
});
