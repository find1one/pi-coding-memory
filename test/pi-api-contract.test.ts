import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const packageRoot = resolve(dirname(packageEntry), "..");
const extensionTypes = readFileSync(resolve(packageRoot, "dist/core/extensions/types.d.ts"), "utf8");
const sessionTypes = readFileSync(resolve(packageRoot, "dist/core/session-manager.d.ts"), "utf8");

test("Pi 0.82.1 exposes the lifecycle events required by the memory workflow", () => {
	assert.match(extensionTypes, /on\(event: "agent_settled"/u);
	assert.match(extensionTypes, /on\(event: "session_before_compact"/u);
	assert.match(extensionTypes, /on\(event: "session_shutdown"/u);
	assert.match(extensionTypes, /on\(event: "context"/u);
	assert.match(extensionTypes, /registerTool<[^>]+>\(tool: ToolDefinition/u);
});

test("settled, compaction, context, and shutdown payloads expose the required fields", () => {
	assert.match(extensionTypes, /interface AgentSettledEvent\s*\{\s*type: "agent_settled";\s*\}/u);
	assert.match(extensionTypes, /interface SessionBeforeCompactEvent[\s\S]*branchEntries: SessionEntry\[\]/u);
	assert.match(extensionTypes, /interface SessionBeforeCompactEvent[\s\S]*reason: "manual" \| "threshold" \| "overflow"/u);
	assert.match(extensionTypes, /interface SessionBeforeCompactEvent[\s\S]*signal: AbortSignal/u);
	assert.match(extensionTypes, /interface ContextEventResult\s*\{\s*messages\?: AgentMessage\[\]/u);
	assert.match(extensionTypes, /interface SessionShutdownEvent[\s\S]*reason: "quit" \| "reload" \| "new" \| "resume" \| "fork"/u);
});

test("the read-only session manager exposes ordered branch entries", () => {
	assert.match(sessionTypes, /getBranch\(fromId\?: string\): SessionEntry\[\]/u);
	assert.match(sessionTypes, /interface SessionEntryBase[\s\S]*id: string/u);
	assert.match(sessionTypes, /interface SessionEntryBase[\s\S]*parentId: string \| null/u);
});
