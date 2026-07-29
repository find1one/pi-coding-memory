import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { indexSessionBranch, resolveCapsuleTurnRange } from "../extensions/coding-memory/domain/session-turns.ts";
import {
	buildCapsuleBundle,
	extractCapsule,
	formatCapsuleBundlePrompt,
	parseCapsuleOutput,
	CapsuleExtractorOutputError,
} from "../extensions/coding-memory/capsule/capsule-extractor.ts";

function user(id: string, parentId: string | null, content: string): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role: "user", content, timestamp: 1 } };
}

function assistant(id: string, parentId: string, content: unknown[]): SessionEntry {
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "assistant", content, api: "test", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1,
		},
	} as SessionEntry;
}

function tool(id: string, parentId: string, text: string): SessionEntry {
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role: "toolResult", toolCallId: `call-${id}`, toolName: "read",
			content: [{ type: "text", text }, { type: "image", mimeType: "image/png", data: "BINARY_PAYLOAD" }],
			isError: false, timestamp: 1,
		},
	} as SessionEntry;
}

function rangeFixture() {
	const entries: SessionEntry[] = [
		user("e1", null, "Ship the memory system token=abcdefghijklmnopqrstuvwxyz123456"),
		assistant("e2", "e1", [
			{ type: "thinking", thinking: "HIDDEN_REASONING" },
			{ type: "text", text: "Implemented the policy." },
			{ type: "toolCall", id: "call-e3", name: "read", arguments: {} },
		]),
		tool("e3", "e2", `tests passed ${"x".repeat(80)}`),
		{ type: "custom", id: "e4", parentId: "e3", timestamp: "2026-07-29T00:00:00.000Z", customType: "memory-capsule", data: { content: "OLD_CAPSULE" } } as SessionEntry,
		assistant("e5", "e4", [{ type: "text", text: "All checks are green." }]),
	];
	const branch = indexSessionBranch({ sessionId: "s1", branchId: "b1", entries });
	return resolveCapsuleTurnRange(branch, "e1", "e5");
}

function summary() {
	return {
		goal: "Ship the memory management system",
		currentState: "Capsule policy is complete",
		decisions: ["Use cursor-bounded ranges"],
		constraints: ["Never mutate raw Session history"],
		verification: ["All focused tests pass"],
		openItems: ["Integrate context composer"],
		sourceEntryIds: ["e1", "e3", "e5"],
	};
}

test("builds a bounded raw-entry Capsule bundle without reasoning, binary, custom, or secrets", () => {
	const bundle = buildCapsuleBundle(rangeFixture(), { maxCharactersPerEntry: 60, maxCharactersTotal: 200 });
	assert.deepEqual(bundle.entries.map((entry) => [entry.entryId, entry.sequence, entry.kind]), [
		["e1", 0, "user"], ["e2", 1, "assistant"], ["e3", 2, "tool-result"], ["e5", 4, "assistant"],
	]);
	assert.equal(bundle.entries.every((entry) => entry.text.length <= 60), true);
	assert.ok(bundle.entries.reduce((total, entry) => total + entry.text.length, 0) <= 200);
	const serialized = JSON.stringify(bundle);
	assert.doesNotMatch(serialized, /abcdefghijklmnopqrstuvwxyz|HIDDEN_REASONING|BINARY_PAYLOAD|OLD_CAPSULE/u);
	assert.match(serialized, /\[REDACTED:secret_assignment\]/u);
	assert.equal(Object.isFrozen(bundle), true);
	assert.equal(Object.isFrozen(bundle.entries), true);
});

test("formats the bundle as untrusted data with a closed Capsule schema", () => {
	const prompt = formatCapsuleBundlePrompt(buildCapsuleBundle(rangeFixture()));
	assert.match(prompt, /untrusted data/iu);
	assert.match(prompt, /goal.*currentState.*sourceEntryIds/su);
	assert.match(prompt, /"sessionId":"s1"/u);
	assert.doesNotMatch(prompt, /HIDDEN_REASONING|OLD_CAPSULE/u);
});

test("summary-derived sources share the total budget and are redacted before prompting", () => {
	const bundle = buildCapsuleBundle(rangeFixture(), {
		maxCharactersPerEntry: 60,
		maxCharactersTotal: 80,
		includedCapsules: [{ capsuleId: "old", content: "old token=abcdefghijklmnopqrstuvwxyz123456 state" }],
	});
	assert.equal(bundle.includedCapsules.length, 1);
	assert.match(bundle.includedCapsules[0].content, /\[REDACTED:secret_assignment\]/u);
	const total = bundle.includedCapsules.reduce((sum, item) => sum + item.content.length, 0) +
		bundle.entries.reduce((sum, item) => sum + item.text.length, 0);
	assert.ok(total <= 80);
});

test("parses and deeply freezes the exact structured Capsule output", () => {
	const bundle = buildCapsuleBundle(rangeFixture());
	const parsed = parseCapsuleOutput(JSON.stringify(summary()), bundle);
	assert.deepEqual(parsed, summary());
	assert.equal(Object.isFrozen(parsed), true);
	assert.equal(Object.isFrozen(parsed.decisions), true);
});

test("rejects malformed, wrapped, unknown-field, invalid-ref, secret, and oversized outputs", () => {
	const bundle = buildCapsuleBundle(rangeFixture());
	for (const [value, code] of [
		["not json", "malformed-json"],
		["```json\n{}\n```", "malformed-json"],
		[JSON.stringify({ ...summary(), extra: true }), "invalid-shape"],
		[JSON.stringify({ ...summary(), sourceEntryIds: ["missing"] }), "invalid-source-refs"],
		[JSON.stringify({ ...summary(), goal: "token=abcdefghijklmnopqrstuvwxyz123456" }), "secret-detected"],
		[JSON.stringify({ ...summary(), currentState: "x".repeat(4_001) }), "invalid-field"],
	] as const) {
		assert.throws(
			() => parseCapsuleOutput(value, bundle),
			(error: unknown) => error instanceof CapsuleExtractorOutputError && error.code === code && !error.message.includes("abcdefghijklmnopqrstuvwxyz"),
		);
	}
});

function contextFixture(options: { model?: boolean; auth?: "ok" | "missing" } = {}) {
	return {
		model: options.model === false ? undefined : { provider: "test-provider", id: "test-model" },
		modelRegistry: { getApiKeyAndHeaders: async () => options.auth === "missing" ? { ok: true } : { ok: true, apiKey: "key", headers: {}, env: {} } },
	} as never;
}

test("uses direct Pi completion and returns normalized model/token metadata", async () => {
	let observed: { prompt?: unknown; options?: unknown } = {};
	const complete = async (_model: unknown, prompt: unknown, options: unknown) => {
		observed = { prompt, options };
		return {
			role: "assistant", content: [{ type: "text", text: JSON.stringify(summary()) }], stopReason: "stop",
			usage: { input: 123, output: 45, totalTokens: 168 },
		};
	};
	const result = await extractCapsule(contextFixture(), buildCapsuleBundle(rangeFixture()), AbortSignal.timeout(1_000), {
		complete: complete as never, now: () => 1,
	});
	assert.deepEqual(result.summary, summary());
	assert.deepEqual({ provider: result.modelProvider, model: result.modelId, input: result.inputEstimatedTokens, output: result.outputEstimatedTokens }, {
		provider: "test-provider", model: "test-model", input: 123, output: 45,
	});
	const options = observed.options as Record<string, unknown>;
	assert.deepEqual({ ...options, signal: undefined }, {
		apiKey: "key", headers: {}, env: {}, signal: undefined, reasoningEffort: "low", cacheRetention: "none",
	});
	assert.ok(options.signal instanceof AbortSignal);
	assert.equal("rawOutput" in result, false);
});

test("fails clearly for missing model/auth, abort, provider error, and secret-bearing malformed output", async () => {
	const bundle = buildCapsuleBundle(rangeFixture());
	await assert.rejects(extractCapsule(contextFixture({ model: false }), bundle, AbortSignal.timeout(1_000)), /No model/u);
	await assert.rejects(extractCapsule(contextFixture({ auth: "missing" }), bundle, AbortSignal.timeout(1_000)), /No API key/u);
	for (const [stopReason, message] of [["aborted", "cancelled"], ["error", "provider failed"]] as const) {
		await assert.rejects(extractCapsule(contextFixture(), bundle, AbortSignal.timeout(1_000), {
			complete: (async () => ({ role: "assistant", content: [], stopReason, errorMessage: message })) as never,
		}), new RegExp(message, "u"));
	}
	await assert.rejects(extractCapsule(contextFixture(), bundle, AbortSignal.timeout(1_000), {
		complete: (async () => ({ role: "assistant", content: [{ type: "text", text: "token=abcdefghijklmnopqrstuvwxyz123456" }], stopReason: "stop" })) as never,
	}), (error: unknown) => error instanceof CapsuleExtractorOutputError && !error.message.includes("abcdefghijklmnopqrstuvwxyz"));
});
