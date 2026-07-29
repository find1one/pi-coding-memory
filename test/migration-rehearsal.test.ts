import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MemoryStore } from "../extensions/coding-memory/memory-store.ts";
import { buildFtsQuery, selectMemories } from "../extensions/coding-memory/retrieval.ts";

const fixtureSql = readFileSync(new URL("./fixtures/schema-v6-populated.sql", import.meta.url), "utf8");

function count(db: DatabaseSync, table: string): number {
	return (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
}

test("the populated synthetic v6 fixture upgrades through v10 without loss or invented lineage", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-memory-migration-rehearsal-"));
	const databasePath = join(directory, "memory.sqlite3");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const legacy = new DatabaseSync(databasePath);
	legacy.exec(fixtureSql);
	assert.equal((legacy.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 6);
	assert.deepEqual([count(legacy, "memories"), count(legacy, "memory_candidates"), count(legacy, "memory_candidate_occurrences"), count(legacy, "memory_candidate_reviews")], [2, 2, 2, 1]);
	legacy.close();

	let store = new MemoryStore("/workspace/example", { databasePath });
	assert.equal(store.getSchemaVersion(), 10);
	assert.equal(store.getMemory("mem-active")?.content, "Run pnpm test before every release");
	assert.equal(store.getMemory("mem-disabled")?.status, "disabled");
	assert.deepEqual(store.getMemory("mem-active")?.keywords, ["pnpm", "release"]);
	assert.deepEqual(store.listPendingCandidates().map((candidate) => candidate.id), ["cand-pending"]);
	assert.equal(store.getMemoryCandidate("cand-accepted")?.acceptedMemoryId, "mem-active");
	assert.equal(store.getExtractionRun("run-accepted")?.turnFingerprint, "legacy-fingerprint-accepted");
	const query = buildFtsQuery("pnpm release");
	const selected = selectMemories({
		memories: store.listActiveMemories(), ftsMatches: store.searchFts(query), prompt: "pnpm release",
	});
	assert.deepEqual(selected.items.map((item) => item.memory.id), ["mem-active"]);
	assert.equal(selected.items.some((item) => item.memory.content.includes("pending candidate")), false);
	store.close();

	const audited = new DatabaseSync(databasePath, { readOnly: true });
	assert.equal((audited.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 10);
	assert.deepEqual(audited.prepare("PRAGMA foreign_key_check").all(), []);
	assert.deepEqual([count(audited, "memories"), count(audited, "memory_candidates"), count(audited, "memory_candidate_occurrences"), count(audited, "memory_candidate_reviews")], [2, 2, 2, 1]);
	for (const table of [
		"extraction_progress", "extraction_jobs", "extraction_attempts", "memory_operations",
		"memory_evidence_occurrences", "memory_change_sets", "memory_change_operations",
		"memory_management_audit", "session_capsules", "capsule_coverage", "capsule_sources", "capsule_activation_audit",
	]) assert.equal(count(audited, table), 0, table);
	audited.close();

	store = new MemoryStore("/workspace/example", { databasePath });
	assert.equal(store.getSchemaVersion(), 10);
	assert.deepEqual(store.listMemories().map((memory) => memory.id), ["mem-active", "mem-disabled"]);
	store.close();
});
