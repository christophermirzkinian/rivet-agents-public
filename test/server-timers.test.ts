import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BATCH_QUIET_MS, CommandStore } from "../src/server/commandstore.js";
import { CHAT_SEND_HOLD_MS } from "../src/server/routes/command.js";
import type { AuditEntry } from "../src/shared/command.js";
import { BridgeChannel } from "../src/server/events.js";
import { JobsStore } from "../src/server/jobs.js";
import { LogLeases } from "../src/server/logs.js";
import { MediaStore } from "../src/server/media.js";
import { GUARDED_RELOG_MS, guardedInterval } from "../src/server/timers.js";
import { browser, fakeClock, startServer, type TestServer } from "./helpers.js";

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

  describe("chat windows reach the bridge in order, through queued rows in the real store", () => {
    const BUSY = "SQLITE_BUSY: database is locked";
    let wall: ReturnType<typeof fakeClock>;
    let logs: string[];
    /** Windows whose send throws, and the chat windows the bridge got, in order. */
    let failing: Set<string>;
    let sent: string[];
    let tries: Map<string, number>;
    let failAll: boolean;

    beforeEach(async () => {
      // performance.now times the hold, so it moves only with the sweep's timer, never with the wall clock.
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
      wall = fakeClock();
      logs = [];
      failing = new Set();
      failAll = false;
      sent = [];
      tries = new Map();
      server = await startServer({}, { now: wall.now, logs });
      vi.spyOn(BridgeChannel.prototype, "sendEvent").mockImplementation((event, id) => {
        if (event !== "chat") return true;
        tries.set(id, (tries.get(id) ?? 0) + 1);
        if (failAll || failing.has(id)) throw new Error(BUSY);
        sent.push(id);
        return true;
      });
    });

    let seq = 0;
    const chat = async (text: string): Promise<string> => {
      const response = await fetch(`${server!.base}/api/chat`, { method: "POST", headers: browser(server!.cookie()), body: JSON.stringify({ clientId: `window-${(seq += 1)}`, text }) });
      expect(response.status).toBe(202);
      return ((await response.json()) as AuditEntry).id;
    };
    /** One sweep run, with every open window past its deadline. */
    const sweep = () => {
      wall.advance(BATCH_QUIET_MS);
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    };
    /** One sweep run a second later, by the wall clock and the monotonic one alike. */
    const tick = () => {
      wall.advance(1_000);
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    };
    const windowLogs = () => logs.filter((line) => line.startsWith("[chat windows] "));

    it("a window whose send fails holds every newer one, from the sweep and from a POST alike, until it goes first", async () => {
      const first = await chat("merge it");
      failing.add(first);
      sweep();
      // A newer window due in a later run waits behind it.
      const second = await chat("wait, don't merge");
      sweep();
      expect(sent).toEqual([]);
      // Send delay Off: a POST's window goes at once, but not past the held ones; its request still succeeds.
      const off = await fetch(`${server!.base}/api/settings/chat-send-delay`, { method: "PUT", headers: browser(server!.cookie()), body: JSON.stringify({ on: false, seconds: 3 }) });
      expect(off.status).toBe(200);
      const third = await chat("hold everything");
      expect(sent).toEqual([]);

      failing.clear();
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
      expect(sent).toEqual([first, second, third]);
      expect(windowLogs()).toEqual([`[chat windows] window ${first} not sent, held with every newer one: ${BUSY}`, `[chat windows] ${BUSY}`, "[chat windows] recovered after 2 failed runs"]);
    });

    it("a POST whose send fails leaves its window held for the sweep, not for the next bridge attach", async () => {
      await fetch(`${server!.base}/api/settings/chat-send-delay`, { method: "PUT", headers: browser(server!.cookie()), body: JSON.stringify({ on: false, seconds: 3 }) });
      failAll = true;
      // Stored and closed, then its send throws: the request still succeeds, so no retry is needed.
      const line = await chat("ship it");
      expect([sent, tries.get(line)]).toEqual([[], 1]);
      failAll = false;
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
      expect(sent).toEqual([line]);
      expect(windowLogs()).toEqual([`[chat windows] window ${line} not sent, held with every newer one: ${BUSY}`]);
    });

    it("after a cut flush whose queue read fails too, the new window waits for the stranded one", async () => {
      const realFlush = CommandStore.prototype.flushDue;
      // The flush closes the window, then throws before the run can send it: queued, never sent.
      vi.spyOn(CommandStore.prototype, "flushDue").mockImplementationOnce(function (this: CommandStore, at: number, iso: string) {
        realFlush.call(this, at, iso);
        throw new Error("SQLITE_IOERR: flush");
      });
      const stranded = await chat("first");
      sweep();
      const fresh = await chat("second");
      vi.spyOn(CommandStore.prototype, "queuedChat").mockImplementationOnce(() => {
        throw new Error(BUSY);
      });
      sweep();
      expect(sent).toEqual([]);
      sweep();
      expect(sent).toEqual([stranded, fresh]);
    });

    it("with a send held, a queue read that fails holds the new window too, so it is not left for the next attach", async () => {
      const held = await chat("first");
      failing.add(held);
      sweep();
      const fresh = await chat("second");
      vi.spyOn(CommandStore.prototype, "queuedChat").mockImplementationOnce(() => {
        throw new Error(BUSY);
      });
      sweep();
      expect(sent).toEqual([]);
      failing.clear();
      sweep();
      expect(sent).toEqual([held, fresh]);
    });

    it(`a window still failing ${CHAT_SEND_HOLD_MS / 1000} s after its first failure is named and stops holding the rest; a burst of POSTs never spends that early`, async () => {
      const stuck = await chat("stuck");
      failing.add(stuck);
      sweep();
      const off = await fetch(`${server!.base}/api/settings/chat-send-delay`, { method: "PUT", headers: browser(server!.cookie()), body: JSON.stringify({ on: false, seconds: 3 }) });
      expect(off.status).toBe(200);
      // Forty lines in the same instant: each retries the held window, and each waits behind it.
      const next: string[] = [];
      for (let line = 0; line < 40; line++) next.push(await chat(`line ${line}`));
      expect([tries.get(stuck), sent]).toEqual([41, []]);
      // One sweep a second: still held a second short of the bound, released at it with the rest sent in order behind it.
      for (let second = 1; second < CHAT_SEND_HOLD_MS / 1000; second++) tick();
      expect(sent).toEqual([]);
      tick();
      expect(sent).toEqual(next);
      expect(tries.get(stuck)).toBe(41 + CHAT_SEND_HOLD_MS / 1000);
      // Released, it is not tried again by the sweep.
      tick();
      expect(tries.get(stuck)).toBe(41 + CHAT_SEND_HOLD_MS / 1000);
      expect(windowLogs().filter((line) => line.includes(stuck))).toEqual([
        `[chat windows] window ${stuck} not sent, held with every newer one: ${BUSY}`,
        `[chat windows] window ${stuck} failed ${41 + CHAT_SEND_HOLD_MS / 1000} sends over ${CHAT_SEND_HOLD_MS / 1000} s, left for the next bridge attach: ${BUSY}`,
      ]);
      // Still queued, so the next attach types it.
      const queued = (await (await fetch(`${server!.base}/api/actions/status?id=${stuck}`, { headers: { cookie: server!.cookie() } })).json()) as { status: string };
      expect(queued.status).toBe("queued");
    });

    it("the hold runs on a monotonic clock: a wall clock stepped forward or back neither cuts it nor stretches it", async () => {
      const stuck = await chat("stuck");
      failing.add(stuck);
      sweep();
      const next = await chat("next");
      // An hour forward: still held on its second failure, not released.
      wall.advance(3_600_000);
      sweep();
      expect([sent, windowLogs().filter((line) => line.includes(stuck)).length]).toEqual([[], 1]);
      // Two hours back: released all the same once the hold has run, a second at a time.
      wall.advance(-7_200_000);
      for (let second = 2; second < CHAT_SEND_HOLD_MS / 1000; second++) tick();
      expect(sent).toEqual([]);
      tick();
      expect(sent).toEqual([next]);
    });

    it("a released window holds nothing again when a cut flush has the sweep read it back", async () => {
      const stuck = await chat("stuck");
      failing.add(stuck);
      sweep();
      for (let second = 1; second <= CHAT_SEND_HOLD_MS / 1000; second++) tick();
      const named = () => windowLogs().filter((line) => line.includes(stuck));
      expect(named()).toHaveLength(2);
      // Another window held for a run in between: its re-read reads past the released one, which keeps its record.
      const between = await chat("between");
      failing.add(between);
      sweep();
      failing.delete(between);
      sweep();
      expect(sent).toEqual([between]);
      sent.length = 0;
      const realFlush = CommandStore.prototype.flushDue;
      vi.spyOn(CommandStore.prototype, "flushDue").mockImplementationOnce(function (this: CommandStore, at: number, iso: string) {
        realFlush.call(this, at, iso);
        throw new Error("SQLITE_IOERR: flush");
      });
      const cutShort = await chat("cut short");
      sweep();
      const after = await chat("after");
      // The run after the cut reads every queued window back, the released one first: it fails again and holds nothing.
      sweep();
      // `between` is still queued (no ack here), so it goes again in its place: the bridge drops a line it has typed.
      expect(sent).toEqual([between, cutShort, after]);
      expect(named()).toHaveLength(2);
    });

    it("a window opened after the wall clock stepped back still goes after the older held one", async () => {
      const older = await chat("older");
      failing.add(older);
      sweep();
      wall.advance(-60_000);
      const newer = await chat("newer");
      sweep();
      failing.clear();
      sweep();
      expect(sent).toEqual([older, newer]);
    });
  });
});
