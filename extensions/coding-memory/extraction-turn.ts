import { createHash } from "node:crypto";

export {
	collectCompletedUserTurns,
	indexSessionBranch,
	resolveExtractionRange,
	SessionRangeError,
} from "./domain/session-turns.ts";
export type {
	CompletedUserTurn,
	ExtractionRangeScope,
	OrderedSessionEntry,
	ResolvedExtractionRange,
	SessionBranchIndex,
	SessionRangeErrorCode,
} from "./domain/session-turns.ts";

export interface ExtractionTurn {
	userPrompt: string;
	assistantText: string;
	toolText: string;
}

export function normalizeExtractionText(value: string): string {
	return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function extractionFingerprint(turn: ExtractionTurn): string {
	const canonical = [turn.userPrompt, turn.assistantText, turn.toolText]
		.map((value) => normalizeExtractionText(value).toLocaleLowerCase("en-US"))
		.join("\n---\n");
	return createHash("sha256").update(canonical).digest("hex");
}
