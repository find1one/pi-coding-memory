import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	buildHistoryResultSnapshot,
	buildHistoryResultRecoveryDraft,
	HistoryResultRecoveryError,
	resolveHistoryResultRecovery,
	type HistoryResultRecoverySource,
} from "../extensions/coding-memory/extraction/history-result-recovery.ts";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import {
	migrateToVersionEight,
	migrateToVersionNine,
	migrateToVersionSeven,
	migrateToVersionTen,
} from "../extensions/coding-memory/storage/migrations.ts";
import { extractionProposalFingerprint } from "../extensions/coding-memory/storage/extraction-store.ts";
import { createHistoryResultFixture } from "./helpers.ts";

const fixtureSql = readFileSync(new URL("./fixtures/schema-v6-populated.sql", import.meta.url), "utf8");

function assertRecoveryError(code: string, operation: () => unknown): HistoryResultRecoveryError {
	let received: unknown;
	try {
		operation();
	} catch (error) {
		received = error;
	}
	assert.equal(received instanceof HistoryResultRecoveryError, true);
	assert.equal((received as HistoryResultRecoveryError).code, code);
	return received as HistoryResultRecoveryError;
}

test("project-state Ignore becomes an immutable direct Candidate draft", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create",
			type: "project_state",
			scope: "project",
			content: "Nebula uses FastAPI",
			evidenceEntryIds: ["entry-1"],
			confidence: 0.9,
			rationale: "project state",
		},
	});
	t.after(value.close);

	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const draft = buildHistoryResultRecoveryDraft(source, {});

	assert.equal(source.sessionId, "session-history-recovery");
	assert.deepEqual(draft, {
		jobId: value.jobId,
		operationId: value.operationId,
		proposalFingerprint: value.proposalFingerprint,
		content: "Nebula uses FastAPI",
		type: "project_state",
		scope: "project",
		rationale: "Recovered by user from Ignored project-state result",
	});
	assert.equal(Object.isFrozen(source), true);
	assert.equal(Object.isFrozen(source.proposal), true);
	assert.equal(Object.isFrozen(draft), true);
	assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(source, { content: "override" }));
});

test("history recovery snapshots cover only immutable safe source state", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Nebula uses FastAPI",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "project state",
		},
	});
	t.after(value.close);
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const snapshot = buildHistoryResultSnapshot(source);
	assert.equal(snapshot.artifactKind, "history-result");
	assert.equal(snapshot.artifactId, `history-result:${value.jobId}:${value.operationId}`);
	assert.match(snapshot.hash, /^[a-f0-9]{64}$/u);
	assert.equal(Object.isFrozen(snapshot.value), true);
	assert.equal(JSON.stringify(snapshot).includes("entry-1"), false);
	assert.notEqual(snapshot.hash, buildHistoryResultSnapshot({ ...source, recoverability: "rebuild-candidate" }).hash);
});

test("draft builder rejects forged direct, cross-family, and arbitrary decision sources", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Trusted state",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const forged = [
		{ ...source, resultKind: "rejected", decisionCode: "invalid-source" },
		{ ...source, decisionCode: "llm-ignore" },
		{ ...source, recoverability: "rebuild-candidate", decisionCode: "invalid-source" },
		{ ...source, resultKind: "rejected", recoverability: "rebuild-candidate", decisionCode: "target-not-found" },
		{ ...source, resultKind: "rejected", recoverability: "rebuild-candidate", decisionCode: "invalid-type" },
	] as unknown as HistoryResultRecoverySource[];
	for (const item of forged) {
		assertRecoveryError("not-recoverable", () => buildHistoryResultRecoveryDraft(item, {
			content: "Safe edit", type: "workflow", scope: "project",
		}));
	}

	const token = "sk-123456789012345678901234";
	const arbitrary = { ...source, decisionCode: token } as unknown as HistoryResultRecoverySource;
	const error = assertRecoveryError("not-recoverable", () => buildHistoryResultRecoveryDraft(arbitrary, {}));
	assert.equal(error.message.includes(token), false);
	assert.equal(JSON.stringify(error).includes(token), false);

	const inconsistentBlank = {
		...source,
		resultKind: "rejected",
		decisionCode: "invalid-source",
		recoverability: "blank-candidate",
	} as unknown as HistoryResultRecoverySource;
	assertRecoveryError("not-recoverable", () => buildHistoryResultRecoveryDraft(inconsistentBlank, {
		content: "Safe edit", type: "workflow", scope: "project",
	}));
});

test("Rejected rebuild requires explicit safe fields and never carries authority", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "target-not-found",
		proposal: {
			action: "supersede",
			targetMemoryId: "memory-old",
			content: "Replacement workflow",
			evidenceEntryIds: ["entry-1"],
			rationale: "target missing",
		},
	});
	t.after(value.close);
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "target-not-found", evidenceEntryIds: ["entry-1"],
		}), value.operationId);
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);

	assert.equal(source.recoverability, "rebuild-candidate");
	assert.equal("targetMemoryId" in (source.proposal ?? {}), false);
	assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(source, {}));
	const draft = buildHistoryResultRecoveryDraft(source, {
		content: " Replacement workflow ",
		type: "workflow",
		scope: "project",
	});

	assert.equal(draft.content, "Replacement workflow");
	assert.equal("targetMemoryId" in draft, false);
	assert.equal("evidenceEntryIds" in draft, false);
	assert.equal("confidence" in draft, false);
	assert.equal("branch" in draft, false);
});

test("canonical target-only target-not-found results open a blank authority-free Candidate", (t) => {
	for (const action of ["reinforce", "supersede"] as const) {
		const targetMemoryId = `private-${action}-target`;
		const value = createHistoryResultFixture({
			resultKind: "rejected",
			decisionCode: "target-not-found",
			proposal: { action, targetMemoryId, evidenceEntryIds: ["entry-1"] },
		});
		t.after(value.close);
		const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);

		assert.equal(source.recoverability, "blank-candidate");
		assert.deepEqual(source.proposal, { action });
		assert.equal(JSON.stringify(source).includes(targetMemoryId), false);
		assert.equal("evidenceEntryIds" in (source.proposal ?? {}), false);
		const draft = buildHistoryResultRecoveryDraft(source, {
			content: "Replacement workflow",
			type: "workflow",
			scope: "project",
		});
		assert.deepEqual(draft, {
			jobId: value.jobId,
			operationId: value.operationId,
			proposalFingerprint: value.proposalFingerprint,
			content: "Replacement workflow",
			type: "workflow",
			scope: "project",
			rationale: "Recovered by user from Rejected target-not-found result",
		});
		assert.equal("targetMemoryId" in draft, false);
		assert.equal("evidenceEntryIds" in draft, false);
		const db = (value.project as unknown as { db: DatabaseSync }).db;
		db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
			.run(extractionProposalFingerprint({
				kind: "rejected", proposalIndex: 0, code: "target-not-found", evidenceEntryIds: ["entry-1"],
			}), value.operationId);
		assertRecoveryError("stale", () =>
			resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
	}
});

test("blank recovery requires all safe fields and secret failures never echo the token", (t) => {
	const token = "sk-123456789012345678901234";
	const value = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "secret-detected",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: `unsafe ${token}`,
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "unsafe",
		},
	});
	t.after(value.close);
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);

	assert.equal(source.recoverability, "blank-candidate");
	assert.equal(source.proposal, undefined);
	assert.equal(JSON.stringify(source).includes(token), false);
	assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(source, {
		content: "Safe replacement",
		type: "workflow",
	}));
	const error = assertRecoveryError("secret-detected", () => buildHistoryResultRecoveryDraft(source, {
		content: `unsafe ${token}`,
		type: "workflow",
		scope: "global",
	}));
	assert.equal(error.message.includes(token), false);
	assert.equal(JSON.stringify(error).includes(token), false);
	assert.deepEqual(buildHistoryResultRecoveryDraft(source, {
		content: "Safe replacement",
		type: "workflow",
		scope: "global",
	}), {
		jobId: value.jobId,
		operationId: value.operationId,
		proposalFingerprint: value.proposalFingerprint,
		content: "Safe replacement",
		type: "workflow",
		scope: "global",
		rationale: "Recovered by user from Rejected secret-detected result",
	});
});

test("recovery content accepts 2000 Unicode code points and rejects 2001 without echoing content", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "rejected",
		decisionCode: "invalid-source",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: "rebuild",
			evidenceEntryIds: ["missing"], confidence: 0.9, rationale: "source",
		},
	});
	t.after(value.close);
	const source = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const exact = "😀".repeat(2_000);
	const oversized = `${exact}😀`;

	assert.equal(buildHistoryResultRecoveryDraft(source, {
		content: exact, type: "workflow", scope: "project",
	}).content, exact);
	const error = assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(source, {
		content: oversized, type: "workflow", scope: "project",
	}));
	assert.equal(error.message.includes(oversized), false);
});

test("direct recovery enforces the same Unicode content bound", (t) => {
	const exact = "界".repeat(2_000);
	const oversized = `${exact}界`;
	const values = [exact, oversized].map((content) => createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content,
			evidenceEntryIds: ["entry-1"],
			confidence: 0.9, rationale: "state",
		},
	}));
	for (const value of values) t.after(value.close);

	const exactSource = resolveHistoryResultRecovery(values[0]!.store, values[0]!.jobId, values[0]!.operationId);
	assert.equal(buildHistoryResultRecoveryDraft(exactSource, {}).content, exact);
	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(values[1]!.store, values[1]!.jobId, values[1]!.operationId));
	const oversizedSource = {
		...exactSource,
		proposal: { ...exactSource.proposal!, content: oversized },
	};
	const error = assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(oversizedSource, {}));
	assert.equal(error.message.includes(oversized), false);
});

test("real legacy v10 ignored and rejected Policy fingerprints remain conservatively rebuildable", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-memory-history-v10-"));
	const databasePath = join(directory, "memory.sqlite3");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const ignoredProposal = {
		action: "create",
		type: "project_state",
		scope: "project",
		content: "Legacy state",
		evidenceEntryIds: ["entry-1"],
		confidence: 0.9,
		rationale: "legacy",
	};
	const rejectedProposal = {
		action: "create",
		type: "workflow",
		scope: "project",
		content: "Legacy invalid source",
		evidenceEntryIds: ["missing-entry"],
		confidence: 0.9,
		rationale: "legacy rejected",
	};
	const ignoredFingerprint = extractionProposalFingerprint({
		kind: "ignored", proposalIndex: 0, reason: "project-state",
	});
	const rejectedFingerprint = extractionProposalFingerprint({
		kind: "rejected", proposalIndex: 1, code: "invalid-source", evidenceEntryIds: [],
	});
	const legacy = new DatabaseSync(databasePath);
	legacy.exec(fixtureSql);
	migrateToVersionSeven(legacy);
	migrateToVersionEight(legacy);
	migrateToVersionNine(legacy);
	migrateToVersionTen(legacy);
	legacy.prepare(`
		INSERT INTO extraction_jobs (
			id, extraction_key, session_id, branch_id, start_entry_id, end_entry_id,
			start_sequence, end_sequence, mode, content_fingerprint, pipeline_version,
			status, normalized_proposals_json, created_at, updated_at, generated_at, committed_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?)
	`).run(
		"legacy-history-job", "legacy-history-key", "legacy-session", "root", "entry-1", "entry-1",
		0, 0, "automatic", "legacy-history", "memory-v2", JSON.stringify([ignoredProposal, rejectedProposal]),
		"2026-07-29T00:00:00.000Z", "2026-07-29T00:00:00.000Z",
		"2026-07-29T00:00:00.000Z", "2026-07-29T00:00:00.000Z",
	);
	legacy.prepare(`
		INSERT INTO memory_operations (
			operation_id, job_id, proposal_index, proposal_fingerprint, operation_type,
			result_kind, artifact_id, evidence_entry_ids_json, created_at
		) VALUES (?, ?, 0, ?, 'ignore', 'ignored', NULL, '[]', ?)
	`).run("legacy-history-ignored", "legacy-history-job", ignoredFingerprint, "2026-07-29T00:00:00.000Z");
	legacy.prepare(`
		INSERT INTO memory_operations (
			operation_id, job_id, proposal_index, proposal_fingerprint, operation_type,
			result_kind, artifact_id, evidence_entry_ids_json, created_at
		) VALUES (?, ?, 1, ?, 'ignore', 'rejected', NULL, '[]', ?)
	`).run("legacy-history-rejected", "legacy-history-job", rejectedFingerprint, "2026-07-29T00:00:00.000Z");
	legacy.close();

	const project = new MemoryStore("/workspace/example", { databasePath });
	t.after(() => project.close());
	const store = new ScopedMemoryStore({ project });
	const ignoredSource = resolveHistoryResultRecovery(store, "legacy-history-job", "legacy-history-ignored");
	const rejectedSource = resolveHistoryResultRecovery(store, "legacy-history-job", "legacy-history-rejected");

	for (const source of [ignoredSource, rejectedSource]) {
		assert.equal(source.decisionCode, undefined);
		assert.equal(source.recoverability, "rebuild-candidate");
		assertRecoveryError("invalid-edits", () => buildHistoryResultRecoveryDraft(source, {}));
	}
});

test("nullable legacy fingerprints with incompatible semantics fail stale", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "State",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET decision_code = NULL, proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "ignored", proposalIndex: 0, reason: "llm-ignore",
		}), value.operationId);

	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
});

test("Task1-era v11 decision codes accept only their exact historical Policy fingerprint", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "Task1 state",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "ignored", proposalIndex: 0, reason: "project-state",
		}), value.operationId);
	assert.equal(
		resolveHistoryResultRecovery(value.store, value.jobId, value.operationId).recoverability,
		"rebuild-candidate",
	);

	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "ignored", proposalIndex: 0, reason: "llm-ignore",
		}), value.operationId);
	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
});

test("canonical and historical ignored records require exact normalized decision semantics", (t) => {
	const cases = [
		{
			name: "canonical llm-ignore create mismatch",
			decisionCode: "llm-ignore" as const,
			proposal: {
				action: "create", type: "workflow", scope: "project", content: "Workflow",
				evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "workflow",
			},
		},
		{
			name: "Task1-v11 empty evidence",
			decisionCode: "project-state" as const,
			proposal: {
				action: "create", type: "project_state", scope: "project", content: "State",
				evidenceEntryIds: [], confidence: 0.9, rationale: "state",
			},
		},
	];
	for (const item of cases) {
		const value = createHistoryResultFixture({
			resultKind: "ignored", decisionCode: item.decisionCode, proposal: item.proposal,
		});
		t.after(value.close);
		assertRecoveryError("stale", () =>
			resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
	}

	const nullable = createHistoryResultFixture({
		resultKind: "ignored", decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "State",
			evidenceEntryIds: [], confidence: 0.9, rationale: "state",
		},
	});
	t.after(nullable.close);
	const db = (nullable.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET decision_code = NULL, proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "ignored", proposalIndex: 0, reason: "project-state",
		}), nullable.operationId);
	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(nullable.store, nullable.jobId, nullable.operationId));

	const actionMismatch = createHistoryResultFixture({
		resultKind: "ignored", decisionCode: "project-state",
		proposal: { action: "ignore", reason: "not durable", evidenceEntryIds: ["entry-1"] },
	});
	t.after(actionMismatch.close);
	const mismatchDb = (actionMismatch.project as unknown as { db: DatabaseSync }).db;
	mismatchDb.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "ignored", proposalIndex: 0, reason: "project-state",
		}), actionMismatch.operationId);
	assertRecoveryError("stale", () => resolveHistoryResultRecovery(
		actionMismatch.store, actionMismatch.jobId, actionMismatch.operationId,
	));
});

test("historical rejected validation preserves Policy precedence and filters evidence authority", (t) => {
	const secret = "sk-123456789012345678901234";
	const precedence = createHistoryResultFixture({
		resultKind: "rejected", decisionCode: "invalid-source",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: `unsafe ${secret}`,
			evidenceEntryIds: ["missing"], confidence: 0.9, rationale: "source before secret",
		},
	});
	t.after(precedence.close);
	const precedenceDb = (precedence.project as unknown as { db: DatabaseSync }).db;
	precedenceDb.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "invalid-source", evidenceEntryIds: [],
		}), precedence.operationId);
	const precedenceSource = resolveHistoryResultRecovery(precedence.store, precedence.jobId, precedence.operationId);
	assert.equal(precedenceSource.recoverability, "blank-candidate");
	assert.equal(JSON.stringify(precedenceSource).includes(secret), false);

	const secretValue = createHistoryResultFixture({
		resultKind: "rejected", decisionCode: "secret-detected",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: `unsafe ${secret}`,
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "secret",
		},
	});
	t.after(secretValue.close);
	const secretDb = (secretValue.project as unknown as { db: DatabaseSync }).db;
	secretDb.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "secret-detected", evidenceEntryIds: ["entry-1"],
		}), secretValue.operationId);
	const secretSource = resolveHistoryResultRecovery(secretValue.store, secretValue.jobId, secretValue.operationId);
	assert.equal(secretSource.recoverability, "blank-candidate");
	assert.equal(secretSource.proposal, undefined);
	assert.equal(JSON.stringify(secretSource).includes(secret), false);

	secretDb.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "invalid-source", evidenceEntryIds: ["entry-1"],
		}), secretValue.operationId);
	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(secretValue.store, secretValue.jobId, secretValue.operationId));

	const invalidScope = createHistoryResultFixture({
		resultKind: "rejected", decisionCode: "invalid-scope",
		proposal: {
			action: "create", type: "workflow", scope: "team", content: "Scoped workflow",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "scope",
		},
	});
	t.after(invalidScope.close);
	const scopeDb = (invalidScope.project as unknown as { db: DatabaseSync }).db;
	scopeDb.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run(extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "invalid-scope", evidenceEntryIds: ["entry-1"],
		}), invalidScope.operationId);
	assert.equal(resolveHistoryResultRecovery(
		invalidScope.store, invalidScope.jobId, invalidScope.operationId,
	).recoverability, "rebuild-candidate");

	const filtered = createHistoryResultFixture({
		resultKind: "rejected", decisionCode: "invalid-source",
		proposal: {
			action: "create", type: "workflow", scope: "project", content: "Filtered evidence",
			evidenceEntryIds: ["entry-1", "missing"], confidence: 0.9, rationale: "source",
		},
	});
	t.after(filtered.close);
	const filteredDb = (filtered.project as unknown as { db: DatabaseSync }).db;
	filteredDb.prepare("UPDATE memory_operations SET evidence_entry_ids_json = ?, proposal_fingerprint = ? WHERE operation_id = ?")
		.run(JSON.stringify(["entry-1"]), extractionProposalFingerprint({
			kind: "rejected", proposalIndex: 0, code: "invalid-source", evidenceEntryIds: ["entry-1"],
		}), filtered.operationId);
	const filteredSource = resolveHistoryResultRecovery(filtered.store, filtered.jobId, filtered.operationId);
	assert.equal(filteredSource.recoverability, "rebuild-candidate");
	assert.equal("evidenceEntryIds" in (filteredSource.proposal ?? {}), false);
});

test("confirmed Skip cannot pass the trusted recovery boundary", (t) => {
	const project = new MemoryStore("/workspace/example", { databasePath: ":memory:" });
	t.after(() => project.close());
	const job = project.commitConfirmedSkip({
		identity: {
			sessionId: "skip-session", branchId: "root", startEntryId: "entry-1", endEntryId: "entry-1",
			startSequence: 0, endSequence: 0,
		},
		progress: {
			sessionId: "skip-session", branchId: "root", processedThroughEntryId: "entry-1",
			processedThroughSequence: 0, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
		},
	});
	const operationId = project.listExtractionOperations(job.id)[0]!.operationId;
	assertRecoveryError("source-missing", () =>
		resolveHistoryResultRecovery(new ScopedMemoryStore({ project }), job.id, operationId));
});

test("resolution reports missing and non-recoverable sources without mutation", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "State",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	assertRecoveryError("source-missing", () =>
		resolveHistoryResultRecovery(value.store, "missing-job", value.operationId));
	assertRecoveryError("source-missing", () =>
		resolveHistoryResultRecovery(value.store, value.jobId, "missing-operation"));

	const record = value.store.getTrustedExtractionHistoryRecoveryRecord(value.jobId, value.operationId)!;
	const notRecoverableStore = {
		getTrustedExtractionHistoryRecoveryRecord: () => ({
			...record,
			operation: { ...record.operation, resultKind: "active" as const, decisionCode: undefined },
		}),
	};
	assertRecoveryError("not-recoverable", () =>
		resolveHistoryResultRecovery(notRecoverableStore, value.jobId, value.operationId));
	assert.equal(value.project.listPendingCandidates().length, 0);
	assert.equal(value.project.listMemories().length, 0);
});

test("missing and out-of-range original proposals fail closed", (t) => {
	const values = [
		createHistoryResultFixture({
			resultKind: "ignored", decisionCode: "project-state",
			proposal: { action: "create", type: "project_state", scope: "project", content: "State", evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state" },
		}),
		createHistoryResultFixture({
			resultKind: "ignored", decisionCode: "project-state",
			proposal: { action: "create", type: "project_state", scope: "project", content: "State", evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state" },
		}),
	];
	for (const value of values) t.after(value.close);
	const missingDb = (values[0]!.project as unknown as { db: DatabaseSync }).db;
	missingDb.prepare("UPDATE extraction_jobs SET normalized_proposals_json = '[]' WHERE id = ?").run(values[0]!.jobId);
	assertRecoveryError("source-missing", () =>
		resolveHistoryResultRecovery(values[0]!.store, values[0]!.jobId, values[0]!.operationId));

	const outOfRangeDb = (values[1]!.project as unknown as { db: DatabaseSync }).db;
	outOfRangeDb.prepare("UPDATE memory_operations SET proposal_index = 7 WHERE operation_id = ?").run(values[1]!.operationId);
	assertRecoveryError("source-missing", () =>
		resolveHistoryResultRecovery(values[1]!.store, values[1]!.jobId, values[1]!.operationId));
});

test("initial proposal fingerprint mismatch fails stale without echoing proposal content", (t) => {
	const content = "sensitive-but-not-a-secret mismatch source";
	const value = createHistoryResultFixture({
		resultKind: "ignored", decisionCode: "project-state",
		proposal: { action: "create", type: "project_state", scope: "project", content, evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state" },
	});
	t.after(value.close);
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run("mismatched-fingerprint", value.operationId);

	const error = assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
	assert.equal(error.message.includes(content), false);
});

test("re-resolution rejects proposal fingerprint drift as stale", (t) => {
	const value = createHistoryResultFixture({
		resultKind: "ignored",
		decisionCode: "project-state",
		proposal: {
			action: "create", type: "project_state", scope: "project", content: "State",
			evidenceEntryIds: ["entry-1"], confidence: 0.9, rationale: "state",
		},
	});
	t.after(value.close);
	const before = resolveHistoryResultRecovery(value.store, value.jobId, value.operationId);
	const db = (value.project as unknown as { db: DatabaseSync }).db;
	db.prepare("UPDATE memory_operations SET proposal_fingerprint = ? WHERE operation_id = ?")
		.run("changed-fingerprint", value.operationId);
	assertRecoveryError("stale", () =>
		resolveHistoryResultRecovery(value.store, value.jobId, value.operationId));
	assert.equal(before.proposalFingerprint, value.proposalFingerprint);
});
