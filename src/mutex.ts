import { LockTimeoutError } from './errors';
import type { ReleaseFn, ResourceId } from './types';

interface QueueItem {
  grant: () => void;
  cancel: (err: Error) => void;
}

/**
 * A single, simple mutual-exclusion lock with a FIFO waiting queue and
 * optional acquisition timeout.
 *
 * This is the primitive `LockManager` keeps one instance of per resource
 * id. It is not exported from the package's public API — callers interact
 * with resources through `LockManager` / `withOrderedLocks` instead.
 */
export class Mutex {
  private locked = false;
  private readonly queue: QueueItem[] = [];

  /** True when nobody holds the lock and nobody is waiting for it. */
  isIdle(): boolean {
    return !this.locked && this.queue.length === 0;
  }

  /**
   * Acquires the lock, waiting in FIFO order if it's currently held.
   * Resolves with a release function once the lock is held.
   */
  async acquire(resourceId: ResourceId, timeoutMs?: number): Promise<ReleaseFn> {
    if (!this.locked) {
      this.locked = true;
      return this.makeReleaseFn();
    }

    return new Promise<ReleaseFn>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const item: QueueItem = {
        grant: () => {
          if (timer !== undefined) clearTimeout(timer);
          this.locked = true;
          resolve(this.makeReleaseFn());
        },
        cancel: (err: Error) => {
          reject(err);
        },
      };

      this.queue.push(item);

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const index = this.queue.indexOf(item);
          if (index !== -1) {
            // Still waiting: drop out of the queue and report the timeout.
            this.queue.splice(index, 1);
            item.cancel(new LockTimeoutError(resourceId, timeoutMs));
          }
          // If it's no longer in the queue, it was already granted the
          // lock in the same tick the timer fired; ignore (the promise is
          // already resolved and the timer cleared in `grant`).
        }, timeoutMs);
      }
    });
  }

  private makeReleaseFn(): ReleaseFn {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand the lock straight to the next waiter; `locked` stays true.
      next.grant();
    } else {
      this.locked = false;
    }
  }
}
