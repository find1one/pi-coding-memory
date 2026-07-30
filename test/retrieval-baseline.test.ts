import assert from "node:assert/strict";
import test from "node:test";
import { selectMemories } from "../extensions/coding-memory/retrieval.ts";
import { memoryFixture } from "./helpers.ts";

test("pinned memories sort before higher-scoring unpinned memories", () => {
	const pinned = memoryFixture({ id: "mem-pinned", pinned: true, content: "Pinned rule", keywords: [] });
	const keyword = memoryFixture({ id: "mem-keyword", content: "Use pnpm", keywords: ["pnpm"] });
	const result = selectMemories({ memories: [keyword, pinned], ftsMatches: [], prompt: "pnpm" });
	assert.deepEqual(result.items.map((item) => item.memory.id), ["mem-pinned", "mem-keyword"]);
});

test("memories without a recall reason are excluded", () => {
	const result = selectMemories({
		memories: [memoryFixture({ keywords: [], pinned: false })],
		ftsMatches: [],
		prompt: "unrelated prompt",
	});
	assert.deepEqual(result.items, []);
	assert.equal(result.candidateCount, 0);
});

test("token budget omits oversized candidates", () => {
	const compact = memoryFixture({ id: "mem-compact", pinned: true, content: "short" });
	const oversized = memoryFixture({ id: "mem-large", pinned: true, content: "x".repeat(500) });
	const result = selectMemories({ memories: [compact, oversized], ftsMatches: [], prompt: "", tokenBudget: 50 });
	assert.deepEqual(result.items.map((item) => item.memory.id), [compact.id]);
	assert.equal(result.omittedCount, 1);
});

test("equal candidates use updated time and id as deterministic tie-breakers", () => {
	const older = memoryFixture({ id: "mem-z", pinned: true, updatedAt: "2026-07-28T00:00:00.000Z" });
	const newerB = memoryFixture({ id: "mem-b", pinned: true, updatedAt: "2026-07-29T00:00:00.000Z" });
	const newerA = memoryFixture({ id: "mem-a", pinned: true, updatedAt: "2026-07-29T00:00:00.000Z" });
	const result = selectMemories({ memories: [older, newerB, newerA], ftsMatches: [], prompt: "" });
	assert.deepEqual(result.items.map((item) => item.memory.id), ["mem-a", "mem-b", "mem-z"]);
});
