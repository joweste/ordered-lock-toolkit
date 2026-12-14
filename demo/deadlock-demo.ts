/* eslint-disable no-console */
import { LockManager, LockTimeoutError, ResourceId } from '../src';
import { color } from './colors';

const ITERATIONS = 20;
const TIMEOUT_MS = 150;
const HOLD_MS = 15;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TxResult {
  label: string;
  ok: boolean;
  elapsedMs: number;
  errorMessage?: string;
}

type Strategy = 'naive' | 'ordered';

async function runTransaction(
  manager: LockManager,
  strategy: Strategy,
  label: string,
  ids: ResourceId[]
): Promise<TxResult> {
  const start = Date.now();
  try {
    if (strategy === 'naive') {
      await manager.withLocksInRequestedOrder(
        ids,
        async () => {
          await delay(HOLD_MS);
        },
        { timeoutMs: TIMEOUT_MS }
      );
    } else {
      await manager.withOrderedLocks(
        ids,
        async () => {
          await delay(HOLD_MS);
        },
        { timeoutMs: TIMEOUT_MS }
      );
    }
    return { label, ok: true, elapsedMs: Date.now() - start };
  } catch (err) {
    const errorMessage = err instanceof LockTimeoutError ? err.message : String(err);
    return { label, ok: false, elapsedMs: Date.now() - start, errorMessage };
  }
}

async function runIteration(
  strategy: Strategy,
  iteration: number
): Promise<{ deadlocked: boolean; results: TxResult[] }> {
  // Fresh manager per iteration: each run is an independent trial, with
  // no locks left over from the previous one.
  const manager = new LockManager();

  // Both calls below are made back to back, synchronously, in the same
  // tick — exactly how two concurrent request handlers in a real server
  // would each kick off their own transaction without waiting on one
  // another first. That's enough for transaction A to grab resource 1
  // and transaction B to grab resource 2 before either one yields to the
  // event loop, which is what sets up the circular wait in the naive case.
  const [resultA, resultB] = await Promise.all([
    runTransaction(manager, strategy, 'A', [1, 2]), // A wants resource 1, then 2
    runTransaction(manager, strategy, 'B', [2, 1]), // B wants resource 2, then 1 (opposite order)
  ]);

  const results = [resultA, resultB];
  const deadlocked = results.some((r) => !r.ok);

  const strategyTag =
    strategy === 'naive' ? color.yellow('[naive]    ') : color.cyan('[ordered]  ');
  const parts = results.map((r) => {
    const icon = r.ok ? color.green('✅') : color.red('❌');
    const status = r.ok ? 'ok' : 'timeout';
    return `${color.bold(r.label)}: ${icon} ${status} (${r.elapsedMs}ms)`;
  });

  console.log(
    `  Iteration ${String(iteration).padStart(2, '0')} ${strategyTag} ${parts.join('   ')}`
  );

  return { deadlocked, results };
}

interface StrategySummary {
  strategy: Strategy;
  deadlockedIterations: number;
  totalDurationMs: number;
}

async function runStrategy(strategy: Strategy): Promise<StrategySummary> {
  const title =
    strategy === 'naive'
      ? color.bold(color.yellow('\n▶ Naive version — withLocksInRequestedOrder (locks in requested order)'))
      : color.bold(color.cyan('\n▶ Fixed version — withOrderedLocks (locks in consistent order)'));
  console.log(title);
  console.log(
    color.gray(
      '  Transaction A requests [1, 2] · Transaction B requests [2, 1] (opposite order, on purpose) · ' +
        `${ITERATIONS} concurrent iterations`
    )
  );

  let deadlockedIterations = 0;
  const overallStart = Date.now();

  for (let i = 1; i <= ITERATIONS; i++) {
    const { deadlocked } = await runIteration(strategy, i);
    if (deadlocked) deadlockedIterations++;
  }

  return {
    strategy,
    deadlockedIterations,
    totalDurationMs: Date.now() - overallStart,
  };
}

function printSummary(naive: StrategySummary, ordered: StrategySummary): void {
  console.log(color.bold('\n============================================================'));
  console.log(color.bold('  SUMMARY'));
  console.log(color.bold('============================================================'));

  const naiveLine =
    `  Naive version  : ${naive.deadlockedIterations}/${ITERATIONS} iterations deadlocked` +
    ` (hit the ${TIMEOUT_MS}ms timeout)`;
  const orderedLine =
    `  Ordered version: ${ordered.deadlockedIterations}/${ITERATIONS} iterations deadlocked`;

  console.log(naive.deadlockedIterations > 0 ? color.red(naiveLine) : color.green(naiveLine));
  console.log(ordered.deadlockedIterations > 0 ? color.red(orderedLine) : color.green(orderedLine));

  console.log(
    color.gray(
      `\n  Total time: naive ${naive.totalDurationMs}ms · ordered ${ordered.totalDurationMs}ms`
    )
  );

  if (naive.deadlockedIterations > 0 && ordered.deadlockedIterations === 0) {
    console.log(
      color.bold(
        color.green(
          '\n  ✅ Conclusion: same workload, same two resources, same concurrency — ' +
            'the only difference is sorting the ids before locking. That was enough to eliminate the deadlock.'
        )
      )
    );
  } else if (ordered.deadlockedIterations > 0) {
    console.log(
      color.bold(
        color.red(
          '\n  ⚠ The ordered version also deadlocked in this run — that is not expected; ' +
            'investigate before trusting the result.'
        )
      )
    );
  } else {
    console.log(
      color.yellow(
        '\n  ℹ Neither version deadlocked in this run (shouldn\'t happen with the current workload — ' +
          'see the explanation below).'
      )
    );
  }

  console.log(
    color.gray(
      '\n  Why this is 100% deterministic here: both transactions are fired side by side\n' +
        '  (`Promise.all`) with no real I/O between the call and the first lock. In JavaScript, an\n' +
        '  async function runs synchronously up to its first `await` — so A locks resource 1 and B\n' +
        '  locks resource 2 before either one yields control to the event loop. It is exactly that\n' +
        '  synchronous window that closes the cycle. In production, with real I/O (network, disk,\n' +
        '  database) between the locks, the same bug shows up the same way, just intermittently —\n' +
        '  which makes it harder to notice, not less real.'
    )
  );
}

async function main(): Promise<void> {
  console.log(color.bold('\nordered-lock — demo: deadlock from inconsistent lock order\n'));

  const naiveSummary = await runStrategy('naive');
  const orderedSummary = await runStrategy('ordered');

  printSummary(naiveSummary, orderedSummary);
}

main().catch((err) => {
  console.error(color.red('Demo failed with an unexpected error:'), err);
  process.exitCode = 1;
});
