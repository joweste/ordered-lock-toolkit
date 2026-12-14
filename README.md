# ordered-lock

A tiny, dependency-free TypeScript primitive that prevents the classic deadlock caused by acquiring multiple locks in inconsistent order — plus a runnable demo that reproduces the bug and proves the fix, deterministically, in under a second.

```ts
import { withOrderedLocks } from 'ordered-lock';

await withOrderedLocks([accountIdA, accountIdB], async () => {
  // transfer funds between the two accounts — safe no matter which
  // order the caller listed the ids in, and no matter how many other
  // transfers are happening concurrently against the same accounts
}, { timeoutMs: 5000 });
```

## The Problem

Two concurrent operations need to lock the **same two resources**, but grab them in **opposite order**:

```
Transaction A                        Transaction B
------------                          ------------
locks resource X  ──────────────┐
                                 │     locks resource Y  ──────────────┐
waits for Y       ◄──┐           │                                     │
                     │           └──► (B now has Y, wants X)           │
                     │                                                 │
                     └── (A has X, wants Y) ─────────────────────────► waits for X
```

A holds X and waits for Y. B holds Y and waits for X. Neither ever releases what it's holding, because releasing only happens *after* the operation finishes — and it can't finish without the lock it's waiting for. That's a **deadlock**: a circular wait with no way out on its own.

This isn't exotic. It's exactly what happens when two code paths both need to lock "whichever two rows/keys this operation touches" and just lock them in the order they happen to appear in a list, an object, a request payload, or the result of a query — an order that's effectively arbitrary and can differ between the two callers.

With a real database, the engine's own deadlock detector eventually kills one of the transactions and lets the other proceed. An **in-memory** lock (the kind used to serialize access to a cache key, an in-process queue, or anything not already backed by a transactional store) usually has no such detector — it just hangs forever unless something else intervenes.

## The Solution

The fix is a well-known technique: **always acquire locks in the same, consistent order**, regardless of the order the caller asked for. If every caller sorts the resource ids before locking them, two callers that need the same two resources will always *agree* on which one to lock first — so instead of forming a cycle, they simply queue up behind each other for the first resource. No cycle, no deadlock.

This package ships two ways to lock a batch of resources:

| Function | Locks in... | Deadlock-safe? |
|---|---|---|
| `withOrderedLocks(ids, fn)` | sorted order (always) | ✅ yes |
| `withLocksInRequestedOrder(ids, fn)` | the order you passed | ❌ no — kept around to demonstrate the bug |

```ts
import { withOrderedLocks, LockTimeoutError } from 'ordered-lock';

async function transferFunds(fromAccountId: string, toAccountId: string, amount: number) {
  try {
    return await withOrderedLocks(
      [fromAccountId, toAccountId],
      async () => {
        // both accounts are locked here, in a consistent order,
        // regardless of which one is "from" and which is "to"
        await debit(fromAccountId, amount);
        await credit(toAccountId, amount);
      },
      { timeoutMs: 5_000 }
    );
  } catch (err) {
    if (err instanceof LockTimeoutError) {
      // couldn't get the lock in time — safe to retry, nothing was
      // left half-done and no lock was leaked
    }
    throw err;
  }
}
```

Need just one resource, or want to build your own locking strategy on top of the primitive? `LockManager` (and its `acquire(id, timeoutMs)` method) is exported too. Every lock is released automatically — including when `fn` throws — so a failed operation can never leak a lock that blocks everyone else forever.

### API summary

- **`withOrderedLocks(resourceIds, fn, options?)`** — sorts `resourceIds`, acquires them one by one (waiting if already held), runs `fn`, releases everything (even on error). Deduplicates ids, so passing the same resource twice in one call is harmless.
- **`withLocksInRequestedOrder(resourceIds, fn, options?)`** — identical, but locks in the order given, with no sorting. Exists to demonstrate the bug; don't use it for anything that matters.
- **`options.timeoutMs`** — how long to wait for a single lock before giving up and throwing `LockTimeoutError`. Omit it to wait indefinitely.
- **`LockManager`** — the class backing the free functions above. Use `new LockManager()` to get an isolated instance (e.g. one per tenant, per test, or per logical domain) instead of sharing the package-level default.

## Running the demo

```bash
npm install
npm run demo
```

The demo spins up two concurrent "transactions" against two shared, in-memory resources: transaction A needs `[1, 2]`, transaction B needs `[2, 1]` — the exact opposite order. It runs this 20 times using the naive `withLocksInRequestedOrder`, then the same 20 runs using the fixed `withOrderedLocks`, and prints a side-by-side comparison.

Real, captured output from this repository:

```
▶ Naive version — withLocksInRequestedOrder (locks in requested order)
  Transaction A requests [1, 2] · Transaction B requests [2, 1] (opposite order, on purpose) · 20 concurrent iterations
  Iteration 01 [naive]     A: ❌ timeout (152ms)   B: ✅ ok (168ms)
  Iteration 02 [naive]     A: ❌ timeout (150ms)   B: ✅ ok (166ms)
  ...
  Iteration 20 [naive]     A: ❌ timeout (151ms)   B: ✅ ok (166ms)

▶ Fixed version — withOrderedLocks (locks in consistent order)
  Transaction A requests [1, 2] · Transaction B requests [2, 1] (opposite order, on purpose) · 20 concurrent iterations
  Iteration 01 [ordered]   A: ✅ ok (16ms)   B: ✅ ok (32ms)
  ...
  Iteration 20 [ordered]   A: ✅ ok (16ms)   B: ✅ ok (31ms)

============================================================
  SUMMARY
============================================================
  Naive version  : 20/20 iterations deadlocked (hit the 150ms timeout)
  Ordered version: 0/20 iterations deadlocked

  Total time: naive 3334ms · ordered 626ms

  ✅ Conclusion: same workload, same two resources, same concurrency —
  the only difference is sorting the ids before locking. That was enough to eliminate the deadlock.
```

20 out of 20 naive runs deadlock; 0 out of 20 ordered runs do. That's not luck — the demo intentionally fires both transactions back to back with no I/O in between, so the race is deterministic: a JavaScript `async` function runs synchronously up to its first `await`, so A grabs resource 1 and B grabs resource 2 before either yields control, closing the cycle every single time. The demo's own console output explains this in more detail as it runs.

## Tests

```bash
npm test
```

8 tests covering:
- `withOrderedLocks` always acquires resources in sorted (not requested) order, including a numeric-vs-lexical edge case (`[10, 2, 30, 1] → [1, 2, 10, 30]`), and deduplicates repeated ids.
- A controlled, deterministic reproduction of the circular-wait deadlock (two "transactions" synchronized with barriers instead of timers), confirming `LockTimeoutError` is thrown — and the same scenario run with a consistent lock order, which completes without ever timing out.
- Locks are always released, even when the protected function throws, with no resource left tracked afterwards (no leaks).

## Why this matters

This exact failure mode shows up anywhere two independent code paths can end up needing a lock on the same two (or more) entities at the same time, but don't agree on the order to lock them in — think moving a record between two groupings in a billing system, reconciling two linked documents, or any "move/merge/swap between A and B" operation implemented by two different call sites. Each call site works fine in isolation and in every manual test; the only way it breaks is under real concurrency, which is exactly the condition that's hardest to hit in a demo, a code review, or a staging environment — and the easiest to hit at 2am in production with real traffic. Locking in a consistent, predictable order is a small discipline that removes an entire class of these bugs for good, instead of hoping they never happen to interleave badly.

## License

MIT — see [LICENSE](./LICENSE).
