import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GhLoginFault, GhLoginUnread } from "../lib/gh-login.mjs";
import { ExecError } from "../lib/config.mjs";

// when.mjs reads the zone as it loads: a fixed zone, for the day below.
process.env.RIVET_TIME_ZONE = "Pacific/Guadalcanal";
process.env.RIVET_REPOS = "example-org/example-repo";
const { NO_RUN, resetWords, restReset, scheduledRun } = await import("../lib/scheduled-run.mjs");

const RESET = Date.UTC(2026, 9, 8, 6, 56, 29);
const NOW = Date.UTC(2026, 9, 8, 6, 40, 0);
const refused = () => new ExecError("/bin/gh", { code: 1 }, "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n", "");

/** @param {Partial<Parameters<typeof scheduledRun>[2]>} [over] */
function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-run-"));
  /** @type {string[]} */
  const lines = [];
  let resets = 0;
  const deps = {
    now: () => NOW,
    streakFile: path.join(dir, "job-github-streak.json"),
    reset: async () => {
      resets += 1;
      return RESET;
    },
    print: (/** @type {string} */ line) => lines.push(line),
    ...over,
  };
  return { deps, lines, streak: deps.streakFile, resets: () => resets };
}

test("a run GitHub turned away for its budget says when it resets and exits 0", async () => {
  const s = setup();
  assert.equal(await scheduledRun("ci-triage", async () => { throw refused(); }, s.deps), 0);
  assert.equal(s.resets(), 1);
  assert.equal(s.lines.length, 1);
  assert.match(s.lines[0], / ci-triage-skipped reason=HTTP_403 rate-limited, resets at 5:56pm$/);
  assert.ok(fs.existsSync(s.streak), "the run of skips is remembered");
});

test("an outage is a skip too, with no reset to look up; a reset GitHub did not send is said so", async () => {
  const s = setup();
  const outage = new ExecError("/bin/gh", { code: 1 }, "gh: HTTP 502: Bad Gateway\n", "");
  assert.equal(await scheduledRun("fly-errors", async () => { throw outage; }, s.deps), 0);
  assert.equal(s.resets(), 0);
  assert.match(s.lines[0], /fly-errors-skipped reason=HTTP_502 GitHub unavailable$/);
  const u = setup({ reset: async () => null });
  await scheduledRun("player-text", async () => { throw refused(); }, u.deps);
  assert.match(u.lines[0], /rate-limited, reset time unknown$/);
});

test("skips turn red after the grace hour, and a good run ends the streak", async () => {
  const s = setup();
  await scheduledRun("issue-recheck", async () => { throw refused(); }, s.deps);
  const later = { ...s.deps, now: () => NOW + 61 * 60_000 };
  assert.equal(await scheduledRun("issue-recheck", async () => { throw refused(); }, later), 1);
  assert.match(s.lines[1], /issue-recheck-failed error=rate-limited,_resets_at_5:56pm_for_61_min/);
  assert.equal(await scheduledRun("issue-recheck", async () => {}, later), 0);
  assert.ok(!fs.existsSync(s.streak));
  // The streak starts again from the next refusal.
  assert.equal(await scheduledRun("issue-recheck", async () => { throw refused(); }, later), 0);
});

test("a run that could not read gh's login is a skip the next run retries, red after the grace hour", async () => {
  const s = setup();
  assert.equal(await scheduledRun("ci-triage", async () => { throw new GhLoginUnread(); }, s.deps), 0);
  assert.match(s.lines[0], /ci-triage-skipped reason=no_login gh login unreadable on this Mac$/);
  assert.equal(s.resets(), 0);
  const later = { ...s.deps, now: () => NOW + 61 * 60_000 };
  assert.equal(await scheduledRun("ci-triage", async () => { throw new GhLoginUnread(); }, later), 1);
  assert.match(s.lines[1], /ci-triage-failed error=gh_login_unreadable_on_this_Mac_for_61_min reason=no_login$/);
});

test("a gh that is broken, not slow, turns the run red at once", async () => {
  const s = setup();
  const broken = new GhLoginFault(new ExecError("/bin/gh", { code: 1 }, "unknown command \"token\" for \"gh auth\"\n", ""));
  assert.equal(await scheduledRun("ci-triage", async () => { throw broken; }, s.deps), 1);
  assert.match(s.lines[0], /ci-triage-failed error=gh_auth_token_failed:_gh_exit_1$/);
  assert.ok(!fs.existsSync(s.streak));
});

test("any other failure exits 1 as before, and a run's own exit code is kept", async () => {
  const s = setup();
  /** @type {unknown[]} */
  const failed = [];
  const local = new Error("quotes a rate limit but is local");
  assert.equal(await scheduledRun("regions", async () => { throw local; }, { ...s.deps, fail: (err) => failed.push(err) }), 1);
  assert.deepEqual(failed, [local]);
  assert.equal(await scheduledRun("ci-triage", async () => { throw new ExecError("/bin/gh", { code: 1 }, "gh: Not Found (HTTP 404)", ""); }, s.deps), 1);
  assert.match(s.lines[0], /^\S+ ci-triage-failed error=gh_exit_1$/);
  assert.equal(await scheduledRun("regions", async () => 2, s.deps), 2);
  assert.equal(s.resets(), 0);
  assert.ok(!fs.existsSync(s.streak));
});

test("the reset comes from a refused call's headers; an answer means none is known", async () => {
  const head = "HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Reset: 1791442589\r\nX-Ratelimit-Used: 5000\r\n\r\n{}";
  /** @type {string[][]} */
  const calls = [];
  const exec = async (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
    calls.push(args);
    throw Object.assign(new Error("gh exit 1"), { stdout: head });
  };
  const env = { GH_TOKEN: "given" };
  assert.equal(await restReset({ exec, ghBin: "/bin/gh", env }), 1791442589 * 1000);
  assert.deepEqual(calls[0].slice(0, 2), ["api", "-i"]);
  assert.equal(await restReset({ exec: async () => ({ stdout: "HTTP/2.0 200 OK\r\n\r\n3" }), ghBin: "/bin/gh", env }), null);
  assert.equal(await restReset({ exec: async () => { throw new Error("spawn failed"); }, ghBin: "/bin/gh", env }), null);
  // A reset past midnight says its day, as when.mjs says every time.
  assert.equal(resetWords(Date.UTC(2026, 9, 8, 13, 5, 0), NOW), "Fri 12:05am");
  delete process.env.RIVET_REPOS;
  const none = [];
  assert.equal(await restReset({ exec: async (...args) => none.push(args), ghBin: "/bin/gh", env }), null, "no repo set: nothing to ask");
  assert.deepEqual(none, []);
  process.env.RIVET_REPOS = "example-org/example-repo";
});

test("the reset lookup reads gh's login once, after a slow keychain, and sends it; no login means no call", async () => {
  const head = "HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Reset: 1791442589\r\n\r\n{}";
  const slow = () => new ExecError("/bin/gh", { code: 1 }, "no oauth token found for github.com\n");
  /** @type {{ args: string[], token?: string }[]} */
  const calls = [];
  let reads = 0;
  const exec = async (/** @type {string} */ _bin, /** @type {string[]} */ args, /** @type {any} */ opts) => {
    if (args[0] === "auth") {
      reads += 1;
      if (reads === 1) throw slow();
      return { stdout: "the-login\n", stderr: "" };
    }
    calls.push({ args, token: opts?.env?.GH_TOKEN });
    throw Object.assign(new Error("gh exit 1"), { stdout: head });
  };
  assert.equal(await restReset({ exec, ghBin: "/bin/gh", env: {}, pauseMs: 0 }), 1791442589 * 1000);
  assert.equal(reads, 2);
  assert.deepEqual(calls.map((c) => [c.args.slice(0, 2), c.token]), [[["api", "-i"], "the-login"]]);

  /** @type {string[][]} */
  const sent = [];
  const unread = async (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
    if (args[0] === "auth") throw slow();
    sent.push(args);
    return { stdout: "", stderr: "" };
  };
  assert.equal(await restReset({ exec: unread, ghBin: "/bin/gh", env: {}, pauseMs: 0 }), null);
  assert.deepEqual(sent, [], "no call goes out logged out");
});

test("a run that did nothing (its lock busy) keeps the streak, and a failed git fetch is GitHub's trouble too", async () => {
  const s = setup();
  await scheduledRun("ci-triage", async () => { throw refused(); }, s.deps);
  assert.equal(await scheduledRun("ci-triage", async () => NO_RUN, s.deps), 0);
  assert.ok(fs.existsSync(s.streak), "a busy run is no good run");
  const later = { ...s.deps, now: () => NOW + 61 * 60_000 };
  assert.equal(await scheduledRun("ci-triage", async () => { throw refused(); }, later), 1, "so the grace hour still runs out");
  const r = setup();
  const fetch = new ExecError("/usr/bin/git", { code: 1 }, "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com\n");
  assert.equal(await scheduledRun("sweep", async () => { throw fetch; }, r.deps), 0);
  assert.match(r.lines[0], /sweep-skipped reason=no_answer GitHub unavailable$/);
});

test("a skip logs no word of the child's output", async () => {
  const s = setup();
  const secret = "gh" + "p_" + "A".repeat(36);
  const err = new ExecError("/bin/gh", { code: 1 }, `GH_TOKEN=${secret}\nHTTP 502\n`);
  assert.equal(await scheduledRun("ci-triage", async () => { throw err; }, s.deps), 0);
  assert.match(s.lines[0], / ci-triage-skipped reason=no_answer GitHub unavailable$/);
  const later = { ...s.deps, now: () => NOW + 61 * 60_000 };
  assert.equal(await scheduledRun("ci-triage", async () => { throw err; }, later), 1);
  assert.ok(s.lines.every((line) => !line.includes(secret) && !line.includes("GH_TOKEN")), s.lines.join("\n"));
});
