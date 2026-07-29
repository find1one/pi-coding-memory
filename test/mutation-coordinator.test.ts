import assert from "node:assert/strict";
import test from "node:test";
import { SerialMemoryMutationLock } from "../extensions/coding-memory/management/mutation-coordinator.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

test("the mutation lock is FIFO and never overlaps callbacks", async () => {
	const lock = new SerialMemoryMutationLock();
	const firstGate = deferred<void>();
	const order: string[] = [];
	let active = 0;
	let maximumActive = 0;
	const run = (name: string, gate?: Promise<void>) => lock.runExclusive(async () => {
		order.push(`start-${name}`);
		active += 1;
		maximumActive = Math.max(maximumActive, active);
		if (gate) await gate;
		active -= 1;
		order.push(`end-${name}`);
		return name;
	});
	const first = run("first", firstGate.promise);
	const second = run("second");
	const third = run("third");
	await Promise.resolve();
	assert.deepEqual(order, ["start-first"]);
	firstGate.resolve();
	assert.deepEqual(await Promise.all([first, second, third]), ["first", "second", "third"]);
	assert.deepEqual(order, ["start-first", "end-first", "start-second", "end-second", "start-third", "end-third"]);
	assert.equal(maximumActive, 1);
});

test("errors and pre-entry cancellation release the mutation lock", async () => {
	const lock = new SerialMemoryMutationLock();
	await assert.rejects(lock.runExclusive(() => { throw new Error("fault"); }), /fault/u);
	assert.equal(await lock.runExclusive(() => "after-fault"), "after-fault");

	const gate = deferred<void>();
	const first = lock.runExclusive(() => gate.promise);
	const controller = new AbortController();
	let entered = false;
	const cancelled = lock.runExclusive(() => { entered = true; }, controller.signal);
	controller.abort(new Error("cancelled-before-lock"));
	gate.resolve();
	await first;
	await assert.rejects(cancelled, /cancelled-before-lock|aborted/iu);
	assert.equal(entered, false);
	assert.equal(await lock.runExclusive(() => "released"), "released");
});
