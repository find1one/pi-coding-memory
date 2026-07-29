import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	composeCapsuleContext,
	ContextComposerError,
	measureCapsuleContext,
} from "../extensions/coding-memory/capsule/context-composer.ts";
import { indexSessionBranch } from "../extensions/coding-memory/domain/session-turns.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";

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

function entries(): SessionEntry[] {
	return [
		message("u1", null, "user", "one"), message("a1", "u1", "assistant", "answer one"),
		message("u2", "a1", "user", "two"), message("a2", "u2", "assistant", "answer two"),
		message("u3", "a2", "user", "three"), message("a3", "u3", "assistant", "answer three"),
	];
}

const capsuleContent = JSON.stringify({
	goal: "Finish the feature", currentState: "Two turns complete", decisions: ["Keep raw history"],
	constraints: ["Do not cross cursor"], verification: ["Tests passed"], openItems: ["Compose remaining turn"],
	sourceEntryIds: ["u1", "a2"],
});

function capsule(start: number, end: number, overrides: Partial<SessionCapsule> = {}): SessionCapsule {
	const ids = ["u1", "a1", "u2", "a2", "u3", "a3"];
	return {
		id: `cap-${start}-${end}`, sessionId: "s1", branchId: "b1", mode: start === end ? "entry" : "range",
		reason: "normal", sourceQuality: "raw", memoryCoverage: "complete", status: "active",
		startEntryId: ids[start], endEntryId: ids[end], startSequence: start, endSequence: end,
		content: capsuleContent, contentFingerprint: `fingerprint-${start}-${end}`, pipelineVersion: "capsule-v1",
		inputEstimatedTokens: 100, outputEstimatedTokens: 20, requiresReview: false,
		createdAt: "2026-07-29T00:00:00.000Z",
		coverage: ids.slice(start, end + 1).map((entryId, offset) => ({ entryId, sequence: start + offset })),
		sources: [{ kind: "direct-entry", entryId: ids[start], sequence: start }],
		...overrides,
	};
}

function fixture() {
	const rawEntries = entries();
	const branch = indexSessionBranch({ sessionId: "s1", branchId: "b1", entries: rawEntries });
	const messages = rawEntries.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as AgentMessage);
	return { rawEntries, branch, messages };
}

test("range Capsule replaces covered raw messages and leaves Session plus uncovered objects unchanged", () => {
	const f = fixture();
	const beforeEntries = structuredClone(f.rawEntries);
	const beforeMessages = structuredClone(f.messages);
	const composed = composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [capsule(0, 3)] });
	assert.equal(composed.length, 3);
	assert.deepEqual((composed[0] as { role: string; customType: string }).role, "custom");
	assert.equal((composed[0] as { customType: string }).customType, "coding-memory-capsule");
	assert.match((composed[0] as { content: string }).content, /Finish the feature/u);
	assert.equal(composed[1], f.messages[4]);
	assert.equal(composed[2], f.messages[5]);
	assert.deepEqual(f.rawEntries, beforeEntries);
	assert.deepEqual(f.messages, beforeMessages);
});

test("multiple non-overlapping Capsules preserve gap order without duplicate raw messages", () => {
	const f = fixture();
	const composed = composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [capsule(4, 5), capsule(0, 1)] });
	assert.deepEqual(composed.map((item) => item.role), ["custom", "user", "assistant", "custom"]);
	assert.equal(composed[1], f.messages[2]);
	assert.equal(composed[2], f.messages[3]);
	assert.deepEqual(composed.filter((item) => item.role === "custom").map((item) => (item as { details: { capsuleId: string } }).details.capsuleId), ["cap-0-1", "cap-4-5"]);
});

test("active pending Emergency composes visibly without pretending Memory coverage is complete", () => {
	const f = fixture();
	const emergency = capsule(0, 3, {
		id: "emergency-cap", reason: "emergency", memoryCoverage: "pending", requiresReview: true,
	});
	const composed = composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [emergency] });
	assert.equal(composed.length, 3);
	assert.deepEqual((composed[0] as { details: unknown }).details, {
		capsuleId: "emergency-cap", startEntryId: "u1", endEntryId: "a2", sourceQuality: "raw",
		reason: "emergency", memoryCoverage: "pending", requiresReview: true,
	});
	assert.match((composed[0] as { content: string }).content, /session-capsule/u);
});

test("context measurement uses one estimator for exact raw and composed signed totals", () => {
	const f = fixture();
	let calls = 0;
	const measured = measureCapsuleContext({
		branch: f.branch,
		messages: f.messages,
		activeCapsules: [capsule(0, 3)],
		estimateMessageTokens: (item) => { calls += 1; return item.role === "custom" ? 5 : 10; },
	});
	assert.deepEqual(measured, {
		rawTokens: 60,
		composedTokens: 25,
		tokenDelta: -35,
		savedTokens: 35,
	});
	assert.equal(calls, 9);
	assert.equal(Object.isFrozen(measured), true);

	const larger = measureCapsuleContext({
		branch: f.branch,
		messages: f.messages,
		activeCapsules: [capsule(0, 1)],
		estimateMessageTokens: (item) => item.role === "custom" ? 30 : 10,
	});
	assert.equal(larger.tokenDelta, 10);
	assert.equal(larger.savedTokens, -10);
});

test("context measurement reuses the Composer fail-closed safety boundary", () => {
	const f = fixture();
	assert.throws(() => measureCapsuleContext({
		branch: f.branch,
		messages: f.messages,
		activeCapsules: [capsule(0, 3), capsule(2, 5)],
		estimateMessageTokens: () => 1,
	}), (error: unknown) => error instanceof ContextComposerError && error.code === "overlapping-capsules");
	assert.throws(() => measureCapsuleContext({
		branch: f.branch,
		messages: f.messages,
		activeCapsules: [],
		estimateMessageTokens: () => -1,
	}), /finite non-negative token estimate/u);
});

function toolFixture() {
	const raw: SessionEntry[] = [
		message("u1", null, "user", "read"),
		{
			type: "message", id: "a1", parentId: "u1", timestamp: "2026-07-29T00:00:00.000Z",
			message: {
				role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
				api: "test", provider: "test", model: "test", stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
			},
		} as SessionEntry,
		{
			type: "message", id: "t1", parentId: "a1", timestamp: "2026-07-29T00:00:00.000Z",
			message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "large result" }], isError: false, timestamp: 1 },
		} as SessionEntry,
		message("a2", "t1", "assistant", "done"),
	];
	const branch = indexSessionBranch({ sessionId: "s1", branchId: "b1", entries: raw });
	return { branch, messages: raw.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as AgentMessage) };
}

test("entry tool-result Capsule preserves its protocol envelope while unsafe call cuts fail", () => {
	const f = toolFixture();
	const toolCapsule = capsule(2, 2, {
		startEntryId: "t1", endEntryId: "t1", coverage: [{ entryId: "t1", sequence: 2 }],
		sources: [{ kind: "direct-entry", entryId: "t1", sequence: 2 }],
	});
	const composed = composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [toolCapsule] });
	assert.deepEqual({
		role: composed[2].role,
		toolCallId: (composed[2] as { toolCallId: string }).toolCallId,
		toolName: (composed[2] as { toolName: string }).toolName,
		isError: (composed[2] as { isError: boolean }).isError,
	}, { role: "toolResult", toolCallId: "call-1", toolName: "read", isError: false });
	assert.match(JSON.stringify(composed[2]), /Finish the feature/u);
	const assistantCall = capsule(1, 1, { startEntryId: "a1", endEntryId: "a1", coverage: [{ entryId: "a1", sequence: 1 }], sources: [{ kind: "direct-entry", entryId: "a1", sequence: 1 }] });
	assert.throws(() => composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [assistantCall] }),
		(error: unknown) => error instanceof ContextComposerError && error.code === "unsafe-tool-boundary");
	const partialRange = capsule(0, 1, { startEntryId: "u1", endEntryId: "a1", coverage: [{ entryId: "u1", sequence: 0 }, { entryId: "a1", sequence: 1 }], sources: [{ kind: "direct-entry", entryId: "u1", sequence: 0 }] });
	assert.throws(() => composeCapsuleContext({ branch: f.branch, messages: f.messages, activeCapsules: [partialRange] }),
		(error: unknown) => error instanceof ContextComposerError && error.code === "unsafe-tool-boundary");
});

test("invalid Capsule state, coverage, overlap, content, and raw mapping fail with typed errors", () => {
	const f = fixture();
	const cases: Array<[SessionCapsule[], AgentMessage[], ContextComposerError["code"]]> = [
		[[capsule(0, 1, { branchId: "other" })], f.messages, "identity-mismatch"],
		[[capsule(0, 1, { status: "inactive" })], f.messages, "invalid-capsule-state"],
		[[capsule(0, 1, { memoryCoverage: "pending", reason: "emergency", requiresReview: false })], f.messages, "invalid-capsule-state"],
		[[capsule(0, 1, { coverage: [{ entryId: "u1", sequence: 0 }, { entryId: "wrong", sequence: 1 }] })], f.messages, "invalid-coverage"],
		[[capsule(0, 3), capsule(2, 5)], f.messages, "overlapping-capsules"],
		[[capsule(0, 1, { content: "not-json" })], f.messages, "invalid-content"],
		[[capsule(0, 1)], f.messages.slice(1), "message-mismatch"],
	];
	for (const [activeCapsules, messages, code] of cases) {
		assert.throws(() => composeCapsuleContext({ branch: f.branch, messages, activeCapsules }),
			(error: unknown) => error instanceof ContextComposerError && error.code === code);
	}
	const changed = structuredClone(f.messages);
	(changed[0] as { content: string }).content = "changed";
	assert.throws(() => composeCapsuleContext({ branch: f.branch, messages: changed, activeCapsules: [capsule(0, 1)] }),
		(error: unknown) => error instanceof ContextComposerError && error.code === "message-mismatch");
});
