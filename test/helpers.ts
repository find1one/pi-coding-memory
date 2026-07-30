import {
	MemoryStore,
	type MemoryRecord,
	type MemoryScope,
} from "../extensions/coding-memory/memory-store.ts";
import type { MemoryDecisionCode } from "../extensions/coding-memory/domain/memory-decision.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import { extractionProposalFingerprint } from "../extensions/coding-memory/storage/extraction-store.ts";

let idSequence = 0;

export function createTestMemoryStore(scope: MemoryScope = "project"): MemoryStore {
	idSequence = 0;
	return new MemoryStore("/workspace/example", {
		databasePath: ":memory:",
		scope,
		now: () => new Date("2026-07-29T00:00:00.000Z"),
		createId: (prefix) => `${prefix}_${++idSequence}`,
	});
}

export function createHistoryResultFixture(input: {
	resultKind: "ignored" | "rejected";
	decisionCode?: MemoryDecisionCode;
	proposal: Readonly<Record<string, unknown>>;
}) {
	const project = createTestMemoryStore();
	const store = new ScopedMemoryStore({ project });
	const job = project.claimExtractionJob({
		sessionId: "session-history-recovery",
		branchId: "root",
		startEntryId: "entry-1",
		endEntryId: "entry-1",
		startSequence: 0,
		endSequence: 0,
		mode: "automatic",
		contentFingerprint: "history-recovery",
		pipelineVersion: "memory-v2",
	}).job;
	const attempt = project.startExtractionAttempt(job.id);
	project.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
	project.saveGeneratedExtractionProposals(job.id, [input.proposal]);
	const proposalFingerprint = extractionProposalFingerprint(input.proposal);
	const operationId = "operation-history-recovery";
	const proposalEvidence = Array.isArray(input.proposal.evidenceEntryIds)
		? input.proposal.evidenceEntryIds.filter((value): value is string => typeof value === "string")
		: [];
	const operationEvidence = input.resultKind === "rejected" && input.decisionCode !== "invalid-source"
		? proposalEvidence
		: [];
	project.commitExtractionJob({
		jobId: job.id,
		progress: {
			sessionId: job.sessionId,
			branchId: job.branchId,
			processedThroughEntryId: job.endEntryId,
			processedThroughSequence: job.endSequence,
			unprocessedTurnCount: 0,
			updatedAt: "2026-07-29T00:00:00.000Z",
		},
		operations: [{
			operationId,
			proposalIndex: 0,
			proposalFingerprint,
			operationType: "ignore",
			resultKind: input.resultKind,
			decisionCode: input.decisionCode,
			evidenceEntryIds: operationEvidence,
		}],
	});
	return {
		project,
		store,
		jobId: job.id,
		operationId,
		proposalFingerprint,
		close: () => project.close(),
	};
}

export function memoryFixture(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
	return {
		id: "mem_fixture",
		type: "technical_constraint",
		content: "Use pnpm for this repository",
		status: "active",
		pinned: false,
		repositoryPath: "/workspace/example",
		createdBy: "user",
		createdAt: "2026-07-29T00:00:00.000Z",
		updatedAt: "2026-07-29T00:00:00.000Z",
		keywords: ["pnpm"],
		scope: "project",
		...overrides,
	};
}
