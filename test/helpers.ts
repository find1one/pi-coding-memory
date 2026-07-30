import {
	MemoryStore,
	type MemoryRecord,
	type MemoryScope,
} from "../extensions/coding-memory/memory-store.ts";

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
