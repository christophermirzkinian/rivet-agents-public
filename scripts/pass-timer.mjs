#!/usr/bin/env node
// The main agent's pass timer: it wakes the main agent (the chat RIVET_MONITOR_CHAT names) only when a pass is worth
// doing, so nobody has to type "status?" to start one. The main agent runs it as a background command; when it exits,
// the agent does a pass, then saves and runs it again (docs/monitor-job.md).
//
//   node scripts/pass-timer.mjs           every PASS_TICK_SEC (60) take the fingerprint of what a pass reads; exit 0 with
//                                         one "pass-timer: <why>" line when it differs from the one saved at the last
//                                         pass, or PASS_MAX_SEC (3600) after that pass whatever it shows
//   node scripts/pass-timer.mjs --saved   end of a pass: save the fingerprint and the time
//
// The fingerprint, no model calls:
//   - reports: each chat's report file in ~/.rivet-agents/chats/reports (a new or rewritten one is a chat reporting back);
//   - chats: each chat the runner lists but the timer's own (RIVET_CHAT_NAME), its state (alive, dead, gone) and whether
//     it is busy (its title's spinner, else a busy line on its screen); one seen busy and idle again in a wait finished;
//   - menus: a hash of a permission or choice menu on an alive chat's screen (a chat stuck on a prompt);
//   - board: the board's version and the count of replies not yet acted on, with `rivet` (skipped with no RIVET_URL);
//   - prs: each open PR's head and check state in RIVET_REPOS, with gh, every PASS_GH_SEC (900); skipped quietly with
//     no gh or no RIVET_REPOS.
// A chat going busy (a pass sent it work) or a menu being answered is no news. A read that fails is left out of that
// tick's comparison, never counted as a change. One timer runs at a time: a new one writes its pid next to the state
// file, and an older one that finds another pid there exits with a "nothing to do" line. Test overrides: PASS_TIMER_STATE, PASS_TICK_SEC, PASS_MAX_SEC, PASS_GH_SEC.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { titleBusy } from "../bridge/lib/workers.mjs";
import { repoAllowlist } from "../src/shared/repos.ts";
import * as runner from "./chat-runner.mjs";
import { isMain } from "./is-main.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const MENU_ASK = /Do you want to proceed|Do you want to make this edit|[Ee]nter to confirm/;
const MENU_CURSOR = /^\s*[❯›]\s*\d+\.\s+\S/;
const MENU_OPTION = /^\s*(?:[❯›]\s*)?\d+\.\s+\S/;

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** A hash of the menu on a screen and the few lines above it (what is being asked), or null when there is none. */
export function menuHash(screen) {
  const lines = screen.split("\n");
  const anchor = lines.findIndex((l) => MENU_ASK.test(l) || MENU_CURSOR.test(l));
  if (anchor < 0) return null;
  let end = anchor;
  for (let i = anchor + 1; i < lines.length; i += 1) if (MENU_OPTION.test(lines[i])) end = i;
  const text = lines.slice(Math.max(0, anchor - 8), end + 1)
    .map((l) => l.replace(/[❯›]/g, "").replace(/\s+/g, " ").trim())
    .filter((l) => l && !/^[─━═│┃╭╮╰╯\s-]+$/.test(l))
    .join("\n");
  return hash(text);
}

const attempt = (read) => {
  try {
    return read();
  } catch {
    return null;
  }
};

/** Each unread report by chat: its size and time, so a rewrite counts. Null when the folder can't be read. */
export function reports(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return error.code === "ENOENT" ? {} : null;
  }
  const out = {};
  for (const name of names.filter((n) => n.endsWith(".md")).sort()) {
    const stat = attempt(() => fs.lstatSync(path.join(dir, name)));
    if (stat?.isFile()) out[name.slice(0, -3)] = `${stat.size}@${Math.floor(stat.mtimeMs)}`;
  }
  return out;
}

/**
 * A working agent's screen when its title says nothing (Codex, Copilot): Claude's and Codex's busy lines ("esc to
 * interrupt"), and Copilot's ("Esc to cancel").
 */
const BUSY_SCREEN = /esc to (interrupt|cancel)|…\s*\(\d|Waiting for \d+ background|• Working \(/i;

/**
 * Each chat's state and busy flag, and the menus on alive chats' screens; both null when the runner can't be read.
 * `self` is the chat the timer runs in (its RIVET_CHAT_NAME): the main agent's own work is never news to it.
 */
export function chatsAndMenus(list, screenOf, self) {
  const rows = attempt(list);
  if (!Array.isArray(rows)) return { chats: null, menus: null };
  const chats = {};
  const menus = {};
  for (const row of rows) {
    if (row.status === "finished" || (self && row.name === self)) continue;
    if (row.state !== "alive") {
      chats[row.name] = String(row.state);
      continue;
    }
    const screen = attempt(() => screenOf(row.name));
    const titled = titleBusy(row.title);
    const busy = titled ?? (typeof screen === "string" && screen.split("\n").some((l) => BUSY_SCREEN.test(l)));
    chats[row.name] = busy ? "busy" : "idle";
    const menu = typeof screen === "string" ? menuHash(screen) : null;
    if (menu) menus[row.name] = menu;
  }
  return { chats, menus };
}

/** The board's version and the replies not yet acted on, through `rivet`; null with no RIVET_URL or a failed read. */
export function board(env, run) {
  if (!env.RIVET_URL) return null;
  const rivet = path.join(HERE, "rivet.mjs");
  const version = attempt(() => JSON.parse(run(process.execPath, [rivet, "board"])).version);
  // `rivet replies --unacted` prints the server's { replies, total }; total counts past the newest 500.
  const body = attempt(() => JSON.parse(run(process.execPath, [rivet, "replies", "--unacted"])));
  if (version == null || !Array.isArray(body?.replies)) return null;
  return { version: String(version), unacted: typeof body.total === "number" ? body.total : body.replies.length };
}

/** Each open PR's head and check state in RIVET_REPOS, `repo#n`; {} with none named, null with no gh or a failed read. */
export function prs(env, run) {
  const repos = repoAllowlist(env);
  if (!repos.length) return {};
  const out = {};
  for (const repo of repos) {
    const list = attempt(() => JSON.parse(run("gh", ["pr", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", "number,headRefOid,statusCheckRollup"])));
    if (!Array.isArray(list)) return null;
    for (const pr of list) {
      const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
      const state = checks.some((c) => /FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED/.test(String(c.conclusion ?? c.state)))
        ? "red"
        // No checks yet (CI not started) is pending, never green.
        : !checks.length || checks.some((c) => c.status && c.status !== "COMPLETED") || checks.some((c) => c.state === "PENDING")
          ? "pending"
          : "green";
      out[`${repo}#${pr.number}`] = `${String(pr.headRefOid).slice(0, 10)} ${state}`;
    }
  }
  return out;
}

/**
 * What changed from `saved` to `now`, as short phrases; [] for nothing. A part read as null either side is skipped. A
 * chat going busy, a menu going away and a report going away (closed and read) are no news.
 */
export function changes(saved, now, seenBusy = new Set()) {
  const out = [];
  const both = (key) => saved?.[key] && now[key] ? [saved[key], now[key]] : null;
  const r = both("reports");
  if (r) for (const [chat, stamp] of Object.entries(r[1])) if (r[0][chat] !== stamp) out.push(`${chat} reported`);
  const c = both("chats");
  if (c) {
    for (const [chat, state] of Object.entries(c[1])) {
      // Saved idle, then busy and idle again within this wait: it finished new work.
      const was = state === "idle" && seenBusy.has(chat) ? "busy" : c[0][chat];
      if (state === "busy" || state === was) continue;
      if (state === "idle" && was === undefined) continue;
      out.push(`${chat} ${state === "idle" ? "went idle" : `is ${state}`}`);
    }
  }
  const m = both("menus");
  if (m) for (const [chat, menu] of Object.entries(m[1])) if (m[0][chat] !== menu) out.push(`${chat} shows a prompt`);
  const b = both("board");
  if (b && b[1].unacted > 0 && b[1].unacted !== b[0].unacted) out.push(`${b[1].unacted} replies to act on`);
  else if (b && b[1].version !== b[0].version) out.push("the board changed");
  const p = both("prs");
  if (p) for (const [pr, at] of Object.entries(p[1])) if (p[0][pr] !== at && !at.endsWith(" pending")) out.push(`${pr} ${at.split(" ")[1]}`);
  return out;
}

/** The timer's context: every root and dependency, injectable for a test. */
export function timerContext(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const ctx = opts.runner ?? runner.context({ env, home });
  return {
    env,
    list: opts.list ?? (() => runner.ps(ctx)),
    screen: opts.screen ?? ((name) => runner.read(ctx, name, { lines: 40 })),
    state: env.PASS_TIMER_STATE || path.join(home, ".rivet-agents", "monitor", "pass-timer.json"),
    reports: opts.reports ?? ctx.reports,
    self: env.RIVET_CHAT_NAME?.trim() || null,
    pid: opts.pid ?? process.pid,
    tickMs: Number(env.PASS_TICK_SEC ?? 60) * 1000,
    maxMs: Number(env.PASS_MAX_SEC ?? 3600) * 1000,
    ghMs: Number(env.PASS_GH_SEC ?? 900) * 1000,
    now: opts.now ?? (() => Date.now()),
    sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    run: opts.run ?? ((cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "ignore"] })),
  };
}

/** The fingerprint now; `withPrs` false leaves the PRs unread (null), so they are not compared that tick. */
export function snapshot(t, withPrs = true) {
  return { reports: reports(t.reports), ...chatsAndMenus(t.list, t.screen, t.self), board: board(t.env, t.run), prs: withPrs ? prs(t.env, t.run) : null };
}

function readState(file) {
  return attempt(() => JSON.parse(fs.readFileSync(file, "utf8")));
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** `--saved`: the fingerprint now and the time, for the next wait to compare against. A part that failed keeps its last value. */
export function save(t) {
  const prev = readState(t.state)?.fingerprint ?? {};
  const now = snapshot(t);
  const fingerprint = Object.fromEntries(Object.entries(now).map(([key, value]) => [key, value ?? prev[key] ?? null]));
  writeState(t.state, { savedAt: t.now(), fingerprint });
  return `pass-timer: saved (${Object.keys(fingerprint.reports ?? {}).length} unread reports)`;
}

/** The running timer's pid file: the newest timer writes it, and an older one that finds another pid there stands down. */
const lockOf = (t) => `${t.state}.pid`;
const ownsLock = (t) => attempt(() => fs.readFileSync(lockOf(t), "utf8").trim()) === String(t.pid);

/** Waits until a pass is worth doing and returns its line. */
export async function wait(t) {
  const saved = readState(t.state);
  const since = Number(saved?.savedAt) || t.now();
  if (!saved) return "pass-timer: no saved pass yet, do one";
  writeState(lockOf(t), t.pid);
  let ghAt = -Infinity;
  const seenBusy = new Set();
  for (;;) {
    const now = t.now();
    // One timer at a time: re-arming after a restart or an owner's pass replaces the old one, never adds one.
    if (!ownsLock(t)) return "pass-timer: a newer pass timer is running; nothing to do";
    if (now - since >= t.maxMs) return `pass-timer: ${Math.round((now - since) / 60_000)} min since the last pass`;
    const withPrs = now - ghAt >= t.ghMs;
    if (withPrs) ghAt = now;
    const snap = snapshot(t, withPrs);
    const found = changes(saved.fingerprint, snap, seenBusy);
    for (const [chat, state] of Object.entries(snap.chats ?? {})) if (state === "busy") seenBusy.add(chat);
    if (found.length) return `pass-timer: ${found.slice(0, 6).join("; ")}${found.length > 6 ? `; ${found.length - 6} more` : ""}`;
    await t.sleep(Math.min(t.tickMs, Math.max(1_000, since + t.maxMs - t.now())));
  }
}

if (isMain(import.meta.url)) {
  // The checkout's .env, as `rivet` loads it, so the timer watches the same tmux socket, server and repos. What is
  // already set wins.
  const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const t = timerContext();
    console.log(process.argv[2] === "--saved" ? save(t) : await wait(t));
  } catch (error) {
    console.error(`pass-timer: ${error.message}`);
    process.exitCode = 1;
  }
}
