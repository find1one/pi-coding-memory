import assert from "node:assert/strict";
import test from "node:test";
import {
	assessContextPressure,
	ContextPressureError,
	resolveContextPressureAction,
} from "../extensions/coding-memory/capsule/context-pressure.ts";

function assess(estimatedContextTokens: number) {
	return assessContextPressure({
		estimatedContextTokens,
		contextWindowTokens: 1_000,
		nextCallReserveTokens: 50,
		estimationErrorRatio: 0,
		softThresholdRatio: 0.7,
		hardThresholdRatio: 0.9,
	});
}

test("pressure levels use conservative exact soft and hard boundaries", () => {
	assert.equal(assess(649).level, "normal");
	assert.equal(assess(650).level, "soft-pressure");
	assert.equal(assess(849).level, "soft-pressure");
	assert.equal(assess(850).level, "hard-overflow");
	assert.equal(Object.isFrozen(assess(650)), true);
});

test("error allowance and next-call reserve contribute to projected tokens and headroom", () => {
	const pressure = assessContextPressure({
		estimatedContextTokens: 700,
		contextWindowTokens: 1_000,
		nextCallReserveTokens: 80,
		estimationErrorRatio: 0.1,
		softThresholdRatio: 0.75,
		hardThresholdRatio: 0.95,
	});
	assert.deepEqual(pressure, {
		estimatedContextTokens: 700,
		estimationErrorTokens: 70,
		nextCallReserveTokens: 80,
		projectedTokens: 850,
		contextWindowTokens: 1_000,
		softThresholdTokens: 750,
		hardThresholdTokens: 950,
		hardHeadroomTokens: 100,
		level: "soft-pressure",
	});
});

test("invalid pressure configuration fails with one typed error", () => {
	const base = {
		estimatedContextTokens: 100,
		contextWindowTokens: 1_000,
		nextCallReserveTokens: 10,
		estimationErrorRatio: 0.05,
		softThresholdRatio: 0.7,
		hardThresholdRatio: 0.9,
	};
	for (const override of [
		{ estimatedContextTokens: -1 },
		{ contextWindowTokens: 0 },
		{ nextCallReserveTokens: -1 },
		{ estimationErrorRatio: -0.1 },
		{ softThresholdRatio: 0 },
		{ hardThresholdRatio: 1.1 },
		{ softThresholdRatio: 0.9, hardThresholdRatio: 0.9 },
	]) {
		assert.throws(() => assessContextPressure({ ...base, ...override }),
			(error: unknown) => error instanceof ContextPressureError && error.code === "invalid-configuration");
	}
});

test("soft and hard pressure require Normal Capsule before any Emergency decision", () => {
	assert.equal(resolveContextPressureAction({ before: assess(100) }).kind, "proceed");
	assert.equal(resolveContextPressureAction({ before: assess(650) }).kind, "normal-capsule-required");
	assert.equal(resolveContextPressureAction({ before: assess(850) }).kind, "normal-capsule-required");

	const relieved = resolveContextPressureAction({ before: assess(850), afterNormalCapsule: assess(849) });
	assert.equal(relieved.kind, "proceed");
	assert.equal(relieved.reason, "normal-capsule-relieved");
	const blocked = resolveContextPressureAction({ before: assess(850), afterNormalCapsule: assess(850) });
	assert.equal(blocked.kind, "emergency-authorization-required");
	assert.equal(blocked.code, "emergency-authorization-required");
});
