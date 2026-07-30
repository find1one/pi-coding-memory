export type ContextPressureLevel = "normal" | "soft-pressure" | "hard-overflow";

export interface ContextPressureInput {
	readonly estimatedContextTokens: number;
	readonly contextWindowTokens: number;
	readonly nextCallReserveTokens: number;
	readonly estimationErrorRatio: number;
	readonly softThresholdRatio: number;
	readonly hardThresholdRatio: number;
}

export interface ContextPressureSnapshot {
	readonly estimatedContextTokens: number;
	readonly estimationErrorTokens: number;
	readonly nextCallReserveTokens: number;
	readonly projectedTokens: number;
	readonly contextWindowTokens: number;
	readonly softThresholdTokens: number;
	readonly hardThresholdTokens: number;
	readonly hardHeadroomTokens: number;
	readonly level: ContextPressureLevel;
}

export type ContextPressureAction =
	| {
		readonly kind: "proceed";
		readonly reason: "below-soft-threshold" | "normal-capsule-relieved";
		readonly pressure: ContextPressureSnapshot;
	}
	| {
		readonly kind: "normal-capsule-required";
		readonly pressure: ContextPressureSnapshot;
	}
	| {
		readonly kind: "emergency-authorization-required";
		readonly code: "emergency-authorization-required";
		readonly pressure: ContextPressureSnapshot;
	};

export class ContextPressureError extends Error {
	readonly code = "invalid-configuration" as const;

	constructor(message: string) {
		super(message);
		this.name = "ContextPressureError";
	}
}

function finiteNonNegative(value: number, label: string): void {
	if (!Number.isFinite(value) || value < 0) throw new ContextPressureError(`${label} must be finite and non-negative`);
}

function validate(input: ContextPressureInput): void {
	finiteNonNegative(input.estimatedContextTokens, "Estimated context tokens");
	finiteNonNegative(input.nextCallReserveTokens, "Next-call reserve tokens");
	finiteNonNegative(input.estimationErrorRatio, "Estimation error ratio");
	if (!Number.isInteger(input.contextWindowTokens) || input.contextWindowTokens <= 0) {
		throw new ContextPressureError("Context window tokens must be a positive integer");
	}
	if (!Number.isFinite(input.softThresholdRatio) || !Number.isFinite(input.hardThresholdRatio) ||
		input.softThresholdRatio <= 0 || input.softThresholdRatio >= input.hardThresholdRatio ||
		input.hardThresholdRatio > 1) {
		throw new ContextPressureError("Pressure thresholds must satisfy 0 < soft < hard <= 1");
	}
}

export function assessContextPressure(input: ContextPressureInput): ContextPressureSnapshot {
	validate(input);
	const estimatedContextTokens = Math.ceil(input.estimatedContextTokens);
	const estimationErrorTokens = Math.ceil(estimatedContextTokens * input.estimationErrorRatio);
	const nextCallReserveTokens = Math.ceil(input.nextCallReserveTokens);
	const projectedTokens = estimatedContextTokens + estimationErrorTokens + nextCallReserveTokens;
	const softThresholdTokens = Math.floor(input.contextWindowTokens * input.softThresholdRatio);
	const hardThresholdTokens = Math.floor(input.contextWindowTokens * input.hardThresholdRatio);
	const level: ContextPressureLevel = projectedTokens >= hardThresholdTokens
		? "hard-overflow"
		: projectedTokens >= softThresholdTokens ? "soft-pressure" : "normal";
	return Object.freeze({
		estimatedContextTokens,
		estimationErrorTokens,
		nextCallReserveTokens,
		projectedTokens,
		contextWindowTokens: input.contextWindowTokens,
		softThresholdTokens,
		hardThresholdTokens,
		hardHeadroomTokens: hardThresholdTokens - projectedTokens,
		level,
	});
}

export function resolveContextPressureAction(input: {
	readonly before: ContextPressureSnapshot;
	readonly afterNormalCapsule?: ContextPressureSnapshot;
}): ContextPressureAction {
	if (input.before.level === "normal") {
		return Object.freeze({ kind: "proceed", reason: "below-soft-threshold", pressure: input.before });
	}
	if (!input.afterNormalCapsule) {
		return Object.freeze({ kind: "normal-capsule-required", pressure: input.before });
	}
	if (input.afterNormalCapsule.level === "hard-overflow") {
		return Object.freeze({
			kind: "emergency-authorization-required",
			code: "emergency-authorization-required",
			pressure: input.afterNormalCapsule,
		});
	}
	return Object.freeze({ kind: "proceed", reason: "normal-capsule-relieved", pressure: input.afterNormalCapsule });
}
