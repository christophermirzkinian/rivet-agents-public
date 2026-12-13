import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BoardResponse, Reply } from "../src/shared/board.js";
import type { AuditEntry } from "../src/shared/command.js";
import { MAX_TASK_RUNS_A_DAY, opensChat, type JobSpec, type JobsResponse } from "../src/shared/jobs.js";
import { MAX_CARDS } from "../src/server/http.js";
import { bearer, BOARD_TOKEN, BRIDGE_TOKEN, browser, EXAMPLE_BOARD, fakeClock, putBoard, startServer, type TestServer } from "./helpers.js";

// 7:00am Saturday 24 Oct 2026 local time.
const SAT_7AM = Date.parse("2026-10-23T20:00:00.000Z");
const HOUR = 3_600_000;

let server: TestServer;
let cookie: string;
let clock: ReturnType<typeof fakeClock>;
let seq = 0;
const clientId = () => `jobs-${Date.now()}-${(seq += 1)}`;

const SPEC = {
  name: "Notes app up",
  words: "check notes app is up",
  kind: "check",
  check: { probe: "up", app: "notes-app", where: "mac", onRed: "card" },
  when: { every: "day", at: "07:00" },
  cards: "red",
};

beforeEach(async () => {
  clock = fakeClock(SAT_7AM - 30 * 60_000);
  server = await startServer({ RIVET_HEALTH_URLS: "notes-app=https://notes.example.com/healthz" }, { now: clock.now });
  cookie = server.cookie();
  await putBoard(server.base);
});
afterEach(async () => {
  await server.close();
});

const send = (method: string, path: string, body: unknown, headers: Record<string, string> = bearer(BOARD_TOKEN)) =>
  fetch(`${server.base}${path}`, { method, headers, body: JSON.stringify(body) });
const create = (body: Record<string, unknown> = {}, headers?: Record<string, string>) => send("POST", "/api/jobs", { clientId: clientId(), job: SPEC, ...body }, headers);
const list = async () => (await (await fetch(`${server.base}/api/jobs`, { headers: { cookie } })).json()) as JobsResponse;
const report = (id: string, body: Record<string, unknown>, headers = bearer(BRIDGE_TOKEN)) => send("PUT", `/api/bridge/jobs/${id}/runs`, body, headers);
const board = async () => ((await (await fetch(`${server.base}/api/board`, { headers: { cookie } })).json()) as BoardResponse).board!;

async function connectBridge(): Promise<{ events(): { event: string; data: Record<string, unknown> }[]; waitFor(n: number): Promise<void>; abort(): void }> {
  const controller = new AbortController();
  const response = await fetch(`${server.base}/api/bridge/events`, { headers: bearer(BRIDGE_TOKEN), signal: controller.signal });
  expect(response.status).toBe(200);
  let buffer = "";
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
      }
    } catch {}
  })();
  const events = () =>
    buffer
      .split("\n\n")
      .filter((block) => block.startsWith("event:"))
      .map((block) => {
        const fields = Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]));
        return { event: fields.event!, data: JSON.parse(fields.data!) as Record<string, unknown> };
      })
      .filter((event) => event.event === "job");
  const waitFor = async (count: number) => {
    for (let i = 0; i < 200 && events().length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events().length).toBeGreaterThanOrEqual(count);
  };
  return { events, waitFor, abort: () => controller.abort() };
}

const ack = (id: string, status: string, detail?: Record<string, unknown>) =>
  send("POST", "/api/bridge/action-ack", { id, status, ...(detail ? { detail } : {}) }, bearer(BRIDGE_TOKEN));

/** A job made with the Mac connected and its make acknowledged: a task from the app, as the board token's only waits. */
async function madeJob(spec: Record<string, unknown> = SPEC): Promise<string> {
  const mac = await connectBridge();
  const made = await send("POST", "/api/jobs", { clientId: clientId(), job: spec }, opensChat(spec as JobSpec) ? browser(cookie) : undefined);
  expect(made.status).toBe(202);
  const body = (await made.json()) as { entry: AuditEntry; job: { id: string } };
  await mac.waitFor(1);
  expect((await ack(body.entry.id, "succeeded")).status).toBe(200);
  // Left connected: the server's close ends the stream, where a dropped one holds the close for seconds.
  return body.job.id;
}

describe("job writes", () => {
  it("take the board token or a same-origin session, nothing else", async () => {
    expect((await create({}, { "content-type": "application/json" })).status).toBe(403);
    expect((await create({}, bearer(BRIDGE_TOKEN))).status).toBe(403);
    expect((await create({}, { ...browser(cookie), cookie: "" })).status).toBe(401);
    expect((await create({}, { cookie, "content-type": "application/json" })).status).toBe(403);
    expect((await create({ dryRun: true }, browser(cookie))).status).toBe(200);
    expect((await create({ dryRun: true })).status).toBe(200);
    expect((await fetch(`${server.base}/api/jobs`)).status).toBe(401);
    expect((await fetch(`${server.base}/api/jobs`, { headers: bearer(BRIDGE_TOKEN) })).status).toBe(401);
    expect((await fetch(`${server.base}/api/jobs`, { headers: bearer(BOARD_TOKEN) })).status).toBe(200);
  });

  it("refuses a denied word or script with the reason, and anything extra", async () => {
    const merge = await create({ job: { ...SPEC, words: "merge the ready PRs" } });
    expect(merge.status).toBe(400);
    expect(((await merge.json()) as { error: string }).error).toContain('never does "merge"');
    expect((await create({ job: { ...SPEC, check: { script: "test:deploy", where: "mac", onRed: "card" } } })).status).toBe(400);
    expect((await create({ job: { ...SPEC, check: { script: "deploy:site", where: "mac", onRed: "card" } } })).status).toBe(400);
    expect((await create({ job: { ...SPEC, check: { script: "test", where: "remote", onRed: "card" } } })).status).toBe(400);
    const unknown = await create({ job: { ...SPEC, check: { probe: "up", app: "no-such-app" } } });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toBe("invalid job: no-such-app is not a registered app with a public health check");
    expect((await create({ job: { ...SPEC, check: { probe: "up", app: "notes-app", url: "https://example.com" } } })).status).toBe(400);
    expect((await create({ job: { ...SPEC, command: "rm -rf ~" } })).status).toBe(400);
    expect((await create({ shell: true })).status).toBe(400);
  });

  it("gives the confirm card's line on a dry run and stores nothing", async () => {
    const dry = await create({ dryRun: true });
    expect(await dry.json()).toMatchObject({ line: "New job · Daily 7:00am · Check notes app is up · Card only if red", whenText: "Daily 7:00am", nextRun: "2026-10-23T20:00:00.000Z" });
    expect((await list()).jobs).toEqual([]);
  });

  it("makes nothing while the Mac is off line", async () => {
    const made = await create();
    expect(made.status).toBe(503);
    expect((await list()).jobs).toEqual([]);
  });

  it("sends the Mac the job, says it is set once made, and keeps one the Mac could not make, paused", async () => {
    const mac = await connectBridge();
    const made = await create();
    expect(made.status).toBe(202);
    const body = (await made.json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(1);
    expect(mac.events()[0]!.data.job).toEqual({
      op: "create",
      id: body.job.id,
      spec: { name: "Notes app up", words: "check notes app is up", kind: "check", check: SPEC.check, cron: "0 7 * * *" },
    });
    await ack(body.entry.id, "succeeded");
    const set = (await board()).needs.find((need) => need.id === `jobnote-${body.job.id}-set`);
    expect(set).toMatchObject({ kind: "decision", title: "Job set: Notes app up", ask: "Daily 7:00am. Next run Sat 24 Oct 7:00am.", options: [{ label: "Got it" }], push: "fyi" });

    const other = await create({ job: { ...SPEC, name: "Second" } });
    const second = (await other.json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(2);
    await ack(second.entry.id, "failed", { reason: "no such script" });
    expect((await list()).jobs.map((job) => [job.name, job.state]).sort()).toEqual([["Notes app up", "active"], ["Second", "paused"]]);
    mac.abort();
  });

  it("keeps a job whose make the Mac could not confirm, paused and saying why, so Resume makes it again and Delete removes it", async () => {
    const mac = await connectBridge();
    const made = (await (await create()).json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(1);
    await ack(made.entry.id, "failed", { reason: "the Mac restarted while doing this" });
    const kept = await list();
    expect(kept.jobs[0]).toMatchObject({ id: made.job.id, state: "paused", note: "Not set on the Mac: the Mac restarted while doing this. Resume to try again, or Delete.", nextRun: null });
    expect(kept.limits.active).toBe(0);
    expect(await (await report(made.job.id, { run: "run-00000001", state: "start" })).json()).toEqual({ go: false, note: "paused" });
    expect((await board()).needs.some((need) => need.id === `jobnote-${made.job.id}-set`)).toBe(false);

    const resumed = await send("PATCH", `/api/jobs/${made.job.id}`, { clientId: clientId(), op: "resume" });
    expect(resumed.status).toBe(202);
    await mac.waitFor(2);
    expect(mac.events()[1]!.data.job).toEqual({ op: "create", id: made.job.id, spec: { name: SPEC.name, words: SPEC.words, kind: "check", check: SPEC.check, cron: "0 7 * * *" } });
    expect((await list()).jobs[0]).toMatchObject({ state: "active" });
    await ack(((await resumed.json()) as AuditEntry).id, "failed", { reason: "The Mac could not do it: launchctl refused it." });
    expect((await list()).jobs[0]).toMatchObject({ state: "paused", note: "Not set on the Mac: The Mac could not do it: launchctl refused it. Resume to try again, or Delete." });
    const again = await send("PATCH", `/api/jobs/${made.job.id}`, { clientId: clientId(), op: "resume" });
    await mac.waitFor(3);
    await ack(((await again.json()) as AuditEntry).id, "succeeded");
    expect((await list()).jobs[0]).toMatchObject({ state: "active" });
    expect((await list()).jobs[0]!.note).toBeUndefined();
    expect((await board()).needs.some((need) => need.id === `jobnote-${made.job.id}-set`)).toBe(true);

    const other = (await (await create({ job: { ...SPEC, name: "Other" } })).json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(4);
    await ack(other.entry.id, "failed", { reason: "the Mac restarted while doing this" });
    const gone = await send("DELETE", `/api/jobs/${other.job.id}`, { clientId: clientId() });
    await mac.waitFor(5);
    expect(mac.events()[4]!.data.job).toEqual({ op: "remove", id: other.job.id });
    await ack(((await gone.json()) as AuditEntry).id, "succeeded");
    expect((await list()).jobs.map((job) => job.id)).toEqual([made.job.id]);
    mac.abort();
  });

  it("keeps a job its Resume made again running when the first make's failure is acknowledged again late", async () => {
    const mac = await connectBridge();
    const made = (await (await create()).json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(1);
    await ack(made.entry.id, "failed", { reason: "launchctl refused it" });
    const resumed = await send("PATCH", `/api/jobs/${made.job.id}`, { clientId: clientId(), op: "resume" });
    await mac.waitFor(2);
    await ack(((await resumed.json()) as AuditEntry).id, "succeeded");
    expect((await list()).jobs[0]).toMatchObject({ state: "active" });
    await ack(made.entry.id, "failed", { reason: "launchctl refused it" });
    const kept = (await list()).jobs[0]!;
    expect(kept.state).toBe("active");
    expect(kept.note).toBeUndefined();
    mac.abort();
  });

  it("marks a job not set when its make fails after it was paused, so its Resume makes it again", async () => {
    const mac = await connectBridge();
    const made = (await (await create()).json()) as { entry: AuditEntry; job: { id: string } };
    await mac.waitFor(1);
    expect((await send("PATCH", `/api/jobs/${made.job.id}`, { clientId: clientId(), op: "pause" })).status).toBe(202);
    await mac.waitFor(2);
    await ack(made.entry.id, "failed", { reason: "launchctl refused it" });
    expect((await list()).jobs[0]).toMatchObject({ state: "paused", note: "Not set on the Mac: launchctl refused it. Resume to try again, or Delete." });
    await send("PATCH", `/api/jobs/${made.job.id}`, { clientId: clientId(), op: "resume" });
    await mac.waitFor(3);
    expect(mac.events()[2]!.data.job).toMatchObject({ op: "create", id: made.job.id });
    mac.abort();
  });

  it("answers a retry of the same clientId the same, and refuses a different one", async () => {
    const mac = await connectBridge();
    const id = clientId();
    const first = await send("POST", "/api/jobs", { clientId: id, job: SPEC });
    expect(first.status).toBe(202);
    const again = await send("POST", "/api/jobs", { clientId: id, job: SPEC });
    expect(again.status).toBe(200);
    expect((await list()).jobs).toHaveLength(1);
    expect((await send("POST", "/api/jobs", { clientId: id, job: { ...SPEC, name: "Other" } })).status).toBe(409);
    mac.abort();
  });

  it("pauses, runs and deletes a job; a paused job's runs are refused", async () => {
    const id = await madeJob();
    const mac = await connectBridge();
    expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "pause" }, browser(cookie))).status).toBe(202);
    expect((await list()).jobs[0]!.state).toBe("paused");
    expect(await (await report(id, { run: "run-00000001", state: "start" })).json()).toEqual({ go: false, note: "paused" });
    expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "run" })).status).toBe(409);
    expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "resume" })).status).toBe(202);
    expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "run" })).status).toBe(202);
    await mac.waitFor(3);
    expect(await (await report(id, { run: "run-00000003", state: "start", manual: true })).json()).toMatchObject({ go: true });
    const busy = await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "run" });
    expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([409, "it is running now"]);
    expect((await report(id, { run: "run-00000003", state: "green" })).status).toBe(200);
    expect(mac.events().map((event) => (event.data.job as { op: string }).op)).toEqual(["pause", "resume", "run"]);
    // Delete keeps the job, running nothing, until the Mac says its automation went; a failure puts it back.
    const first = await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() });
    expect(first.status).toBe(202);
    expect((await list()).jobs[0]!.state).toBe("removing");
    expect(await (await report(id, { run: "run-00000002", state: "start" })).json()).toEqual({ go: false, note: "it is being deleted" });
    expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "pause" })).status).toBe(409);
    await mac.waitFor(4);
    await ack(((await first.json()) as AuditEntry).id, "failed", { reason: "The Mac could not do it: launchctl refused it." });
    expect((await list()).jobs[0]).toMatchObject({ state: "active", note: "Delete did not go through: The Mac could not do it: launchctl refused it. Try again." });
    const again = await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() });
    expect(again.status).toBe(202);
    await mac.waitFor(5);
    await ack(((await again.json()) as AuditEntry).id, "succeeded");
    expect((await list()).jobs).toEqual([]);
    expect((await report(id, { run: "run-00000002", state: "start" })).status).toBe(404);
    expect((await send("PATCH", "/api/jobs/j-../../x", { clientId: clientId(), op: "run" })).status).toBe(404);
    mac.abort();
  });
});

describe("job action answers", () => {
  it("undo a change only for the job's newest action, so a late failed resume never pauses a newer one", async () => {
    const id = await madeJob();
    const mac = await connectBridge();
    const patch = async (op: string) => ((await (await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op })).json()) as AuditEntry).id;
    await patch("pause");
    const firstResume = await patch("resume");
    await patch("pause");
    const secondResume = await patch("resume");
    await mac.waitFor(4);
    await ack(secondResume, "succeeded");
    await ack(firstResume, "failed", { reason: "launchctl refused it" });
    expect((await list()).jobs[0]!.state).toBe("active");
    mac.abort();
  });

  it("undo a failed resume even after a Run now sent behind it, as a run changes no state", async () => {
    const id = await madeJob();
    const mac = await connectBridge();
    const patch = async (op: string) => ((await (await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op })).json()) as AuditEntry).id;
    await patch("pause");
    const resume = await patch("resume");
    const run = await patch("run");
    await mac.waitFor(3);
    await ack(resume, "failed", { reason: "launchctl refused it" });
    expect((await list()).jobs[0]).toMatchObject({ state: "paused", note: "Resume did not go through: launchctl refused it." });
    await ack(run, "refused", { reason: "skipped: paused" });
    expect((await list()).jobs[0]!.state).toBe("paused");
    mac.abort();
  });

  it("keep the Mac's reason out of a note when it carries a raw error, saying the fallback instead", async () => {
    const id = await madeJob();
    const mac = await connectBridge();
    const patch = async (op: string) => ((await (await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op })).json()) as AuditEntry).id;
    await patch("pause");
    const resume = await patch("resume");
    await mac.waitFor(2);
    await ack(resume, "failed", { reason: "The Mac could not do it: ENOENT: no such file or directory, open '/x/job.plist'" });
    expect((await list()).jobs[0]).toMatchObject({ state: "paused", note: "Resume did not go through: the Mac could not switch it on." });
    const removing = await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() });
    await mac.waitFor(3);
    await ack(((await removing.json()) as AuditEntry).id, "failed", { reason: "The Mac could not do it: Error: spawn launchctl EACCES" });
    expect((await list()).jobs[0]).toMatchObject({ note: "Delete did not go through: the Mac could not remove its automation. Try again." });
    mac.abort();
  });
});

describe("a task's Run now the Mac could not start", () => {
  const TASK = { name: "Issues", words: "look over the open issues", kind: "task", when: { every: "week", day: "mon", at: "09:00" }, cards: "red" };
  const runNow = async () => {
    const sent = await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "run" });
    expect(sent.status).toBe(202);
    return ((await sent.json()) as AuditEntry).id;
  };
  let id = "";

  it("lets go of its run when the Mac says it failed, so Run now can go again at once", async () => {
    id = await madeJob(TASK);
    const mac = await connectBridge();
    const action = await runNow();
    await mac.waitFor(1);
    expect(await (await report(id, { run: "run-00000001", state: "start", manual: true, usage: 10, action })).json()).toMatchObject({ go: true });
    await ack(action, "failed", { reason: "The Mac could not do it: launchctl refused it." });
    expect((await list()).jobs[0]!.runs[0]).toMatchObject({ id: "run-00000001", result: "skipped", line: "skipped: the Mac did not start it: The Mac could not do it: launchctl refused it" });
    await runNow();
    mac.abort();
  });

  it("says its fallback, not the Mac's raw error, on the run it lets go of", async () => {
    id = await madeJob(TASK);
    const mac = await connectBridge();
    const action = await runNow();
    await mac.waitFor(1);
    expect(await (await report(id, { run: "run-00000001", state: "start", manual: true, usage: 20, action })).json()).toMatchObject({ go: true });
    await ack(action, "failed", { reason: "The Mac could not do it: EACCES: permission denied, open '/x'" });
    expect((await list()).jobs[0]!.runs[0]).toMatchObject({ result: "skipped", line: "skipped: the Mac did not start it: the Mac could not run it" });
    mac.abort();
  });

  it("never lets go of a later Run now's run when an earlier Run now's failure is answered again", async () => {
    id = await madeJob(TASK);
    const mac = await connectBridge();
    const first = await runNow();
    await mac.waitFor(1);
    await ack(first, "refused", { reason: "The server said no." });
    const second = await runNow();
    await mac.waitFor(2);
    expect(await (await report(id, { run: "run-0000000b", state: "start", manual: true, usage: 10, action: second })).json()).toMatchObject({ go: true });
    await ack(second, "succeeded", { reason: "Started on the Mac." });
    await ack(first, "refused", { reason: "The server said no." });
    expect((await list()).jobs[0]!.runs.find((run) => run.id === "run-0000000b")).toMatchObject({ result: "running" });
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { run: "run-0000000b", state: "green", line: "3 issues, none new" }, bearer(BRIDGE_TOKEN))).status).toBe(200);
    mac.abort();
  });

  it("keeps a started Run now running until its chat reports, and a scheduled start never joins it", async () => {
    id = await madeJob(TASK);
    const mac = await connectBridge();
    await runNow();
    await mac.waitFor(1);
    expect(await (await report(id, { run: "run-00000002", state: "start", manual: true, usage: 10 })).json()).toMatchObject({ go: true, job: { name: TASK.name, words: TASK.words } });
    expect(await (await report(id, { run: "run-00000003", state: "start", usage: 10 })).json()).toEqual({ go: false, note: "the last run is still going" });
    clock.advance(3 * 60_000);
    expect((await list()).jobs[0]!.runs.find((run) => run.id === "run-00000002")).toMatchObject({ result: "running" });
    mac.abort();
  });
});

describe("run reports", () => {
  it("take the bridge token only", async () => {
    const id = await madeJob();
    expect((await report(id, { run: "run-00000001", state: "start" }, bearer(BOARD_TOKEN))).status).toBe(401);
    expect((await report(id, { run: "run-00000001", state: "start" }, browser(cookie))).status).toBe(401);
    expect((await report(id, { run: "run 1", state: "start" })).status).toBe(400);
    expect((await report(id, { run: "run-00000001", state: "start" })).status).toBe(200);
    expect((await report(id, { run: "run-00000001", state: "red", log: Array(21).fill("x") })).status).toBe(400);
    expect((await report(id, { run: "run-00000001", state: "red", url: "http://example.com" })).status).toBe(400);
  });

  it("put one Needs-you card on the feed for a red streak, then a Got it card back to green", async () => {
    const id = await madeJob();
    clock.advance(30 * 60_000);
    expect(await (await report(id, { run: "run-00000001", state: "start" })).json()).toMatchObject({ go: true, run: "run-00000001", job: { id, kind: "check", check: SPEC.check } });
    // The log is read as one run: a made-up password under its name goes.
    const log = ["sim 3: 97.9%", "sim 7: 95.1%", "password: | # the sim key", "  correct horse qzvtkfakepass"];
    expect((await report(id, { run: "run-00000001", state: "red", line: "2 of 9 sims out of range", log })).status).toBe(200);
    expect(JSON.stringify(await list())).toContain("sim 7: 95.1%");
    expect(JSON.stringify([await list(), await board()])).not.toContain("qzvtkfakepass");
    const reds = (await board()).needs.filter((need) => need.id.startsWith("schedule-job-"));
    expect(reds).toHaveLength(1);
    expect(reds[0]).toMatchObject({ kind: "decision", title: "Notes app up is red" });
    expect(reds[0]!.ask).toContain("2 of 9 sims out of range");

    clock.advance(24 * HOUR);
    await report(id, { run: "run-00000002", state: "start" });
    await report(id, { run: "run-00000002", state: "red", line: "still out" });
    expect((await board()).needs.filter((need) => need.id.startsWith("schedule-job-")).map((need) => need.id)).toEqual([reds[0]!.id]);
    expect((await list()).jobs[0]).toMatchObject({ redStreak: 2, lastRun: { result: "red", line: "still out" } });

    clock.advance(24 * HOUR);
    await report(id, { run: "run-00000003", state: "start" });
    await report(id, { run: "run-00000003", state: "green", line: "all 9 in range" });
    const after = (await board()).needs;
    expect(after.filter((need) => need.id.startsWith("schedule-job-"))).toEqual([]);
    expect(after.find((need) => need.id === `jobnote-${id}-run-00000003`)).toMatchObject({ kind: "decision", title: "Notes app up is back to green", options: [{ label: "Got it" }], push: "fyi" });
  });

  it("closes a task's run from its chat with rivet job report", async () => {
    const id = await madeJob({ name: "Issues", words: "look over the open issues", kind: "task", when: { every: "week", day: "mon", at: "09:00" }, cards: "every" });
    expect(await (await report(id, { run: "run-00000001", state: "start", usage: 40 })).json()).toMatchObject({ go: true });
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { run: "run-00000001", state: "green", line: "3 issues, none new" }, bearer(BOARD_TOKEN))).status).toBe(401);
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { state: "green", line: "3 issues, none new" }, bearer(BRIDGE_TOKEN))).status).toBe(400);
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { run: "run-00000001", state: "green", line: "3 issues, none new" }, bearer(BRIDGE_TOKEN))).status).toBe(200);
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { run: "run-00000001", state: "green", line: "again" }, bearer(BRIDGE_TOKEN))).status).toBe(409);
    expect((await board()).needs.find((need) => need.id === `jobnote-${id}-run-00000001`)).toMatchObject({ title: "Issues: green", ask: expect.stringContaining("3 issues, none new") });
  });

  describe("a Seen update the board refused", () => {
    const RETRY = 5 * 60_000;
    const questions = Array.from({ length: MAX_CARDS }, (_, n) => ({ id: `q-${n}`, kind: "question", title: `Question ${n}?` }));
    /** A board full of question cards refuses an update (507). */
    const fullBoard = async () => expect((await putBoard(server.base, { ...EXAMPLE_BOARD, needs: questions })).status).toBe(200);
    const roomAgain = async () => expect((await putBoard(server.base)).status).toBe(200);
    const noteOn = async (id: string) => (await board()).needs.find((need) => need.id === id);
    const run = async (id: string, n: number, state: "green" | "red") => {
      const runId = `run-0000000${n}`;
      await report(id, { run: runId, state: "start" });
      expect((await report(id, { run: runId, state, line: state === "green" ? "up" : "down" })).status).toBe(200);
      return `jobnote-${id}-${runId}`;
    };

    it("goes again at a later sweep, until its card is in, and that row is done", async () => {
      const id = await madeJob({ ...SPEC, cards: "every" });
      await fullBoard();
      clock.advance(30 * 60_000);
      const note = await run(id, 1, "green");
      expect(await noteOn(note)).toBeUndefined();
      // Room again, but a refused note waits a few minutes: the board is not rewritten every request.
      await roomAgain();
      await list();
      expect(await noteOn(note)).toBeUndefined();
      clock.advance(RETRY);
      await list();
      expect(await noteOn(note)).toMatchObject({ title: "Notes app up: green", ask: expect.stringContaining("up") });
      // In, then gone from the board: its row is done, so it is not sent again.
      await roomAgain();
      clock.advance(RETRY);
      await list();
      expect(await noteOn(note)).toBeUndefined();
    });

    it("is dropped two days after it was due", async () => {
      const id = await madeJob({ ...SPEC, cards: "every" });
      await fullBoard();
      clock.advance(30 * 60_000);
      const note = await run(id, 1, "green");
      // Paused, so no newer run takes its place first.
      expect((await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "pause" })).status).toBe(202);
      await roomAgain();
      clock.advance(2 * 24 * HOUR + 60_000);
      await list();
      expect(await noteOn(note)).toBeUndefined();
    });

    it("gives way to a newer run's, and goes with its job", async () => {
      const id = await madeJob({ ...SPEC, cards: "every" });
      await fullBoard();
      clock.advance(30 * 60_000);
      const green = await run(id, 1, "green");
      clock.advance(HOUR);
      // A red after the refused green: the green note goes, so the owner never reads "green" beside the red card.
      await run(id, 2, "red");
      await roomAgain();
      clock.advance(RETRY);
      await list();
      expect(await noteOn(green)).toBeUndefined();

      await fullBoard();
      clock.advance(HOUR);
      const later = await run(id, 3, "red");
      const removed = await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() });
      expect(removed.status).toBe(202);
      await ack(((await removed.json()) as AuditEntry).id, "succeeded");
      expect((await list()).jobs).toEqual([]);
      await roomAgain();
      clock.advance(RETRY);
      await list();
      expect(await noteOn(later)).toBeUndefined();
    });

    it("stays when a later run sends none, and a Job set stays when a run's comes", async () => {
      await fullBoard();
      const id = await madeJob({ ...SPEC, cards: "every" });
      const set = `jobnote-${id}-set`;
      clock.advance(30 * 60_000);
      const green = await run(id, 1, "green");
      expect([await noteOn(set), await noteOn(green)]).toEqual([undefined, undefined]);
      await roomAgain();
      clock.advance(RETRY);
      await list();
      await list();
      expect([!!(await noteOn(set)), !!(await noteOn(green))]).toEqual([true, true]);

      // Cards on red only: red (its card), then green's "back to green" refused, then a green that sends none.
      const quiet = await madeJob({ ...SPEC, name: "Quiet up" });
      await run(quiet, 1, "red");
      await fullBoard();
      clock.advance(HOUR);
      const back = await run(quiet, 2, "green");
      clock.advance(HOUR);
      await run(quiet, 3, "green");
      await roomAgain();
      clock.advance(RETRY);
      await list();
      expect(await noteOn(back)).toMatchObject({ title: "Quiet up is back to green" });
    });

    it("once in after a refusal, sends no more that pass", async () => {
      const one = await madeJob({ ...SPEC, cards: "every" });
      const two = await madeJob({ ...SPEC, name: "Second up", cards: "every" });
      await fullBoard();
      clock.advance(30 * 60_000);
      const first = await run(one, 1, "green");
      const second = await run(two, 1, "green");
      await roomAgain();
      clock.advance(RETRY);
      await list();
      expect([!!(await noteOn(first)), !!(await noteOn(second))]).toEqual([true, false]);
      await list();
      expect([!!(await noteOn(first)), !!(await noteOn(second))]).toEqual([true, true]);
    });
  });

  it("refuses a run reported in the server's missed-run id form, and writes no row for it", async () => {
    const id = await madeJob({ name: "Notes", words: "tidy the open notes", kind: "task", when: { every: "week", day: "mon", at: "09:00" }, cards: "every" });
    const missed = "missed-1761249600000";
    expect((await report(id, { run: missed, state: "start", usage: 10 })).status).toBe(400);
    expect((await report(id, { run: missed, state: "skipped" })).status).toBe(400);
    expect((await send("PUT", `/api/bridge/jobs/${id}/report`, { run: missed, state: "green", line: "done" }, bearer(BRIDGE_TOKEN))).status).toBe(400);
    expect((await list()).jobs[0]!.runs).toEqual([]);
  });

  it("cards a missed run when GET /api/jobs sweeps", async () => {
    await madeJob();
    clock.advance(49 * HOUR);
    const jobs = await list();
    expect(jobs.jobs[0]!.runs.map((run) => run.result)).toEqual(["missed"]);
    expect((await board()).needs.filter((need) => need.id.startsWith("schedule-job-"))).toHaveLength(1);
  });

  it("takes your answer on the red card and passes Rivet the fix detail", async () => {
    const id = await madeJob();
    clock.advance(30 * 60_000);
    await report(id, { run: "run-00000001", state: "start" });
    await report(id, { run: "run-00000001", state: "red", line: "it broke" });
    const card = (await board()).needs.find((need) => need.id.startsWith("schedule-job-"))!;
    const answered = await send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice: "Fix it", rev: card.rev }, browser(cookie));
    expect(answered.status).toBe(201);
    const { replies } = (await (await fetch(`${server.base}/api/replies?handled=false`, { headers: bearer(BOARD_TOKEN) })).json()) as { replies: Reply[] };
    expect(replies.find((reply) => reply.itemId === card.id)).toMatchObject({ choice: "Fix it", item: { ask: expect.stringContaining(`rivet fix schedule job-${id}`) } });
    expect((await board()).needs.filter((need) => need.id.startsWith("schedule-job-"))).toEqual([]);
  });

  it("leaves a limit card unanswered, says why and sends nothing when its switch answer's run cannot start", async () => {
    const id = await madeJob({ name: "Issues", words: "look over the open site issues", kind: "task", when: { every: "day", at: "07:00" }, cards: "red" });
    const mac = await connectBridge();
    await report(id, { run: "run-00000001", state: "start", usage: 10 });
    await send("PUT", `/api/bridge/jobs/${id}/report`, { run: "run-00000001", state: "red", line: "Claude is at its limit until 3 pm. Use ChatGPT for this job?", limit: { plan: "claude", until: "3 pm" } }, bearer(BRIDGE_TOKEN));
    const card = (await board()).needs.find((need) => need.schedule === `job-${id}`)!;
    // Its next run is going when the answer comes.
    await report(id, { run: "run-00000002", state: "start", usage: 10 });
    const refused = await send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice: "Use ChatGPT", rev: card.rev }, browser(cookie));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "It couldn't start on ChatGPT: it is running now." });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mac.events().filter((one) => one.event === "job" && (one.data.job as { op?: string } | undefined)?.op === "run")).toEqual([]);
    expect((await board()).needs.find((need) => need.schedule === `job-${id}`)).toMatchObject({ id: card.id, rev: card.rev });
    const { replies } = (await (await fetch(`${server.base}/api/replies?handled=false`, { headers: bearer(BOARD_TOKEN) })).json()) as { replies: Reply[] };
    expect(replies.filter((reply) => reply.itemId === card.id)).toEqual([]);
    mac.abort();
  });

  it("refuses a limit card's switch at the day's task runs, as a start would be, and relays nothing", async () => {
    const id = await madeJob({ name: "Issues", words: "look over the open site issues", kind: "task", when: { every: "day", at: "07:00" }, cards: "red" });
    const mac = await connectBridge();
    for (let n = 1; n <= MAX_TASK_RUNS_A_DAY; n += 1) {
      const run = `run-0000000${n}`;
      await report(id, { run, state: "start", usage: 10 });
      await send("PUT", `/api/bridge/jobs/${id}/report`, { run, state: "red", line: "Claude is at its limit until 3 pm. Use ChatGPT for this job?", limit: { plan: "claude", until: "3 pm" } }, bearer(BRIDGE_TOKEN));
    }
    const card = (await board()).needs.find((need) => need.schedule === `job-${id}`)!;
    expect(card.options?.map((option) => option.label)).toEqual(["Use ChatGPT", "Wait for Claude"]);
    const refused = await send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice: "Use ChatGPT", rev: card.rev }, browser(cookie));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: `It couldn't start on ChatGPT: ${MAX_TASK_RUNS_A_DAY} task runs today already.` });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mac.events().filter((one) => one.event === "job" && (one.data.job as { op?: string } | undefined)?.op === "run")).toEqual([]);
    expect((await board()).needs.find((need) => need.schedule === `job-${id}`)).toMatchObject({ id: card.id, rev: card.rev });
    const { replies } = (await (await fetch(`${server.base}/api/replies?handled=false`, { headers: bearer(BOARD_TOKEN) })).json()) as { replies: Reply[] };
    expect(replies.filter((reply) => reply.itemId === card.id)).toEqual([]);
    mac.abort();
  });

  it("sends the Mac one Run now on the other plan for a limit card's switch answer, and nothing for Wait or a plain red", async () => {
    const TASK = { name: "Issues", words: "look over the open site issues", kind: "task", when: { every: "day", at: "07:00" }, cards: "red" };
    const [switched, left, plain] = [await madeJob(TASK), await madeJob({ ...TASK, name: "PRs", words: "look over the open PRs" }), await madeJob({ ...TASK, name: "Runs", words: "look over the failed runs" })];
    // The newest bridge connection is the one the server sends to.
    const mac = await connectBridge();
    const jobRuns = () => mac.events().filter((one) => one.event === "job" && (one.data.job as { op?: string } | undefined)?.op === "run");
    const red = async (id: string, run: string, limit?: Record<string, string>) => {
      await report(id, { run, state: "start", usage: 10 });
      await send("PUT", `/api/bridge/jobs/${id}/report`, { run, state: "red", line: limit ? "Claude is at its limit. Use ChatGPT for this job?" : "it broke", ...(limit ? { limit } : {}) }, bearer(BRIDGE_TOKEN));
      return (await board()).needs.find((need) => need.schedule === `job-${id}`)!;
    };
    const answer = (card: { id: string; rev: string }, choice: string) => send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice, rev: card.rev }, browser(cookie));

    const card = await red(switched, "run-00000001", { plan: "claude" });
    expect(card.options?.map((option) => option.label)).toEqual(["Use ChatGPT", "Wait for Claude"]);
    expect((await answer(card, "Use ChatGPT")).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobRuns().map((one) => one.data.job)).toEqual([{ op: "run", id: switched, plan: "chatgpt" }]);

    expect((await answer(await red(left, "run-00000002", { plan: "claude" }), "Wait for Claude")).status).toBe(201);
    const plainCard = await red(plain, "run-00000003");
    expect(plainCard.options?.map((option) => option.label)).toEqual(["Fix it", "Leave it"]);
    expect((await answer(plainCard, "Fix it")).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobRuns()).toHaveLength(1);
    mac.abort();
  });

  it("sends the Mac one Run now on GitHub Copilot for a limit card that offers it, and refuses a limit that offers its own plan", async () => {
    const TASK = { name: "Issues", words: "look over the open site issues", kind: "task", when: { every: "day", at: "07:00" }, cards: "red" };
    const [switched, busy, own] = [await madeJob(TASK), await madeJob({ ...TASK, name: "PRs", words: "look over the open PRs" }), await madeJob({ ...TASK, name: "Runs", words: "look over the failed runs" })];
    const mac = await connectBridge();
    const jobRuns = () => mac.events().filter((one) => one.event === "job" && (one.data.job as { op?: string } | undefined)?.op === "run");
    const limited = async (id: string, run: string, limit: Record<string, string>) => {
      await report(id, { run, state: "start", usage: 10 });
      return send("PUT", `/api/bridge/jobs/${id}/report`, { run, state: "red", line: "Claude is at its limit until 3 pm. Use GitHub Copilot for this job?", limit }, bearer(BRIDGE_TOKEN));
    };
    const cardOf = async (id: string) => (await board()).needs.find((need) => need.schedule === `job-${id}`)!;
    const answer = (card: { id: string; rev: string }, choice: string) => send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice, rev: card.rev }, browser(cookie));

    expect((await limited(switched, "run-00000001", { plan: "claude", until: "3 pm", other: "copilot" })).status).toBe(200);
    const card = await cardOf(switched);
    expect(card).toMatchObject({ ask: "Claude is at its limit until 3 pm. Use GitHub Copilot for this job?", options: [{ label: "Use GitHub Copilot" }, { label: "Wait for Claude" }] });
    expect((await answer(card, "Use GitHub Copilot")).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobRuns().map((one) => one.data.job)).toEqual([{ op: "run", id: switched, plan: "copilot" }]);

    // A switch that cannot start says which plan it was for.
    expect((await limited(busy, "run-00000002", { plan: "claude", other: "copilot" })).status).toBe(200);
    const busyCard = await cardOf(busy);
    await report(busy, { run: "run-00000003", state: "start", usage: 10 });
    const refused = await answer(busyCard, "Use GitHub Copilot");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "It couldn't start on GitHub Copilot: it is running now." });

    // A limit that offers its own plan is no report: the run stays as it was, with no card.
    expect((await limited(own, "run-00000004", { plan: "claude", other: "claude" })).status).toBe(400);
    expect((await limited(own, "run-00000004", { plan: "copilot", other: "copilot" })).status).toBe(400);
    expect(await cardOf(own)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobRuns()).toHaveLength(1);
    mac.abort();
  });
});

describe("a task set with the board token", () => {
  const TASK = { name: "Issues", words: "look over the open issues and say which went stale", kind: "task", when: { every: "week", day: "mon", at: "09:00" }, cards: "red" };
  const WAITING = "it is waiting for the OK in the app";
  const NOT_APPROVED = "it opens a chat and was never turned on in the app: turn it on in the app (Jobs: pause it, then Resume with a passkey)";
  const audit = async () => ((await (await fetch(`${server.base}/api/audit`, { headers: { cookie } })).json()) as { entries: AuditEntry[] }).entries;
  const change = (id: string, op: string, headers?: Record<string, string>, client = clientId()) => send("PATCH", `/api/jobs/${id}`, { clientId: client, op }, headers);
  const refusal = async (response: Response) => [response.status, ((await response.json()) as { error: string }).error];
  const jobsNow = async () => (await list()).jobs.map(({ id, state, nextRun }) => ({ id, state, nextRun }));
  /** The task as the board token leaves it. */
  const waiting = async (job: Record<string, unknown> = TASK) => {
    const made = await create({ job });
    expect(made.status).toBe(202);
    const body = (await made.json()) as { entry?: AuditEntry; line: string; job: { id: string; state: string } };
    expect(body.entry).toBeUndefined();
    expect(body.job.state).toBe("awaiting");
    return body.job.id;
  };
  const quiet = async (mac: Awaited<ReturnType<typeof connectBridge>>) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return mac.events();
  };

  it("waits for the OK: nothing goes to the Mac, with it connected or not, and it has no next run", async () => {
    const offline = await waiting();
    const mac = await connectBridge();
    expect(await refusal(await create({ job: TASK }))).toEqual([409, "a job of that name is on the list already"]);
    const online = await waiting({ ...TASK, name: "PRs", words: "look over the open PRs" });
    expect((await jobsNow()).sort((a, b) => a.id.localeCompare(b.id))).toEqual([offline, online].sort().map((id) => ({ id, state: "awaiting", nextRun: null })));
    expect(await quiet(mac)).toEqual([]);
    expect(await audit()).toEqual([]);
    mac.abort();
  });

  it("is turned on only from the app with a passkey, and the Mac is sent its make once", async () => {
    const value = "d".repeat(43);
    server.app.store.addSession(createHash("sha256").update(value).digest("hex"), HOUR, "device-code");
    const mac = await connectBridge();
    const id = await waiting();
    expect(await refusal(await change(id, "approve"))).toEqual([403, "only the app can turn a job on"]);
    expect(await refusal(await change(id, "approve", browser(`__Host-rivet=${value}`)))).toEqual([403, "sign in with a passkey to turn on a job"]);
    expect(await jobsNow()).toEqual([{ id, state: "awaiting", nextRun: null }]);
    expect(await quiet(mac)).toEqual([]);
    expect(await audit()).toEqual([]);

    const client = clientId();
    const on = await change(id, "approve", browser(cookie), client);
    expect(on.status).toBe(202);
    const entry = (await on.json()) as AuditEntry;
    await mac.waitFor(1);
    expect(mac.events()[0]!.data.job).toEqual({ op: "create", id, spec: { name: "Issues", words: TASK.words, kind: "task", cron: "0 9 * * 1" } });
    expect((await list()).jobs).toMatchObject([{ id, state: "active" }]);
    expect((await change(id, "approve", browser(cookie), client)).status).toBe(200);
    expect(await refusal(await change(id, "approve", browser(cookie)))).toEqual([409, "it is not waiting for an OK"]);
    expect((await ack(entry.id, "succeeded")).status).toBe(200);
    expect(await quiet(mac)).toHaveLength(1);
    expect(await audit()).toHaveLength(1);
    mac.abort();
  });

  it("stays waiting when its OK comes with the Mac off line, so the OK can be given again", async () => {
    const id = await waiting();
    expect((await change(id, "approve", browser(cookie))).status).toBe(503);
    expect(await jobsNow()).toEqual([{ id, state: "awaiting", nextRun: null }]);
    const mac = await connectBridge();
    expect((await change(id, "approve", browser(cookie))).status).toBe(202);
    await mac.waitFor(1);
    expect((await list()).jobs).toMatchObject([{ id, state: "active" }]);
    mac.abort();
  });

  it("is not resumed, run, paused or started before the OK, by the board token or the app", async () => {
    const mac = await connectBridge();
    const id = await waiting();
    for (const headers of [undefined, browser(cookie)]) for (const op of ["resume", "run", "pause"]) expect(await refusal(await change(id, op, headers))).toEqual([409, WAITING]);
    expect(await (await report(id, { run: "run-00000001", state: "start" })).json()).toEqual({ go: false, note: WAITING });
    clock.advance(3 * 24 * HOUR);
    expect(await jobsNow()).toEqual([{ id, state: "awaiting", nextRun: null }]);
    expect((await board()).needs.filter((need) => need.id.includes(id))).toEqual([]);
    expect(await quiet(mac)).toEqual([]);
    expect(await audit()).toEqual([]);
    mac.abort();
  });

  it("is deleted with nothing sent to the Mac, which never had it", async () => {
    const mac = await connectBridge();
    const id = await waiting();
    const gone = await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() });
    expect(gone.status).toBe(200);
    expect(await gone.json()).toEqual({ ok: true });
    expect((await list()).jobs).toEqual([]);
    expect(await quiet(mac)).toEqual([]);
    expect(await audit()).toEqual([]);
    mac.abort();
  });

  it("waits for the OK when it is a check whose red opens a chat, and leaves a check that only cards going at once", async () => {
    const mac = await connectBridge();
    const LOOK = { ...SPEC, name: "Docs", words: "check the docs and look into a red", check: { script: "validate:docs", where: "mac", onRed: "look" } };
    const id = await waiting(LOOK);
    expect(await quiet(mac)).toEqual([]);
    const card = await create({ job: { ...LOOK, name: "Docs card", check: { ...LOOK.check, onRed: "card" } } });
    expect(card.status).toBe(202);
    expect(((await card.json()) as { job: { state: string } }).job.state).toBe("active");
    const on = await change(id, "approve", browser(cookie));
    expect(on.status).toBe(202);
    await mac.waitFor(2);
    expect((await list()).jobs.find((job) => job.id === id)).toMatchObject({ state: "active" });
    mac.abort();
  });

  it("holds 5 waiting, apart from the 10 that are on, and refuses a sixth with 409", async () => {
    for (let n = 0; n < 5; n += 1) await waiting({ ...TASK, name: `Issues ${n}` });
    expect(await refusal(await create({ job: { ...TASK, name: "Issues 5" } }))).toEqual([409, "5 jobs are waiting for the OK in the app already: turn one on or delete one first"]);
    expect(await refusal(await create({ job: { ...TASK, name: "Issues 5" }, dryRun: true }))).toEqual([409, "5 jobs are waiting for the OK in the app already: turn one on or delete one first"]);
    // Waiting ones hold no place among the jobs that are on.
    const mac = await connectBridge();
    expect((await create({}, browser(cookie))).status).toBe(202);
    mac.abort();
  });

  it("is never resumed or run by the board token when it opens a chat and was never turned on; the app's passkey resume turns it on", async () => {
    const id = await madeJob(TASK);
    // A task from before the OK was kept: no approved_at.
    const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
    db.prepare("UPDATE jobs SET approved_at = NULL WHERE id = ?").run(id);
    db.close();
    const mac = await connectBridge();
    expect(await refusal(await change(id, "run"))).toEqual([409, NOT_APPROVED]);
    expect((await change(id, "pause")).status).toBe(202);
    expect(await refusal(await change(id, "resume"))).toEqual([409, NOT_APPROVED]);
    await mac.waitFor(1);
    expect(mac.events().map((one) => one.data.job)).toEqual([{ op: "pause", id }]);
    expect((await change(id, "resume", browser(cookie))).status).toBe(202);
    await mac.waitFor(2);
    // His passkey resume is his OK: the board token's Run now goes from here.
    expect((await change(id, "run")).status).toBe(202);
    await mac.waitFor(3);
    expect(mac.events().map((one) => (one.data.job as { op: string }).op)).toEqual(["pause", "resume", "run"]);
    mac.abort();
  });

  it("leaves a check the board token sets, and a task the app sets, going to the Mac at once", async () => {
    const mac = await connectBridge();
    const check = await create();
    expect(check.status).toBe(202);
    expect(((await check.json()) as { entry: AuditEntry; job: { state: string } })).toMatchObject({ entry: { kind: "job" }, job: { state: "active" } });
    const task = await create({ job: TASK }, browser(cookie));
    expect(task.status).toBe(202);
    expect(((await task.json()) as { entry: AuditEntry; job: { state: string } })).toMatchObject({ entry: { kind: "job" }, job: { state: "active" } });
    await mac.waitFor(2);
    expect(mac.events().map((one) => (one.data.job as { op: string }).op)).toEqual(["create", "create"]);
    mac.abort();
  });
});

describe("the overnight-jobs switch", () => {
  const overnight = (headers: Record<string, string> = { cookie }) => fetch(`${server.base}/api/settings/overnight`, { headers });

  it("is on with the notice unseen by default, and only a same-origin session reads or changes it", async () => {
    expect(await (await overnight()).json()).toEqual({ on: true, noticeSeen: false });
    expect((await overnight({})).status).toBe(401);
    expect((await overnight(bearer(BOARD_TOKEN))).status).toBe(401);
    expect((await send("PUT", "/api/settings/overnight", { on: false }, bearer(BOARD_TOKEN))).status).toBe(403);
    expect((await send("PUT", "/api/settings/overnight", { on: false }, { cookie, "content-type": "application/json" })).status).toBe(403);
    expect((await send("PUT", "/api/settings/overnight", {}, browser(cookie))).status).toBe(400);
    expect((await send("PUT", "/api/settings/overnight", { noticeSeen: false }, browser(cookie))).status).toBe(400);
    expect((await send("PUT", "/api/settings/overnight", { on: false, extra: 1 }, browser(cookie))).status).toBe(400);
    const off = await send("PUT", "/api/settings/overnight", { on: false }, browser(cookie));
    expect(await off.json()).toEqual({ on: false, noticeSeen: false });
    const seen = await send("PUT", "/api/settings/overnight", { noticeSeen: true }, browser(cookie));
    expect(await seen.json()).toEqual({ on: false, noticeSeen: true });
  });

  it("skips a scheduled task's run with the note while off", async () => {
    const id = await madeJob({ name: "Nightly tidy", words: "tidy the memory notes", kind: "task", when: { every: "day", at: "03:00" }, cards: "red" });
    await send("PUT", "/api/settings/overnight", { on: false }, browser(cookie));
    const started = await report(id, { run: "run-overnight-1", state: "start", usage: 10 });
    expect(await started.json()).toEqual({ go: false, note: "Overnight jobs are off" });
  });

  it("holds a task's Run now sent with the board token while off; the owner's own Run now from the app still goes", async () => {
    const id = await madeJob({ name: "Nightly tidy", words: "tidy the memory notes", kind: "task", when: { every: "day", at: "03:00" }, cards: "red" });
    await send("PUT", "/api/settings/overnight", { on: false }, browser(cookie));
    const mac = await connectBridge();
    const runNow = async (headers?: Record<string, string>) => {
      const sent = await send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op: "run" }, headers);
      expect(sent.status).toBe(202);
      return ((await sent.json()) as AuditEntry).id;
    };
    const board = await runNow();
    await mac.waitFor(1);
    expect(await (await report(id, { run: "run-board-0001", state: "start", manual: true, usage: 10, action: board })).json()).toEqual({ go: false, note: "Overnight jobs are off" });
    expect(await (await report(id, { run: "run-board-0002", state: "start", manual: true, usage: 10 })).json()).toEqual({ go: false, note: "Overnight jobs are off" });
    const own = await runNow(browser(cookie));
    await mac.waitFor(2);
    expect(await (await report(id, { run: "run-own-00001", state: "start", manual: true, usage: 10, action: own })).json()).toMatchObject({ go: true });
    expect((await report(id, { run: "run-own-00001", state: "green", line: "tidy" })).status).toBe(200);
    // Its action starts one run: named again, it is held.
    expect(await (await report(id, { run: "run-own-00002", state: "start", manual: true, usage: 10, action: own })).json()).toEqual({ go: false, note: "Overnight jobs are off" });
    mac.abort();
  });

  it("starts the owner's own app with the notice seen and the switch on", async () => {
    await server.close();
    server = await startServer({ RIVET_OVERNIGHT_NOTICE_SEEN: "1" }, { now: clock.now });
    cookie = server.cookie();
    expect(await (await overnight()).json()).toEqual({ on: true, noticeSeen: true });
  });
});

describe("a session a device code alone made (a-10)", () => {
  const NIGHTLY = "github:acme/app/nightly.yml";
  let byCode: string;
  const audit = async () => ((await (await fetch(`${server.base}/api/audit`, { headers: { cookie } })).json()) as { entries: AuditEntry[] }).entries;
  const change = (id: string, op: string, as: string) => send("PATCH", `/api/jobs/${id}`, { clientId: clientId(), op }, browser(as));
  const stateOf = async (id: string) => (await list()).jobs.find((job) => job.id === id)?.state;
  const refusal = async (response: Response) => [response.status, ((await response.json()) as { error: string }).error];

  beforeEach(() => {
    const value = "c".repeat(43);
    server.app.store.addSession(createHash("sha256").update(value).digest("hex"), HOUR, "device-code");
    byCode = `__Host-rivet=${value}`;
  });

  it("sets no job, not even a dry run, where a passkey session does", async () => {
    const mac = await connectBridge();
    for (const body of [{}, { dryRun: true }]) expect(await refusal(await create(body, browser(byCode)))).toEqual([403, "sign in with a passkey to set a job"]);
    expect((await list()).jobs).toEqual([]);
    expect(mac.events()).toEqual([]);
    expect(await audit()).toEqual([]);
    expect((await create({}, browser(cookie))).status).toBe(202);
    expect((await list()).jobs).toHaveLength(1);
    mac.abort();
  });

  /** What one run must leave as it found it: how many jobs there are, and each one's state, schedule and next run. */
  const standing = async () => (await list()).jobs.map(({ id, state, whenText, nextRun }) => ({ id, state, whenText, nextRun }));
  const jobEvents = (mac: Awaited<ReturnType<typeof connectBridge>>) => mac.events().filter((one) => one.event === "job").map((one) => one.data.job);

  it("runs a job that is on once and changes no schedule by it, resumes none, and may still pause or delete one", async () => {
    const id = await madeJob();
    const mac = await connectBridge();
    const on = await standing();
    expect(on).toMatchObject([{ id, state: "active" }]);
    expect((await change(id, "run", byCode)).status).toBe(202);
    expect(await standing()).toEqual(on);
    expect((await change(id, "pause", byCode)).status).toBe(202);
    const paused = await standing();
    expect(paused).toMatchObject([{ id, state: "paused" }]);
    const sent = (await audit()).length;
    expect(await refusal(await change(id, "run", byCode))).toEqual([409, "it is paused: resume it first"]);
    expect(await refusal(await change(id, "resume", byCode))).toEqual([403, "sign in with a passkey to resume a job"]);
    expect(await standing()).toEqual(paused);
    expect(await audit()).toHaveLength(sent);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobEvents(mac)).toEqual([{ op: "run", id }, { op: "pause", id }]);
    expect((await change(id, "resume", cookie)).status).toBe(202);
    expect(await stateOf(id)).toBe("active");
    expect((await send("DELETE", `/api/jobs/${id}`, { clientId: clientId() }, browser(byCode))).status).toBe(202);
    expect(await stateOf(id)).toBe("removing");
    mac.abort();
  });

  it("starts one run from a limit card's answer and changes no schedule by it, and leaves a paused job paused", async () => {
    const TASK = { name: "Issues", words: "look over the open site issues", kind: "task", when: { every: "day", at: "07:00" }, cards: "red" };
    const [on, held] = [await madeJob(TASK), await madeJob({ ...TASK, name: "PRs", words: "look over the open PRs" })];
    const mac = await connectBridge();
    const limited = async (id: string, run: string) => {
      await report(id, { run, state: "start", usage: 10 });
      await send("PUT", `/api/bridge/jobs/${id}/report`, { run, state: "red", line: "Claude is at its limit. Use ChatGPT for this job?", limit: { plan: "claude" } }, bearer(BRIDGE_TOKEN));
      return (await board()).needs.find((need) => need.schedule === `job-${id}`)!;
    };
    const answer = (card: { id: string; rev: string }) => send("POST", "/api/replies", { clientId: clientId(), itemId: card.id, decision: "choice", choice: "Use ChatGPT", rev: card.rev }, browser(byCode));
    const [card, heldCard] = [await limited(on, "run-00000001"), await limited(held, "run-00000002")];
    expect((await change(held, "pause", byCode)).status).toBe(202);
    const before = await standing();
    expect(before).toMatchObject([on, held].sort().map((id) => ({ id, state: id === on ? "active" : "paused" })));

    expect((await answer(card)).status).toBe(201);
    expect(await refusal(await answer(heldCard))).toEqual([409, "It couldn't start on ChatGPT: it is paused."]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jobEvents(mac)).toEqual([{ op: "pause", id: held }, { op: "run", id: on, plan: "chatgpt" }]);
    expect(await standing()).toEqual(before);
    mac.abort();
  });

  it("lets jobs run overnight again by no word of its own, and may still hold them", async () => {
    const overnight = (body: unknown, as: string) => send("PUT", "/api/settings/overnight", body, browser(as));
    expect(await (await overnight({ on: false }, byCode)).json()).toMatchObject({ on: false });
    expect(await refusal(await overnight({ on: true }, byCode))).toEqual([403, "sign in with a passkey to let jobs run overnight"]);
    expect(await (await overnight({ noticeSeen: true }, byCode)).json()).toMatchObject({ on: false, noticeSeen: true });
    expect(await (await overnight({ on: true }, cookie)).json()).toMatchObject({ on: true });
  });

  it("switches no schedule, on or off", async () => {
    const mac = await connectBridge();
    for (const on of [true, false])
      expect(await refusal(await send("POST", "/api/actions/schedule", { clientId: clientId(), schedule: NIGHTLY, on }, browser(byCode)))).toEqual([403, "sign in with a passkey to switch a schedule"]);
    expect(await audit()).toEqual([]);
    expect(mac.events()).toEqual([]);
    // A passkey session passes the gate: here the Mac has listed no schedule (schedules.test.ts sends a switch through).
    expect((await send("POST", "/api/actions/schedule", { clientId: clientId(), schedule: NIGHTLY, on: true }, browser(cookie))).status).toBe(404);
    mac.abort();
  });
});
