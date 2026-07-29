import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { CapsuleSummary } from "./capsule-extractor.ts";
import type { OrderedSessionEntry, SessionBranchIndex } from "../domain/session-turns.ts";
import type { SessionCapsule } from "../storage/capsule-store.ts";

export type ContextComposerErrorCode =
	| "identity-mismatch"
	| "invalid-capsule-state"
	| "invalid-coverage"
	| "overlapping-capsules"
	| "invalid-content"
	| "message-mismatch"
	| "unsafe-tool-boundary";

export class ContextComposerError extends Error {
	readonly code: ContextComposerErrorCode;

	constructor(code: ContextComposerErrorCode, message: string) {
		super(message);
		this.name = "ContextComposerError";
		this.code = code;
	}
}

function fail(code: ContextComposerErrorCode, message: string): never {
	throw new ContextComposerError(code, message);
}

function messageEntries(branch: SessionBranchIndex): readonly OrderedSessionEntry[] {
	return branch.entries.filter((entry) => entry.entry.type === "message");
}

function messageOf(entry: OrderedSessionEntry): AgentMessage {
	if (entry.entry.type !== "message") throw new TypeError("Expected a message Session Entry");
	return entry.entry.message as AgentMessage;
}

function assertMessageMapping(branch: SessionBranchIndex, messages: readonly AgentMessage[]): readonly OrderedSessionEntry[] {
	const entries = messageEntries(branch);
	if (entries.length !== messages.length) {
		fail("message-mismatch", "Incoming context does not contain exactly the current branch message Entries");
	}
	for (const [index, entry] of entries.entries()) {
		if (JSON.stringify(messageOf(entry)) !== JSON.stringify(messages[index])) {
			fail("message-mismatch", `Incoming context differs from Session Entry ${entry.entryId}`);
		}
	}
	return entries;
}

function storedSummary(content: string | undefined): CapsuleSummary {
	let raw: unknown;
	try {
		raw = content ? JSON.parse(content) : undefined;
	} catch {
		fail("invalid-content", "Active Capsule content is not valid JSON");
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("invalid-content", "Active Capsule content is missing");
	const value = raw as Record<string, unknown>;
	const fields = ["constraints", "currentState", "decisions", "goal", "openItems", "sourceEntryIds", "verification"];
	const actual = Object.keys(value).sort();
	if (actual.length !== fields.length || fields.some((field, index) => actual[index] !== field) ||
		typeof value.goal !== "string" || !value.goal.trim() ||
		typeof value.currentState !== "string" || !value.currentState.trim()) {
		fail("invalid-content", "Active Capsule content does not match the structured summary schema");
	}
	for (const field of ["decisions", "constraints", "verification", "openItems", "sourceEntryIds"] as const) {
		if (!Array.isArray(value[field]) || !value[field].every((item) => typeof item === "string")) {
			fail("invalid-content", `Active Capsule ${field} is invalid`);
		}
	}
	return value as unknown as CapsuleSummary;
}

function assertCoverage(branch: SessionBranchIndex, capsule: SessionCapsule): void {
	if (capsule.sessionId !== branch.sessionId || capsule.branchId !== branch.branchId) {
		fail("identity-mismatch", `Capsule ${capsule.id} does not belong to the current Session branch`);
	}
	const validNormal = capsule.reason === "normal" && capsule.memoryCoverage === "complete" && !capsule.requiresReview;
	const validEmergency = capsule.reason === "emergency" && capsule.requiresReview &&
		(capsule.memoryCoverage === "pending" || capsule.memoryCoverage === "complete");
	if (capsule.status !== "active" || (!validNormal && !validEmergency)) {
		fail("invalid-capsule-state", `Capsule ${capsule.id} is not an active valid Normal or Emergency Capsule`);
	}
	if (capsule.coverage.length !== capsule.endSequence - capsule.startSequence + 1) {
		fail("invalid-coverage", `Capsule ${capsule.id} coverage is not continuous`);
	}
	for (let offset = 0; offset < capsule.coverage.length; offset += 1) {
		const sequence = capsule.startSequence + offset;
		const coverage = capsule.coverage[offset];
		if (coverage.sequence !== sequence || branch.entries[sequence]?.entryId !== coverage.entryId) {
			fail("invalid-coverage", `Capsule ${capsule.id} coverage does not match the current branch`);
		}
	}
	if (capsule.coverage[0]?.entryId !== capsule.startEntryId || capsule.coverage.at(-1)?.entryId !== capsule.endEntryId) {
		fail("invalid-coverage", `Capsule ${capsule.id} endpoints do not match coverage`);
	}
	const covered = new Set(capsule.coverage.map((item) => `${item.entryId}:${item.sequence}`));
	for (const source of capsule.sources) {
		if ((source.kind === "direct-entry" || source.kind === "effective-entry") &&
			!covered.has(`${source.entryId}:${source.sequence}`)) {
			fail("invalid-coverage", `Capsule ${capsule.id} Entry source is outside coverage`);
		}
	}
	storedSummary(capsule.content);
}

function toolPairs(branch: SessionBranchIndex): {
	calls: ReadonlyMap<string, number>;
	results: ReadonlyMap<string, number>;
} {
	const calls = new Map<string, number>();
	const results = new Map<string, number>();
	for (const entry of branch.entries) {
		if (entry.entry.type !== "message") continue;
		if (entry.entry.message.role === "assistant" && Array.isArray(entry.entry.message.content)) {
			for (const part of entry.entry.message.content) {
				if (part.type === "toolCall") calls.set(part.id, entry.sequence);
			}
		} else if (entry.entry.message.role === "toolResult") {
			results.set(entry.entry.message.toolCallId, entry.sequence);
		}
	}
	return { calls, results };
}

function assertToolBoundary(branch: SessionBranchIndex, capsule: SessionCapsule): void {
	const covered = (sequence: number | undefined) => sequence !== undefined && sequence >= capsule.startSequence && sequence <= capsule.endSequence;
	const pairs = toolPairs(branch);
	for (const [callId, callSequence] of pairs.calls) {
		const callCovered = covered(callSequence);
		const resultCovered = covered(pairs.results.get(callId));
		if (capsule.mode === "entry" && resultCovered && !callCovered) continue;
		if (callCovered !== resultCovered || (capsule.mode === "entry" && callCovered)) {
			fail("unsafe-tool-boundary", `Capsule ${capsule.id} would split tool call ${callId}`);
		}
	}
}

function capsuleText(summary: CapsuleSummary): string {
	const lines = [
		`Goal: ${summary.goal}`,
		`Current state: ${summary.currentState}`,
		...summary.decisions.map((item) => `Decision: ${item}`),
		...summary.constraints.map((item) => `Constraint: ${item}`),
		...summary.verification.map((item) => `Verification: ${item}`),
		...summary.openItems.map((item) => `Open item: ${item}`),
		`Sources: ${summary.sourceEntryIds.join(", ")}`,
	];
	return `<session-capsule>\n${lines.join("\n")}\n</session-capsule>`;
}

function replacement(capsule: SessionCapsule, anchor: AgentMessage): AgentMessage {
	const content = capsuleText(storedSummary(capsule.content));
	if (capsule.mode === "entry" && anchor.role === "toolResult") {
		return Object.freeze({
			...anchor,
			content: Object.freeze([{ type: "text" as const, text: content }]),
			details: Object.freeze({
				capsuleId: capsule.id,
				sourceQuality: capsule.sourceQuality,
				reason: capsule.reason,
				memoryCoverage: capsule.memoryCoverage,
				requiresReview: capsule.requiresReview,
			}),
		}) as ToolResultMessage;
	}
	return Object.freeze({
		role: "custom" as const,
		customType: "coding-memory-capsule",
		content,
		display: false,
		details: Object.freeze({
			capsuleId: capsule.id,
			startEntryId: capsule.startEntryId,
			endEntryId: capsule.endEntryId,
			sourceQuality: capsule.sourceQuality,
			reason: capsule.reason,
			memoryCoverage: capsule.memoryCoverage,
			requiresReview: capsule.requiresReview,
		}),
		timestamp: "timestamp" in anchor && typeof anchor.timestamp === "number" ? anchor.timestamp : 0,
	});
}

export function composeCapsuleContext(input: {
	readonly branch: SessionBranchIndex;
	readonly messages: readonly AgentMessage[];
	readonly activeCapsules: readonly SessionCapsule[];
}): readonly AgentMessage[] {
	const messageRefs = assertMessageMapping(input.branch, input.messages);
	const capsules = [...input.activeCapsules].sort((left, right) => left.startSequence - right.startSequence || left.id.localeCompare(right.id));
	for (const [index, capsule] of capsules.entries()) {
		assertCoverage(input.branch, capsule);
		assertToolBoundary(input.branch, capsule);
		const previous = capsules[index - 1];
		if (previous && previous.endSequence >= capsule.startSequence) {
			fail("overlapping-capsules", `Active Capsules ${previous.id} and ${capsule.id} overlap`);
		}
	}
	if (capsules.length === 0) return Object.freeze([...input.messages]);

	const capsuleBySequence = new Map<number, SessionCapsule>();
	for (const capsule of capsules) {
		for (let sequence = capsule.startSequence; sequence <= capsule.endSequence; sequence += 1) {
			capsuleBySequence.set(sequence, capsule);
		}
	}
	const inserted = new Set<string>();
	const output: AgentMessage[] = [];
	for (const [messageIndex, entry] of messageRefs.entries()) {
		const capsule = capsuleBySequence.get(entry.sequence);
		if (!capsule) {
			output.push(input.messages[messageIndex]);
			continue;
		}
		if (!inserted.has(capsule.id)) {
			output.push(replacement(capsule, input.messages[messageIndex]));
			inserted.add(capsule.id);
		}
	}
	if (inserted.size !== capsules.length) fail("invalid-coverage", "An active Capsule covers no provider message anchor");
	return Object.freeze(output);
}

export interface CapsuleContextMeasurement {
	readonly rawTokens: number;
	readonly composedTokens: number;
	readonly tokenDelta: number;
	readonly savedTokens: number;
}

function estimatedTotal(
	messages: readonly AgentMessage[],
	estimateMessageTokens: (message: AgentMessage) => number,
): number {
	let total = 0;
	for (const message of messages) {
		const estimate = estimateMessageTokens(message);
		if (!Number.isFinite(estimate) || estimate < 0) {
			throw new TypeError("Context estimator must return a finite non-negative token estimate");
		}
		total += Math.ceil(estimate);
	}
	return total;
}

export function measureCapsuleContext(input: {
	readonly branch: SessionBranchIndex;
	readonly messages: readonly AgentMessage[];
	readonly activeCapsules: readonly SessionCapsule[];
	readonly estimateMessageTokens: (message: AgentMessage) => number;
}): CapsuleContextMeasurement {
	const composed = composeCapsuleContext(input);
	const rawTokens = estimatedTotal(input.messages, input.estimateMessageTokens);
	const composedTokens = estimatedTotal(composed, input.estimateMessageTokens);
	const tokenDelta = composedTokens - rawTokens;
	return Object.freeze({ rawTokens, composedTokens, tokenDelta, savedTokens: -tokenDelta });
}
