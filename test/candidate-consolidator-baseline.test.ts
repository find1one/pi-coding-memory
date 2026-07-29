import assert from "node:assert/strict";
import test from "node:test";
import {
	candidateFingerprint,
	findLikelySecrets,
	normalizeCandidateText,
	redactLikelySecrets,
	reinforceCandidateFingerprint,
	trigramJaccard,
} from "../extensions/coding-memory/candidate-consolidator.ts";

test("candidate normalization is Unicode-stable and case-insensitive", () => {
	assert.equal(normalizeCandidateText("ＰＮＰＭ， TEST"), "pnpm test");
	assert.equal(
		candidateFingerprint("project", "workflow", "ＰＮＰＭ， TEST"),
		candidateFingerprint("project", "workflow", "pnpm test"),
	);
});

test("reinforce Candidate identity is based on scope and target, not duplicate content", () => {
	assert.equal(
		reinforceCandidateFingerprint("project", "mem-1"),
		reinforceCandidateFingerprint("project", "mem-1"),
	);
	assert.notEqual(reinforceCandidateFingerprint("project", "mem-1"), reinforceCandidateFingerprint("global", "mem-1"));
	assert.notEqual(reinforceCandidateFingerprint("project", "mem-1"), reinforceCandidateFingerprint("project", "mem-2"));
});

test("secret detection and redaction remove token bodies", () => {
	const source = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456";
	const matches = findLikelySecrets(source);
	assert.equal(matches.some((match) => match.kind === "bearer_token"), true);
	const redacted = redactLikelySecrets(source);
	assert.match(redacted, /\[REDACTED:bearer_token\]/u);
	assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz/u);
});

test("trigram similarity handles identical, related, and unrelated text", () => {
	assert.equal(trigramJaccard("运行 pnpm test", "运行 pnpm test"), 1);
	assert.ok(trigramJaccard("run pnpm test", "run pnpm test auth") > 0.5);
	assert.ok(trigramJaccard("run pnpm test", "deploy production") < 0.2);
});
