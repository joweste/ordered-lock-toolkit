import type { ResourceId } from './types';

/**
 * Thrown when a lock on a resource could not be acquired within the
 * configured `timeoutMs`. In the absence of a real deadlock detector
 * (which in-memory locks don't have), this is the signal that something
 * is stuck waiting in a cycle — or simply under heavy, legitimate
 * contention. Either way, failing fast beats hanging forever.
 */
export class LockTimeoutError extends Error {
  public readonly resourceId: ResourceId;
  public readonly timeoutMs: number;

  constructor(resourceId: ResourceId, timeoutMs: number) {
    super(
      `Timed out after ${timeoutMs}ms waiting to acquire lock on resource "${String(resourceId)}"`
    );
    this.name = 'LockTimeoutError';
    this.resourceId = resourceId;
    this.timeoutMs = timeoutMs;

    // Maintains proper prototype chain when targeting ES5/CommonJS.
    Object.setPrototypeOf(this, LockTimeoutError.prototype);
  }
}
