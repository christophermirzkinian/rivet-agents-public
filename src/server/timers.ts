/** While a timer keeps failing, it says so again this often, so a lasting failure never goes quiet in the log. */
export const GUARDED_RELOG_MS = 10 * 60_000;

/**
 * An unref'd setInterval whose run can never throw out of the timer: an error thrown in a timer callback has no
 * request-level catch to land in and exits the server. The first failure after a success is logged under `label`;
 * while failures go on, at most one line per GUARDED_RELOG_MS says it is still failing and how many runs failed, so a
 * stuck database on a 1 s timer neither writes a line a second nor goes silent; the first success after them says so.
 */
export function guardedInterval(
  run: () => void,
  ms: number,
  label: string,
  logger: Pick<Console, "error">,
  // Monotonic, so a wall clock stepped back never holds the reminder off.
  clock: () => number = () => performance.now(),
): ReturnType<typeof setInterval> {
  let failed = 0;
  let loggedAt = 0;
  const timer = setInterval(() => {
    try {
      run();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failed += 1;
      const at = clock();
      if (failed === 1) {
        logger.error(`[${label}] ${why}`);
        loggedAt = at;
      } else if (at - loggedAt >= GUARDED_RELOG_MS) {
        logger.error(`[${label}] still failing, ${failed} runs: ${why}`);
        loggedAt = at;
      }
      return;
    }
    if (failed > 0) logger.error(`[${label}] recovered after ${failed} failed run${failed === 1 ? "" : "s"}`);
    failed = 0;
  }, ms);
  timer.unref();
  return timer;
}

/** The monotonic clock holds and retries are timed on: performance.now, or the wall clock a test injects (`now`) for both. */
export function monotonicClock(now?: () => Date): () => number {
  return now ? () => now().getTime() : () => performance.now();
}

/**
 * Stored wall times read on the monotonic clock while this process runs. A time this process writes is marked with the
 * wall time it was written at and performance.now then; read back, it is compared with that wall time moved on by
 * performance.now since, so a wall clock stepped back never stretches a hold, retry or deadline timed from it and a
 * step forward never cuts one short. A stored time with no mark here (one from before a restart, or one another path
 * has written since) is compared with the wall clock, unless its store marks it when first read. With no `clock`
 * nothing is marked and every time is read on the wall clock: a store a test drives with its own wall times.
 */
export class SteadyStamps {
  private readonly marks = new Map<string, { value: string | number; wall: number; mono: number }>();

  constructor(private readonly clock?: () => number) {}

  /** The monotonic clock now, to read beside the wall clock when a time is taken (undefined with no clock). */
  reading(): number | undefined {
    return this.clock?.();
  }

  /**
   * `key`'s stored time now holds `value`, written when the wall clock read `wall` and the monotonic clock `mono` (its
   * reading() then). Pass `mono` read with `wall`: one read later, after the write, would pair the wall time with a
   * later monotonic one, so the time read back lags by the gap and every hold timed from the mark runs long by it.
   */
  mark(key: string, value: string | number, wall: number, mono: number | undefined): void {
    if (this.clock && mono !== undefined) this.marks.set(key, { value, wall, mono });
  }

  /**
   * The wall time to compare `key`'s stored `value` with: moved on monotonically from its mark, else `wall`. Pass `mono`
   * read with `wall` (reading()) when work ran since: read here instead, the time is that much later than `wall`.
   */
  now(key: string, value: string | number | null | undefined, wall: number, mono?: number): number {
    const mark = this.marks.get(key);
    return this.clock && mark !== undefined && value != null && mark.value === value ? mark.wall + ((mono ?? this.clock()) - mark.mono) : wall;
  }

  /** True when `key` is marked as holding `value`. */
  has(key: string, value: string | number): boolean {
    return this.marks.get(key)?.value === value;
  }

  forget(key: string): void {
    this.marks.delete(key);
  }

  /** Drops the mark of every key `keep` says no to. */
  prune(keep: (key: string) => boolean): void {
    for (const key of [...this.marks.keys()]) if (!keep(key)) this.marks.delete(key);
  }
}
