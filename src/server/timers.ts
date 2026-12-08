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
