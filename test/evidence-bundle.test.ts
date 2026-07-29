import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexSessionBranch, resolveExtractionRange } from "../extensions/coding-memory/domain/session-turns.ts";
import {
	buildEvidenceBundle,
	DEFAULT_MAX_ACTIVE_MEMORIES,
	DEFAULT_MAX_TOOL_CHARACTERS_PER_ITEM,
	DEFAULT_MAX_TOOL_CHARACTERS_TOTAL,
} from "../extensions/coding-memory/extraction/evidence-bundle.ts";
import { memoryFixture } from "./helpers.ts";

function userEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-07-29T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	};
}

function assistantEntry(id: string, parentId: string, parts: unknown[]): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "assistant",
			content: parts,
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
	} as SessionEntry;
}

function toolEntry(
	id: string,
	parentId: string,
	toolName: string,
	text: string,
	isError = false,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName,
			content: [{ type: "text", text }, { type: "image", mimeType: "image/png", data: "base64-secret" }],
			isError,
			timestamp: 1,
		},
	} as SessionEntry;
}

function rangeOf(entries: SessionEntry[]) {
	return resolveExtractionRange(
		indexSessionBranch({ sessionId: "session-1", branchId: "branch-main", entries }),
		{ type: "all-unprocessed", processedThroughSequence: null },
	);
}

test("builds bilingual evidence from raw user entries and only final assistant answers", () => {
	const entries = [
		userEntry("e1", null, "请使用 pnpm"),
		assistantEntry("e2", "e1", [
			{ type: "thinking", thinking: "hidden reasoning" },
			{ type: "text", text: "我先检查。" },
			{ type: "toolCall", id: "c1", name: "read", arguments: {} },
		]),
		toolEntry("e3", "e2", "read", "packageManager: pnpm"),
		assistantEntry("e4", "e3", [{ type: "text", text: "已确认使用 pnpm。" }]),
		userEntry("e5", "e4", "Run tests"),
		assistantEntry("e6", "e5", [{ type: "text", text: "Tests pass." }]),
	];
	const bundle = buildEvidenceBundle(rangeOf(entries), { projectPath: "/workspace/example" });

	assert.equal(bundle.version, 2);
	assert.deepEqual(bundle.range, {
		startEntryId: "e1",
		endEntryId: "e6",
		startSequence: 0,
		endSequence: 5,
	});
	assert.deepEqual(bundle.turns.map((turn) => ({
		user: turn.user,
		assistant: turn.assistant,
	})), [
		{
			user: { entryId: "e1", sequence: 0, text: "请使用 pnpm" },
			assistant: { entryId: "e4", sequence: 3, text: "已确认使用 pnpm。" },
		},
		{
			user: { entryId: "e5", sequence: 4, text: "Run tests" },
			assistant: { entryId: "e6", sequence: 5, text: "Tests pass." },
		},
	]);
	const serialized = JSON.stringify(bundle);
	assert.doesNotMatch(serialized, /hidden reasoning|base64-secret|我先检查/u);
});

test("ignores custom Capsule-shaped entries", () => {
	const entries: SessionEntry[] = [
		userEntry("e1", null, "raw request"),
		{
			type: "custom",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-07-29T00:00:00.000Z",
			customType: "memory-capsule",
			data: { summary: "CAPSULE MUST NOT ENTER" },
		} as SessionEntry,
		assistantEntry("e3", "e2", [{ type: "text", text: "raw answer" }]),
	];
	assert.doesNotMatch(JSON.stringify(buildEvidenceBundle(rangeOf(entries), { projectPath: "/repo" })), /CAPSULE/u);
});

test("prioritizes failed and verification tool evidence within per-item and total budgets", () => {
	const entries: SessionEntry[] = [userEntry("e1", null, "investigate")];
	let parent = "e1";
	for (const [id, name, marker, isError] of [
		["e2", "read", "ordinary", false],
		["e3", "npm", "verification", false],
		["e4", "shell", "failure", true],
		["e5", "write", "landed", false],
	] as const) {
		entries.push(toolEntry(id, parent, name, `${marker}:${"x".repeat(80)}`, isError));
		parent = id;
	}
	entries.push(assistantEntry("e6", parent, [{ type: "text", text: "done" }]));
	const bundle = buildEvidenceBundle(rangeOf(entries), {
		projectPath: "/repo",
		maxToolCharactersPerItem: 30,
		maxToolCharactersTotal: 70,
	});

	assert.deepEqual(bundle.toolResults.map((item) => item.entryId), ["e4", "e3", "e5"]);
	assert.equal(bundle.toolResults[0].priority, "failure");
	assert.equal(bundle.toolResults[1].priority, "verification");
	assert.equal(bundle.toolResults.every((item) => item.text.length <= 30), true);
	assert.ok(bundle.toolResults.reduce((sum, item) => sum + item.text.length, 0) <= 70);
	assert.equal(bundle.toolResults.some((item) => item.truncated), true);
	assert.equal(DEFAULT_MAX_TOOL_CHARACTERS_PER_ITEM, 2_000);
	assert.equal(DEFAULT_MAX_TOOL_CHARACTERS_TOTAL, 8_000);
});

test("redacts prompt, tool, error, and active-memory secrets without auditing bodies", () => {
	const promptSecret = "sk-abcdefghijklmnopqrstuvwxyz123456";
	const toolSecret = "github_pat_abcdefghijklmnopqrstuvwxyz123456";
	const errorSecret = "Bearer abcdefghijklmnopqrstuvwxyz123456";
	const memorySecret = "token=abcdefghijklmnopqrstuvwxyz123456";
	const entries = [
		userEntry("e1", null, `use ${promptSecret}`),
		toolEntry("e2", "e1", "read", `found ${toolSecret}`),
		toolEntry("e3", "e2", "shell", `failed ${errorSecret}`, true),
		assistantEntry("e4", "e3", [{ type: "text", text: "handled" }]),
	];
	const bundle = buildEvidenceBundle(rangeOf(entries), {
		projectPath: "/repo",
		activeMemories: [memoryFixture({ id: "m1", content: `Never print ${memorySecret}` })],
	});
	const serialized = JSON.stringify(bundle);
	for (const secret of [promptSecret, toolSecret, errorSecret, memorySecret]) assert.equal(serialized.includes(secret), false);
	assert.match(serialized, /\[REDACTED:/u);
	assert.deepEqual(new Set(bundle.secretFindings.map((finding) => finding.location)), new Set([
		"user-prompt",
		"tool-result",
		"tool-error",
		"active-memory",
	]));
	assert.equal(bundle.secretFindings.every((finding) => !("value" in finding)), true);
});

test("caps and filters related Active Memory", () => {
	const entries = [userEntry("e1", null, "question"), assistantEntry("e2", "e1", [{ type: "text", text: "answer" }])];
	const active = Array.from({ length: DEFAULT_MAX_ACTIVE_MEMORIES + 2 }, (_, index) =>
		memoryFixture({ id: `m${index}`, scope: index % 2 ? "global" : "project" }));
	active.splice(1, 0, memoryFixture({ id: "inactive", status: "inactive" }));
	const bundle = buildEvidenceBundle(rangeOf(entries), { projectPath: "/repo", activeMemories: active });
	assert.equal(bundle.activeMemories.length, DEFAULT_MAX_ACTIVE_MEMORIES);
	assert.equal(bundle.activeMemories.some((memory) => memory.id === "inactive"), false);
	assert.deepEqual(Object.keys(bundle.activeMemories[0]).sort(), ["content", "id", "scope", "type"]);
});
