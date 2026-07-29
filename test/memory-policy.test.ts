import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceBundle } from "../extensions/coding-memory/extraction/evidence-bundle.ts";
import type { ProposedMemoryOperation } from "../extensions/coding-memory/extraction/memory-extractor.ts";
import { evaluateMemoryPolicy } from "../extensions/coding-memory/domain/memory-policy.ts";

function bundleFixture(): EvidenceBundle {
	return {
		version: 2,
		sessionId: "s1",
		branchId: "main",
		projectPath: "/repo",
		range: { startEntryId: "u1", endEntryId: "a1", startSequence: 0, endSequence: 4 },
		turns: [{
			user: { entryId: "u1", sequence: 0, text: "Use pnpm and adopt the new architecture" },
			assistant: { entryId: "a1", sequence: 4, text: "Implemented and verified" },
		}],
		toolResults: [
			{ entryId: "t-pass", sequence: 2, toolName: "pnpm", isError: false, priority: "verification", text: "tests pass", truncated: false },
			{ entryId: "t-fail", sequence: 3, toolName: "shell", isError: true, priority: "failure", text: "command failed", truncated: false },
		],
		activeMemories: [
			{ id: "mem-1", scope: "project", type: "workflow", content: "Run tests" },
			{ id: "mem-global", scope: "global", type: "workflow", content: "Use concise replies" },
		],
		secretFindings: [],
	};
}

function create(type: string, evidenceEntryIds: string[], overrides: Record<string, unknown> = {}): ProposedMemoryOperation {
	return {
		action: "create",
		type,
		scope: "project",
		content: `${type} durable fact`,
		evidenceEntryIds,
		confidence: 0.9,
		rationale: "supported",
		...overrides,
	} as ProposedMemoryOperation;
}

test("automatic policy activates only low-risk creates with type-specific evidence", () => {
	const proposals = [
		create("technical_constraint", ["u1"]),
		create("architecture_decision", ["u1", "t-pass"]),
		create("workflow", ["u1", "t-pass"]),
		create("failure", ["t-fail"]),
		create("general", ["u1"]),
		create("project_state", ["u1"]),
	];
	const results = evaluateMemoryPolicy(proposals, { mode: "automatic", bundle: bundleFixture() });
	assert.deepEqual(results.map((result) => result.kind), ["active", "active", "active", "active", "candidate", "ignored"]);
	assert.equal(results[5].kind === "ignored" && results[5].reason, "project-state");
});

test("insufficient evidence and low confidence fall back to Candidate", () => {
	const proposals = [
		create("technical_constraint", ["a1"]),
		create("architecture_decision", ["u1"]),
		create("workflow", ["u1", "t-fail"]),
		create("failure", ["t-pass"]),
		create("technical_constraint", ["u1"], { confidence: 0.79 }),
	];
	const results = evaluateMemoryPolicy(proposals, { mode: "automatic", bundle: bundleFixture() });
	assert.deepEqual(results.map((result) => result.kind), Array(5).fill("candidate"));
	assert.equal(results.every((result) => result.kind !== "candidate" || result.reasons.includes("insufficient-evidence")), true);
});

test("global, supersede, conflicts, ambiguity, and overlap are Candidate-only", () => {
	const proposals: ProposedMemoryOperation[] = [
		create("technical_constraint", ["u1"], { scope: "global" }),
		{ action: "supersede", targetMemoryId: "mem-1", content: "new", evidenceEntryIds: ["u1"], rationale: "changed" },
		create("technical_constraint", ["u1"]),
		create("technical_constraint", ["u1"]),
		create("technical_constraint", ["u1", "t-pass"]),
	];
	const results = evaluateMemoryPolicy(proposals, {
		mode: "automatic",
		bundle: bundleFixture(),
		conflictingProposalIndexes: new Set([2]),
		ambiguousProposalIndexes: new Set([3]),
		candidateOnlyEvidenceEntryIds: new Set(["t-pass"]),
	});
	assert.deepEqual(results.map((result) => result.kind), Array(5).fill("candidate"));
	assert.deepEqual(results.map((result) => result.kind === "candidate" ? result.reasons[0] : ""), [
		"global-scope", "supersede", "conflict", "ambiguous", "manual-overlap",
	]);
});

test("manual review makes every valid mutation Candidate-only", () => {
	const proposals: ProposedMemoryOperation[] = [
		create("technical_constraint", ["u1"]),
		{ action: "reinforce", targetMemoryId: "mem-1", evidenceEntryIds: ["t-pass"], rationale: "confirmed" },
		{ action: "supersede", targetMemoryId: "mem-1", content: "new", evidenceEntryIds: ["u1"], rationale: "changed" },
		{ action: "ignore", reason: "temporary", evidenceEntryIds: ["a1"] },
	];
	assert.deepEqual(
		evaluateMemoryPolicy(proposals, { mode: "manual-review", bundle: bundleFixture() }).map((result) => result.kind),
		["candidate", "candidate", "candidate", "ignored"],
	);
});

test("automatic reinforce creates Evidence intent without Memory content", () => {
	const operation: ProposedMemoryOperation = {
		action: "reinforce",
		targetMemoryId: "mem-1",
		evidenceEntryIds: ["t-pass"],
		rationale: "verified again",
	};
	const [result] = evaluateMemoryPolicy([operation], { mode: "automatic", bundle: bundleFixture() });
	assert.equal(result.kind, "evidence");
	assert.equal(result.kind === "evidence" && "content" in result.operation, false);
});

test("automatic global reinforcement remains Candidate-only", () => {
	const operation: ProposedMemoryOperation = {
		action: "reinforce",
		targetMemoryId: "mem-global",
		evidenceEntryIds: ["u1"],
		rationale: "confirmed",
	};
	const [result] = evaluateMemoryPolicy([operation], { mode: "automatic", bundle: bundleFixture() });
	assert.equal(result.kind, "candidate");
	assert.deepEqual(result.kind === "candidate" ? result.reasons : [], ["global-scope"]);
});

test("runtime-forged unsafe proposals become content-free Rejects", () => {
	const proposals = [
		create("technical_constraint", ["outside"]),
		create("illegal-type", ["u1"]),
		create("technical_constraint", ["u1"], { scope: "workspace" }),
		create("technical_constraint", ["u1"], { content: "token=abcdefghijklmnopqrstuvwxyz123456" }),
		{ action: "reinforce", targetMemoryId: "missing", evidenceEntryIds: ["u1"], rationale: "x" },
		create("technical_constraint", ["sk-abcdefghijklmnopqrstuvwxyz123456"]),
	] as ProposedMemoryOperation[];
	const results = evaluateMemoryPolicy(proposals, { mode: "automatic", bundle: bundleFixture() });
	assert.equal(results.every((result) => result.kind === "rejected"), true);
	assert.equal(results.every((result) => Object.keys(result).sort().join(",") === "code,evidenceEntryIds,kind,proposalIndex"), true);
	assert.doesNotMatch(JSON.stringify(results), /abcdefghijklmnopqrstuvwxyz|durable fact/u);
});
