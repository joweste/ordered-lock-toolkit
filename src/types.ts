/**
 * Identifier of a lockable resource. Can represent a database row id,
 * a cache key, a document id — any entity that needs mutual exclusion.
 *
 * Note: numbers and strings are compared by their string representation
 * when sorting, so the number `1` and the string `"1"` are treated as the
 * same resource. Avoid mixing numeric and string ids that are meant to be
 * distinct resources (e.g. don't use both `1` and `"1"` for two different
 * things).
 */
export type ResourceId = string | number;

/**
 * A function that releases a previously acquired lock. Safe to call more
 * than once; calls after the first are no-ops.
 */
export type ReleaseFn = () => void;

export interface WithLocksOptions {
  /**
   * Maximum time, in milliseconds, to wait for a single lock to become
   * available. If the wait exceeds this value, acquisition is aborted and
   * a {@link LockTimeoutError} is thrown.
   *
   * Left undefined, acquisition waits indefinitely (useful for tests and
   * scenarios where the caller has its own external timeout/circuit
   * breaker). In production code touching real resources, always set one:
   * in-memory locks have no deadlock detector like a database engine
   * does, so an inconsistent locking order can otherwise hang forever.
   */
  timeoutMs?: number;
}
