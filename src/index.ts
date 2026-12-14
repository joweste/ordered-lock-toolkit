import { LockManager } from './lockManager';
import type { ReleaseFn, ResourceId, WithLocksOptions } from './types';

export { LockManager, compareResourceIds } from './lockManager';
export { LockTimeoutError } from './errors';
export { Mutex } from './mutex';
export type { ReleaseFn, ResourceId, WithLocksOptions } from './types';

/**
 * Shared, process-wide lock manager backing the free-function API below.
 * Use `new LockManager()` directly instead when you want isolated state
 * (as the tests and demo do).
 */
const defaultManager = new LockManager();

/**
 * Locks `resourceIds` in a consistent (sorted) order, runs `fn` while
 * holding all of them, and releases everything afterwards — even if `fn`
 * throws. Safe against the classic deadlock caused by two concurrent
 * callers locking the same resources in different orders.
 *
 * See the `LockManager.withOrderedLocks` method for full documentation.
 */
export function withOrderedLocks<T>(
  resourceIds: readonly ResourceId[],
  fn: () => Promise<T>,
  options?: WithLocksOptions
): Promise<T> {
  return defaultManager.withOrderedLocks(resourceIds, fn, options);
}

/**
 * Locks `resourceIds` in the exact order given (no sorting), runs `fn`,
 * and releases everything afterwards. Vulnerable to deadlock when
 * concurrent callers request the same resources in different orders —
 * kept around to demonstrate the problem `withOrderedLocks` solves.
 *
 * See the `LockManager.withLocksInRequestedOrder` method for full
 * documentation.
 */
export function withLocksInRequestedOrder<T>(
  resourceIds: readonly ResourceId[],
  fn: () => Promise<T>,
  options?: WithLocksOptions
): Promise<T> {
  return defaultManager.withLocksInRequestedOrder(resourceIds, fn, options);
}

/**
 * Acquires a single resource's lock through the shared default manager.
 */
export function acquireLock(id: ResourceId, timeoutMs?: number): Promise<ReleaseFn> {
  return defaultManager.acquire(id, timeoutMs);
}
