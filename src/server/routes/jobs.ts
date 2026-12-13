import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";

import type { AuditEntry } from "../../shared/command.js";
import { macReason } from "../../shared/machine-text.js";
import {
  AWAITING_NOTE,
  confirmLine,
  isUpCheck,
  jobChangeSchema,
  jobCreateSchema,
  jobCron,
  JOB_ID_PATTERN,
  JOB_LOG_LINES,
  MAX_ACTIVE_JOBS,
  MAX_AWAITING_JOBS,
  NOT_APPROVED_NOTE,
  jobRemoveSchema,
  nextRunTime,
  opensChat,
  overnightChangeSchema,
  runReportSchema,
  dayTimeWords,
  taskReportSchema,
  whenWords,
  type JobAction,
  type JobSpec,
} from "../../shared/jobs.js";
import type { ActionRequest, CommandStore } from "../commandstore.js";
import { hasBearer, HttpError, json, readJson, requireBearer, requireSameOrigin } from "../httputil.js";
import { JOB_NOTE_PREFIX, type JobOutcome } from "../jobs.js";
import { pushFailing } from "./schedules.js";
import { redactBody, redactLog } from "../redact.js";
import { guardedInterval } from "../timers.js";
import type { Router } from "./router.js";

// Your own jobs. Rivet sets one with the board token once you say Yes on its confirm card; the phone pauses, runs or
// deletes a red one with its session. The Mac schedules each job (bridge/lib/jobs.mjs), and the job's runs report here
// with the bridge token. The server is the one writer of a job's state: a paused or deleted job's runs are refused here,
// whatever the Mac still does.

const JOB_BODY_MAX = 8 * 1024;
const RUN_BODY_MAX = 32 * 1024;
const PREFIX = "/api/jobs/";
const BRIDGE_PREFIX = "/api/bridge/jobs/";
const SWEEP_MS = 60_000;
/** A job the Mac could not make says so: its Resume makes it again. */
const NOT_SET = "Not set on the Mac";

type Sent = { status: number; entry: AuditEntry; error?: string; undelivered?: boolean };

export interface JobRouteDeps {
  dispatch(kind: "job", clientId: string, request: ActionRequest, at: string): Sent;
  sentBody(sent: Sent): unknown;
  /** The apps an up check may name; the names in RIVET_HEALTH_URLS by default. */
  upApps?: ReadonlySet<string>;
}

/** A job id: "j-" and 8 characters the server picks. */
function newJobId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return `j-${Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("")}`;
}

/** What the Mac makes a job's automation from. */
const actionSpec = (job: JobSpec) => ({ name: job.name, words: job.words, kind: job.kind, ...(job.check ? { check: job.check } : {}), cron: jobCron(job.when) });

/** `/api/jobs/<id>` or `/api/bridge/jobs/<id>/<tail>`: the job id, or a 404. */
function jobIdOf(pathname: string, prefix: string, tail?: string): string {
  const rest = pathname.slice(prefix.length);
  const [id, more, ...extra] = rest.split("/");
  if (!id || !JOB_ID_PATTERN.test(id) || extra.length || (tail === undefined ? more !== undefined : more !== tail)) throw new HttpError(404, "not found");
  return id;
}

export function registerJobs(router: Router, commands: CommandStore, deps: JobRouteDeps): { acked(entry: AuditEntry): void } {
  const { config, bridge, requireSession, push, logger, now, addUpdate, schedules } = router.deps;
  const jobs = schedules.jobs;
  const upApps = deps.upApps ?? new Set(config.healthChecks.map((check) => check.name));

  /** Rivet's board token, or your session from the app itself: which one it was. */
  function requireWriter(request: IncomingMessage): "board" | "session" {
    if (hasBearer(request, config.boardTokenDigest)) return "board";
    requireSameOrigin(request, config.origin);
    requireSession(request);
    return "session";
  }

  /**
   * A finished run's red cards, then the Seen updates due: the store keeps one until its card is in (200, or 409 as its
   * id is on the board already), so a refused one goes again at a later sweep. A refusal is logged once.
   * A refused write still rewrites the board (a full one answers 507 after it), so the pass stops at the first refusal,
   * and a refused note waits a few minutes before it goes again. Notes refused least go first, so one the board always
   * refuses sinks. Once one refused before is in, the pass stops too: the board had no room, so it sends no more now.
   * A board at MAX_CARDS still makes room as it does for every update card (roomForCards: Seen ones first, then the
   * oldest), so a later card can push one already in off it.
   */
  function publish(outcome: JobOutcome | undefined): void {
    if (outcome) pushFailing(push, logger, outcome.fresh);
    const at = now();
    for (const id of jobs.dropStaleNotes(at)) logger.error(`[jobs] update ${id} dropped: still not added two days after it was due`);
    for (const note of jobs.dueNotes(at)) {
      const added = addUpdate({ id: note.id, title: note.title, ask: note.ask });
      if (added.status === 200 || added.status === 409) {
        jobs.noteSent(note.id);
        if (note.tries === 0) continue;
      } else if (jobs.noteRefused(note.id, at) === 1) logger.error(`[jobs] update ${note.id} not added: ${added.error ?? added.status}; it goes again in a few minutes`);
      break;
    }
  }

  function sweep(): void {
    publish(jobs.sweep(now()));
  }
  if (config.overnightNoticeSeen) jobs.seedNotice(now());

  // "Run jobs while I sleep": kept, though the app no longer calls it; the switch is hidden, default on.
  router.on("GET", "/api/settings/overnight", ({ request, response }) => {
    requireSession(request);
    json(response, 200, jobs.overnight());
  });

  router.on("PUT", "/api/settings/overnight", async ({ request, response }) => {
    requireSameOrigin(request, config.origin);
    requireSession(request);
    const parsed = overnightChangeSchema.safeParse(await readJson(request, JOB_BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid overnight settings");
    // Off only holds runs, as a pause does; on lets every job run overnight again.
    if (parsed.data.on) router.deps.requirePasskeySession(request, "let jobs run overnight");
    json(response, 200, jobs.setOvernight(parsed.data, now()));
  });

  // A limit card's "Use <other plan>" (http.ts): one Run now on that plan, the card's answer standing in for the tap.
  router.deps.jobRunsFrom((id, plan, clientId) => {
    const at = now();
    const refusal = jobs.switchRefusal(id, plan, at);
    if (refusal) return refusal;
    const sent = deps.dispatch("job", clientId, { job: { op: "run", id, plan } }, at.toISOString());
    if (sent.status !== 202) return "it couldn't be sent to run just now";
    jobs.ownRun(sent.entry.id, at);
    return null;
  });

  // Guarded: a database error thrown in a timer would exit the server; the next minute sweeps again.
  const timer = guardedInterval(sweep, SWEEP_MS, "jobs", logger);
  router.onClose(() => clearInterval(timer));

  /** An earlier try under this clientId: the same request gets its answer again, anything else a 409. */
  function replay(clientId: string, same: (job: JobAction | undefined) => boolean): AuditEntry | null {
    const existing = commands.getActionByClientId(clientId);
    if (!existing) return null;
    if (existing.kind !== "job" || !same(existing.job)) throw new HttpError(409, "clientId was already used for a different action");
    return existing;
  }

  function parse<T>(schema: { safeParse(body: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, body: unknown, what: string): T {
    // Checked as sent, then redacted and checked again, as parseRedacted does.
    const sent = schema.safeParse(body);
    const parsed = sent.success ? schema.safeParse(redactBody(sent.data)) : sent;
    if (!parsed.success) throw new HttpError(400, `invalid ${what}: ${parsed.error.issues[0]?.message ?? "bad input"}`);
    return parsed.data;
  }

  router.on("GET", "/api/jobs", ({ request, response }) => {
    if (!hasBearer(request, config.boardTokenDigest)) requireSession(request);
    sweep();
    json(response, 200, jobs.list(now()));
  });

  router.on("POST", "/api/jobs", async ({ request, response }) => {
    const writer = requireWriter(request);
    if (writer === "session") router.deps.requirePasskeySession(request, "set a job");
    const body = parse(jobCreateSchema, await readJson(request, JOB_BODY_MAX), "job");
    if (body.job.check && isUpCheck(body.job.check) && !upApps.has(body.job.check.app))
      throw new HttpError(400, `invalid job: ${body.job.check.app} is not a registered app with a public health check`);
    const at = now();
    const line = confirmLine(body.job);
    // A job that opens a chat on the Mac (a task, or a check that looks into its red), and every agent session holds the
    // board token: one it sets waits here, unsent, until the owner turns it on in the app with a passkey (approve below). A
    // card's Yes is no such OK. A check that only cards opens no chat, and is set as before.
    const awaiting = writer === "board" && opensChat(body.job);
    if (body.dryRun) {
      if (awaiting && jobs.awaitingCount() >= MAX_AWAITING_JOBS) throw new HttpError(409, `${MAX_AWAITING_JOBS} jobs are waiting for the OK in the app already: turn one on or delete one first`);
      if (!awaiting && jobs.activeCount() >= MAX_ACTIVE_JOBS) throw new HttpError(409, `${MAX_ACTIVE_JOBS} jobs are on already: pause or delete one first`);
      json(response, 200, { line, whenText: whenWords(body.job.when), nextRun: nextRunTime(body.job.when, at)?.toISOString() ?? null });
      return;
    }
    const spec = actionSpec(body.job);
    const existing = replay(body.clientId, (job) => job?.op === "create" && JSON.stringify(job.spec) === JSON.stringify(spec));
    if (existing) {
      const job = jobs.get(existing.job!.id);
      json(response, 200, { entry: existing, line, ...(job ? { job: jobs.view(job, at) } : {}) });
      return;
    }
    const id = newJobId();
    const made = jobs.create(id, body.job, at, awaiting);
    if (!made.ok) throw new HttpError(409, made.reason);
    if (awaiting) {
      json(response, 202, { line, job: jobs.view(jobs.get(id)!, at) });
      return;
    }
    const sent = deps.dispatch("job", body.clientId, { job: { op: "create", id, spec } }, at.toISOString());
    if (sent.status !== 202) {
      jobs.remove(id);
      json(response, sent.status, deps.sentBody(sent));
      return;
    }
    jobs.sentAction(id, sent.entry.id);
    json(response, 202, { entry: sent.entry, line, job: jobs.view(jobs.get(id)!, at) });
  });

  router.onPrefix("PATCH", PREFIX, async ({ request, response, url }) => {
    const writer = requireWriter(request);
    const id = jobIdOf(url.pathname, PREFIX);
    const body = parse(jobChangeSchema, await readJson(request, JOB_BODY_MAX), "job change");
    // A pause only stops a job and a run is one run of a job that is on (a paused one is refused below), so a session a
    // device code alone made may still send either; a resume switches the schedule back on.
    if (writer === "session" && body.op === "resume") router.deps.requirePasskeySession(request, "resume a job");
    // The OK on an awaiting task is the owner's alone, from the app: the board token, which set the task, never gives it.
    if (body.op === "approve") {
      if (writer !== "session") throw new HttpError(403, "only the app can turn a job on");
      router.deps.requirePasskeySession(request, "turn on a job");
    }
    const existing = replay(body.clientId, (job) => job?.id === id && (job.op === body.op || ((body.op === "resume" || body.op === "approve") && job.op === "create")));
    if (existing) {
      json(response, 200, existing);
      return;
    }
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, "no such job");
    const remake = body.op === "resume" && job.state === "paused" && !!job.note?.startsWith(NOT_SET);
    const at = now();
    if (job.state === "removing") throw new HttpError(409, "it is being deleted");
    if (body.op === "approve") {
      const approved = jobs.approve(id, at);
      if (!approved.ok) throw new HttpError(409, approved.reason);
      // The job as it was set: a job has no edit, so the OK is for these words and no others.
      const sent = deps.dispatch("job", body.clientId, { job: { op: "create", id, spec: actionSpec(job.spec) } }, at.toISOString());
      if (sent.status === 202) jobs.sentAction(id, sent.entry.id);
      else jobs.unapprove(id);
      json(response, sent.status, deps.sentBody(sent));
      return;
    }
    // Nothing but its OK or its Delete changes an awaiting task: no pause, resume or run moves it past the OK.
    if (job.state === "awaiting") throw new HttpError(409, AWAITING_NOTE);
    // A job that opens a chat and that the owner never turned on with a passkey (one from before approved_at was kept) is
    // only his to resume or run: the board token's resume or Run now never sends it to the Mac. His session's still do.
    if (writer === "board" && (body.op === "resume" || body.op === "run") && opensChat(job.spec) && job.approvedAt === null) throw new HttpError(409, NOT_APPROVED_NOTE);
    if (body.op === "run" && job.state === "paused") throw new HttpError(409, "it is paused: resume it first");
    if (body.op === "run" && jobs.isRunning(id)) throw new HttpError(409, "it is running now");
    const before = job.state;
    if (body.op !== "run") {
      const changed = jobs.setState(id, body.op === "pause" ? "paused" : "active", at);
      if (!changed.ok) throw new HttpError(409, changed.reason);
    }
    const sent = deps.dispatch("job", body.clientId, { job: remake ? { op: "create", id, spec: actionSpec(job.spec) } : { op: body.op, id } }, at.toISOString());
    // A pause holds here whatever the Mac does; a resume the Mac never got is undone.
    if (sent.status !== 202 && body.op === "resume") jobs.setState(id, before, at, job.note);
    // A run changes no state, so it never stands in for the newest change whose failure undoes it. Only the owner's own Run
    // now from the app passes the overnight switch; one sent with the board token is held like a scheduled run.
    if (sent.status === 202 && body.op !== "run") jobs.sentAction(id, sent.entry.id);
    // His passkey resume (checked above) is his OK on a job that opens a chat and had none.
    if (sent.status === 202 && body.op === "resume" && writer === "session" && opensChat(job.spec)) jobs.approvedNow(id, at);
    if (sent.status === 202 && body.op === "run" && writer === "session") jobs.ownRun(sent.entry.id, at);
    json(response, sent.status, deps.sentBody(sent));
  });

  router.onPrefix("DELETE", PREFIX, async ({ request, response, url }) => {
    requireWriter(request);
    const id = jobIdOf(url.pathname, PREFIX);
    const body = parse(jobRemoveSchema, await readJson(request, JOB_BODY_MAX), "job removal");
    const existing = replay(body.clientId, (job) => job?.op === "remove" && job.id === id);
    if (existing) {
      json(response, 200, existing);
      return;
    }
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, "no such job");
    // An awaiting task was never sent to the Mac: there is no automation to remove, so it goes here and now.
    if (job.state === "awaiting") {
      jobs.remove(id);
      return json(response, 200, { ok: true });
    }
    const sent = deps.dispatch("job", body.clientId, { job: { op: "remove", id } }, now().toISOString());
    // It goes when the Mac says its automation went too: an automation left behind would run on, out of sight.
    if (sent.status === 202) {
      jobs.markRemoving(id);
      jobs.sentAction(id, sent.entry.id);
    }
    json(response, sent.status, deps.sentBody(sent));
  });

  router.onPrefix("PUT", BRIDGE_PREFIX, async ({ request, response, url }) => {
    requireBearer(request, config.bridgeTokenDigest);
    const report = url.pathname.endsWith("/report");
    const id = jobIdOf(url.pathname, BRIDGE_PREFIX, report ? "report" : "runs");
    const raw = await readJson(request, RUN_BODY_MAX);
    bridge.seen();
    sweep();
    if (report) {
      const body = parse(taskReportSchema, raw, "job report");
      const done = jobs.report(id, body.run, body.state, body.line, body.url, now(), body.limit);
      if (done.status !== 200) throw new HttpError(done.status, done.error ?? "refused");
      publish(done.outcome);
      json(response, 200, { ok: true });
      return;
    }
    // The log is read as one run before each line alone, so a value under its name goes.
    const sent = runReportSchema.safeParse(raw);
    const body = parse(runReportSchema, sent.success && sent.data.log ? { ...sent.data, log: redactLog(sent.data.log, JOB_LOG_LINES) } : raw, "run report");
    if (body.state === "start" || body.state === "look") {
      const started = body.state === "start" ? jobs.start(id, body, now()) : jobs.look(id, body, now());
      if (!started) throw new HttpError(404, "no such job");
      json(response, 200, started);
      return;
    }
    const done = jobs.finish(id, body, now());
    if (done.status !== 200) throw new HttpError(done.status, done.error ?? "refused");
    publish(done.outcome);
    json(response, 200, { ok: true });
  });

  return {
    /**
     * The Mac's answer to a job action: a job it could not make stays paused, saying why, a resume it could not do is
     * undone, a Run now it could not start lets go of its run, and a job goes once its automation is removed, or is
     * back as it was, saying why, when it could not be.
     */
    acked(entry: AuditEntry): void {
      const action = entry.job;
      if (entry.kind !== "job" || !action) return;
      const failed = entry.status === "failed" || entry.status === "refused";
      const job = jobs.get(action.id);
      if (!job) return;
      // A late answer to an older action (a retried ack) never undoes a newer one; a make that failed under a pause
      // still marks it not set, so its Resume makes it again.
      const newest = job.lastAction === entry.id;
      // The Mac's reason only when it is a sentence; one built from a raw error (an errno, a stack) says the fallback.
      const why = (fallback: string) => macReason(entry.detail?.reason, fallback).replace(/\.$/, "");
      if (action.op === "create" && failed && (newest || job.state === "paused")) jobs.notSet(action.id, `${NOT_SET}: ${why("the Mac could not make its automation")}. Resume to try again, or Delete.`);
      else if (action.op === "remove" && entry.status === "succeeded") jobs.remove(action.id);
      else if (action.op === "remove" && failed && newest) jobs.unremove(action.id, `Delete did not go through: ${why("the Mac could not remove its automation")}. Try again.`);
      else if (action.op === "resume" && failed && newest) jobs.setState(action.id, "paused", now(), `Resume did not go through: ${why("the Mac could not switch it on")}.`);
      else if (action.op === "run" && failed) jobs.runNotStarted(action.id, entry.id, why("the Mac could not run it"), now());
      else if (action.op === "create" && entry.status === "succeeded") {
        const next = nextRunTime(job.spec.when, now());
        jobs.queueNote({ id: `${JOB_NOTE_PREFIX}${job.id}-set`, title: `Job set: ${job.spec.name}`, ask: `${whenWords(job.spec.when)}.${next ? ` Next run ${dayTimeWords(next)}.` : ""}` }, now());
        publish(undefined);
      }
    },
  };
}
