import { createHash } from "node:crypto";
import type { MemoryScope, MemoryType } from "./memory-store.ts";

export interface SecretMatch {
	kind: string;
	value: string;
	start: number;
	end: number;
}

const SECRET_PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
	{ kind: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/giu },
	{ kind: "openai_key", pattern: /\bsk-[a-z0-9_-]{20,}\b/giu },
	{ kind: "github_token", pattern: /\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,})\b/giu },
	{ kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu },
	{ kind: "slack_token", pattern: /\bxox[baprs]-[a-z0-9-]{10,}\b/giu },
	{ kind: "bearer_token", pattern: /\bbearer\s+[a-z0-9._~+/=-]{16,}\b/giu },
	{
		kind: "secret_assignment",
		pattern: /\b[a-z0-9_]*(?:key|token|secret|password)\b\s*[:=]\s*["']?[^\s"']{12,}["']?/giu,
	},
];

export function normalizeCandidateText(value: string): string {
	return value
		.normalize("NFKC")
		.toLocaleLowerCase("en-US")
		.replace(/[\p{P}\p{S}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function candidateFingerprint(scope: MemoryScope, type: MemoryType, content: string): string {
	return createHash("sha256")
		.update(`${scope}\n${type}\n${normalizeCandidateText(content)}`)
		.digest("hex");
}

export function reinforceCandidateFingerprint(scope: MemoryScope, targetMemoryId: string): string {
	const target = targetMemoryId.trim();
	if (!target) throw new TypeError("Reinforce target Memory ID must be non-empty");
	return createHash("sha256").update(`reinforce\n${scope}\n${target}`).digest("hex");
}

export function findLikelySecrets(value: string): SecretMatch[] {
	const matches: SecretMatch[] = [];
	for (const { kind, pattern } of SECRET_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of value.matchAll(pattern)) {
			if (match[0]) {
				const start = match.index ?? 0;
				matches.push({ kind, value: match[0], start, end: start + match[0].length });
			}
		}
	}
	return matches;
}

export function redactLikelySecrets(value: string): string {
	let redacted = value;
	for (const { kind, pattern } of SECRET_PATTERNS) {
		pattern.lastIndex = 0;
		redacted = redacted.replace(pattern, `[REDACTED:${kind}]`);
	}
	return redacted;
}

function trigrams(value: string): Set<string> {
	const normalized = normalizeCandidateText(value);
	const characters = [...normalized];
	if (characters.length === 0) return new Set();
	if (characters.length < 3) return new Set([normalized]);
	const result = new Set<string>();
	for (let index = 0; index <= characters.length - 3; index += 1) {
		result.add(characters.slice(index, index + 3).join(""));
	}
	return result;
}

export function trigramJaccard(left: string, right: string): number {
	const leftTerms = trigrams(left);
	const rightTerms = trigrams(right);
	if (leftTerms.size === 0 && rightTerms.size === 0) return 1;
	let intersection = 0;
	for (const term of leftTerms) {
		if (rightTerms.has(term)) intersection += 1;
	}
	const union = leftTerms.size + rightTerms.size - intersection;
	return union === 0 ? 0 : intersection / union;
}
