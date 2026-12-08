import { afterEach, describe, expect, it, vi } from "vitest";

import { CommandStore } from "../src/server/commandstore.js";
import { BridgeChannel } from "../src/server/events.js";
import { JobsStore } from "../src/server/jobs.js";
import { LogLeases } from "../src/server/logs.js";
import { MediaStore } from "../src/server/media.js";
import { GUARDED_RELOG_MS, guardedInterval } from "../src/server/timers.js";
import { startServer, type TestServer } from "./helpers.js";

const HOUR = 60 * 60_000;

describe("guardedInterval", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps running after a throw; logs the first failure, a reminder at most every ten minutes, and the recovery", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const logger = { error: vi.fn() };
    // Runs 1-12 fail (the message changes at run 2, which must not log on its own), 13 succeeds, 14 fails, 15 succeeds.
    const outcomes: (string | null)[] = ["SQLITE_FULL", ...Array<string>(11).fill("SQLITE_BUSY"), null, "SQLITE_FULL", null];
    let runs = 0;
    const timer = guardedInterval(
      () => {
        const why = outcomes[runs++];
        if (why) throw new Error(why);
      },
      60_000,
      "test",
      logger,
      () => runs * 60_000,
    );
    expect(() => vi.advanceTimersByTime(15 * 60_000)).not.toThrow();
    clearInterval(timer);
    expect(runs).toBe(15);
    expect(GUARDED_RELOG_MS).toBe(10 * 60_000);
    expect(logger.error.mock.calls.flat()).toEqual([
      "[test] SQLITE_FULL",
      "[test] still failing, 11 runs: SQLITE_BUSY",
      "[test] recovered after 12 failed runs",
      "[test] SQLITE_FULL",
      "[test] recovered after 1 failed run",
    ]);
  });
});

describe("Rivet server timers survive a throwing store", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("the chat window flush, jobs sweep, upload sweep and log lease sweep log and keep going", async () => {
    // Only intervals are faked, so the HTTP server and the startup work run as they do for real.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const logs: string[] = [];
    server = await startServer({}, { logs });
    const fail = (what: string) => () => {
      throw new Error(`SQLITE_IOERR: ${what}`);
    };
    const flush = vi.spyOn(CommandStore.prototype, "flushDue").mockImplementation(fail("flush"));
    const jobs = vi.spyOn(JobsStore.prototype, "sweep").mockImplementation(fail("jobs"));
    const uploads = vi.spyOn(MediaStore.prototype, "sweepUploads").mockImplementation(fail("uploads"));
    const leases = vi.spyOn(LogLeases.prototype, "sweep").mockImplementation(fail("leases"));
    const resends = vi.spyOn(CommandStore.prototype, "queuedChat");

    expect(() => vi.advanceTimersByTime(2 * HOUR)).not.toThrow();
    // No re-send while the flush keeps failing: it waits for a whole flush.
    expect(resends).not.toHaveBeenCalled();

    expect(flush.mock.calls.length).toBeGreaterThanOrEqual(2 * 3_600);
    expect(jobs.mock.calls.length).toBeGreaterThanOrEqual(2 * 60);
    expect(uploads.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(leases.mock.calls.length).toBeGreaterThanOrEqual(2 * 240);
    // Each failure is logged once, not on every run.
    for (const what of ["flush", "jobs", "uploads", "leases"]) {
      expect(logs.filter((line) => line.endsWith(`SQLITE_IOERR: ${what}`))).toHaveLength(1);
    }

    // The server still answers once the store recovers, every timer says it recovered, and the first chat window run
    // after the failed flush sends every queued window again, once.
    vi.restoreAllMocks();
    const queued = vi.spyOn(CommandStore.prototype, "queuedChat");
    expect(() => vi.advanceTimersByTime(HOUR)).not.toThrow();
    expect(queued).toHaveBeenCalledTimes(1);
    for (const label of ["chat windows", "jobs", "uploads", "logs"]) {
      expect(logs.filter((line) => line.startsWith(`[${label}] recovered after `))).toHaveLength(1);
    }
    expect((await fetch(`${server.base}/healthz`)).status).toBe(200);
  });

  it("after a cut flush, sends the stranded windows in order among the new ones, and only a window that failed again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const logs: string[] = [];
    server = await startServer({}, { logs });
    type Lead = ReturnType<CommandStore["queuedChat"]>[number];
    const lead = (id: string) => ({ id, kind: "chat", at: "2026-12-09T00:00:00.000Z", text: id }) as unknown as Lead;
    const [a, b, c] = [lead("window-a"), lead("window-b"), lead("window-c")];
    const sent: string[] = [];
    let failB = true;
    vi.spyOn(BridgeChannel.prototype, "sendEvent").mockImplementation((_event, id) => {
      if (id === b.id && failB) {
        failB = false;
        throw new Error("SQLITE_BUSY: thread");
      }
      sent.push(id);
      return true;
    });
    // The first run is cut part way (a and b were queued, never sent); the second one queues c; then nothing is due.
    vi.spyOn(CommandStore.prototype, "flushDue")
      .mockImplementationOnce(() => {
        throw new Error("SQLITE_IOERR: flush");
      })
      .mockImplementationOnce(() => [c])
      .mockImplementation(() => []);
    // b's send fails on run 2, so it is still queued on run 3, beside a, which the bridge has not acked yet.
    const queued = vi.spyOn(CommandStore.prototype, "queuedChat").mockReturnValueOnce([a, b, c]).mockReturnValueOnce([a, b]).mockReturnValue([]);

    for (let run = 0; run < 4; run++) expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();

    expect(sent).toEqual([a.id, c.id, b.id]);
    expect(queued).toHaveBeenCalledTimes(2);
    expect(logs.filter((line) => line.startsWith("[chat windows] "))).toEqual(["[chat windows] SQLITE_IOERR: flush", "[chat windows] recovered after 2 failed runs"]);
  });
});
