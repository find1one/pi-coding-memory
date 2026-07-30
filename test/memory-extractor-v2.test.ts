import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceBundle } from "../extensions/coding-memory/extraction/evidence-bundle.ts";
import {
	extractMemoryOperations,
	MemoryExtractorOutputError,
	parseMemoryOperationOutput,
} from "../extensions/coding-memory/extraction/memory-extractor.ts";
import { formatEvidenceBundlePrompt } from "../extensions/coding-memory/format.ts";

function bundleFixture(): EvidenceBundle {
	return {
		version: 2,
		sessionId: "session-1",
		branchId: "branch-main",
		projectPath: "/workspace/example",
		range: { startEntryId: "e1", endEntryId: "e4", startSequence: 0, endSequence: 3 },
		turns: [{
			user: { entryId: "e1", sequence: 0, text: "请使用 pnpm" },
			assistant: { entryId: "e4", sequence: 3, text: "Tests pass." },
		}],
		toolResults: [{
			entryId: "e3",
			sequence: 2,
			toolName: "pnpm",
			isError: false,
			priority: "verification",
			text: "all tests passed",
			truncated: false,
		}],
		activeMemories: [{
			id: "mem-existing",
			scope: "project",
			type: "workflow",
			content: "Run npm test",
		}],
		secretFindings: [],
	};
}

const createOperation = {
	action: "create",
	type: "technical_constraint",
	scope: "project",
	content: "Use pnpm for this repository",
	evidenceEntryIds: ["e1", "e4"],
	confidence: 0.95,
	rationale: "用户明确指定",
};

test("parses all four typed operations and a legal empty array", () => {
	const operations = [
		createOperation,
		{
			action: "reinforce",
			targetMemoryId: "mem-existing",
			evidenceEntryIds: ["e3"],
			rationale: "Tests confirm the workflow",
		},
		{
			action: "supersede",
			targetMemoryId: "mem-existing",
			content: "Run pnpm test",
			evidenceEntryIds: ["e1", "e3"],
			rationale: "The workflow changed",
		},
		{ action: "ignore", reason: "Temporary narration", evidenceEntryIds: ["e4"] },
	];
	const parsed = parseMemoryOperationOutput(JSON.stringify(operations), bundleFixture());
	assert.deepEqual(parsed.proposals, operations);
	assert.deepEqual(parsed.rejects, []);
	assert.deepEqual(parseMemoryOperationOutput("[]", bundleFixture()), { proposals: [], rejects: [] });
	assert.equal(Object.isFrozen(parsed.proposals), true);
});

test("fails the whole output for malformed, wrapped, non-array, and over-limit JSON", () => {
	for (const [value, code] of [
		["not json", "malformed-json"],
		["```json\n[]\n```", "malformed-json"],
		["result: []", "malformed-json"],
		["{}", "not-array"],
		[JSON.stringify(Array.from({ length: 21 }, () => createOperation)), "too-many-proposals"],
	] as const) {
		assert.throws(
			() => parseMemoryOperationOutput(value, bundleFixture()),
			(error: unknown) => error instanceof MemoryExtractorOutputError && error.code === code,
		);
	}
});

test("isolates invalid proposals and preserves valid siblings", () => {
	const invalidItems = [
		null,
		{ ...createOperation, action: "delete" },
		{ ...createOperation, extra: true },
		{ ...createOperation, content: "" },
		{ ...createOperation, type: "unknown" },
		{ ...createOperation, scope: "workspace" },
		{ ...createOperation, confidence: 2 },
		{ ...createOperation, rationale: "r".repeat(501) },
		{ ...createOperation, evidenceEntryIds: [] },
		{ ...createOperation, evidenceEntryIds: ["e1", "e1"] },
		{ ...createOperation, evidenceEntryIds: ["outside"] },
		{ ...createOperation, content: "token=abcdefghijklmnopqrstuvwxyz123456" },
	];
	const parsed = parseMemoryOperationOutput(JSON.stringify([createOperation, ...invalidItems]), bundleFixture());
	assert.deepEqual(parsed.proposals, [createOperation]);
	assert.equal(parsed.rejects.length, invalidItems.length);
	assert.deepEqual(parsed.rejects.map((reject) => reject.proposalIndex), invalidItems.map((_, index) => index + 1));
	assert.equal(parsed.rejects.every((reject) => Object.keys(reject).sort().join(",") === "code,proposalIndex"), true);
	assert.doesNotMatch(JSON.stringify(parsed.rejects), /abcdefghijklmnopqrstuvwxyz/u);
});

test("rejects missing targets and forbids reinforce content mutations", () => {
	const parsed = parseMemoryOperationOutput(JSON.stringify([
		{
			action: "reinforce",
			targetMemoryId: "missing",
			evidenceEntryIds: ["e3"],
			rationale: "same workflow",
		},
		{
			action: "supersede",
			targetMemoryId: "missing",
			content: "new content",
			evidenceEntryIds: ["e1"],
			rationale: "changed",
		},
		{
			action: "reinforce",
			targetMemoryId: "mem-existing",
			content: "near duplicate",
			evidenceEntryIds: ["e3"],
			rationale: "same workflow",
		},
	]), bundleFixture());
	assert.deepEqual(parsed.proposals, []);
	assert.deepEqual(parsed.rejects.map((reject) => reject.code), [
		"target-not-found",
		"target-not-found",
		"unexpected-fields",
	]);
});

test("formats only the redacted bundle as untrusted typed-operation data", () => {
	const prompt = formatEvidenceBundlePrompt(bundleFixture());
	assert.match(prompt, /untrusted data/iu);
	assert.match(prompt, /"version": 2/u);
	assert.match(prompt, /create \| reinforce \| supersede \| ignore/u);
	assert.match(prompt, /session-1/u);
	assert.doesNotMatch(prompt, /raw LLM|Capsule content|thinking/u);
});

function contextFixture(options: { model?: boolean; auth?: "ok" | "missing" | "error" } = {}) {
	const hasModel = options.model ?? true;
	const auth = options.auth ?? "ok";
	return {
		model: hasModel ? { provider: "test-provider", id: "test-model" } : undefined,
		modelRegistry: {
			getApiKeyAndHeaders: async () => auth === "ok"
				? { ok: true, apiKey: "test-key", headers: {}, env: {} }
				: auth === "missing"
					? { ok: true }
					: { ok: false, error: "auth failed" },
		},
	} as never;
}

function completionReturning(text: string, stopReason: "stop" | "aborted" | "error" = "stop") {
	return async () => ({
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason,
		errorMessage: stopReason === "error" ? "provider failed" : undefined,
	}) as never;
}

test("calls the Memory LLM and returns normalized operations without raw output", async () => {
	const result = await extractMemoryOperations(
		contextFixture(),
		bundleFixture(),
		AbortSignal.timeout(1_000),
		{ complete: completionReturning(JSON.stringify([createOperation])) as never, now: () => 1 },
	);
	assert.deepEqual(result.proposals, [createOperation]);
	assert.deepEqual(result.rejects, []);
	assert.equal("rawOutput" in result, false);
});

test("fails clearly for model, auth, abort, provider, and malformed-output errors", async () => {
	await assert.rejects(
		extractMemoryOperations(contextFixture({ model: false }), bundleFixture(), AbortSignal.timeout(1_000)),
		/No model is selected/u,
	);
	await assert.rejects(
		extractMemoryOperations(contextFixture({ auth: "missing" }), bundleFixture(), AbortSignal.timeout(1_000)),
		/No API key/u,
	);
	await assert.rejects(
		extractMemoryOperations(contextFixture({ auth: "error" }), bundleFixture(), AbortSignal.timeout(1_000)),
		/auth failed/u,
	);
	await assert.rejects(
		extractMemoryOperations(contextFixture(), bundleFixture(), AbortSignal.timeout(1_000), {
			complete: completionReturning("", "aborted") as never,
		}),
		/cancelled/u,
	);
	await assert.rejects(
		extractMemoryOperations(contextFixture(), bundleFixture(), AbortSignal.timeout(1_000), {
			complete: completionReturning("", "error") as never,
		}),
		/provider failed/u,
	);
	await assert.rejects(
		extractMemoryOperations(contextFixture(), bundleFixture(), AbortSignal.timeout(1_000), {
			complete: completionReturning("not json") as never,
		}),
		(error: unknown) => error instanceof MemoryExtractorOutputError && error.code === "malformed-json",
	);
});
