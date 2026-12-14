import { Mutex } from './mutex';
import type { ReleaseFn, ResourceId, WithLocksOptions } from './types';

/**
 * Deterministic ordering for a batch of resource ids.
 *
 * Numbers are compared numerically against each other; everything else
 * (strings, and mixed string/number pairs) is compared by string value.
 * The exact rule matters less than the fact that it's *consistent*: two
 * callers locking the same set of resources must always arrive at the
 * same order, which is what actually prevents the circular wait that
 * causes a deadlock.
 */
export function compareResourceIds(a: ResourceId, b: ResourceId): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  const aStr = String(a);
  const bStr = String(b);
  if (aStr < bStr) return -1;
  if (aStr > bStr) return 1;
  return 0;
}

/**
 * Sorts resource ids into a consistent order and removes duplicates
 * (locking the same resource twice in one batch can't change the outcome
 * and would otherwise make a single transaction deadlock against itself).
 */
function sortedUniqueIds(ids: readonly ResourceId[]): ResourceId[] {
  const seen = new Set<string>();
  const unique: ResourceId[] = [];
  for (const id of ids) {
    const key = String(id);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(id);
    }
  }
  return unique.sort(compareResourceIds);
}

/**
 * Removes duplicate ids while preserving the order they were requested in.
 */
function uniqueIdsPreservingOrder(ids: readonly ResourceId[]): ResourceId[] {
  const seen = new Set<string>();
  const unique: ResourceId[] = [];
  for (const id of ids) {
    const key = String(id);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(id);
    }
  }
  return unique;
}

/**
 * In-memory manager of per-resource mutexes.
 *
 * Each resource id gets its own independent lock, created lazily on first
 * use and discarded once nobody holds it and nobody is waiting for it (so
 * the manager doesn't leak memory over the lifetime of a long-running
 * process with a growing universe of resource ids).
 */
export class LockManager {
  private readonly mutexes = new Map<string, Mutex>();

  private getMutex(key: string): Mutex {
    let mutex = this.mutexes.get(key);
    if (!mutex) {
      mutex = new Mutex();
      this.mutexes.set(key, mutex);
    }
    return mutex;
  }

  /**
   * Acquires the lock for a single resource, waiting if it's already held.
   * Returns a function that releases it; call it exactly when you're done
   * (a `finally` block is the usual place).
   *
   * Prefer `withOrderedLocks` / `withLocksInRequestedOrder` for anything
   * that needs more than one resource at a time — this low-level method
   * is exposed for single-resource cases and for composing custom
   * locking strategies.
   */
  async acquire(id: ResourceId, timeoutMs?: number): Promise<ReleaseFn> {
    const key = String(id);
    const mutex = this.getMutex(key);
    const release = mutex.acquire(id, timeoutMs);
    const releaseFn = await release;

    return () => {
      releaseFn();
      if (mutex.isIdle() && this.mutexes.get(key) === mutex) {
        this.mutexes.delete(key);
      }
    };
  }

  /** Number of resources currently tracked (locked or with waiters). */
  get trackedResourceCount(): number {
    return this.mutexes.size;
  }

  private async runWithLocks<T>(
    ids: readonly ResourceId[],
    fn: () => Promise<T>,
    options?: WithLocksOptions
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs;
    const releases: ReleaseFn[] = [];

    try {
      for (const id of ids) {
        const release = await this.acquire(id, timeoutMs);
        releases.push(release);
      }
      return await fn();
    } finally {
      // Release in reverse (LIFO) order of acquisition.
      for (const release of releases.reverse()) {
        release();
      }
    }
  }

  /**
   * Locks `resourceIds` in the exact order they're given, runs `fn`, and
   * releases every lock afterwards — including when `fn` throws.
   *
   * This is the "naive" strategy: if two concurrent callers lock the same
   * set of resources but list them in different orders, they can each end
   * up holding one resource while waiting for the other, forever. It
   * exists mainly to demonstrate the bug (see `demo/deadlock-demo.ts`);
   * prefer `withOrderedLocks` in real code.
   */
  async withLocksInRequestedOrder<T>(
    resourceIds: readonly ResourceId[],
    fn: () => Promise<T>,
    options?: WithLocksOptions
  ): Promise<T> {
    const ids = uniqueIdsPreservingOrder(resourceIds);
    return this.runWithLocks(ids, fn, options);
  }

  /**
   * Locks `resourceIds` in a canonical, consistent order (sorted, not the
   * order given), runs `fn`, and releases every lock afterwards —
   * including when `fn` throws.
   *
   * Because every caller that needs the same set of resources ends up
   * requesting them in the same order, concurrent callers can only ever
   * queue up behind each other one resource at a time — never form a
   * cycle. That's what makes this safe against the classic
   * inconsistent-lock-order deadlock.
   *
   * @example
   * ```ts
   * await withOrderedLocks([accountIdA, accountIdB], async () => {
   *   // transfer funds between the two accounts, safely, regardless of
   *   // which order the caller listed them in
   * }, { timeoutMs: 5000 });
   * ```
   */
  async withOrderedLocks<T>(
    resourceIds: readonly ResourceId[],
    fn: () => Promise<T>,
    options?: WithLocksOptions
  ): Promise<T> {
    const ids = sortedUniqueIds(resourceIds);
    return this.runWithLocks(ids, fn, options);
  }
}
