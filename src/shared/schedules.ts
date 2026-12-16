import { z } from "zod";

// The Schedules tab: every timed or always-on job, read live by the Mac bridge from launchd and GitHub. The bridge sends
// plain words; the app only lays them out.

export const SCHEDULE_GROUPS = ["daily", "weekly", "all-day", "always-on"] as const;
export type ScheduleGroup = (typeof SCHEDULE_GROUPS)[number];
export const GROUP_TITLES: Record<ScheduleGroup, string> = { daily: "Daily", weekly: "Weekly", "all-day": "All day", "always-on": "Always on" };

export const SCHEDULE_SOURCES = ["mac", "github"] as const;
export type ScheduleSource = (typeof SCHEDULE_SOURCES)[number];
export const SOURCE_WORDS: Record<ScheduleSource, string> = {
  mac: "Mac",
  github: "GitHub",
};

/** Mirrors SCHEDULE_ID_RE in bridge/lib/schedules/toggle.mjs. */
export const SCHEDULE_ID_PATTERN =
  /^(mac:dev\.rivet-agents\.[a-z0-9][a-z0-9.-]{0,80}|github:[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}\.ya?ml)$/;

export const MAX_SCHEDULES = 100;
export const SCHEDULES_MAX_BYTES = 256 * 1024;
/** A snapshot older than this is not how things are now: the page says so. The bridge sends one a minute. */
export const SCHEDULES_STALE_MS = 3 * 60_000;
/** This many finished runs failing in a row puts a card on the feed. */
export const FAILING_AFTER = 2;
/** Both of those runs finished within this long, so a weekly job's last two count but older history never does. */
export const FAILING_WINDOW_MS = 8 * 24 * 60 * 60_000;
/** Finished runs the bridge sends per schedule, newest first. */
export const MAX_RECENT_RUNS = 5;

const iso = z.string().datetime();
const line = (max: number) => z.string().min(1).max(max);
/** A reader job's sweep time, local's wall clock to the minute: `2026-12-07T07:00`. */
const WORK_SLOT_RE = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/;

const lastRunSchema = z
  .object({
    at: iso.nullable(),
    result: z.enum(["ok", "failed", "skipped", "running", "unknown"]),
    note: line(160).optional(),
    url: z.string().regex(/^https:\/\/github\.com\//).max(300).optional(),
  })
  .strict();

/**
 * One finished run. `id` stays the same for that run: GitHub's run id, launchd's run count and when it
 * was seen. "unknown" is a run whose outcome or finish time the Mac could not know: it breaks a streak.
 */
const recentRunSchema = z
  .object({
    id: line(120),
    at: iso,
    result: z.enum(["ok", "failed", "skipped", "unknown"]),
    url: z.string().regex(/^https:\/\/github\.com\//).max(300).optional(),
  })
  .strict();

export const scheduleSchema = z
  .object({
    id: z.string().regex(SCHEDULE_ID_PATTERN),
    source: z.enum(SCHEDULE_SOURCES),
    name: line(80),
    what: line(200),
    when: line(120),
    group: z.enum(SCHEDULE_GROUPS),
    on: z.boolean(),
    lastRun: lastRunSchema.nullable(),
    /** Finished runs, newest first. An always-on job has none: it never finishes as ok. */
    runs: z.array(recentRunSchema).max(MAX_RECENT_RUNS).optional(),
    nextRun: iso.nullable(),
    /** A Mac reader job's passes and last real work, from the file it writes (bridge readerWork): its runs can't say. */
    work: z.object({ up: iso, seen: iso, at: iso.optional(), slot: z.string().regex(WORK_SLOT_RE).optional() }).strict().optional(),
    /**
     * A Mac job's last ok run that did its work, from the `<job>.worked.json` it writes (bridge jobWorked), null when no
     * run has yet; absent for a job that notes none. A run that exits 0 with nothing to do says nothing of the step that
     * failed, so a failure's record clears only after one that did (greenSince).
     */
    worked: iso.nullable().optional(),
    /**
     * A timed Mac job loaded with launchd's run count at 0 (a bootstrap resets it: switched on, or the Mac restarted):
     * when the bridge first saw it so. Gone from its first run, which a run stopped by a signal counts as too.
     */
    loaded: iso.optional(),
    /** With `loaded`: when its first run is due, one interval or the next calendar time after it (RunAtLoad false). */
    firstDue: iso.optional(),
    toggle: z.union([z.object({ can: z.literal(true) }).strict(), z.object({ can: z.literal(false), why: line(200) }).strict()]),
  })
  .strict()
  .refine((item) => item.id.startsWith(`${item.source}:`), "a schedule's id must start with its source");

export const schedulesSnapshotSchema = z
  .object({
    at: iso,
    items: z.array(scheduleSchema).max(MAX_SCHEDULES),
    sources: z
      .array(z.object({ source: z.enum(SCHEDULE_SOURCES), ok: z.boolean(), at: iso.nullable(), error: line(160).optional() }).strict())
      .max(2),
  })
  .strict()
  .refine((value) => new Set(value.items.map((item) => item.id)).size === value.items.length, "a schedule is listed twice");

export type BridgeSchedule = z.infer<typeof scheduleSchema>;
export type SchedulesSnapshot = z.infer<typeof schedulesSnapshotSchema>;
export type LastRun = z.infer<typeof lastRunSchema>;
export type RecentRun = z.infer<typeof recentRunSchema>;

export type Schedule = BridgeSchedule;

export interface SchedulesResponse {
  /** When the bridge read them; null before its first snapshot. */
  at: string | null;
  /** True once `at` is over SCHEDULES_STALE_MS old. */
  stale: boolean;
  items: Schedule[];
  sources: SchedulesSnapshot["sources"];
}

export interface Streak {
  /** The oldest of its failed runs within FAILING_WINDOW_MS: the "failing since". */
  start: RecentRun;
  newest: RecentRun;
  length: number;
}

/**
 * The newest finished run, as failingStreak reads it: lastRun is the newest created (a GitHub run's created time, or
 * still running), so a rerun of an older run that failed since, or a pass under a running one, would misread.
 */
export function newestFinished(item: Schedule): RecentRun | LastRun | null {
  return [...(item.runs ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? (item.lastRun?.result === "running" ? null : item.lastRun);
}

/** The schedules whose ok runs note when they did their work (the bridge's NOTES_WORK), known while no reading shows them. */
export const NOTES_WORK_IDS: readonly string[] = ["mac:dev.rivet-agents.daily-post"];

/** How far a work note may be after the bridge's time for the run that wrote it: a pass reads its jobs in turn. */
export const WORKED_SLACK_MS = 120_000;

/**
 * Whether the schedule reads green again for a failure that began at `since`: false while its newest finished run
 * failed, true when that run passed after `since`, else null (nothing to say yet). A job that notes when an ok run did
 * its work (`worked`, null until one has) reads green only once that work is newer than `since`, more than
 * WORKED_SLACK_MS after its last failed or unseen run, no older than the oldest run the reading still holds, and no
 * more than WORKED_SLACK_MS after its newest finished run: a run that exits 0 because it had nothing to do never
 * reached the step that failed. One job's record was once set fixed by two such runs while every send still
 * got the bridge's 403. A job in NOTES_WORK_IDS whose reading has no `worked` (a bridge from before the notes) cannot
 * say either.
 */
export function greenSince(item: Schedule, since: string): boolean | null {
  const newest = newestFinished(item);
  if (newest?.result === "failed") return false;
  if (newest?.result !== "ok" || !newest.at || !(Date.parse(newest.at) > Date.parse(since))) return null;
  if (item.worked === undefined) return NOTES_WORK_IDS.includes(item.id) ? null : true;
  if (item.worked === null) return null;
  // The note is written as an ok run ends, and the bridge times a run at the start of the pass that sees it ended (a
  // pass reads its jobs in turn), so a run may end up to WORKED_SLACK_MS after its time: the note may be that far
  // after its own run's time, and must be further than that after a failed one's. Runs the bridge missed ("unknown")
  // may have failed after the work. Only the newest runs are held, so a note older than all of them may have failures
  // after it that the reading no longer shows. A note further ahead (a clock set ahead) cannot say.
  const worked = Date.parse(item.worked);
  const runs = item.runs ?? [];
  const failedAt = Math.max(...runs.filter((run) => run.result === "failed" || run.result === "unknown").map((run) => Date.parse(run.at)));
  const oldest = runs.length ? Math.min(...runs.map((run) => Date.parse(run.at))) : -Infinity;
  return worked > Math.max(Date.parse(since), failedAt + WORKED_SLACK_MS) && worked >= oldest && worked <= Date.parse(newest.at) + WORKED_SLACK_MS ? true : null;
}

/** The newest finished runs failing in a row within FAILING_WINDOW_MS, when at least FAILING_AFTER of them did. */
export function failingStreak(item: Schedule, now: Date): Streak | null {
  if (item.group === "always-on") return null;
  const runs = [...(item.runs ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const end = runs.findIndex((run) => run.result !== "failed" || now.getTime() - Date.parse(run.at) > FAILING_WINDOW_MS);
  const failed = runs.slice(0, end < 0 ? runs.length : end);
  if (failed.length < FAILING_AFTER) return null;
  return { start: failed[failed.length - 1]!, newest: failed[0]!, length: failed.length };
}
