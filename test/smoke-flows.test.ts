import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { memoryHelpText } from "../extensions/coding-memory/memory-manager.ts";

const sources = {
	extraction: readFileSync(new URL("./index-extraction-lifecycle.test.ts", import.meta.url), "utf8"),
	capsule: readFileSync(new URL("./index-capsule-lifecycle.test.ts", import.meta.url), "utf8"),
	recovery: readFileSync(new URL("./extraction-runner.test.ts", import.meta.url), "utf8"),
	extractor: readFileSync(new URL("./memory-extractor-v2.test.ts", import.meta.url), "utf8"),
	assistant: readFileSync(new URL("./memory-assistant.test.ts", import.meta.url), "utf8"),
	faults: readFileSync(new URL("./extraction-result-commit.test.ts", import.meta.url), "utf8"),
	historyRecovery: readFileSync(new URL("./workflow-integration.test.ts", import.meta.url), "utf8"),
	historyUi: readFileSync(new URL("./index-extraction-lifecycle.test.ts", import.meta.url), "utf8"),
	safetyProperties: readFileSync(new URL("./random-workflow.property.test.ts", import.meta.url), "utf8"),
	migrationV11: readFileSync(new URL("./schema-v11-migration.test.ts", import.meta.url), "utf8"),
};

test("the release smoke matrix remains backed by executable product-flow cases", () => {
	const matrix: ReadonlyArray<readonly [string, keyof typeof sources, RegExp]> = [
		["five-turn automatic Extraction", "extraction", /one five-turn Extraction pipeline/u],
		["manual-review", "extraction", /manual current extraction uses manual-review Policy/u],
		["confirmed gap Skip", "extraction", /selected range can explicitly Skip a preceding gap/u],
		["cancelled gap", "extraction", /cancelled and non-interactive selected gaps perform no writes/u],
		["Memory Assistant ChangeSet", "extraction", /chat mutation confirms and commits.*draft exactly once/u],
		["Normal Capsule", "capsule", /agent tool, manual command, and context pressure share the Capsule workflow/u],
		["Capsule deactivate/raw recovery", "capsule", /context lifecycle composes active Capsule.*deactivation restores raw/u],
		["Emergency approval", "capsule", /hard overflow creates Emergency only after one explicit interactive authorization/u],
		["Emergency rejection", "capsule", /non-interactive hard overflow stops without creating Emergency/u],
		["restart recovery", "recovery", /restart interrupts an incomplete running Attempt before retrying/u],
		["missing model/auth", "extractor", /fails clearly for model, auth, abort, provider/u],
		["LLM timeout", "assistant", /enforces iteration, output, timeout, concurrency/u],
		["SQLite fault rollback", "faults", /fault after Extraction effects rolls back every artifact and cursor/u],
		["Ignored result recovery and acceptance", "historyRecovery", /automatic Ignore can be confirmed through Candidate acceptance without rewriting its source operation/u],
		["Ignored result safe UI", "historyUi", /ignored Extraction results open the safe recovery page without exposing evidence/u],
		["recovery safety properties", "safetyProperties", /history recoveries are monotonic, immutable, retrieval-isolated, and excerpt-safe/u],
		["populated schema v11 rehearsal", "migrationV11", /populated v10 rehearsal preserves artifact counts and hashes through v11/u],
	];
	for (const [flow, source, pattern] of matrix) assert.match(sources[source], pattern, flow);
});

test("public help describes the current safe workflow without secret or raw-output language", () => {
	const help = memoryHelpText();
	for (const expected of ["五回合", "Capsule 前置", "手动指定", "Cursor", "Skip", "Active", "Candidate", "Emergency", "ChangeSet", "原始 Session"]) {
		assert.match(help, new RegExp(expected, "iu"));
	}
	assert.doesNotMatch(help, /每次回答.*提取|回答 Sidecar|隐藏后缀|每回答 fallback/iu);
	assert.doesNotMatch(help, /sk-[A-Za-z0-9]|Bearer [A-Za-z0-9]|raw management chat|raw LLM response/u);
});
