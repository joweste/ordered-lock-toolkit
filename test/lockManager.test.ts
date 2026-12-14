import { LockManager, LockTimeoutError, ResourceId } from '../src';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('LockManager.withOrderedLocks', () => {
  it('always acquires resources in sorted order, regardless of the order requested', async () => {
    const manager = new LockManager();
    const acquireSpy = jest.spyOn(manager, 'acquire');

    await manager.withOrderedLocks([3, 1, 2], async () => undefined);
    expect(acquireSpy.mock.calls.map((call) => call[0])).toEqual([1, 2, 3]);

    acquireSpy.mockClear();
    await manager.withOrderedLocks(['b', 'a', 'c'], async () => undefined);
    expect(acquireSpy.mock.calls.map((call) => call[0])).toEqual(['a', 'b', 'c']);

    acquireSpy.mockClear();
    await manager.withOrderedLocks([10, 2, 30, 1], async () => undefined);
    // Numeric comparison, not lexical ("2" < "10" lexically would be wrong here).
    expect(acquireSpy.mock.calls.map((call) => call[0])).toEqual([1, 2, 10, 30]);
  });

  it('deduplicates ids so a batch never locks the same resource twice', async () => {
    const manager = new LockManager();
    const acquireSpy = jest.spyOn(manager, 'acquire');

    const result = await manager.withOrderedLocks([5, 1, 5, 1, 2], async () => 'done');

    expect(result).toBe('done');
    expect(acquireSpy.mock.calls.map((call) => call[0])).toEqual([1, 2, 5]);
  });
});

describe('inconsistent lock order vs. ordered locks (controlled, deterministic race)', () => {
  // This reproduces the exact mechanism `withLocksInRequestedOrder` uses
  // internally (acquire id[0], then id[1], sequentially) but drives the
  // interleaving explicitly with barriers instead of relying on timing,
  // so the outcome is deterministic rather than a probabilistic race.

  it('acquiring resources in opposite, inconsistent order deadlocks (times out)', async () => {
    const manager = new LockManager();
    const TIMEOUT_MS = 50;

    const aHasResource1 = createDeferred<void>();
    const bHasResource2 = createDeferred<void>();

    // Transaction A: locks resource 1 first (mirrors withLocksInRequestedOrder([1, 2])).
    async function transactionA(): Promise<void> {
      const releaseResource1 = await manager.acquire(1);
      try {
        aHasResource1.resolve();
        await bHasResource2.promise;
        // By now B holds resource 2 and is waiting on resource 1 (held by
        // us) — this call can never succeed until B gives up.
        const releaseResource2 = await manager.acquire(2, TIMEOUT_MS);
        releaseResource2();
      } finally {
        releaseResource1();
      }
    }

    // Transaction B: locks resource 2 first (mirrors withLocksInRequestedOrder([2, 1])).
    async function transactionB(): Promise<void> {
      const releaseResource2 = await manager.acquire(2);
      try {
        bHasResource2.resolve();
        await aHasResource1.promise;
        const releaseResource1 = await manager.acquire(1, TIMEOUT_MS);
        releaseResource1();
      } finally {
        releaseResource2();
      }
    }

    const results = await Promise.allSettled([transactionA(), transactionB()]);

    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    // Both sides are genuinely stuck waiting on each other (classic
    // circular wait). At least one of them is guaranteed to hit the
    // timeout; whichever fires first releases its own first lock in its
    // `finally`, which can free up the other side right as it loses its
    // own race — so exactly one timing out (not necessarily both) is the
    // expected, deterministic signature of this deadlock.
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(LockTimeoutError);
    }
  });

  it('acquiring the same resources in the same (sorted) order never deadlocks in the identical scenario', async () => {
    const manager = new LockManager();
    const TIMEOUT_MS = 500;

    const firstHasResource1 = createDeferred<void>();

    // Same barrier-driven shape as the test above, but both "transactions"
    // request resources in the same order — exactly what withOrderedLocks
    // guarantees by sorting ids before acquiring them.
    async function transactionA(): Promise<string> {
      const releaseResource1 = await manager.acquire(1, TIMEOUT_MS);
      try {
        firstHasResource1.resolve();
        // Give B a chance to queue up behind resource 1 before we proceed.
        await delay(10);
        const releaseResource2 = await manager.acquire(2, TIMEOUT_MS);
        releaseResource2();
        return 'A-done';
      } finally {
        releaseResource1();
      }
    }

    async function transactionB(): Promise<string> {
      await firstHasResource1.promise;
      // B asks for resource 1 first too (same order as A) — it simply
      // queues behind A instead of racing A for resource 2.
      const releaseResource1 = await manager.acquire(1, TIMEOUT_MS);
      try {
        const releaseResource2 = await manager.acquire(2, TIMEOUT_MS);
        releaseResource2();
        return 'B-done';
      } finally {
        releaseResource1();
      }
    }

    const results = await Promise.allSettled([transactionA(), transactionB()]);

    for (const r of results) {
      expect(r.status).toBe('fulfilled');
    }
  });

  it('withOrderedLocks completes for many concurrent, opposite-order callers without ever timing out', async () => {
    const manager = new LockManager();

    async function run(ids: ResourceId[]): Promise<string> {
      return manager.withOrderedLocks(
        ids,
        async () => {
          await delay(5);
          return 'done';
        },
        { timeoutMs: 1000 }
      );
    }

    const results = await Promise.all([
      run([1, 2]),
      run([2, 1]),
      run([1, 2]),
      run([2, 1]),
      run([2, 1]),
      run([1, 2]),
    ]);

    expect(results).toEqual(Array(6).fill('done'));
  });
});

describe('lock release guarantees', () => {
  it('releases every acquired lock even when fn throws', async () => {
    const manager = new LockManager();

    await expect(
      manager.withOrderedLocks([1, 2], async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    // If the locks had leaked, this would hang until it times out.
    const result = await manager.withOrderedLocks(
      [1, 2],
      async () => 'second run succeeded',
      { timeoutMs: 200 }
    );
    expect(result).toBe('second run succeeded');
  });

  it('releases every acquired lock even when fn throws in withLocksInRequestedOrder', async () => {
    const manager = new LockManager();

    await expect(
      manager.withLocksInRequestedOrder(['x', 'y'], async () => {
        throw new Error('kaboom');
      })
    ).rejects.toThrow('kaboom');

    const result = await manager.withLocksInRequestedOrder(
      ['x', 'y'],
      async () => 'second run succeeded',
      { timeoutMs: 200 }
    );
    expect(result).toBe('second run succeeded');
  });

  it('does not leak tracked resources once all locks are released', async () => {
    const manager = new LockManager();

    await manager.withOrderedLocks([1, 2, 3], async () => undefined);
    expect(manager.trackedResourceCount).toBe(0);

    await expect(
      manager.withOrderedLocks([1, 2, 3], async () => {
        throw new Error('still should not leak');
      })
    ).rejects.toThrow();
    expect(manager.trackedResourceCount).toBe(0);
  });
});
