export interface MemoryMutationLock {
	runExclusive<T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T>;
}

export class SerialMemoryMutationLock implements MemoryMutationLock {
	private tail: Promise<void> = Promise.resolve();

	runExclusive<T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
		const predecessor = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((resolve) => { release = resolve; });
		return (async () => {
			await predecessor;
			try {
				signal?.throwIfAborted();
				return await operation();
			} finally {
				release();
			}
		})();
	}
}
