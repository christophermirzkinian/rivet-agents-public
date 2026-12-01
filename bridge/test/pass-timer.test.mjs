import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { changes, menuHash, prs, save, timerContext, wait } from "../../scripts/pass-timer.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pass-timer-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const MENU = ["Bash command", "  rm -rf build", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");

/**
 * A timer on a throwaway folder, with a fake runner, board and gh. `world` is read on every tick, so a test changes it
 * between calls; `ticks` counts the sleeps and `clock` moves a minute a sleep.
 */
function fixture(name, world, env = {}) {
  const dir = path.join(root, name);
  const reports = path.join(dir, "reports");
  fs.mkdirSync(reports, { recursive: true });
  const clock = { at: 1_000_000, ticks: 0 };
  const calls = [];
  const t = timerContext({
    env: { PASS_TIMER_STATE: path.join(dir, "state.json"), ...env },
    home: dir,
    reports,
    runner: {},
    list: () => {
      if (world.runnerDown) throw new Error("tmux gone");
      return world.chats ?? [];
    },
    screen: (chat) => world.screens?.[chat] ?? "> ",
    run: (cmd, args) => {
      calls.push([path.basename(cmd), ...args.map((a) => path.basename(a))]);
      if (cmd === "gh") {
        if (world.noGh) throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
        return JSON.stringify(world.prs ?? []);
      }
      if (args.includes("board")) return JSON.stringify({ version: world.version ?? 1 });
      // As the server answers GET /api/replies?acted=false: an object, never a bare list.
      const replies = world.replies ?? [];
      return JSON.stringify({ replies, total: replies.length });
    },
    now: () => clock.at,
    sleep: async () => {
      clock.ticks += 1;
      clock.at += 60_000;
      world.onTick?.(clock.ticks);
    },
  });
  return { t, reports, clock, calls };
}

const alive = (name, busy = false, worktree = `/work/${name}`) => ({ name, status: "running", state: "alive", worktree, title: busy ? "⠋ working" : "✳ idle" });

test("with no saved pass it asks for one at once; --saved then records what it sees", async () => {
  const world = { chats: [alive("fix-a")] };
  const { t } = fixture("first", world);
  assert.equal(await wait(t), "pass-timer: no saved pass yet, do one");
  assert.match(save(t), /^pass-timer: saved \(0 unread reports\)$/);
  const state = JSON.parse(fs.readFileSync(t.state, "utf8"));
  assert.deepEqual(state.fingerprint.chats, { "fix-a": "idle" });
  assert.equal(state.fingerprint.board, null, "no RIVET_URL: no board read");
  assert.deepEqual(state.fingerprint.prs, {}, "no RIVET_REPOS: no PRs");
});

test("a chat's report wakes it, and so does a rewrite of that report; reading and closing it is no news", async () => {
  const world = { chats: [alive("fix-a")] };
  const { t, reports, clock } = fixture("report", world);
  save(t);
  world.onTick = (n) => n === 3 && fs.writeFileSync(path.join(reports, "fix-a.md"), "Done: PR 12 open, green.\n");
  assert.equal(await wait(t), "pass-timer: fix-a reported");
  assert.equal(clock.ticks, 3);
  save(t);
  world.onTick = (n) => n === 5 && fs.writeFileSync(path.join(reports, "fix-a.md"), "Done: PR 12 merged, and the follow-up is filed.\n");
  assert.equal(await wait(t), "pass-timer: fix-a reported");
  save(t);
  fs.renameSync(path.join(reports, "fix-a.md"), path.join(root, "read-fix-a.md"));
  world.onTick = null;
  const quiet = fixture("report", world, { PASS_MAX_SEC: "300" });
  assert.match(await wait(quiet.t), /^pass-timer: \d+ min since the last pass$/, "a report going away wakes nothing before the max time");
});

test("a chat going idle, dying or showing a prompt wakes it; going busy and a new idle chat do not", async () => {
  const world = { chats: [alive("fix-a", true), alive("fix-b")] };
  const { t } = fixture("chats", world);
  save(t);
  world.chats = [alive("fix-a", true), alive("fix-b", true), alive("fix-c")];
  world.onTick = (n) => {
    if (n === 2) world.chats = [alive("fix-a"), alive("fix-b", true), alive("fix-c")];
  };
  assert.equal(await wait(t), "pass-timer: fix-a went idle");
  save(t);
  world.onTick = null;
  world.chats = [{ ...alive("fix-a"), state: "dead" }, alive("fix-b", true), alive("fix-c")];
  assert.equal(await wait(t), "pass-timer: fix-a is dead");
  save(t);
  world.screens = { "fix-c": MENU };
  assert.equal(await wait(t), "pass-timer: fix-c shows a prompt");
  save(t);
  world.screens = {};
  const quiet = fixture("chats", world, { PASS_MAX_SEC: "120" });
  assert.match(await wait(quiet.t), /min since the last pass/, "a menu answered is no news");
});

test("the timer's own chat and closed chats are left out; a chat in the main agent's folder is not", async () => {
  const world = { chats: [alive("monitor-chat", false, "/work/main-agent"), alive("fix-a", false, "/work/main-agent"), { ...alive("old"), status: "finished", state: "gone" }] };
  const { t } = fixture("monitor", world, { RIVET_MONITOR_CHAT: "main-agent", RIVET_CHAT_NAME: "monitor-chat" });
  save(t);
  assert.deepEqual(JSON.parse(fs.readFileSync(t.state, "utf8")).fingerprint.chats, { "fix-a": "idle" });
});

test("a chat saved idle that works and goes idle again within the wait wakes it", async () => {
  const world = { chats: [alive("fix-a")] };
  const { t } = fixture("again", world);
  save(t);
  world.onTick = (n) => {
    if (n === 1) world.chats = [alive("fix-a", true)];
    if (n === 3) world.chats = [alive("fix-a")];
  };
  assert.equal(await wait(t), "pass-timer: fix-a went idle");
});

test("a chat whose title says nothing (Codex, Copilot) is busy by its screen", async () => {
  const codex = { name: "cx-1", status: "running", state: "alive", worktree: "/work/cx", title: "" };
  const world = { chats: [codex], screens: { "cx-1": "• Working (12s • esc to interrupt)" } };
  const { t } = fixture("codex", world);
  save(t);
  assert.deepEqual(JSON.parse(fs.readFileSync(t.state, "utf8")).fingerprint.chats, { "cx-1": "busy" });
  world.screens = { "cx-1": "› " };
  assert.equal(await wait(t), "pass-timer: cx-1 went idle");
  const copilot = { name: "cp-1", status: "running", state: "alive", worktree: "/work/cp", title: "" };
  const world2 = { chats: [copilot], screens: { "cp-1": "◉ Thinking (Esc to cancel · 3.1 KiB)" } };
  const { t: t2 } = fixture("copilot", world2);
  save(t2);
  assert.deepEqual(JSON.parse(fs.readFileSync(t2.state, "utf8")).fingerprint.chats, { "cp-1": "busy" });
  world2.screens = { "cp-1": "> " };
  assert.equal(await wait(t2), "pass-timer: cp-1 went idle");
});

test("a newer timer takes over: the older one stands down at its next tick", async () => {
  const world = { chats: [alive("fix-a")] };
  const { t, clock } = fixture("lock", world);
  save(t);
  world.onTick = (n) => n === 2 && fs.writeFileSync(`${t.state}.pid`, "999999\n");
  assert.equal(await wait(t), "pass-timer: a newer pass timer is running; nothing to do");
  assert.equal(clock.ticks, 2);
});

test("a failed read is never a change, and --saved keeps the last good value for it", async () => {
  const world = { chats: [alive("fix-a")] };
  const { t } = fixture("failed", world, { PASS_MAX_SEC: "240" });
  save(t);
  world.runnerDown = true;
  assert.match(await wait(t), /min since the last pass/);
  save(t);
  assert.deepEqual(JSON.parse(fs.readFileSync(t.state, "utf8")).fingerprint.chats, { "fix-a": "idle" });
});

test("unacted replies and a board change wake it when RIVET_URL is set", async () => {
  const world = { version: 4, replies: [] };
  const { t } = fixture("board", world, { RIVET_URL: "http://127.0.0.1:8130" });
  save(t);
  world.replies = [{ id: "r1" }];
  assert.equal(await wait(t), "pass-timer: 1 replies to act on");
  save(t);
  world.version = 5;
  assert.equal(await wait(t), "pass-timer: the board changed");
});

test("PRs: read every PASS_GH_SEC; a red or green head wakes it, pending does not; no gh is skipped quietly", async () => {
  const world = { prs: [{ number: 7, headRefOid: "a".repeat(40), statusCheckRollup: [{ status: "IN_PROGRESS" }] }] };
  const { t, calls } = fixture("prs", world, { RIVET_REPOS: "example-org/app", PASS_GH_SEC: "300" });
  save(t);
  world.onTick = (n) => {
    if (n === 1) world.prs = [{ number: 7, headRefOid: "a".repeat(40), statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] }];
  };
  assert.equal(await wait(t), "pass-timer: example-org/app#7 red");
  assert.equal(calls.filter((c) => c[0] === "gh").length, 3, "the save, the first tick and the tick 5 minutes on");
  assert.deepEqual(prs({ RIVET_REPOS: "example-org/app" }, () => {
    throw new Error("spawn gh ENOENT");
  }), null);
  assert.deepEqual(prs({}, () => assert.fail("no repos: gh is never run")), {});
  assert.deepEqual(prs({ RIVET_REPOS: "example-org/app" }, () => JSON.stringify([{ number: 8, headRefOid: "b".repeat(40), statusCheckRollup: [] }])), { "example-org/app#8": `${"b".repeat(10)} pending` }, "no checks yet is pending, never green");
  const none = fixture("no-gh", { noGh: true }, { RIVET_REPOS: "example-org/app", PASS_MAX_SEC: "120" });
  save(none.t);
  assert.equal(JSON.parse(fs.readFileSync(none.t.state, "utf8")).fingerprint.prs, null);
  assert.match(await wait(none.t), /min since the last pass/);
});

test("changes skips a part either side lacks, and menuHash ignores a screen with no menu", () => {
  assert.deepEqual(changes({ chats: null }, { chats: { a: "dead" } }), []);
  assert.deepEqual(changes(null, { chats: { a: "dead" } }), []);
  assert.equal(menuHash("all done\n> "), null);
  assert.equal(menuHash(MENU), menuHash(MENU.replace("❯ 1. Yes", "  1. Yes").replace("  2. No", "❯ 2. No")), "moving the cursor is the same menu");
});
