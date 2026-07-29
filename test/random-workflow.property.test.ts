import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ExtractionProgress } from "../extensions/coding-memory/domain/extraction-progress.ts";
import type { ExtractionTask } from "../extensions/coding-memory/domain/task-types.ts";
import { MemoryMutationCoordinator, SerialMemoryMutationLock } from "../extensions/coding-memory/management/mutation-coordinator.ts";
import { buildFtsQuery, selectMemories } from "../extensions/coding-memory/retrieval.ts";
import { ScopedMemoryStore } from "../extensions/coding-memory/scoped-memory-store.ts";
import type { ExtractionOperationCommit } from "../extensions/coding-memory/storage/extraction-store.ts";
import { MemoryTaskScheduler } from "../extensions/coding-memory/workflow/task-scheduler.ts";
import { createTestMemoryStore } from "./helpers.ts";

const SEEDS = [3, 17, 99, 0x21c0] as const;
const EVENT_KINDS = [
	"automatic", "manual", "fault", "crash", "retry", "split",
	"capsule-activate", "capsule-deactivate", "emergency", "stale", "cancel", "overlap",
] as const;
type EventKind = typeof EVENT_KINDS[number];
interface ExecutedEvent { readonly kind: EventKind; readonly nonce: number }

function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = Math.imul(state ^ (state >>> 15), 1 | state);
		state ^= state + Math.imul(state ^ (state >>> 7), 61 | state);
		return (state ^ (state >>> 14)) >>> 0;
	};
}

function rawSession(): readonly SessionEntry[] {
	return Object.freeze(Array.from({ length: 48 }, (_, sequence) => Object.freeze({
		type: "custom", id: `raw-${sequence}`, parentId: sequence === 0 ? null : `raw-${sequence - 1}`,
		timestamp: "2026-07-29T00:00:00.000Z", customType: "property-raw", data: { sequence, text: `unchanged-${sequence}` },
	}) as SessionEntry));
}

function nextProgress(previous: ExtractionProgress | undefined): ExtractionProgress {
	const sequence = (previous?.processedThroughSequence ?? -1) + 1;
	return {
		sessionId: "property-session", branchId: "root", processedThroughEntryId: `raw-${sequence}`,
		processedThroughSequence: sequence, unprocessedTurnCount: 0, updatedAt: "2026-07-29T00:00:00.000Z",
	};
}

function identity(nonce: number, mode: "automatic" | "manual-review" = "automatic") {
	return {
		sessionId: "property-session", branchId: "root", startEntryId: `source-${nonce}`, endEntryId: `source-${nonce}`,
		startSequence: nonce, endSequence: nonce, mode, contentFingerprint: `content-${nonce}`, pipelineVersion: "property-v1",
	} as const;
}

function generatedJob(store: ReturnType<typeof createTestMemoryStore>, nonce: number, mode: "automatic" | "manual-review" = "automatic") {
	const job = store.claimExtractionJob(identity(nonce, mode)).job;
	const attempt = store.startExtractionAttempt(job.id, { provider: "property", model: "fixed" });
	store.finishExtractionAttempt(attempt.id, { status: "llm-succeeded" });
	return store.saveGeneratedExtractionProposals(job.id, []);
}

function operation(nonce: number, resultKind: "active" | "candidate", artifactId: string): ExtractionOperationCommit {
	return {
		operationId: `operation-${nonce}`, proposalIndex: 0, proposalFingerprint: `proposal-${nonce}`,
		operationType: "create", resultKind, artifactId, evidenceEntryIds: [`source-${nonce}`],
	};
}

function task(id: string, startSequence: number, endSequence: number): ExtractionTask {
	return {
		id, type: "extraction", status: "queued", mode: "automatic", trigger: "periodic",
		range: {
			sessionId: "property-session", branchId: "root", startEntryId: `raw-${startSequence}`,
			endEntryId: `raw-${endSequence}`, startSequence, endSequence,
		},
	};
}

function failure(seed: number, step: number, prefix: readonly ExecutedEvent[], error: unknown): Error {
	return new Error(`random workflow failure seed=${seed} step=${step} prefix=${JSON.stringify(prefix)} cause=${error instanceof Error ? error.message : String(error)}`);
}

test("fixed-seed durable workflow sequences preserve global Memory invariants", async () => {
	const covered = new Set<EventKind>();
	for (const seed of SEEDS) {
		const random = prng(seed);
		const store = createTestMemoryStore();
		const scoped = new ScopedMemoryStore({ project: store });
		let changeId = 0;
		const coordinator = new MemoryMutationCoordinator({
			store: scoped, lock: new SerialMemoryMutationLock(),
			createChangeSetId: () => `changeset-${seed}-${++changeId}`,
			createOperationId: () => `managed-${seed}-${changeId}`,
		});
		const entries = rawSession();
		const rawSnapshot = JSON.stringify(entries);
		const prefix: ExecutedEvent[] = [];
		let nonce = seed * 1_000;
		let eventOrder: EventKind[] = [];
		try {
			for (let step = 0; step < EVENT_KINDS.length * 3; step += 1) {
				if (step % EVENT_KINDS.length === 0) {
					eventOrder = [...EVENT_KINDS];
					for (let index = eventOrder.length - 1; index > 0; index -= 1) {
						const swapIndex = random() % (index + 1);
						[eventOrder[index], eventOrder[swapIndex]] = [eventOrder[swapIndex]!, eventOrder[index]!];
					}
				}
				const kind = eventOrder[step % EVENT_KINDS.length]!;
				const event = { kind, nonce: nonce++ } as const;
				prefix.push(event);
				covered.add(kind);
				const beforeProgress = store.getExtractionProgress("property-session", "root");
				if (kind === "automatic" || kind === "manual") {
					const manual = kind === "manual";
					const job = generatedJob(store, event.nonce, manual ? "manual-review" : "automatic");
					const artifactId = `${manual ? "candidate" : "memory"}-${event.nonce}`;
					const content = `${manual ? "candidate-secret" : "active-memory"}-${event.nonce}`;
					store.commitExtractionResult({
						jobId: job.id, progress: nextProgress(beforeProgress),
						operations: [operation(event.nonce, manual ? "candidate" : "active", artifactId)],
						effects: manual ? [{
							kind: "candidate-add", artifactId,
							operation: { action: "create", type: "workflow", scope: "project", content, evidenceEntryIds: [`source-${event.nonce}`], confidence: 0.9, rationale: "property" },
							preview: { type: "workflow", scope: "project", content }, sourceSessionId: "property-session",
							expiresAt: "2026-08-29T00:00:00.000Z", evidence: [{ entryId: `source-${event.nonce}`, excerpt: "bounded" }],
						}] : [{
							kind: "active-create", artifactId,
							operation: { action: "create", type: "workflow", scope: "project", content, evidenceEntryIds: [`source-${event.nonce}`], confidence: 0.95, rationale: "property" },
							sourceSessionId: "property-session", sourceEntryId: `source-${event.nonce}`,
						}],
					});
					store.commitExtractionResult({ jobId: job.id, progress: nextProgress(beforeProgress), operations: [operation(event.nonce, manual ? "candidate" : "active", artifactId)], effects: [] });
				} else if (kind === "fault") {
					const job = generatedJob(store, event.nonce);
					assert.throws(() => store.commitExtractionResult({
						jobId: job.id, progress: nextProgress(beforeProgress),
						operations: [operation(event.nonce, "active", `fault-${event.nonce}`)],
						effects: [{ kind: "active-create", artifactId: `fault-${event.nonce}`,
							operation: { action: "create", type: "workflow", scope: "project", content: "must-roll-back", evidenceEntryIds: [`source-${event.nonce}`], confidence: 0.9, rationale: "fault" },
							sourceSessionId: "property-session" }],
						beforeCommitStep: (point) => { if (point === "effects") throw new Error("injected crash"); },
					}), /injected crash/u);
					assert.equal(store.getMemory(`fault-${event.nonce}`), undefined);
				} else if (kind === "crash") {
					const job = store.claimExtractionJob(identity(event.nonce)).job;
					store.startExtractionAttempt(job.id);
					store.interruptIncompleteExtractionJob(job.id, "simulated restart");
					assert.equal(store.listExtractionAttempts(job.id)[0]?.status, "interrupted");
				} else if (kind === "retry") {
					const job = store.claimExtractionJob(identity(event.nonce)).job;
					const first = store.startExtractionAttempt(job.id);
					store.finishExtractionAttempt(first.id, { status: "failed", errorCategory: "provider", redactedError: "transient" });
					const second = store.startExtractionAttempt(job.id);
					store.finishExtractionAttempt(second.id, { status: "llm-succeeded" });
					store.saveGeneratedExtractionProposals(job.id, []);
					store.commitExtractionResult({ jobId: job.id, progress: nextProgress(beforeProgress), operations: [], effects: [] });
				} else if (kind === "split") {
					for (let child = 0; child < 2; child += 1) {
						const childNonce = event.nonce * 10 + child;
						const childJob = generatedJob(store, childNonce);
						const current = store.getExtractionProgress("property-session", "root");
						store.commitExtractionResult({ jobId: childJob.id, progress: nextProgress(current), operations: [], effects: [] });
					}
				} else if (kind === "capsule-activate" || kind === "emergency") {
					const cursor = store.getExtractionProgress("property-session", "root")?.processedThroughSequence ?? -1;
					if (cursor >= 0) {
						const emergency = kind === "emergency";
						const id = `${emergency ? "emergency" : "normal"}-${event.nonce}`;
						store.createCapsule({
							id, sessionId: "property-session", branchId: "root", mode: cursor === 0 ? "entry" : "range", reason: emergency ? "emergency" : "normal",
							sourceQuality: "raw", memoryCoverage: emergency ? "pending" : "complete", startEntryId: "raw-0", endEntryId: `raw-${cursor}`,
							startSequence: 0, endSequence: cursor, content: `summary-${event.nonce}`, contentFingerprint: `capsule-fp-${event.nonce}`,
							pipelineVersion: "property-v1", inputEstimatedTokens: 100, outputEstimatedTokens: 10, requiresReview: emergency,
							coverage: Array.from({ length: cursor + 1 }, (_, sequence) => ({ entryId: `raw-${sequence}`, sequence })),
							sources: [{ kind: "direct-entry", entryId: "raw-0", sequence: 0 }],
						});
						store.activateCapsule(id, "system", "property activation");
						assert.deepEqual(store.getExtractionProgress("property-session", "root"), beforeProgress);
					}
				} else if (kind === "capsule-deactivate") {
					const active = store.listActiveCapsules("property-session", "root")[0];
					if (active) store.deactivateCapsule(active.id, "user", "property deactivation");
				} else if (kind === "stale") {
					const memory = store.listMemories("active")[0] ?? store.addMemory({ type: "workflow", content: "stale-base", source: {} });
					const draft = coordinator.createDraft([{ kind: "edit-memory", scope: "project", memoryId: memory.id, content: `draft-${event.nonce}` }], "manual-ui");
					coordinator.requestConfirmation(draft.id, "manual-ui");
					store.editMemory(memory.id, `concurrent-${event.nonce}`);
					assert.equal((await coordinator.commit(draft.id, { level: "normal", actor: "user" })).status, "stale");
				} else if (kind === "cancel") {
					const scheduler = new MemoryTaskScheduler(async (current, control) => {
						await new Promise<void>((_resolve, reject) => control.signal.addEventListener("abort", () => reject(control.signal.reason), { once: true }));
						return { taskId: current.id, status: "completed" };
					});
					const pending = scheduler.enqueue(task(`cancel-${event.nonce}`, 0, 1));
					await Promise.resolve();
					scheduler.cancel(`cancel-${event.nonce}`);
					assert.equal((await pending).status, "cancelled");
					await scheduler.shutdown();
				} else if (kind === "overlap") {
					const scheduler = new MemoryTaskScheduler(async (current) => ({ taskId: current.id, status: "completed" }));
					const results = await Promise.all([
						scheduler.enqueue(task(`overlap-a-${event.nonce}`, 0, 3)),
						scheduler.enqueue(task(`overlap-b-${event.nonce}`, 2, 5)),
					]);
					assert.equal(results.every((result) => result.status === "completed"), true);
					await scheduler.shutdown();
				}

				const current = store.getExtractionProgress("property-session", "root");
				assert.equal((current?.processedThroughSequence ?? -1) >= (beforeProgress?.processedThroughSequence ?? -1), true);
				for (const capsule of store.listCapsules()) {
					if (capsule.reason === "normal") assert.equal(capsule.endSequence <= (current?.processedThroughSequence ?? -1), true);
				}
				const candidates = store.listPendingCandidates();
				for (const candidate of candidates) {
					assert.equal(store.getMemory(candidate.id), undefined);
					const query = buildFtsQuery(candidate.content);
					const selected = selectMemories({ memories: store.listActiveMemories(), ftsMatches: query ? store.searchFts(query) : [], prompt: candidate.content });
					assert.equal(selected.items.some((item) => item.memory.content === candidate.content), false);
				}
				const operations = store.listExtractionOperations();
				assert.equal(new Set(operations.map((item) => item.operationId)).size, operations.length);
				assert.equal(JSON.stringify(entries), rawSnapshot);
			}
		} catch (error) {
			throw failure(seed, prefix.length - 1, prefix, error);
		} finally {
			store.close();
		}
	}
	assert.deepEqual([...covered].sort(), [...EVENT_KINDS].sort());
});
