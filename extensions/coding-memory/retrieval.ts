import type { FtsMatch, MemoryRecord } from "./memory-store.ts";

export const MEMORY_TOKEN_BUDGET_OPTIONS = [
	{ value: 2000, label: "轻量", description: "简短规则与偏好" },
	{ value: 4000, label: "普通", description: "一般项目记忆" },
	{ value: 6000, label: "长架构", description: "长架构与工作流" },
] as const;

export type MemoryTokenBudget = (typeof MEMORY_TOKEN_BUDGET_OPTIONS)[number]["value"];

export const DEFAULT_TOKEN_BUDGET: MemoryTokenBudget = 4000;
const INJECTION_FORMAT_OVERHEAD = 24;
const MAX_FTS_TERMS = 64;

export type RecallReason = "pinned" | "keyword" | "full_text";

export interface SelectedMemory {
	memory: MemoryRecord;
	score: number;
	reasons: RecallReason[];
	estimatedTokens: number;
}

export interface RetrievalSelection {
	items: SelectedMemory[];
	tokenBudget: number;
	estimatedTokens: number;
	candidateCount: number;
	omittedCount: number;
}

export interface SelectMemoriesInput {
	memories: MemoryRecord[];
	ftsMatches: FtsMatch[];
	prompt: string;
	tokenBudget?: number;
}

export function isMemoryTokenBudget(value: number): value is MemoryTokenBudget {
	return MEMORY_TOKEN_BUDGET_OPTIONS.some((option) => option.value === value);
}

function normalizeText(value: string): string {
	return value.normalize("NFKC").toLocaleLowerCase("en-US");
}

function memoryKey(memory: Pick<MemoryRecord, "id" | "scope">): string {
	return `${memory.scope}:${memory.id}`;
}

export function estimateTextTokens(value: string): number {
	let asciiCharacters = 0;
	let nonAsciiCharacters = 0;
	for (const character of value) {
		if (character.codePointAt(0)! <= 0x7f) asciiCharacters += 1;
		else nonAsciiCharacters += 1;
	}
	return Math.ceil(asciiCharacters / 4) + nonAsciiCharacters;
}

export function estimateMemoryTokens(memory: MemoryRecord): number {
	return estimateTextTokens(`[${memory.id}] (${memory.type}) ${memory.content}\n`);
}

export function buildFtsQuery(prompt: string): string {
	const segments = normalizeText(prompt).match(/[\p{L}\p{N}_-]+/gu) ?? [];
	const terms = new Set<string>();
	for (const segment of segments) {
		const characters = [...segment];
		if (characters.length < 3) continue;
		for (let index = 0; index <= characters.length - 3; index += 1) {
			terms.add(characters.slice(index, index + 3).join(""));
			if (terms.size >= MAX_FTS_TERMS) break;
		}
		if (terms.size >= MAX_FTS_TERMS) break;
	}
	return [...terms].map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

export function selectMemories(input: SelectMemoriesInput): RetrievalSelection {
	const tokenBudget = input.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
	if (!Number.isInteger(tokenBudget) || tokenBudget <= 0) throw new Error("Token budget must be a positive integer");

	const normalizedPrompt = normalizeText(input.prompt);
	const ftsRanks = new Map(input.ftsMatches.map((match) => [`${match.scope}:${match.memoryId}`, match.rank]));
	const candidates: SelectedMemory[] = [];

	for (const memory of input.memories) {
		const keywordMatches = memory.keywords.filter((keyword) => normalizedPrompt.includes(normalizeText(keyword)));
		const ftsRank = ftsRanks.get(memoryKey(memory));
		const reasons: RecallReason[] = [];
		if (memory.pinned) reasons.push("pinned");
		if (keywordMatches.length > 0) reasons.push("keyword");
		if (ftsRank !== undefined) reasons.push("full_text");
		if (reasons.length === 0) continue;

		// SQLite bm25 ranks lower values as more relevant, so negate the rank for descending score order.
		const ftsScore = ftsRank === undefined ? 0 : -ftsRank;
		candidates.push({
			memory,
			score: keywordMatches.length * 100 + ftsScore,
			reasons,
			estimatedTokens: estimateMemoryTokens(memory),
		});
	}

	candidates.sort((left, right) => {
		if (left.memory.pinned !== right.memory.pinned) return left.memory.pinned ? -1 : 1;
		if (left.score !== right.score) return right.score - left.score;
		if (left.memory.updatedAt !== right.memory.updatedAt)
			return right.memory.updatedAt.localeCompare(left.memory.updatedAt);
		return left.memory.id.localeCompare(right.memory.id);
	});

	const items: SelectedMemory[] = [];
	let estimatedTokens = candidates.length > 0 ? INJECTION_FORMAT_OVERHEAD : 0;
	for (const candidate of candidates) {
		if (estimatedTokens + candidate.estimatedTokens > tokenBudget) continue;
		items.push(candidate);
		estimatedTokens += candidate.estimatedTokens;
	}
	if (items.length === 0) estimatedTokens = 0;

	return {
		items,
		tokenBudget,
		estimatedTokens,
		candidateCount: candidates.length,
		omittedCount: candidates.length - items.length,
	};
}
