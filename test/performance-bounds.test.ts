import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { composeCapsuleContext } from "../extensions/coding-memory/capsule/context-composer.ts";
import { collectCompletedUserTurns, indexSessionBranch, resolveExtractionRange } from "../extensions/coding-memory/domain/session-turns.ts";
import type { SessionCapsule } from "../extensions/coding-memory/storage/capsule-store.ts";

function message(sequence: number, parentId: string | null): SessionEntry {
	const id = `entry-${sequence}`;
	const role = sequence % 2 === 0 ? "user" : "assistant";
	if (role === "user") return { type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z", message: { role, content: `request-${sequence}`, timestamp: sequence } };
	return {
		type: "message", id, parentId, timestamp: "2026-07-29T00:00:00.000Z",
		message: {
			role, content: [{ type: "text", text: `answer-${sequence}` }], api: "test", provider: "test", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: sequence,
		},
	} as SessionEntry;
}

function fixture(size: number) {
	const entries: SessionEntry[] = [];
	for (let sequence = 0; sequence < size; sequence += 1) entries.push(message(sequence, sequence === 0 ? null : `entry-${sequence - 1}`));
	const branch = indexSessionBranch({ sessionId: "performance", branchId: "root", entries });
	const messages = entries.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as AgentMessage);
	const content = JSON.stringify({
		goal: "Bound performance", currentState: "Synthetic", decisions: [], constraints: [], verification: [], openItems: [], sourceEntryIds: ["entry-0"],
	});
	const capsules: SessionCapsule[] = [];
	for (let start = 0; start + 1 < size; start += 4) {
		capsules.push({
			id: `capsule-${start}`, sessionId: "performance", branchId: "root", mode: "range", reason: "normal",
			sourceQuality: "raw", memoryCoverage: "complete", status: "active",
			startEntryId: `entry-${start}`, endEntryId: `entry-${start + 1}`, startSequence: start, endSequence: start + 1,
			content, contentFingerprint: `fingerprint-${start}`, pipelineVersion: "performance-v1",
			inputEstimatedTokens: 10, outputEstimatedTokens: 2, requiresReview: false,
			createdAt: "2026-07-29T00:00:00.000Z",
			coverage: [{ entryId: `entry-${start}`, sequence: start }, { entryId: `entry-${start + 1}`, sequence: start + 1 }],
			sources: [{ kind: "direct-entry", entryId: `entry-${start}`, sequence: start }],
		});
	}
	return { entries, branch, messages, capsules };
}

function medianDuration(operation: () => void): number {
	const samples: number[] = [];
	for (let warmup = 0; warmup < 2; warmup += 1) operation();
	const repetitions = 3;
	for (let sample = 0; sample < 7; sample += 1) {
		const started = performance.now();
		for (let repetition = 0; repetition < repetitions; repetition += 1) operation();
		samples.push((performance.now() - started) / repetitions);
	}
	return samples.sort((left, right) => left - right)[Math.floor(samples.length / 2)]!;
}

test("branch indexing and range resolution stay within a sub-quadratic scaling envelope", (t) => {
	const run = (size: number) => medianDuration(() => {
		const current = fixture(size);
		assert.equal(collectCompletedUserTurns(current.branch).length, size / 2);
		const selected = resolveExtractionRange(current.branch, {
			type: "selected-range", startEntryId: `entry-${Math.floor(size / 4)}`, endEntryId: `entry-${size - 2}`,
		});
		assert.equal(selected.startSequence <= Math.floor(size / 4), true);
		assert.equal(selected.endSequence, size - 1);
	});
	const small = run(1_000);
	const large = run(2_000);
	const ratio = large / Math.max(small, 0.01);
	t.diagnostic(`range scaling ratio=${ratio.toFixed(2)} small=${small.toFixed(2)}ms large=${large.toFixed(2)}ms`);
	assert.equal(ratio < 3.6, true, `range scaling ratio=${ratio.toFixed(2)} small=${small.toFixed(2)}ms large=${large.toFixed(2)}ms`);
});

test("Context Composer stays within a sub-quadratic scaling envelope with many Capsules", (t) => {
	const run = (size: number) => {
		const current = fixture(size);
		return medianDuration(() => {
			const composed = composeCapsuleContext({ branch: current.branch, messages: current.messages, activeCapsules: current.capsules });
			assert.equal(composed.length, size - current.capsules.length);
		});
	};
	const small = run(800);
	const large = run(1_600);
	const ratio = large / Math.max(small, 0.01);
	t.diagnostic(`composer scaling ratio=${ratio.toFixed(2)} small=${small.toFixed(2)}ms large=${large.toFixed(2)}ms`);
	assert.equal(ratio < 3.6, true, `composer scaling ratio=${ratio.toFixed(2)} small=${small.toFixed(2)}ms large=${large.toFixed(2)}ms`);
});
