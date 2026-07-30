export const IGNORED_MEMORY_DECISION_CODES = ["llm-ignore", "project-state", "confirmed-skip"] as const;
export const REJECTED_MEMORY_DECISION_CODES = [
	"invalid-operation",
	"invalid-type",
	"invalid-scope",
	"invalid-source",
	"target-not-found",
	"secret-detected",
] as const;

export type IgnoredMemoryDecisionCode = (typeof IGNORED_MEMORY_DECISION_CODES)[number];
export type RejectedMemoryDecisionCode = (typeof REJECTED_MEMORY_DECISION_CODES)[number];
export type MemoryDecisionCode = IgnoredMemoryDecisionCode | RejectedMemoryDecisionCode;

export function validateMemoryDecision(
	resultKind: "active" | "candidate" | "evidence" | "ignored" | "rejected",
	decisionCode?: MemoryDecisionCode,
): void {
	const ignored = decisionCode !== undefined &&
		IGNORED_MEMORY_DECISION_CODES.includes(decisionCode as IgnoredMemoryDecisionCode);
	const rejected = decisionCode !== undefined &&
		REJECTED_MEMORY_DECISION_CODES.includes(decisionCode as RejectedMemoryDecisionCode);
	if (resultKind === "ignored" && !ignored) {
		throw new TypeError("Ignored operation requires an ignored decision code");
	}
	if (resultKind === "rejected" && !rejected) {
		throw new TypeError("Rejected operation requires a rejected decision code");
	}
	if (resultKind !== "ignored" && resultKind !== "rejected" && decisionCode !== undefined) {
		throw new TypeError(`${resultKind} operation cannot carry a decision code`);
	}
}
