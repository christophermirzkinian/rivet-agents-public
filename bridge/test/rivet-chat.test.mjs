import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as runner from "../../scripts/chat-runner.mjs";
import { forcedLog } from "../lib/chat-guard.mjs";
import { main, parseArgs, Usage } from "../../scripts/rivet-chat.mjs";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const skip = hasTmux ? false : "tmux is not installed";

let root;
let ctx;
let workdir;

const waitFor = async (fn, ms = 5_000) => {
  const until = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > until) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

before(() => {
  if (!hasTmux) return;
  // A short root: a unix socket path has a length limit.
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const home = path.join(root, "home");
  workdir = path.join(root, "work");
  fs.mkdirSync(home);
  fs.mkdirSync(workdir);
  const agent = path.join(root, "agent.sh");
  fs.writeFileSync(agent, '#!/bin/sh\necho "agent up as $RIVET_CHAT_NAME: $*"\nwhile IFS= read -r line; do echo "got:$line"; done\n', { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: root, SECRET_TOKEN: "not-for-the-pane" };
  ctx = runner.context({ env, home, socket: "rivet-chat-test", bins: { claude: agent, codex: agent } });
});

after(() => {
  if (!hasTmux) return;
  runner.tmux(ctx, ["kill-server"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("parseArgs refuses an unknown option and a value flag with no value", () => {
  assert.throws(() => parseArgs(["ls", "--nope"]), Usage);
  assert.throws(() => parseArgs(["send", "a", "--text"]), Usage);
  assert.deepEqual(parseArgs(["read", "a", "--lines", "5"]), { command: "read", args: ["a"], flags: { lines: "5" } });
});

test("launchFor puts the user's extra args first and the prompt after --", () => {
  const c = runner.context({ env: { RIVET_CLAUDE_ARGS: "--model x", TMUX_TMPDIR: os.tmpdir() }, socket: "unused" });
  assert.deepEqual(runner.launchFor(c, "claude", "logout"), { command: "claude", args: ["--model", "x", "--", "logout"] });
  assert.throws(() => runner.launchFor(c, "other"), { message: "rivet-chat: --provider is claude, codex or copilot, not other" });
});

test("launchFor gives a Copilot chat its prompt as one option's value, after the user's extra args; only a hosted agent's allows every tool and path", () => {
  const env = { RIVET_COPILOT_ARGS: "--model z", RIVET_CLAUDE_ARGS: "--model x", RIVET_CODEX_NO_SANDBOX: "1", TMUX_TMPDIR: os.tmpdir() };
  const plain = runner.context({ env, socket: "unused" });
  assert.deepEqual([plain.bins.copilot, plain.bins["copilot-status"]], ["copilot", "copilot-status"]);
  assert.deepEqual(runner.launchFor(plain, "copilot", "hi"), { command: "copilot", args: ["--no-auto-update", "--disable-builtin-mcps", "--secret-env-vars=COPILOT_GITHUB_TOKEN", "--model", "z", "--interactive=hi"] });
  assert.deepEqual(runner.launchFor(plain, "copilot"), { command: "copilot", args: ["--no-auto-update", "--disable-builtin-mcps", "--secret-env-vars=COPILOT_GITHUB_TOKEN", "--model", "z"] });
  const hosted = runner.context({ env: { ...env, RIVET_AGENT_FILE: "/nonexistent/agent.json" }, socket: "unused", bins: { copilot: "/opt/copilot" } });
  assert.deepEqual(runner.launchFor(hosted, "copilot", "hi"), { command: "/opt/copilot", args: ["--allow-all-tools", "--allow-all-paths", "--no-auto-update", "--disable-builtin-mcps", "--secret-env-vars=COPILOT_GITHUB_TOKEN", "--model", "z", "--interactive=hi"] });
  assert.deepEqual(runner.launchFor(hosted, "copilot").args, ["--allow-all-tools", "--allow-all-paths", "--no-auto-update", "--disable-builtin-mcps", "--secret-env-vars=COPILOT_GITHUB_TOKEN", "--model", "z"]);
  const bare = runner.context({ env: { TMUX_TMPDIR: os.tmpdir(), RIVET_AGENT_FILE: "/nonexistent/agent.json" }, socket: "unused" });
  assert.deepEqual(runner.launchFor(bare, "copilot").args, ["--allow-all-tools", "--allow-all-paths", "--no-auto-update", "--disable-builtin-mcps", "--secret-env-vars=COPILOT_GITHUB_TOKEN"]);
  // A prompt that names a subcommand or a flag stays inside that one argument.
  for (const prompt of ["--help", "logout", "--allow-all-urls --yolo", "-- --yolo", "a=b"]) {
    for (const c of [plain, hosted]) {
      const { args } = runner.launchFor(c, "copilot", prompt);
      assert.deepEqual(args, [...runner.launchFor(c, "copilot").args, `--interactive=${prompt}`], prompt);
      assert.ok(!args.includes("--"), "no bare -- for Copilot");
    }
    assert.ok(!runner.launchFor(plain, "copilot", prompt).args.some((arg) => /^--allow|^--yolo/.test(arg)), `${prompt}: a chat that is not a hosted agent's allows nothing`);
  }
  assert.ok(!runner.launchFor(hosted, "copilot", "hi").args.some((arg) => /^--yolo$|^--allow-all$|^--allow-all-urls$/.test(arg)), "URLs it still asks about");
  assert.deepEqual([...runner.PROVIDERS], ["claude", "codex", "copilot"]);
});

test("a pane is given none of Copilot's own environment variables, and the runner's source names none", () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "scripts", "chat-runner.mjs"), "utf8");
  const list = /^const PANE_ENV = (\[[^\]]*\]);$/m.exec(text);
  assert.ok(list, "PANE_ENV is one list of names");
  const names = JSON.parse(list[1]);
  assert.ok(names.includes("PATH") && names.includes("HOME"));
  assert.ok(names.includes("RIVET_HARD_LINES"), "a deny mode set for the hooks holds in every chat");
  // Only the main agent's own chat gets its name: without it the session-start hook never hands it its job, and with it
  // any other chat would be told it is the main agent.
  const main = /^const MAIN_ENV = (\[[^\]]*\]);$/m.exec(text);
  assert.ok(main, "MAIN_ENV is one list of names");
  const mainNames = JSON.parse(main[1]);
  for (const name of ["RIVET_MONITOR_CHAT", "RIVET_MONITOR_JOB", "RIVET_MONITOR_STATE", "RIVET_URL", "RIVET_REPOS"]) assert.ok(mainNames.includes(name), name);
  assert.ok(!names.includes("RIVET_MONITOR_CHAT"), "a worker chat is never told the main agent's name");
  assert.match(text, /if \(entry\.name === monitorOf\(ctx\.env\)\) for \(const name of MAIN_ENV\)/);
  assert.deepEqual([...names, ...mainNames].filter((name) => /TOKEN|SECRET|KEY|PASS/.test(name)), [], "no credential reaches a pane");
  assert.deepEqual(names.filter((name) => /^COPILOT_|^GH_|^GITHUB_/.test(name)), []);
  for (const name of ["COPILOT_API_URL", "COPILOT_GITHUB_TOKEN", "COPILOT_DEBUG_GITHUB_API_URL", "COPILOT_AUTO_UPDATE"]) assert.ok(!text.includes(name), name);
  assert.deepEqual([...new Set(text.match(/[A-Z0-9_]*COPILOT_[A-Za-z0-9_]*/g) ?? [])], ["RIVET_COPILOT_ARGS"], "the one name with COPILOT_ in it is Rivet's own");
});

test("new, ls, send, read and close a chat on a throwaway socket", { skip }, async () => {
  const lines = [];
  const out = (line) => lines.push(line);
  assert.equal(await main(["new", "first", "--cwd", workdir, "--prompt", "hello there"], { ctx, out }), 0);
  assert.match(lines.at(-1), /^first running in /);

  const registry = fs.statSync(ctx.registry);
  assert.equal(registry.mode & 0o777, 0o600);

  await main(["ls", "--json"], { ctx, out });
  const rows = JSON.parse(lines.at(-1));
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.name, "first");
  assert.equal(row.session, "first");
  assert.equal(row.worktree, fs.realpathSync(workdir));
  assert.equal(row.repo, null);
  assert.equal(row.status, "running");
  assert.equal(row.state, "alive");
  assert.equal(row.provider, "claude");

  const started = await waitFor(() => runner.read(ctx, "first").includes("agent up as first: --name first -- hello there"));
  assert.ok(started, runner.read(ctx, "first"));
  // The pane knows its chat's name (RIVET_CHAT_NAME, which card add takes for --chat). The spec file removed itself, and
  // the pane never saw a secret from the caller's environment.
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(ctx.registry), "launch")), []);

  assert.equal(await main(["send", "first", "--text", "echo $SECRET_TOKEN"], { ctx, out }), 0);
  const got = await waitFor(() => /got:echo \$SECRET_TOKEN/.test(runner.read(ctx, "first")));
  assert.ok(got, runner.read(ctx, "first"));
  assert.doesNotMatch(runner.read(ctx, "first", { lines: 200 }), /not-for-the-pane/);

  await main(["read", "first", "--lines", "3"], { ctx, out });
  assert.ok(lines.at(-1).split("\n").length <= 3);

  await assert.rejects(main(["new", "first", "--cwd", workdir], { ctx, out }), /already a chat/);

  assert.equal(await main(["close", "first"], { ctx, out }), 0);
  assert.equal(lines.at(-1), "first finished");
  assert.equal(runner.sessions(ctx).has("first"), false);
  await main(["ls", "--json"], { ctx, out });
  const closed = JSON.parse(lines.at(-1))[0];
  assert.equal(closed.status, "finished");
  assert.equal(closed.state, "gone");
  assert.throws(() => runner.send(ctx, "first", "x"), /no tmux session/);
});

test("reportFooter names the report file, the main agent by its folder prefix, and says to stay open", () => {
  const c = runner.context({ env: { RIVET_MONITOR_CHAT: "main-agent", TMUX_TMPDIR: os.tmpdir() }, home: "/h", socket: "unused" });
  const footer = runner.reportFooter(c, "fix-a");
  assert.match(footer, /1\. Write your report .* to \/h\/\.rivet-agents\/chats\/reports\/fix-a\.md\./);
  assert.match(footer, /2\. If you have the SendMessage tool, .*whose name starts with "main-agent"\./);
  assert.match(footer, /3\. Then stay open and wait\. Do not exit/);
  for (const provider of ["codex", "copilot"]) {
    const other = runner.reportFooter(c, "fix-a", provider);
    assert.match(other, /1\. End with your report .* as your last message\. Write no file outside your folder/);
    assert.match(other, /2\. Then stay open and wait/);
    assert.doesNotMatch(other, /reports|SendMessage/);
  }
});

test("launchFor gives a Claude chat --add-dir for each folder before the prompt, and no other provider", () => {
  const c = runner.context({ env: { TMUX_TMPDIR: os.tmpdir() }, home: "/h", socket: "unused" });
  assert.deepEqual(runner.launchFor(c, "claude", "go", ["/h/reports"]).args, ["--add-dir", "/h/reports", "--", "go"]);
  assert.deepEqual(runner.launchFor(c, "codex", "go", ["/h/reports"]).args, ["--", "go"]);
  assert.deepEqual(runner.launchFor(c, "claude", "go").args, ["--", "go"]);
});

test("new adds the report footer only with a main agent set, never for --no-report or the main agent's own name; archive and close move the report to read/", { skip }, async () => {
  const c = runner.context({ env: { ...ctx.env, RIVET_MONITOR_CHAT: "main-agent" }, home: ctx.home, socket: "rivet-chat-test", bins: ctx.bins });
  const out = () => {};
  assert.equal(await main(["new", "rep-1", "--cwd", workdir, "--prompt", "fix the build"], { ctx: c, out }), 0);
  assert.ok(await waitFor(() => /stay open and wait/.test(runner.read(c, "rep-1", { lines: 200 }))), runner.read(c, "rep-1", { lines: 200 }));
  assert.ok(fs.statSync(c.reports).isDirectory(), "the reports folder is there for the chat to write to");
  assert.equal(await main(["new", "rep-2", "--cwd", workdir, "--prompt", "plain brief", "--no-report"], { ctx: c, out }), 0);
  assert.equal(await main(["new", "main-agent", "--cwd", workdir, "--prompt", "you are the main agent"], { ctx: c, out }), 0);
  assert.equal(await main(["new", "rep-4", "--cwd", workdir, "--prompt", "no main agent here"], { ctx, out }), 0);
  for (const chat of ["rep-2", "main-agent", "rep-4"]) {
    assert.ok(await waitFor(() => /agent up as/.test(runner.read(c, chat))), runner.read(c, chat));
    assert.doesNotMatch(runner.read(c, chat, { lines: 200 }), /report back/);
  }
  fs.writeFileSync(path.join(c.reports, "rep-1.md"), "Plan: two steps.\n");
  const said = [];
  assert.equal(await main(["archive", "rep-1"], { ctx: c, out: (line) => said.push(line) }), 0);
  assert.deepEqual(said, ["rep-1's report moved to read/"]);
  assert.equal(runner.ps(c).find((chat) => chat.name === "rep-1").state, "alive", "archive leaves the chat open");
  fs.writeFileSync(path.join(c.reports, "rep-1.md"), "Done.\n");
  const closed = runner.close(c, "rep-1");
  assert.equal(closed.reportArchived, true);
  assert.equal(fs.existsSync(path.join(c.reports, "rep-1.md")), false);
  assert.equal(fs.readdirSync(path.join(c.reports, "read")).filter((name) => /^rep-1-.*\.md$/.test(name)).length, 2);
  assert.equal(runner.close(c, "rep-2").reportArchived, undefined, "no report: nothing to move");
  runner.close(c, "main-agent");
  runner.close(ctx, "rep-4");
});

test("new refuses a missing directory and a bad name, and leaves no entry", { skip }, async () => {
  await assert.rejects(main(["new", "nodir", "--cwd", path.join(root, "missing")], { ctx }), /does not exist/);
  await assert.rejects(main(["new", "-bad"], { ctx, cwd: workdir }), /bad chat name/);
  assert.equal(runner.readRegistry(ctx).chats.nodir, undefined);
});

test("create refuses a one-word Claude prompt, footer or none, and starts nothing; more words start the chat", { skip }, async () => {
  for (const [name, prompt] of [["one-1", "update"], ["one-2", " doctor\n"]]) {
    assert.throws(() => runner.create(ctx, { name, cwd: workdir, provider: "claude", prompt, report: false }), /one-word prompt could name a claude subcommand/);
    assert.equal(runner.readRegistry(ctx).chats[name], undefined, `${name} has no registry entry`);
    assert.equal(runner.sessions(ctx).has(name), false, `${name} has no tmux session`);
  }
  assert.equal(runner.create(ctx, { name: "one-3", cwd: workdir, provider: "claude", prompt: "update the readme", report: false }).status, "running");
  assert.ok(await waitFor(() => runner.read(ctx, "one-3").includes("agent up as one-3: --name one-3 -- update the readme")), runner.read(ctx, "one-3"));
  runner.close(ctx, "one-3");
});

/** Sets fields on chat `name`'s registry entry. */
const setEntry = (name, fields) => runner.withRegistry(ctx, (doc) => Object.assign(doc.chats[name], fields));
/** A detached `sleep` leading its own process group, as a chat's agent does; returns its pid. */
const strayGroup = () => {
  const child = spawn("sleep", ["60"], { detached: true, windowsHide: true, stdio: "ignore" });
  child.unref();
  return child.pid;
};
const groupGone = (pid) => {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
};

test("close says a chat stopped only once its agent's group is seen to end; a session gone while its recorded group runs, or a session not the chat's, is not confirmed", { skip }, async () => {
  const lines = [];
  const out = (line) => lines.push(line);
  // A session that outlives the test's kills, so the server never exits under a later tmux call.
  assert.ok(runner.tmux(ctx, ["new-session", "-d", "-s", "hold-stop", "/bin/sh", "-c", "sleep 120"]).ok);
  runner.create(ctx, { name: "stop-1", cwd: workdir, provider: "claude", prompt: "a stop to check", report: false });
  assert.ok(await waitFor(() => runner.read(ctx, "stop-1").includes("agent up as stop-1")), runner.read(ctx, "stop-1"));
  // The session goes (a server restart, a kill by hand) while the group the registry records runs on.
  const pid = strayGroup();
  try {
    assert.ok(await waitFor(() => !groupGone(pid)), "the stray group runs");
    runner.tmux(ctx, ["kill-session", "-t", "=stop-1"]);
    setEntry("stop-1", { pid, seenAt: new Date(Date.now() + 2_000).toISOString() });
    assert.equal(await main(["close", "stop-1"], { ctx, out }), 0);
    assert.equal(lines.at(-1), "stop-1 finished; its agent is not confirmed stopped and may still be running: check its tmux session");
    assert.equal(runner.readRegistry(ctx).chats["stop-1"].status, "finished");
    // A new chat of the name would drop the only record of that agent.
    assert.throws(() => runner.create(ctx, { name: "stop-1", cwd: workdir, provider: "claude", prompt: "a stop to check", report: false }), { message: `rivet-chat: stop-1's last agent may still be running (process group ${pid}); end it, then start the chat again` });
    assert.equal(runner.readRegistry(ctx).chats["stop-1"].pid, pid);
    // A pid whose process started after the runner last saw the agent is another's: the agent's group has ended.
    setEntry("stop-1", { seenAt: new Date(Date.now() - 120_000).toISOString() });
    assert.equal(runner.close(ctx, "stop-1").stopUnconfirmed, undefined);
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  assert.ok(await waitFor(() => groupGone(pid)), "the stray group ended");
  setEntry("stop-1", { seenAt: new Date(Date.now() + 2_000).toISOString() });
  assert.equal(await main(["close", "stop-1"], { ctx, out }), 0);
  assert.equal(lines.at(-1), "stop-1 finished");

  // A session of the chat's name with no pane of the chat's is left running, and never told as stopped.
  runner.create(ctx, { name: "stop-2", cwd: workdir, provider: "claude", prompt: "a stop to check", report: false });
  runner.tmux(ctx, ["kill-session", "-t", "=stop-2"]);
  assert.ok(runner.tmux(ctx, ["new-session", "-d", "-s", "stop-2", "/bin/sh", "-c", "sleep 60"]).ok);
  assert.equal(await main(["close", "stop-2"], { ctx, out }), 0);
  assert.equal(lines.at(-1), "stop-2 finished; its agent is not confirmed stopped and may still be running: check its tmux session");
  assert.equal(runner.sessions(ctx).has("stop-2"), true, "a session not the chat's is left alone");
  runner.tmux(ctx, ["kill-session", "-t", "=stop-2"]);

  // A start still running (no session yet, no pid recorded) is never told as stopped.
  runner.withRegistry(ctx, (doc) => {
    doc.chats["stop-3"] = { name: "stop-3", session: "stop-3", worktree: fs.realpathSync(workdir), socket: ctx.socket, socketPath: ctx.socketPath, paneId: null, pid: null, status: "starting", started: new Date().toISOString() };
  });
  assert.equal(runner.close(ctx, "stop-3").stopUnconfirmed, true);

  // A pane whose mark failed is the chat's to stop only when its entry says so (markFailed), by its pane id and pid.
  const kept = runner.create(ctx, { name: "stop-4", cwd: workdir, provider: "claude", prompt: "a stop to check", report: false });
  assert.ok(await waitFor(() => runner.read(ctx, "stop-4").includes("agent up as stop-4")), runner.read(ctx, "stop-4"));
  assert.ok(runner.tmux(ctx, ["set-option", "-p", "-u", "-t", kept.paneId, "@rivet_chat"]).ok);
  assert.equal(runner.close(ctx, "stop-4").stopUnconfirmed, true, "an unmarked pane with no markFailed is not the chat's");
  assert.equal(runner.sessions(ctx).has("stop-4"), true);
  setEntry("stop-4", { markFailed: true });
  const closed = runner.close(ctx, "stop-4");
  assert.equal(closed.stopUnconfirmed, undefined);
  assert.ok(await waitFor(() => groupGone(kept.pid)), "its agent's group ended");
  assert.equal(runner.sessions(ctx).has("stop-4"), false);

  // A pane reads dead once its pty closes, while a job of its group that let go of the pty runs on.
  const dying = runner.create(ctx, { name: "stop-5", cwd: workdir, provider: "claude", prompt: "a stop to check", report: false });
  assert.ok(runner.tmux(ctx, ["respawn-pane", "-k", "-t", dying.paneId, "/bin/sh -c 'trap \"\" HUP; sleep 60 </dev/null >/dev/null 2>&1 & sleep 2; exit 0'"]).ok);
  // tmux clears a dead pane's pid, so it is read while the pane runs; the entry's pid is what close falls back on.
  const left = Number(runner.tmux(ctx, ["display-message", "-p", "-t", dying.paneId, "#{pane_pid}"]).stdout.trim());
  assert.ok(await waitFor(() => runner.tmux(ctx, ["display-message", "-p", "-t", dying.paneId, "#{pane_dead}"]).stdout.trim() === "1"), "the pane died");
  assert.ok(left > 1 && !groupGone(left), "its group's job runs on");
  setEntry("stop-5", { pid: left, seenAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(runner.close(ctx, "stop-5").stopUnconfirmed, true);
  assert.equal(runner.sessions(ctx).has("stop-5"), true, "the session is left where it can be checked");
  process.kill(-left, "SIGKILL");
  assert.ok(await waitFor(() => groupGone(left)), "its group ended");
  assert.equal(runner.close(ctx, "stop-5").stopUnconfirmed, undefined);
  assert.equal(runner.sessions(ctx).has("stop-5"), false);
  runner.tmux(ctx, ["kill-session", "-t", "=hold-stop"]);
});

test("a close that lands while a chat starts leaves it finished, and the start stops what it started, told as stopped only once confirmed", { skip }, async () => {
  const real = spawnSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  const runnerFile = fileURLToPath(new URL("../../scripts/chat-runner.mjs", import.meta.url));
  const closer = path.join(root, "close-race.mjs");
  fs.writeFileSync(closer, `import * as r from ${JSON.stringify(runnerFile)};\nr.close(r.context({ env: { PATH: process.env.PATH, HOME: ${JSON.stringify(ctx.home)} }, home: ${JSON.stringify(ctx.home)}, socket: ${JSON.stringify(ctx.socket)}, socketPath: ${JSON.stringify(ctx.socketPath)} }), "race-1");\n`);
  // The chat's mark runs only after a close of it, from another process, has finished it.
  const file = path.join(root, "tmux-race");
  fs.writeFileSync(file, `#!/bin/sh\ncase " $* " in *" @rivet_chat "*) ${JSON.stringify(process.execPath)} ${JSON.stringify(closer)} || exit 1 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const racing = runner.context({ env: ctx.env, home: ctx.home, socket: "rivet-chat-test", bins: ctx.bins, tmuxBin: file });
  assert.throws(() => runner.create(racing, { name: "race-1", cwd: workdir, provider: "claude", prompt: "a race to check", report: false }), { message: "rivet-chat: race-1 was closed while it started; it is stopped" });
  const entry = runner.readRegistry(ctx).chats["race-1"];
  assert.equal(entry.status, "finished", "the close's finish stands");
  assert.ok(Number.isInteger(entry.pid), "the start's pid is recorded on it");
  assert.ok(groupGone(entry.pid), "what the start started is stopped");
  assert.equal(runner.sessions(ctx).has("race-1"), false);
});

test("a start whose pane cannot be marked counts as never started only once its agent's group is seen to end; one not confirmed is kept as a running chat", { skip }, async () => {
  const real = spawnSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  // Fails the chat's mark; with `blind`, also hides the new pane's id and pid, so its stop cannot be confirmed.
  const wrapper = (file, blind) => {
    fs.writeFileSync(file, `#!/bin/sh\ncase " $* " in *" @rivet_chat "*) exit 1 ;; esac\n${blind ? `case " $* " in *" new-session "*) ${real} "$@" >/dev/null; exit $? ;; esac\n` : ""}exec ${real} "$@"\n`, { mode: 0o755 });
    return runner.context({ env: ctx.env, home: ctx.home, socket: "rivet-chat-test", bins: ctx.bins, tmuxBin: file });
  };
  const failing = wrapper(path.join(root, "tmux-nomark"), false);
  assert.throws(() => runner.create(failing, { name: "mark-1", cwd: workdir, provider: "claude", prompt: "a mark to fail", report: false }), (error) => !(error instanceof runner.StartLeftRunning) && error.message === "rivet-chat: tmux could not mark mark-1 as its chat's");
  assert.equal(runner.readRegistry(ctx).chats["mark-1"], undefined, "a start confirmed stopped leaves no entry");
  assert.equal(runner.sessions(ctx).has("mark-1"), false, "and no session");

  const blind = wrapper(path.join(root, "tmux-blind"), true);
  assert.throws(() => runner.create(blind, { name: "mark-2", cwd: workdir, provider: "claude", prompt: "a mark to fail", report: false }), { message: "rivet-chat: tmux could not mark mark-2 as its chat's, and its agent is not confirmed stopped; it is kept as a running chat: check its tmux session, then close it" });
  assert.equal(runner.readRegistry(ctx).chats["mark-2"].status, "running", "its entry is kept");
  assert.equal(runner.sessions(ctx).has("mark-2"), true, "its pane is left running");
  await assert.rejects(main(["new", "mark-2", "--cwd", workdir], { ctx }), /already a chat/);
  assert.equal(runner.close(ctx, "mark-2").stopUnconfirmed, true);
  runner.tmux(ctx, ["kill-session", "-t", "=mark-2"]);
});

test("a registry that cannot be parsed refuses every write", { skip }, async () => {
  const c = runner.context({ env: ctx.env, home: path.join(root, "home2"), socket: "rivet-chat-test" });
  fs.mkdirSync(path.dirname(c.registry), { recursive: true });
  fs.writeFileSync(c.registry, "{not json");
  await assert.rejects(main(["new", "x", "--cwd", workdir], { ctx: c }), /cannot be parsed/);
});

test("launchFor with no agent file is the command line it always was; a hosted Codex chat asks as Claude's does", () => {
  const env = { RIVET_CLAUDE_ARGS: "--model x", RIVET_CODEX_ARGS: "--model y", RIVET_CODEX_NO_SANDBOX: "1", TMUX_TMPDIR: os.tmpdir() };
  const plain = runner.context({ env, socket: "unused" });
  assert.deepEqual(runner.launchFor(plain, "claude", "hi"), { command: "claude", args: ["--model", "x", "--", "hi"] });
  assert.deepEqual(runner.launchFor(plain, "codex", "hi"), { command: "codex", args: ["--model", "y", "--", "hi"] });
  const hosted = runner.context({ env: { ...env, RIVET_AGENT_FILE: "/nonexistent/agent.json" }, socket: "unused" });
  assert.deepEqual(runner.launchFor(hosted, "claude", "hi"), { command: "claude", args: ["--model", "x", "--", "hi"] });
  const open = runner.launchFor(hosted, "codex", "hi").args;
  assert.deepEqual(open.slice(-8), ["--sandbox", "danger-full-access", "--ask-for-approval", "on-request", "--model", "y", "--", "hi"]);
  for (const setting of ["features.hooks=false", "features.computer_use=false", "features.multi_agent=false", "notify=[]"]) assert.ok(open.includes(setting), setting);
  const sandboxed = runner.context({ env: { TMUX_TMPDIR: os.tmpdir(), RIVET_AGENT_FILE: "/nonexistent/agent.json" }, socket: "unused" });
  assert.deepEqual(runner.launchFor(sandboxed, "codex").args.slice(-4), ["--sandbox", "read-only", "--ask-for-approval", "on-request"]);
});

test("a hosted agent's chat starts on its first plan and, at that plan's limit, asks once only when the other is signed in", { skip }, async () => {
  const home = path.join(root, "home3");
  fs.mkdirSync(home);
  const agentFile = path.join(root, "agent.json");
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "chatgpt" }));
  const limited = path.join(root, "limited.sh");
  fs.writeFileSync(limited, "#!/bin/sh\necho '■ You’ve hit your usage limit. Upgrade to Pro or try again at 3:05 PM.'\nwhile IFS= read -r line; do echo \"got:$line\"; done\n", { mode: 0o755 });
  const c = runner.context({ env: { ...ctx.env, HOME: home, RIVET_AGENT_FILE: agentFile }, home, socket: "rivet-chat-test", bins: { claude: ctx.bins.claude, codex: limited } });
  assert.equal(runner.create(c, { name: "plans", cwd: workdir }).provider, "codex");
  await waitFor(() => /usage limit/.test(runner.read(c, "plans")));
  const posts = [];
  const post = (ask) => posts.push(ask);
  const copilotOut = { code: 1, lines: ["Not connected"] };
  assert.deepEqual(await runner.limitCheck(c, { post, status: (_ctx, plan) => (plan === "copilot" ? copilotOut : { code: 0, lines: ['{"loggedIn": false}'] }) }), []);
  assert.deepEqual(await runner.limitCheck(c, { post, status: () => ({ code: null, lines: [] }) }), [], "a status that could not be read is not signed in, and asks nothing");
  assert.deepEqual(posts, []);
  const statuses = [];
  const signedIn = (_ctx, plan) => (statuses.push(plan), { code: 0, lines: ['{"loggedIn": true}'] });
  const asked = await runner.limitCheck(c, { post, status: signedIn });
  assert.deepEqual(statuses, ["claude"], "the first signed in is the one offered, and no later plan's status is read");
  assert.equal(asked.length, 1);
  assert.deepEqual(posts, asked);
  assert.equal(asked[0].text, "ChatGPT is at its limit until 3:05 pm. Chat plans waits for it. Claude is ready: ask your agent to start a new chat on Claude. New chats start on the plan that goes first: change it on the Plans page.");
  const firstSeen = runner.readRegistry(c).chats.plans.limitSeen.at;
  assert.equal(asked[0].since, firstSeen, "since is when the screen first showed this limit, before any ask");
  assert.deepEqual(await runner.limitCheck(c, { post, status: signedIn }), [], "asked once");
  // A post the board never took asks again with the same since, so the card it may have made is found, not doubled.
  const fresh = runner.context({ env: c.env, home, socket: "rivet-chat-test", bins: c.bins, now: () => Date.now() + 86_400_000 });
  runner.withRegistry(fresh, (doc) => void delete doc.chats.plans.limitAsked);
  assert.deepEqual(await runner.limitCheck(fresh, { post: () => Promise.reject(new Error("not taken")), status: signedIn }), [], "a post that throws is logged, not thrown");
  const again = await runner.limitCheck(fresh, { post, status: signedIn });
  assert.equal(again[0].since, firstSeen, "the next day too");
  // A limit that clears and comes back is a new one, with a new since, though it says the same.
  runner.withRegistry(fresh, (doc) => void delete doc.chats.plans.limitSeen);
  runner.withRegistry(fresh, (doc) => void delete doc.chats.plans.limitAsked);
  const later = await runner.limitCheck(fresh, { post, status: signedIn });
  assert.notEqual(later[0].since, firstSeen);
  // A post that throws for one chat leaves the next to be asked, and its own chat is asked again next time.
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "chatgpt", name: "Pip" }));
  assert.equal(runner.create(c, { name: "plans2", cwd: workdir }).provider, "codex");
  await waitFor(() => /usage limit/.test(runner.read(c, "plans2")));
  runner.withRegistry(c, (doc) => void delete doc.chats.plans.limitAsked);
  const tried = [];
  const posted = await runner.limitCheck(c, {
    post: (ask) => {
      tried.push(ask.name);
      if (ask.name === "plans") throw new Error("board down");
    },
    status: signedIn,
  });
  assert.deepEqual(tried.sort(), ["plans", "plans2"]);
  assert.deepEqual(posted.map((ask) => ask.name), ["plans2"]);
  assert.match(posted[0].text, /ask Pip to start a new chat on Claude/);
  assert.equal(posted[0].chat, `plans2 ${runner.readRegistry(c).chats.plans2.started}`);
  assert.equal(runner.readRegistry(c).chats.plans.limitAsked, undefined);
  runner.close(c, "plans2");
  assert.equal(runner.list(c).find((one) => one.name === "plans").provider, "codex", "never moved to the other plan");
  runner.close(c, "plans");

  const plain = runner.context({ env: { ...ctx.env, HOME: home }, home, socket: "rivet-chat-test", bins: { claude: limited, codex: limited } });
  assert.equal(runner.create(plain, { name: "plain", cwd: workdir }).provider, "claude");
  assert.deepEqual(await runner.limitCheck(plain, { post: () => assert.fail("no agent file posts nothing"), status: () => assert.fail("nor reads a status") }), []);
  runner.close(plain, "plain");
});

test("a hosted agent's chat whose plan is signed out starts nothing and says so; one it cannot tell about starts as before", { skip }, async () => {
  const home = path.join(root, "home4");
  fs.mkdirSync(home);
  const agentFile = path.join(root, "agent-out.json");
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "claude" }));
  const reads = path.join(root, "status-reads");
  // A CLI that answers its status as `status` says, noting the folder it was asked in, and is otherwise the agent.
  const cli = (name, status) => {
    const file = path.join(root, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = auth ] || [ "$1" = login ]; then pwd >> ${reads}; ${status}; fi\necho "agent up as $RIVET_CHAT_NAME: $*"\nwhile IFS= read -r line; do echo "got:$line"; done\n`, { mode: 0o755 });
    return file;
  };
  const claudeOut = cli("claude-out", `echo '{"loggedIn": false}'; exit 1`);
  const claudeOn = cli("claude-on", `echo '{"loggedIn": true}'; exit 0`);
  const codexOut = cli("codex-out", "echo 'Not logged in' >&2; exit 1");
  const codexOn = cli("codex-on", "echo 'Logged in using ChatGPT'; exit 0");
  // No Copilot on this machine: a copilot-status that is not there, never one the machine running the test may have.
  const noCopilot = path.join(root, "no-copilot-status");
  const hosted = (bins) => runner.context({ env: { ...ctx.env, HOME: home, RIVET_AGENT_FILE: agentFile }, home, socket: "rivet-chat-test", bins: { "copilot-status": noCopilot, ...bins } });
  const nothingStarted = (c, name) => {
    assert.equal(runner.readRegistry(c).chats[name], undefined, `${name} has no registry entry`);
    assert.equal(runner.sessions(c).has(name), false, `${name} has no tmux session`);
  };

  const both = hosted({ claude: claudeOut, codex: codexOut });
  await assert.rejects(main(["new", "out-1", "--cwd", workdir, "--prompt", "hello there"], { ctx: both }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude or ChatGPT on the Plans page." });
  nothingStarted(both, "out-1");
  assert.deepEqual([...new Set(fs.readFileSync(reads, "utf8").trim().split("\n"))], [fs.realpathSync(home)], "a status is read from the home folder, never the chat's own");
  assert.throws(() => runner.create(both, { name: "out-1b", cwd: workdir, provider: "codex" }), { message: "rivet-chat: no chat started. ChatGPT isn't connected. Connect Claude or ChatGPT on the Plans page." }, "a machine with no copilot-status names the two plans it can connect");
  nothingStarted(both, "out-1b");

  // A machine that has copilot-status can connect GitHub Copilot, so the words name it: signed out, or with no answer.
  const copilotStatus = (name, answer) => {
    const file = path.join(root, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
    return file;
  };
  const three = hosted({ claude: claudeOut, codex: codexOut, "copilot-status": copilotStatus("copilot-status-out-4", "echo 'Not connected'; exit 1") });
  assert.throws(() => runner.create(three, { name: "out-1c", cwd: workdir }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude, ChatGPT or GitHub Copilot on the Plans page." });
  nothingStarted(three, "out-1c");
  assert.throws(() => runner.create(three, { name: "out-1d", cwd: workdir, provider: "codex" }), { message: "rivet-chat: no chat started. ChatGPT isn't connected. Connect Claude, ChatGPT or GitHub Copilot on the Plans page." });
  const unsure = hosted({ claude: claudeOut, codex: codexOut, "copilot-status": copilotStatus("copilot-status-unsure-4", "exit 3") });
  assert.throws(() => runner.create(unsure, { name: "out-1e", cwd: workdir }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude, ChatGPT or GitHub Copilot on the Plans page." }, "only a copilot-status that is not there takes GitHub Copilot off the words");

  const other = hosted({ claude: claudeOut, codex: codexOn });
  assert.throws(() => runner.create(other, { name: "out-2", cwd: workdir }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude, or make ChatGPT first, on the Plans page." });
  nothingStarted(other, "out-2");
  assert.deepEqual(runner.list(other), [], "and none on the other plan in its place");

  const named = hosted({ claude: claudeOn, codex: codexOut });
  assert.throws(() => runner.create(named, { name: "out-3", cwd: workdir, provider: "codex" }), { message: "rivet-chat: no chat started. ChatGPT isn't connected. Connect ChatGPT on the Plans page. Claude goes first and is connected." });
  nothingStarted(named, "out-3");

  for (const [name, status] of [["unknown-1", "echo 'not json'; exit 1"], ["unknown-2", "sleep 0; exit 3"], ["on-1", `echo '{"loggedIn": true}'; exit 0`]]) {
    fs.rmSync(reads, { force: true });
    const c = hosted({ claude: cli(`claude-${name}`, status), codex: codexOut });
    assert.equal(runner.create(c, { name, cwd: workdir }).status, "running", `${name}: only a definite signed-out answer refuses`);
    assert.equal(fs.readFileSync(reads, "utf8").trim(), fs.realpathSync(home), `${name}: its status was read once, and the other plan's not at all`);
    runner.close(c, name);
  }

  fs.rmSync(reads, { force: true });
  const plain = runner.context({ env: { ...ctx.env, HOME: home }, home, socket: "rivet-chat-test", bins: { claude: claudeOut, codex: codexOut } });
  assert.equal(runner.create(plain, { name: "plain-out", cwd: workdir }).provider, "claude");
  assert.equal(fs.existsSync(reads), false, "with no agent file no status is read");
  runner.close(plain, "plain-out");
});

test("a hosted agent's Copilot chat starts on copilot with every tool and path allowed, its sign-in read from copilot-status; signed out, it starts nothing", { skip }, async () => {
  const home = path.join(root, "home5");
  fs.mkdirSync(home);
  const agentFile = path.join(root, "agent-copilot.json");
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "copilot" }));
  const reads = path.join(root, "copilot-reads");
  const script = (name, body) => {
    const file = path.join(root, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  // A fake copilot-status: it notes the folder it was asked in, its arguments and how many COPILOT_ variables it was given.
  const status = (name, answer) => script(name, `echo "$(pwd)|$#|$(env | grep -c '^COPILOT_')" >> ${reads}; ${answer}`);
  const agentUp = 'echo "agent up as $RIVET_CHAT_NAME: $* [$(env | grep -c \'^COPILOT_\') copilot vars]"\nwhile IFS= read -r line; do echo "got:$line"; done';
  const cli = (name, answer) => script(name, `if [ "$1" = auth ] || [ "$1" = login ]; then ${answer}; fi\n${agentUp}`);
  const copilot = script("copilot-agent", agentUp);
  const copilotOn = status("copilot-status-on", "exit 0");
  const copilotOut = status("copilot-status-out", "echo 'Not connected'; exit 1");
  const claudeOut = cli("claude-out-5", `echo '{"loggedIn": false}'; exit 1`);
  const claudeOn = cli("claude-on-5", `echo '{"loggedIn": true}'; exit 0`);
  const codexOut = cli("codex-out-5", "echo 'Not logged in' >&2; exit 1");
  const codexOn = cli("codex-on-5", "echo 'Logged in using ChatGPT'; exit 0");
  // The caller's environment holds Copilot's own variables; none is the runner's to pass on.
  const callerEnv = { ...ctx.env, HOME: home, COPILOT_API_URL: "http://127.0.0.1:9", COPILOT_GITHUB_TOKEN: "not-for-the-pane", COPILOT_AUTO_UPDATE: "1" };
  const hosted = (bins) => runner.context({ env: { ...callerEnv, RIVET_AGENT_FILE: agentFile }, home, socket: "rivet-chat-test", bins: { copilot, ...bins } });
  const nothingStarted = (c, name) => {
    assert.equal(runner.readRegistry(c).chats[name], undefined, `${name} has no registry entry`);
    assert.equal(runner.sessions(c).has(name), false, `${name} has no tmux session`);
  };

  const on = hosted({ claude: claudeOut, codex: codexOut, "copilot-status": copilotOn });
  // No report footer, so the screen's one line is the whole command line.
  const entry = runner.create(on, { name: "cp-1", cwd: workdir, prompt: "hello there", report: false });
  assert.deepEqual([entry.provider, entry.status], ["copilot", "running"], "with no provider named, the plan that goes first");
  assert.equal(fs.readFileSync(reads, "utf8").trim(), `${fs.realpathSync(home)}|0|0`, "copilot-status is run once, in the home folder, with no arguments and none of Copilot's variables");
  const up = "agent up as cp-1: --allow-all-tools --allow-all-paths --no-auto-update --disable-builtin-mcps --secret-env-vars=COPILOT_GITHUB_TOKEN --interactive=hello there [0 copilot vars]";
  assert.ok(await waitFor(() => runner.read(on, "cp-1").replace(/\n/g, "").includes(up.replace(/\n/g, ""))), runner.read(on, "cp-1"));
  assert.doesNotMatch(runner.read(on, "cp-1", { lines: 200 }), /not-for-the-pane/);
  assert.equal(await main(["new", "cp-2", "--cwd", workdir, "--provider", "copilot", "--prompt", "--help", "--no-report"], { ctx: on, out: () => {} }), 0);
  assert.ok(await waitFor(() => runner.read(on, "cp-2").replace(/\n/g, "").includes("--disable-builtin-mcps --secret-env-vars=COPILOT_GITHUB_TOKEN --interactive=--help [0 copilot vars]")), runner.read(on, "cp-2"));
  assert.equal(runner.list(on).find((one) => one.name === "cp-2").provider, "copilot");
  // A phone message starts its chat as the bridge does, with no --provider: the plan that goes first, though Claude is
  // connected too, and with Copilot the only plan connected.
  const phone = hosted({ claude: claudeOn, codex: codexOut, "copilot-status": copilotOn });
  assert.equal(await main(["new", "cp-3", "--cwd", workdir, "--prompt", "hello there"], { ctx: phone, out: () => {} }), 0);
  assert.equal(runner.list(phone).find((one) => one.name === "cp-3").provider, "copilot", "no --provider: the plan that goes first, not Claude");
  assert.equal(await main(["new", "cp-4", "--cwd", workdir], { ctx: on, out: () => {} }), 0, "with only GitHub Copilot connected the chat still starts");
  assert.equal(runner.list(on).find((one) => one.name === "cp-4").provider, "copilot");
  // A provider named is the one the chat runs on, and one that is none of the three is a usage error.
  assert.equal(await main(["new", "cp-5", "--cwd", workdir, "--provider", "claude"], { ctx: phone, out: () => {} }), 0);
  assert.equal(runner.list(phone).find((one) => one.name === "cp-5").provider, "claude");
  await assert.rejects(main(["new", "cp-6", "--cwd", workdir, "--provider", "other"], { ctx: phone }), (error) => error instanceof Usage && error.message === "--provider is claude, codex or copilot, not other");
  nothingStarted(phone, "cp-6");
  for (const name of ["cp-1", "cp-2", "cp-3", "cp-4", "cp-5"]) runner.close(on, name);
  // An agent file that cannot be read names no plan: the command line starts nothing, rather than a chat on Claude.
  fs.writeFileSync(agentFile, "{");
  await assert.rejects(main(["new", "cp-7", "--cwd", workdir], { ctx: phone }), { message: "rivet-chat: Couldn't read which plan goes first (RIVET_AGENT_FILE), so no chat started" });
  nothingStarted(phone, "cp-7");
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "copilot" }));

  const out = hosted({ claude: claudeOut, codex: codexOut, "copilot-status": copilotOut });
  await assert.rejects(main(["new", "cp-out-1", "--cwd", workdir, "--provider", "copilot", "--prompt", "hello there"], { ctx: out }), { message: "rivet-chat: no chat started. GitHub Copilot isn't connected. Connect Claude, ChatGPT or GitHub Copilot on the Plans page." });
  nothingStarted(out, "cp-out-1");
  const one = hosted({ claude: claudeOut, codex: codexOn, "copilot-status": copilotOut });
  assert.throws(() => runner.create(one, { name: "cp-out-2", cwd: workdir }), { message: "rivet-chat: no chat started. GitHub Copilot isn't connected. Connect GitHub Copilot, or make ChatGPT first, on the Plans page." });
  nothingStarted(one, "cp-out-2");
  const two = hosted({ claude: claudeOn, codex: codexOn, "copilot-status": copilotOut });
  assert.throws(() => runner.create(two, { name: "cp-out-3", cwd: workdir }), { message: "rivet-chat: no chat started. GitHub Copilot isn't connected. Connect GitHub Copilot, or make Claude or ChatGPT first, on the Plans page." });
  nothingStarted(two, "cp-out-3");
  assert.deepEqual(runner.list(two).filter((one) => one.status === "running"), [], "and none on another plan in its place");

  // Copilot as another plan: connected, the words name it; and a plan named for one chat is the one checked.
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "claude" }));
  const claudeFirst = hosted({ claude: claudeOut, codex: codexOut, "copilot-status": copilotOn });
  assert.throws(() => runner.create(claudeFirst, { name: "cp-out-4", cwd: workdir }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude, or make GitHub Copilot first, on the Plans page." });
  const both = hosted({ claude: claudeOut, codex: codexOn, "copilot-status": copilotOn });
  assert.throws(() => runner.create(both, { name: "cp-out-5", cwd: workdir }), { message: "rivet-chat: no chat started. Claude isn't connected. Connect Claude, or make ChatGPT or GitHub Copilot first, on the Plans page." });
  const named = hosted({ claude: claudeOn, codex: codexOut, "copilot-status": copilotOut });
  assert.throws(() => runner.create(named, { name: "cp-out-6", cwd: workdir, provider: "copilot" }), { message: "rivet-chat: no chat started. GitHub Copilot isn't connected. Connect GitHub Copilot on the Plans page. Claude goes first and is connected." });
  for (const name of ["cp-out-4", "cp-out-5", "cp-out-6"]) nothingStarted(named, name);

  // Only exit 1 with the line "Not connected" is signed out; any other answer, or no copilot-status, starts the chat.
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "copilot" }));
  for (const [name, answer] of [["cp-unknown-1", "echo 'Not connected'; exit 2"], ["cp-unknown-2", "echo 'Error: keychain locked'; exit 1"], ["cp-unknown-3", "exit 1"]]) {
    fs.rmSync(reads, { force: true });
    const c = hosted({ claude: claudeOn, codex: codexOn, "copilot-status": status(`status-${name}`, answer) });
    assert.equal(runner.create(c, { name, cwd: workdir }).provider, "copilot", `${name}: only a definite signed-out answer refuses`);
    assert.equal(fs.readFileSync(reads, "utf8").trim(), `${fs.realpathSync(home)}|0|0`, `${name}: its status was read once`);
    runner.close(c, name);
  }
  const absent = hosted({ claude: claudeOn, codex: codexOn, "copilot-status": path.join(root, "no-copilot-status") });
  assert.equal(runner.create(absent, { name: "cp-absent", cwd: workdir }).provider, "copilot");
  runner.close(absent, "cp-absent");

  // With no agent file: no status is read and nothing is allowed.
  fs.rmSync(reads, { force: true });
  const plain = runner.context({ env: callerEnv, home, socket: "rivet-chat-test", bins: { claude: claudeOut, codex: codexOut, copilot, "copilot-status": copilotOut } });
  assert.equal(runner.create(plain, { name: "cp-plain", cwd: workdir, provider: "copilot", prompt: "logout", report: false }).provider, "copilot");
  assert.ok(await waitFor(() => runner.read(plain, "cp-plain").replace(/\n/g, "").includes("agent up as cp-plain: --no-auto-update --disable-builtin-mcps --secret-env-vars=COPILOT_GITHUB_TOKEN --interactive=logout [0 copilot vars]")), runner.read(plain, "cp-plain"));
  assert.equal(fs.existsSync(reads), false, "with no agent file no status is read");
  assert.equal(runner.create(plain, { name: "cp-default", cwd: workdir }).provider, "claude", "and a chat with no provider named is Claude's");
  assert.equal(await main(["new", "cp-default-2", "--cwd", workdir], { ctx: plain, out: () => {} }), 0);
  assert.equal(runner.list(plain).find((one) => one.name === "cp-default-2").provider, "claude", "and so is one the command line starts");
  for (const name of ["cp-plain", "cp-default", "cp-default-2"]) runner.close(plain, name);
});

test("at a plan's limit the chat's card names the first other plan that is signed in, GitHub Copilot when it is the one; a Copilot chat's limit is never read", { skip }, async () => {
  const home = path.join(root, "home6");
  fs.mkdirSync(home);
  const agentFile = path.join(root, "agent-limit.json");
  fs.writeFileSync(agentFile, JSON.stringify({ firstPlan: "chatgpt" }));
  const limited = path.join(root, "limited-6.sh");
  fs.writeFileSync(limited, "#!/bin/sh\necho '■ You’ve hit your usage limit. Upgrade to Pro or try again at 3:05 PM.'\nwhile IFS= read -r line; do echo \"got:$line\"; done\n", { mode: 0o755 });
  const statusOn = path.join(root, "copilot-status-on-6.sh");
  fs.writeFileSync(statusOn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const c = runner.context({ env: { ...ctx.env, HOME: home, RIVET_AGENT_FILE: agentFile }, home, socket: "rivet-chat-test", bins: { claude: ctx.bins.claude, codex: limited, copilot: limited, "copilot-status": statusOn } });
  assert.equal(runner.create(c, { name: "lim-1", cwd: workdir }).provider, "codex");
  await waitFor(() => /usage limit/.test(runner.read(c, "lim-1")));
  const ON = { claude: { code: 0, lines: ['{"loggedIn": true}'] }, chatgpt: { code: 0, lines: ["Logged in using ChatGPT"] }, copilot: { code: 0, lines: [] } };
  const OUT = { claude: { code: 1, lines: ['{"loggedIn": false}'] }, chatgpt: { code: 1, lines: ["Not logged in"] }, copilot: { code: 1, lines: ["Not connected"] } };
  const reader = (answers, statuses = []) => Object.assign((_ctx, plan) => (statuses.push(plan), answers[plan]), { statuses });
  const posts = [];
  const post = (ask) => posts.push(ask);

  const none = reader(OUT);
  assert.deepEqual(await runner.limitCheck(c, { post, status: none }), []);
  assert.deepEqual(none.statuses, ["claude", "copilot"], "each other plan, in their order");
  const unknown = reader({ claude: OUT.claude, copilot: { code: 2, lines: ["Not connected"] } });
  assert.deepEqual(await runner.limitCheck(c, { post, status: unknown }), [], "a Copilot it cannot tell about is not offered");
  assert.deepEqual(posts, []);

  const copilotOnly = reader({ ...OUT, copilot: ON.copilot });
  const asked = await runner.limitCheck(c, { post, status: copilotOnly });
  assert.deepEqual(copilotOnly.statuses, ["claude", "copilot"]);
  assert.deepEqual(asked.map((ask) => [ask.name, ask.plan, ask.until]), [["lim-1", "chatgpt", "3:05 pm"]]);
  assert.equal(asked[0].text, "ChatGPT is at its limit until 3:05 pm. Chat lim-1 waits for it. GitHub Copilot is ready: ask your agent to start a new chat on GitHub Copilot. New chats start on the plan that goes first: change it on the Plans page.");
  assert.deepEqual(posts, asked);
  assert.deepEqual(await runner.limitCheck(c, { post, status: copilotOnly }), [], "asked once");
  runner.withRegistry(c, (doc) => void delete doc.chats["lim-1"].limitAsked);
  const bothOn = reader(ON);
  const again = await runner.limitCheck(c, { post, status: bothOn });
  assert.deepEqual(bothOn.statuses, ["claude"], "Claude comes first, and Copilot's status is not read");
  assert.match(again[0].text, /Claude is ready: ask your agent to start a new chat on Claude\./);
  assert.equal(runner.list(c).find((one) => one.name === "lim-1").provider, "codex", "never moved to another plan");
  runner.close(c, "lim-1");

  // A Copilot chat whose screen shows another plan's limit words: Copilot's limit is not read, so no status is and no card is made.
  assert.equal(runner.create(c, { name: "lim-2", cwd: workdir, provider: "copilot" }).provider, "copilot");
  await waitFor(() => /usage limit/.test(runner.read(c, "lim-2")));
  assert.deepEqual(await runner.limitCheck(c, { post: () => assert.fail("a Copilot chat posts nothing"), status: () => assert.fail("nor reads a status") }), []);
  assert.equal(runner.readRegistry(c).chats["lim-2"].limitAsked, undefined);
  runner.close(c, "lim-2");
});

test("projectLists: RIVET_PROJECTS_FILE's list, else one project per work clone, each its RIVET_REPOS repo", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rc-lists-"));
  for (const name of ["trip-planner", "recipe-box"]) fs.mkdirSync(path.join(home, ".rivet-agents", "work", name), { recursive: true });
  const lists = runner.projectLists({ RIVET_REPOS: "example-org/trip-planner" }, home);
  assert.deepEqual(lists.projects.map((p) => [p.id, p.githubRepo]), [["recipe-box", null], ["trip-planner", "example-org/trip-planner"], ["general", null]]);
  assert.deepEqual([lists.products, lists.worktreeRoots], [[], []]);
  const file = path.join(home, "lists.json");
  fs.writeFileSync(file, JSON.stringify([{ id: "notes", name: "Notes", workspaceRepo: "notes", githubRepo: "example-org/notes", folder: null, words: ["notebook"], paths: [], appOnly: false }]));
  assert.deepEqual(runner.projectLists({ RIVET_PROJECTS_FILE: file }, home).projects.map((p) => p.id), ["notes", "general"]);
});

test("create given a repo refuses a prompt that plainly belongs to another repo's project; --force-project opens and logs it once, after the chat runs", { skip }, () => {
  const home = fs.mkdtempSync(path.join(root, "guard-"));
  for (const name of ["trip-planner", "recipe-box"]) fs.mkdirSync(path.join(home, ".rivet-agents", "work", name), { recursive: true });
  const said = [];
  const c = runner.context({ env: { ...ctx.env, HOME: home }, home, socket: "rivet-chat-test", bins: ctx.bins, log: (line) => said.push(line) });
  const log = forcedLog(home);
  const start = (name, more) => runner.create(c, { name, cwd: workdir, prompt: "pack the trip planner bags", repo: "example-org/recipe-box", ...more });
  assert.throws(() => start("bags-1", {}), /^Error: rivet-chat: This ask matches trip-planner \(.+\), not example-org\/recipe-box\. Use --force-project "<reason>" to open it there anyway\.$/);
  assert.equal(runner.readRegistry(c).chats["bags-1"], undefined);
  assert.throws(() => start("bags-1", { forceProject: " " }), /--force-project needs a reason/);
  start("bags-1", { forceProject: "shared bags" });
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ time, ...rest }) => rest), [{ chat: "bags-1", forced: "example-org/recipe-box", routed: "trip-planner", reason: "shared bags" }]);
  // Its caller logged it; and with no repo and a cwd in no clone, or the routed repo, there is no check.
  start("bags-2", { forceProject: "shared bags", forceLogged: true });
  start("bags-3", { repo: undefined });
  start("bags-4", { repo: "example-org/trip-planner" });
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
  // A log that cannot be written never undoes the open.
  fs.rmSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(path.dirname(log), "");
  assert.equal(start("bags-5", { forceProject: "shared bags" }).status, "running");
  assert.ok(said.some((line) => /bags-5's forced open was not logged/.test(line)), said.join("\n"));
  for (const name of ["bags-1", "bags-2", "bags-3", "bags-4", "bags-5"]) runner.close(c, name);
});

test("new with no repo is guarded as the work clone its cwd is in; --force-project opens it and logs it once", { skip }, async () => {
  const home = fs.mkdtempSync(path.join(root, "clone-"));
  const clone = (name) => path.join(home, ".rivet-agents", "work", name);
  for (const name of ["trip-planner", "recipe-box"]) fs.mkdirSync(path.join(clone(name), "src"), { recursive: true });
  const c = runner.context({ env: { ...ctx.env, HOME: home }, home, socket: "rivet-chat-test", bins: ctx.bins, log: () => {} });
  await assert.rejects(main(["new", "pack-1", "--cwd", path.join(clone("recipe-box"), "src"), "--prompt", "pack the trip planner bags"], { ctx: c, out: () => {} }), /This ask matches trip-planner \(.+\), not recipe-box\./);
  assert.equal(runner.readRegistry(c).chats["pack-1"], undefined);
  await main(["new", "pack-2", "--cwd", clone("trip-planner"), "--prompt", "pack the trip planner bags"], { ctx: c, out: () => {} });
  assert.equal(runner.create(c, { name: "pack-1", cwd: clone("recipe-box"), prompt: "pack the trip planner bags", forceProject: "shared bags" }).status, "running");
  const lines = fs.readFileSync(forcedLog(home), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ time, ...rest }) => rest), [{ chat: "pack-1", forced: "recipe-box", routed: "trip-planner", reason: "shared bags" }]);
  for (const name of ["pack-1", "pack-2"]) runner.close(c, name);
});

test("the cwd's own project is checked even with a repo named, a ~/ folder counts, and a clone's folder outranks its origin", { skip }, () => {
  const home = fs.mkdtempSync(path.join(root, "own-"));
  const clone = (name) => path.join(home, ".rivet-agents", "work", name);
  for (const name of ["trip-planner", "recipe-box"]) fs.mkdirSync(clone(name), { recursive: true });
  const c = runner.context({ env: { ...ctx.env, HOME: home }, home, socket: "rivet-chat-test", bins: ctx.bins, log: () => {} });
  // A repo that fits the ask never lets a chat open in another project's folder.
  assert.throws(() => runner.create(c, { name: "own-1", cwd: clone("recipe-box"), repo: "trip-planner", prompt: "pack the trip planner bags" }), /This ask matches trip-planner \(.+\), not recipe-box\./);
  // When the named repo and the folder both mismatch, a forced open logs the folder the chat runs in.
  runner.create(c, { name: "own-5", cwd: clone("recipe-box"), repo: "example-org/notes", prompt: "pack the trip planner bags", forceProject: "shared notes" });
  assert.equal(JSON.parse(fs.readFileSync(forcedLog(home), "utf8").trim()).forced, "recipe-box");
  // A clone whose origin names another repo is still its folder's project.
  assert.equal(spawnSync("git", ["init", "-q", clone("recipe-box")]).status, 0);
  assert.equal(spawnSync("git", ["-C", clone("recipe-box"), "remote", "add", "origin", "https://github.com/example-org/cookbook.git"]).status, 0);
  assert.equal(runner.create(c, { name: "own-2", cwd: clone("recipe-box"), prompt: "in recipe-box fix the header" }).status, "running");
  // Folders written from home.
  const routes = path.join(home, "routes");
  for (const name of ["trip-planner", "recipe-box"]) fs.mkdirSync(path.join(routes, name), { recursive: true });
  const file = path.join(home, "route-list.json");
  const entry = (id, words) => ({ id, name: id, workspaceRepo: id, githubRepo: null, folder: `~/routes/${id}`, words, paths: [], appOnly: false });
  fs.writeFileSync(file, JSON.stringify([entry("recipe-box", ["recipe box"]), entry("trip-planner", ["trip planner"])]));
  const t = runner.context({ env: { ...ctx.env, HOME: home, RIVET_PROJECTS_FILE: file }, home, socket: "rivet-chat-test", bins: ctx.bins, log: () => {} });
  assert.throws(() => runner.create(t, { name: "own-3", cwd: path.join(routes, "recipe-box"), prompt: "pack the trip planner bags" }), /This ask matches trip-planner \(.+\), not recipe-box\./);
  // A sub-folder whose name starts with two dots is still inside its project's folder.
  fs.mkdirSync(path.join(routes, "recipe-box", "..notes"));
  assert.throws(() => runner.create(t, { name: "own-4", cwd: path.join(routes, "recipe-box", "..notes"), prompt: "pack the trip planner bags" }), /This ask matches trip-planner \(.+\), not recipe-box\./);
  for (const name of ["own-2", "own-5"]) runner.close(c, name);
});

// A Claude screen whose input box holds `draft`, with `above` drawn over the box.
const RULE = "─".repeat(40);
const claudeScreen = (draft, above = ["⏺ Resumed."]) => [...above, "", RULE, `❯ ${draft}`, RULE, "  ? for shortcuts", ""].join("\n");
const PERMISSION = ["⏺ Bash(ls)", "Do you want to proceed?", "❯ 1. Yes", "  2. No", "Esc to cancel"];
// The box top Claude draws for a --name chat: its name near the right end.
const NAMED_RULE = `${"─".repeat(60)} main-agent ─`;
const namedScreen = (draft, above) => claudeScreen(draft, above).replace(RULE, NAMED_RULE);

test("inputBox: the text in Claude's input box, whitespace collapsed; null with no whole box drawn", () => {
  const text = "please carry on with the plan";
  assert.equal(runner.inputBox(claudeScreen(text)), text);
  assert.equal(runner.inputBox(claudeScreen("")), "");
  // Claude wraps a long draft itself, at a space, onto indented lines.
  const long = "please carry on with the plan and then run the tests and write the report when it is done";
  const cut = long.indexOf(" ", 45);
  assert.equal(runner.inputBox([RULE, `❯ ${long.slice(0, cut)}`, `  ${long.slice(cut + 1)}`, RULE].join("\n")), long);
  assert.equal(runner.inputBox(`⏺ ${text}\n`), null);
  assert.equal(runner.inputBox(["⏺ Resumed.", RULE, "❯ "].join("\n")), null);
});

test("inputBox and menuLine read a box whose top rule carries the chat's name as a plain one", () => {
  for (const draft of ["", "please carry on with the plan"]) assert.equal(runner.inputBox(namedScreen(draft)), runner.inputBox(claudeScreen(draft)));
  for (const above of [undefined, PERMISSION, ["What do you want to do?", "❯ 1. Stop and wait for limit to reset"], ["⏺ Done."]]) {
    assert.equal(runner.menuLine(namedScreen("", above)), runner.menuLine(claudeScreen("", above)));
  }
  assert.equal(runner.menuLine(namedScreen("", PERMISSION)), "Do you want to proceed?");
});

test("BOX_RULE_RE: a plain rule or one with a label at either end; never short dashes round words, or a line with dashes in it", () => {
  for (const line of [RULE, `  ${RULE}  `, NAMED_RULE, `${"─".repeat(30)} main-agent ─`, `─ main-agent ${"─".repeat(30)}`, `─── my chat ${"─".repeat(12)}`]) {
    assert.match(line, runner.BOX_RULE_RE, line);
  }
  for (const line of ["─ Worked for 1m ─", "⏺ ── note ──", `⏺ ${RULE}`, "plain text", `${RULE} text`, `text ${RULE}`, "─".repeat(9), `──── note ${"─".repeat(30)}`, `${"─".repeat(30)} ─ ${"─".repeat(3)}`]) {
    assert.doesNotMatch(line, runner.BOX_RULE_RE, line);
  }
});

test("the bridge's copy of the box rule stays equal to the runner's", () => {
  const text = fs.readFileSync(new URL("../lib/chat-source.mjs", import.meta.url), "utf8");
  assert.equal(text.match(/^const RULE_RE = \/(.+)\/;$/m)?.[1], runner.BOX_RULE_RE.source);
});

// Screens a fresh chat is sent nothing on, each with the line send() names.
const EDIT_ASK = "Do you want to make this edit to chat-runner.mjs?";
const MENUS = [
  [claudeScreen("", PERMISSION), "Do you want to proceed?"],
  [claudeScreen("", ["What do you want to do?", "❯ 1. Stop and wait for limit to reset"]), "What do you want to do?"],
  // Drawn in place of the box.
  [["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n"), "Do you want to proceed?"],
  // Its hint last and no question words, 20 blank rows above the box, or none: told by its shape.
  [claudeScreen("", ["⏺ Done.", "Would you like to proceed?", "❯ 1. Yes", "  2. No", "Esc to cancel", ...Array(20).fill("")]), "Would you like to proceed?"],
  [claudeScreen("", ["Would you like to proceed?", "  1. Yes", "❯ 2. No, and tell Claude what", "     to do differently", "Esc to cancel · Tab to amend"]), "Would you like to proceed?"],
  // A select dialog's hint, its cancel hint last in the row.
  [claudeScreen("", ["Which approach should I take?", "❯ 1. Refactor the parser", "  2. Patch the call site", "Enter to select · ↑/↓ to navigate · Esc to cancel"]), "Which approach should I take?"],
  // Its hint in lower case, no question words.
  [claudeScreen("", ["⏺ Done.", "Pick one", "❯ 1. Refactor the parser", "  2. Patch the call site", "enter to select · ↑/↓ to navigate · esc to cancel"]), "Pick one"],
  // No box drawn, a footer row under the hint.
  [["⏺ Edit:", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel", "  ⏵⏵ accept edits on"].join("\n"), EDIT_ASK],
  // Status rows under the footer, or under the hint with no footer.
  [["⏺ Edit:", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel", "  ⏵⏵ accept edits on", "  ctx 82% · model-x"].join("\n"), EDIT_ASK],
  [["⏺ Edit:", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel", "  1 shell · ↓ to manage", "  Context left until auto-compact: 9%"].join("\n"), EDIT_ASK],
  // A status line drawing its own rule under the footer, or a status row between the hint and the footer.
  [["⏺ Edit:", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel", "  ⏵⏵ accept edits on", "─".repeat(40), "  ctx 82% · model-x"].join("\n"), EDIT_ASK],
  [["⏺ Edit:", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel", "  1 shell · ↓ to manage", "  ⏵⏵ accept edits on"].join("\n"), EDIT_ASK],
  // A hint-like row in the dialog's own body, 20 blank rows above a box with a footer and a status row under it.
  [["⏺ Checking the hint rows.", " Bash command", '   rg -n "Esc to cancel" scripts/chat-runner.mjs', "   Find the hint regex", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel", ...Array(20).fill(""), RULE, "❯ ", RULE, "  ⏵⏵ accept edits on", "  ctx 82% · model-x"].join("\n"), " Do you want to proceed?"],
  // No box drawn, a quoted footer or hint row just above a short dialog, inside its last FOOT_ROWS rows.
  [["⏺ Switched modes. The footer now shows:", "  ⏵⏵ accept edits on", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel"].join("\n"), EDIT_ASK],
  [["⏺ The dialog reads:", "  " + "─".repeat(20), "  ❯ /model x", "  Enter to confirm · Esc to cancel", EDIT_ASK, "❯ 1. Yes", "  2. No", "Esc to cancel"].join("\n"), EDIT_ASK],
  // No box drawn, a box top quoted in the conversation more than 20 rows up: the dialog drawn last still counts.
  [["⏺ The box:", "  " + "─".repeat(20), "  ❯ /restart", ...Array(24).fill("⏺ more."), EDIT_ASK, "❯ 1. Yes", "  2. Yes, allow all edits during this session", "  3. No", "Esc to cancel"].join("\n"), EDIT_ASK],
];
// Rows above an empty box that are no menu.
const NOT_MENUS = [
  ["⏺ Allow button implemented. Do you want to continue?", "  Enter to confirm is in the footer now."],
  ["❯ 1. do this", "⏺ Waiting for GO."],
  ["› 2. and this", "⏺ Steps:", "  1. read the diff", "  2. run the tests"],
  // An old question 20 blank rows up with conversation under it: not drawn last, so no dialog.
  ["⏺ Do you want to proceed?", "❯ 1. continue", ...Array(20).fill(""), "⏺ Carried on."],
  ["Would you like to proceed?", "❯ 1. Yes", "  ⎿  Interrupted"],
  // A reply naming a hint is no hint row.
  ["❯ 1. tidy the menu code", "⏺ Done: the dialog now says Esc to cancel."],
];

test("menuLine names a permission prompt, menu or dialog, above the box, in its place or with no box drawn", () => {
  for (const [screen, line] of MENUS) assert.equal(runner.menuLine(screen), line, screen);
});

test("menuLine: menu words, an echoed numbered prompt or a numbered reply above an empty box are not a menu", () => {
  for (const above of NOT_MENUS) assert.equal(runner.menuLine(claudeScreen("", above)), undefined, above.join("\n"));
});

const fakeRoots = [];
after(() => {
  for (const dir of fakeRoots) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A Claude chat started on a fake tmux that shows `screen`, and the keys sent. `then` is the screens the next captures
 * show, one each, the last kept. `order` is one letter a call: c a capture, k a send-keys.
 */
function sendCheckChat(screen, { then = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-send-"));
  fakeRoots.push(dir);
  const calls = path.join(dir, "calls");
  const fakeTmux = path.join(dir, "fake-tmux");
  fs.writeFileSync(`${calls}.screen`, screen);
  fs.writeFileSync(`${calls}.then`, JSON.stringify(then));
  const script = `#!${process.execPath}
const fs = require("node:fs"), calls = ${JSON.stringify(calls)}, a = process.argv.slice(2), last = a[a.length - 1];
if (a.includes("send-keys")) { fs.appendFileSync(calls + ".keys", JSON.stringify(a.slice(a.indexOf("send-keys") + 3)) + "\\n"); fs.appendFileSync(calls + ".order", "k"); }
if (a.includes("list-sessions")) { process.stderr.write("no server running on /x\\n"); process.exit(1); }
if (a.includes("new-session")) process.stdout.write("%5 4242\\n");
if (a.includes("set-option") && a.includes("@rivet_chat")) fs.writeFileSync(calls + ".name", last);
if (a.includes("list-panes")) process.stdout.write("%5 0 4242\\n");
if (a.includes("display-message") && last === "#{@rivet_chat}") process.stdout.write((fs.existsSync(calls + ".name") ? fs.readFileSync(calls + ".name", "utf8") : "") + "\\n");
if (a.includes("capture-pane")) {
  fs.appendFileSync(calls + ".order", "c");
  process.stdout.write(fs.readFileSync(calls + ".screen", "utf8"));
  const then = JSON.parse(fs.readFileSync(calls + ".then", "utf8"));
  if (then.length) {
    fs.writeFileSync(calls + ".screen", then.shift());
    fs.writeFileSync(calls + ".then", JSON.stringify(then));
  }
}
`;
  fs.writeFileSync(fakeTmux, script, { mode: 0o755 });
  const logged = [];
  const c = runner.context({ env: { TMUX_TMPDIR: dir }, home: dir, socket: "fake", tmuxBin: fakeTmux, sendCheckMs: 1, log: (line) => logged.push(line) });
  const entry = runner.create(c, { name: "my-chat", cwd: dir, provider: "claude", prompt: null, report: false });
  const keys = () => (fs.existsSync(`${calls}.keys`) ? fs.readFileSync(`${calls}.keys`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const order = () => (fs.existsSync(`${calls}.order`) ? fs.readFileSync(`${calls}.order`, "utf8") : "");
  fs.rmSync(`${calls}.keys`, { force: true });
  fs.rmSync(`${calls}.order`, { force: true });
  return { ctx: c, entry, keys, order, logged };
}

const TEXT = "carry on from the handover";
const TYPED = [["-l", "--", TEXT], ["Enter"]];

test("send: a fresh Claude chat is read once before the text and once after its Enter; nothing else is keyed", () => {
  const chat = sendCheckChat("Resuming the conversation…", { then: [claudeScreen("")] });
  runner.send(chat.ctx, chat.entry.name, TEXT);
  assert.deepEqual(chat.keys(), TYPED);
  assert.equal(chat.order(), "ckkc");
  assert.deepEqual(chat.logged, []);
});

test("send: a box still holding the text after its Enter is logged, and no other key is sent", () => {
  const chat = sendCheckChat(claudeScreen(""), { then: [claudeScreen(TEXT)] });
  runner.send(chat.ctx, chat.entry.name, TEXT);
  assert.deepEqual(chat.keys(), TYPED);
  assert.deepEqual(chat.logged, [`rivet-chat: ${chat.entry.session}'s input box still holds the text after its Enter; nothing more keyed, check the chat`]);
});

test("send: a fresh chat showing a permission prompt, menu or dialog is sent nothing", () => {
  // A throw is rivet-chat's exit 1 with the message on stderr, so a caller knows the text did not land.
  for (const [screen, line] of [MENUS[0], MENUS[2], MENUS[3], MENUS[7]]) {
    const chat = sendCheckChat(screen);
    assert.throws(() => runner.send(chat.ctx, chat.entry.name, TEXT), { message: `rivet-chat: ${chat.entry.session} shows a menu, prompt or dialog ("${line.trim()}"); nothing sent` });
    assert.deepEqual(chat.keys(), []);
    assert.equal(chat.order(), "c");
  }
});

test("send: menu words or a numbered reply above an empty box are typed into as usual", () => {
  for (const above of [NOT_MENUS[0], NOT_MENUS[3]]) {
    const chat = sendCheckChat(claudeScreen("", above));
    runner.send(chat.ctx, chat.entry.name, TEXT);
    assert.deepEqual(chat.keys(), TYPED);
    assert.deepEqual(chat.logged, []);
  }
});

test("send: an older chat, or the check off, is typed into at once with no reads", () => {
  const old = sendCheckChat(claudeScreen(""));
  runner.send({ ...old.ctx, now: () => old.ctx.now() + 61_000 }, old.entry.name, TEXT);
  assert.deepEqual(old.keys(), TYPED);
  assert.equal(old.order(), "kk");
  const off = sendCheckChat(claudeScreen(""));
  runner.send({ ...off.ctx, sendCheckMs: 0 }, off.entry.name, TEXT);
  assert.deepEqual(off.keys(), TYPED);
  assert.equal(off.order(), "kk");
  assert.deepEqual([old.logged, off.logged], [[], []]);
});
