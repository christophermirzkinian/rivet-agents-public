// Writes the phone's storage refused, held in memory by the page alone: a reload would lose them, so the page's own
// reload for a new build (new-build.ts) waits while any is held. Each module that holds such writes registers a check.

const checks = new Set<() => boolean>();

/** Registers `held`, which says whether its module holds a refused write a reload would lose. */
export function holdsWrites(held: () => boolean): void {
  checks.add(held);
}

/** True while any registered module holds a refused write. */
export function writesHeld(): boolean {
  for (const held of checks) if (held()) return true;
  return false;
}
