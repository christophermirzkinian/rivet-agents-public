// The chat runner: the one way any script lists, starts, sends to, reads and closes a chat, over the registry
// (~/.rivet-agents/chats/registry.json) and tmux. Every tmux call goes through tmux() with `-S <socket path>`: the
// path `-L <socket>` (RIVET_CHAT_TMUX_SOCKET, default rivet-chat) names under this context's TMUX_TMPDIR, so nothing
// here ever reaches another tmux server, even one of the same name. Every path comes from the context, so a test runs
// on a throwaway HOME and socket.
//
// A chat is keyed by its name and runs plain `claude` or `codex` on the user's own login, in an existing directory, in
// a tmux session of the same name. Its pane runs `/usr/bin/env -i /bin/sh <spec>`: the spec, written 0600 and removed
// by its first line, sets only an allowlisted environment and execs the agent, so the pane's pid is the agent's and
// leads its own process group, and no argv carries an environment value. RIVET_CHAT_NAME in that environment names
// the chat to its agent. The registry has one writer at a time (a
// lock dir naming its owner), is written to a temp file and renamed (0600), and a registry that cannot be parsed, or
// is a link, refuses every write.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logForced, mismatch, refusal as misplacedRefusal } from "../bridge/lib/chat-guard.mjs";
import { agentName, CHAT_PROVIDER, codexChatArgs, connected, copilotChatArgs, FIRST_PLAN_UNREAD, firstPlan, limitWords, notConnectedLine, otherPlans, PLAN_NAMES, planOfProvider, plansHere, plansOn, screenLimit, STATUS_ARGS, STATUS_BIN } from "../bridge/lib/job-drivers.mjs";
import { loadProjects, projectsFromFolders } from "../bridge/lib/projects.mjs";
import { repoAllowlist } from "../src/shared/repos.ts";

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const PROVIDERS = new Set(["claude", "codex", "copilot"]);
const SOCKET_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The tmux server keeps the environment it was started with, so it gets only these, never a secret.
const TMUX_ENV = new Set(["PATH", "HOME", "TERM", "LANG", "TMPDIR", "TMUX_TMPDIR", "USER", "LOGNAME", "SHELL"]);
// All a pane is given of the caller's environment. The hooks' hard-line mode and default branch go to every chat, so a
// deny set in .env holds in each one.
const PANE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "RIVET_HARD_LINES", "RIVET_DEFAULT_BRANCH"];
// What only the main agent's own chat is given on top: its name, job and state file, so the session-start hook hands it
// its job, and the server and repos its pass timer reads. No other chat gets these, so none is told it is the main agent.
const MAIN_ENV = ["RIVET_MONITOR_CHAT", "RIVET_MONITOR_JOB", "RIVET_MONITOR_STATE", "RIVET_URL", "RIVET_REPOS", "RIVET_TIME_ZONE"];
const LOCK_STALE_MS = 30_000;
const SPEC_MAX_AGE_MS = 10 * 60_000;
const CLOSE_WAIT_MS = 3_000;
const PANE_TERM = "screen-256color";
const SEND_PIECE_BYTES = 8_000;
// A spec path tmux records with one spelling, so no other argv can pass for it.
const PLAIN_PATH_RE = /^[A-Za-z0-9._/@+-]+$/;

/**
 * The runner's context: every root and dependency, injectable. `bins` maps a provider to the program it runs
 * (default its own name on PATH), and `copilot-status` to the program that says whether Copilot is signed in.
 * `sendCheckMs` (default 0, never) is how long after its Enter send() reads a fresh Claude chat's screen back.
 */
export function context(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const socket = opts.socket ?? env.RIVET_CHAT_TMUX_SOCKET ?? "rivet-chat";
  if (!SOCKET_RE.test(socket) || socket.toLowerCase() === "default") throw new Error(`rivet-chat: bad tmux socket name ${JSON.stringify(socket)}`);
  return {
    home,
    env,
    socket,
    socketPath: opts.socketPath ?? socketPathFor(env, socket),
    registry: opts.registry ?? path.join(home, ".rivet-agents", "chats", "registry.json"),
    tmuxBin: opts.tmuxBin ?? "tmux",
    bins: { claude: "claude", codex: "codex", copilot: "copilot", "copilot-status": "copilot-status", ...(opts.bins ?? {}) },
    now: opts.now ?? (() => Date.now()),
    lockWaitMs: opts.lockWaitMs ?? 10_000,
    routeLists: opts.routeLists ?? (() => projectLists(env, home)),
    log: opts.log ?? ((line) => process.stderr.write(`${line}\n`)),
    reports: opts.reports ?? reportsDir(home),
    // 0: send() never reads the screen back (in-process sends); rivet-chat's own context sets it.
    sendCheckMs: opts.sendCheckMs ?? 0,
  };
}

/** Where a chat leaves its report for the main agent, one `<chat>.md` each; read ones move to read/ on close. */
export const reportsDir = (home) => path.join(home, ".rivet-agents", "chats", "reports");

/** The main agent's chat: the folder name RIVET_MONITOR_CHAT gives, or null with none set. */
const monitorOf = (env) => env.RIVET_MONITOR_CHAT?.trim() || null;

/**
 * The lines a brief gets so its chat reports back and stays open, only while a main agent is set (RIVET_MONITOR_CHAT).
 * A Claude chat writes a report file (it is given the folder with --add-dir) and sends a message if it can. A Codex or
 * Copilot chat may not write outside its own folder without a prompt, so its report is its last message on screen.
 * Then each waits. The pass timer (scripts/pass-timer.mjs) wakes the main agent on the file, or on the chat going idle.
 */
export function reportFooter(ctx, name, provider = "claude") {
  const head = ["", "---", "When you finish, or are blocked on a decision, report back to the main agent:"];
  const what = "what you did, what is left, any PR or link; 5 lines at most";
  const stay = "Then stay open and wait. Do not exit: the main agent reads your report, and closes this chat when its work is done.";
  if (provider !== "claude") {
    return [...head, `1. End with your report (${what}) as your last message. Write no file outside your folder for it: the main agent reads your screen.`, `2. ${stay}`].join("\n");
  }
  return [
    ...head,
    `1. Write your report (${what}) to ${path.join(ctx.reports, `${name}.md`)}. Write it again for each later report.`,
    `2. If you have the SendMessage tool, send the same report to the main agent too: run ListAgents and pick the session whose name starts with "${monitorOf(ctx.env)}".`,
    `3. ${stay}`,
  ].join("\n");
}

/**
 * The projects a chat's ask is routed among: the list RIVET_PROJECTS_FILE names, else one per work clone under
 * ~/.rivet-agents/work, each the RIVET_REPOS repo of its folder's name. No product registry: products are a monorepo's.
 */
export function projectLists(env, home) {
  if (env.RIVET_PROJECTS_FILE) return { projects: loadProjects({ file: env.RIVET_PROJECTS_FILE }), products: [], worktreeRoots: [] };
  const repos = repoAllowlist(env);
  const projects = projectsFromFolders(path.join(home, ".rivet-agents", "work")).map((p) => ({ ...p, githubRepo: repos.find((repo) => repo.split("/").pop()?.toLowerCase() === p.workspaceRepo.toLowerCase()) ?? null }));
  return { projects, products: [], worktreeRoots: [] };
}

const iso = (ms) => new Date(ms).toISOString();
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/** The socket path tmux gives `-L <socket>` under `env`'s TMUX_TMPDIR: `<realpath of it, or /tmp>/tmux-<uid>/<socket>`. */
export function socketPathFor(env, socket) {
  const dir = env.TMUX_TMPDIR || "/tmp";
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    real = path.resolve(dir);
  }
  return path.join(real, `tmux-${process.getuid()}`, socket);
}

/** The one tmux call: always on the runner's own socket, never on the user's tmux config. */
export function tmux(ctx, args, { inherit = false } = {}) {
  const env = Object.fromEntries(Object.entries(ctx.env).filter(([name]) => TMUX_ENV.has(name) || name.startsWith("LC_")));
  // tmux makes and checks its socket's dir only for -L; with -S both are done here: a dir of this user's alone, never a link.
  const dir = path.dirname(ctx.socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o007) !== 0) {
    throw new Error(`rivet-chat: ${dir} is not a tmux socket dir of this user's alone; nothing is run on it`);
  }
  // -u: a launchd job has no locale, and without it tmux prints _ for every non-ASCII mark.
  const r = spawnSync(ctx.tmuxBin, ["-S", ctx.socketPath, "-f", "/dev/null", "-u", ...args], {
    env,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    ...(inherit ? {} : { timeout: 15_000 }),
  });
  return { ok: !r.error && r.status === 0, status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || r.error?.message || "" };
}

/** The session names on the runner's server; empty when no server runs. Throws when tmux itself cannot be asked. */
export function sessions(ctx) {
  const r = tmux(ctx, ["list-sessions", "-F", "#{session_name}"]);
  if (r.ok) return new Set(r.stdout.split("\n").filter(Boolean));
  if (/no server running|error connecting to|No such file/.test(r.stderr)) return new Set();
  throw new Error(`rivet-chat: tmux cannot list sessions (${r.stderr.trim().slice(0, 200)})`);
}

const paneText = (ctx, id, format) => {
  const r = tmux(ctx, ["display-message", "-p", "-t", id, format]);
  return r.ok ? r.stdout.replace(/\n$/, "") : null;
};

/**
 * The chat's own pane: the one it recorded, marked with its name (`@rivet_chat`). Gone is no session; foreign is a
 * session of that name with no pane of the chat's, which nothing here acts on.
 */
function paneState(ctx, entry) {
  const r = tmux(ctx, ["list-panes", "-s", "-t", `=${entry.session}`, "-F", "#{pane_id} #{pane_dead} #{pane_pid}"]);
  if (!r.ok) return sessions(ctx).has(entry.session) ? { state: "foreign" } : { state: "gone" };
  const pane = r.stdout.split("\n").map((line) => /^(%\d+) ([01]) (\d*)$/.exec(line)).find((m) => m && m[1] === entry.paneId);
  if (!pane || paneText(ctx, pane[1], "#{@rivet_chat}") !== entry.name) return { state: "foreign" };
  return { state: pane[2] === "1" ? "dead" : "alive", paneId: pane[1], pid: Number(pane[3]) || null };
}

// --- the registry ---

export class RegistryBusy extends Error {}
/** A start whose pane spawned but could not be marked, and was not confirmed stopped: it counts as started. */
export class StartLeftRunning extends Error {}
const emptyRegistry = () => ({ version: 1, chats: {} });

/** The registry, or an empty one when there is no file. Throws on a file that cannot be parsed, or one that is not a plain file. */
export function readRegistry(ctx) {
  let fd;
  try {
    fd = fs.openSync(ctx.registry, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT") return emptyRegistry();
    if (error?.code === "ELOOP") throw new Error(`rivet-chat: ${ctx.registry} is a link; nothing is written until it is fixed by hand`);
    throw error;
  }
  let text;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`rivet-chat: ${ctx.registry} is not a plain file; nothing is written until it is fixed by hand`);
    text = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`rivet-chat: ${ctx.registry} cannot be parsed (${error.message}); nothing is written until it is fixed by hand`);
  }
  if (!doc || typeof doc !== "object" || !doc.chats || typeof doc.chats !== "object" || Array.isArray(doc.chats)) {
    throw new Error(`rivet-chat: ${ctx.registry} is not a chat registry; nothing is written until it is fixed by hand`);
  }
  return doc;
}

const pidDead = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
};

const HOLDER_RE = /^(\d+)-[0-9a-f-]{36}$/i;

/** When `pid`'s process started (ms, rounded down to the second as ps reads it), or null when it cannot be read. */
const startOf = (pid) => {
  // Read and parsed in UTC: ps renders in the zone it reads now, Node parses in the one it cached at its own start.
  const r = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
  const text = r.stdout?.trim() ?? "";
  const at = text ? Date.parse(`${text} UTC`) : Number.NaN;
  return Number.isFinite(at) ? at : null;
};

/**
 * Runs `fn(mine)` holding the registry's lock: a dir holding one file named by its holder (`<pid>-<uuid>`), made aside
 * and renamed into place, so a held lock is never an empty dir. A lock whose holder is dead, or whose holder's pid now
 * runs a process started after the lock was made (the holder died holding it and its pid was reused), or that names
 * none and is older than LOCK_STALE_MS, is freed file by file, then removed only while empty. A holder made its lock
 * after it started, so a live one never reads as started later; a start that cannot be read keeps the holder.
 */
function withLock(ctx, fn) {
  const lock = `${ctx.registry}.lock`;
  const token = `${process.pid}-${randomUUID()}`;
  const mine = () => fs.existsSync(path.join(lock, token));
  fs.mkdirSync(path.dirname(ctx.registry), { recursive: true, mode: 0o700 });
  const start = Date.now();
  const reused = new Map();
  for (;;) {
    const made = `${lock}.${token}`;
    fs.mkdirSync(made);
    fs.writeFileSync(path.join(made, token), "");
    try {
      fs.renameSync(made, lock);
      break;
    } catch (error) {
      fs.rmSync(made, { recursive: true, force: true });
      if (!["EEXIST", "ENOTEMPTY", "ENOENT"].includes(error?.code)) throw error;
    }
    try {
      const names = fs.readdirSync(lock);
      const holder = names.length === 1 ? HOLDER_RE.exec(names[0]) : null;
      // One ps per live holder for this wait.
      if (holder && !pidDead(Number(holder[1])) && !reused.has(names[0])) {
        const started = startOf(Number(holder[1]));
        reused.set(names[0], started !== null && started > fs.lstatSync(lock).mtimeMs);
      }
      if (holder ? pidDead(Number(holder[1])) || reused.get(names[0]) : Date.now() - fs.lstatSync(lock).mtimeMs > LOCK_STALE_MS) {
        for (const name of names) fs.unlinkSync(path.join(lock, name));
        fs.rmdirSync(lock);
      }
    } catch {}
    if (Date.now() - start > ctx.lockWaitMs) throw new RegistryBusy(`rivet-chat: ${lock} stayed locked`);
    pause(20);
  }
  try {
    return fn(mine);
  } finally {
    if (mine()) {
      fs.rmSync(path.join(lock, token), { force: true });
      try {
        fs.rmdirSync(lock);
      } catch {}
    }
  }
}

/** Runs `fn(doc)` holding the registry's lock and writes the doc back (temp file, then rename, 0600); returns fn's result. */
export function withRegistry(ctx, fn) {
  return withLock(ctx, (mine) => {
    const doc = readRegistry(ctx);
    const result = fn(doc);
    const tmp = `${ctx.registry}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (!mine()) {
      fs.rmSync(tmp, { force: true });
      throw new RegistryBusy(`rivet-chat: ${ctx.registry}.lock was taken; nothing written`);
    }
    fs.renameSync(tmp, ctx.registry);
    return result;
  });
}

/** The chat `ref` names: its name, its tmux session, or its directory (when one chat runs there). */
export function findChat(doc, ref) {
  const all = Object.values(doc.chats);
  const byName = all.find((e) => e.name === ref || e.session === ref);
  if (byName) return byName;
  if (path.isAbsolute(ref)) {
    const byDir = all.filter((e) => e.worktree === path.resolve(ref) && e.status !== "finished");
    if (byDir.length === 1) return byDir[0];
    if (byDir.length > 1) throw new Error(`rivet-chat: ${ref} has ${byDir.length} chats (${byDir.map((e) => e.name).join(", ")}); name one`);
  }
  throw new Error(`rivet-chat: no chat ${ref}`);
}

// --- launching ---

const extraArgs = (value) => String(value ?? "").split(/\s+/).filter(Boolean);

/**
 * A chat's argv: the provider's program, the user's extra args (RIVET_CLAUDE_ARGS / RIVET_CODEX_ARGS /
 * RIVET_COPILOT_ARGS), a Claude chat's `--add-dir` for each of `dirs` and its `--name`, then its prompt.
 * A Claude chat is named its chat name, so SendMessage reaches it by that name, never by a title Claude gave its session.
 */
export function launchFor(ctx, provider, prompt = null, dirs = [], name = null) {
  if (!PROVIDERS.has(provider)) throw new Error(`rivet-chat: --provider is claude, codex or copilot, not ${provider}`);
  if (provider === "copilot") {
    // Copilot takes a chat's first words as an option's value, and after `=` words that name a flag are never read as one.
    const args = [...copilotChatArgs(ctx.env), ...extraArgs(ctx.env.RIVET_COPILOT_ARGS)];
    return { command: ctx.bins.copilot, args: prompt ? [...args, `--interactive=${prompt}`] : args };
  }
  const extra = extraArgs(provider === "codex" ? ctx.env.RIVET_CODEX_ARGS : ctx.env.RIVET_CLAUDE_ARGS);
  // A hosted agent's Codex chat asks as its Claude chat does (bridge/lib/job-drivers.mjs codexChatArgs).
  const base = provider === "codex" && plansOn(ctx.env) ? [...codexChatArgs(ctx.env), ...extra] : extra;
  // A Claude chat may write in `dirs` (its report folder) as in its own folder, with no prompt outside it.
  const named = name && NAME_RE.test(name) ? ["--name", name] : [];
  const args = provider === "claude" ? [...base, ...dirs.flatMap((dir) => ["--add-dir", dir]), ...named] : base;
  // `--`: a prompt that starts with `-` is never read as a flag. It does not stop a first operand that names a Claude
  // subcommand (`update`), so create refuses a one-word Claude prompt.
  return { command: ctx.bins[provider], args: prompt ? [...args, "--", prompt] : args };
}

/**
 * A Claude prompt on the command line that is one word: claude's CLI (commander) runs a first operand that names one of
 * its subcommands (`update`, `install`, `doctor`, `mcp`, `setup-token`…) in place of the chat, `--` or not, and a name
 * holds no space. Refused rather than matched against a list that changes with claude's versions.
 */
export const oneWord = (prompt) => !/\s/.test(prompt.trim());
export const ONE_WORD = "a one-word prompt could name a claude subcommand, which would run in place of the chat; say it in more words";

const launchDir = (ctx) => path.join(path.dirname(ctx.registry), "launch");

/** Removes launch files no pane ran within SPEC_MAX_AGE_MS (a pane removes its own as it starts). */
function sweepSpecs(ctx) {
  let names;
  try {
    names = fs.readdirSync(launchDir(ctx));
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(launchDir(ctx), name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (name.endsWith(".sh") && stat?.isFile() && Date.now() - stat.mtimeMs > SPEC_MAX_AGE_MS) fs.rmSync(file, { force: true });
  }
}

/** Starts `launch` in a new session for `entry`, marks its pane with the chat's name, and returns { paneId, pid }. */
function startPane(ctx, entry, launch) {
  const env = { LANG: "en_US.UTF-8" };
  for (const name of PANE_ENV) if (ctx.env[name] !== undefined) env[name] = ctx.env[name];
  if (entry.name === monitorOf(ctx.env)) for (const name of MAIN_ENV) if (ctx.env[name] !== undefined) env[name] = ctx.env[name];
  // The chat's own name, which `rivet card add` takes for --chat when none is given, so an answer comes back to this
  // chat. The pane has no TMUX, so tmux cannot tell its agent the name.
  env.RIVET_CHAT_NAME = entry.name;
  env.TERM = PANE_TERM;
  const lines = ['rm -f -- "$0"'];
  for (const [name, value] of Object.entries(env)) {
    if (ENV_NAME_RE.test(name) && !String(value).includes("\0")) lines.push(`export ${name}=${quote(value)}`);
  }
  lines.push(`cd -- ${quote(entry.worktree)} || exit 1`, `exec ${[launch.command, ...launch.args].map(quote).join(" ")}`);
  sweepSpecs(ctx);
  const spec = path.join(launchDir(ctx), `${randomUUID()}.sh`);
  if (!PLAIN_PATH_RE.test(spec)) throw new Error(`rivet-chat: ${launchDir(ctx)} has a character tmux would quote; a chat starts only from a plain path`);
  fs.mkdirSync(path.dirname(spec), { recursive: true, mode: 0o700 });
  fs.writeFileSync(spec, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
  // remain-on-exit keeps a pane whose agent exited, so its exit is told apart from a server that went away.
  const server = ["set-option", "-g", "remain-on-exit", "on", ";", "set-option", "-g", "default-terminal", PANE_TERM, ";"];
  const r = tmux(ctx, [...server, "new-session", "-d", "-P", "-F", "#{pane_id} #{pane_pid}", "-s", entry.session, "-c", entry.worktree, "-x", "200", "-y", "50", "/usr/bin/env", "-i", "/bin/sh", spec]);
  if (!r.ok) {
    fs.rmSync(spec, { force: true });
    throw new Error(`rivet-chat: tmux could not start ${entry.session} (${r.stderr.trim().slice(0, 200)})`);
  }
  const [paneId = "", pid = ""] = r.stdout.trim().split("\n").at(-1).split(" ");
  if (!/^%\d+$/.test(paneId) || !tmux(ctx, ["set-option", "-p", "-t", paneId, "@rivet_chat", entry.name]).ok) {
    // The pane runs: only its group seen to end lets the caller treat the chat as never started, and only then is its
    // session ended. One not confirmed stopped is left running and counts as started, with the pid it was started with.
    const started = { paneId: /^%\d+$/.test(paneId) ? paneId : null, pid: Number(pid) || null };
    if (!endGroup(ctx, started.pid)) throw Object.assign(new StartLeftRunning(`rivet-chat: tmux could not mark ${entry.session} as its chat's, and its agent is not confirmed stopped`), started);
    tmux(ctx, ["kill-session", "-t", `=${entry.session}`]);
    throw new Error(`rivet-chat: tmux could not mark ${entry.session} as its chat's`);
  }
  return { paneId, pid: Number(pid) || null };
}

/** The `owner/name` a checkout's origin names, or null. */
export function originRepo(dir) {
  const r = spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (r.error || r.status !== 0) return null;
  const m = /[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/*$/.exec(r.stdout.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The project whose folder (`~/` read as `home`) most closely holds the real path `dir`, or undefined. */
function cloneOf(dir, lists, home) {
  let best;
  let depth = -1;
  for (const p of lists.projects) {
    if (!p.folder) continue;
    let folder;
    try {
      folder = fs.realpathSync(p.folder === "~" || p.folder.startsWith("~/") ? path.join(home, p.folder.slice(1)) : p.folder);
    } catch {
      continue;
    }
    const rel = path.relative(folder, dir);
    const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    if (inside && folder.length > depth) {
      best = p;
      depth = folder.length;
    }
  }
  return best;
}

// --- the API ---

export const list = (ctx) => Object.values(readRegistry(ctx).chats);

/**
 * Every registry chat with its tmux state: alive, dead (its agent exited), gone (no session) or foreign. An alive
 * one also has its pane's title and last output time.
 */
export function ps(ctx) {
  const live = sessions(ctx);
  return list(ctx).map((entry) => {
    if (entry.socketPath !== ctx.socketPath) return { ...entry, state: `socket ${entry.socketPath ?? "(none)"}` };
    if (!live.has(entry.session)) return { ...entry, state: "gone" };
    const pane = paneState(ctx, entry);
    if (pane.state !== "alive") return { ...entry, state: pane.state };
    const activity = Number(paneText(ctx, pane.paneId, "#{window_activity}"));
    return { ...entry, state: "alive", title: paneText(ctx, pane.paneId, "#{pane_title}") ?? "", ...(activity > 0 ? { lastOutputAt: activity * 1000 } : {}) };
  });
}

/** @param {NodeJS.ProcessEnv} env */
function firstProvider(env) {
  const plan = firstPlan(env);
  if (!plan) throw new Error(`rivet-chat: ${FIRST_PLAN_UNREAD} (RIVET_AGENT_FILE), so no chat started`);
  return CHAT_PROVIDER[plan];
}

/**
 * A hosted agent's chat runs on its owner's own plan, so one whose plan is definitely signed out is refused before
 * anything starts; a status that gave no answer starts it as it always has. The other plans' status only chooses the
 * words: a chat never moves to one by itself.
 */
function refuseSignedOut(ctx, provider) {
  if (!plansOn(ctx.env)) return;
  const plan = planOfProvider(provider);
  if (connected(plan, signInStatus(ctx, plan)) !== false) return;
  const others = otherPlans(plan).map((other) => ({ other, ran: signInStatus(ctx, other) }));
  const on = others.filter(({ other, ran }) => connected(other, ran) === true).map(({ other }) => other);
  // A machine with no copilot-status cannot connect GitHub Copilot, so the words there do not name it.
  const here = plansHere(!others.some(({ other, ran }) => other === "copilot" && ran.missing));
  throw new Error(`rivet-chat: no chat started. ${notConnectedLine(plan, false, on, firstPlan(ctx.env), here)}.`);
}

/**
 * Starts a chat named `name` running `provider` in the existing directory `cwd`. With no provider named, a hosted
 * agent's chat runs on its first plan (RIVET_AGENT_FILE's firstPlan), any other on Claude; one whose agent file cannot
 * be read, or whose plan is signed out, starts none. A prompt that plainly belongs to another repo's project than the chat's is refused unless
 * `forceProject` gives a reason, which is logged once the chat runs (bridge/lib/chat-guard.mjs), unless `forceLogged`
 * says its caller logged it. The prompt is checked against `repo` (owner/name) when given and against the project `cwd`
 * is in: the project folder holding it, else its origin.
 */
export function create(ctx, { name, cwd, provider = plansOn(ctx.env) ? firstProvider(ctx.env) : "claude", prompt = null, repo = null, forceProject = null, forceLogged = false, report = true }) {
  if (!NAME_RE.test(name ?? "")) throw new Error(`rivet-chat: bad chat name ${JSON.stringify(name)}`);
  if (prompt != null && typeof prompt !== "string") throw new Error("rivet-chat: a prompt is text");
  if (prompt && provider === "claude" && oneWord(prompt)) throw new Error(`rivet-chat: ${ONE_WORD}`);
  if (forceProject !== null && (typeof forceProject !== "string" || !forceProject.trim())) throw new Error("rivet-chat: --force-project needs a reason");
  let dir;
  try {
    dir = fs.realpathSync(cwd);
  } catch {
    throw new Error(`rivet-chat: ${cwd} does not exist`);
  }
  if (!fs.statSync(dir).isDirectory()) throw new Error(`rivet-chat: ${dir} is not a directory`);
  let misplaced = null;
  let forced = null;
  if (prompt) {
    try {
      const lists = ctx.routeLists();
      // The ask must fit both the repo named and the project the chat actually runs in: its folder, else its origin.
      const own = cloneOf(dir, lists, ctx.home)?.workspaceRepo ?? originRepo(dir) ?? null;
      // The folder the chat runs in first, so a forced open logs that project.
      for (const candidate of new Set([own, repo || null].filter(Boolean))) {
        misplaced = mismatch({ ask: prompt, forced: candidate }, lists);
        if (misplaced) {
          forced = candidate;
          break;
        }
      }
    } catch (err) {
      ctx.log(`rivet-chat: warning: the project lists could not be read, so ${name} opens unguarded (${err.message})`);
    }
  }
  if (misplaced && forceProject === null) throw new Error(`rivet-chat: ${misplacedRefusal(misplaced)}`);
  // The footer joins after the project check, which reads only the user's brief. With no main agent set nobody reads a
  // report, so there is none; a chat named as the main agent gets none either.
  const monitor = monitorOf(ctx.env);
  const footer = Boolean(prompt) && report !== false && monitor !== null && name !== monitor;
  const launch = launchFor(ctx, provider, footer ? `${prompt}\n${reportFooter(ctx, name, provider)}` : prompt || null, footer ? [ctx.reports] : [], name);
  if (footer && provider === "claude") fs.mkdirSync(ctx.reports, { recursive: true, mode: 0o700 });
  const held = readRegistry(ctx).chats[name];
  if (held && held.status !== "finished") throw new Error(`rivet-chat: ${name} is already a chat (${held.status}); close it first`);
  if (sessions(ctx).has(name)) throw new Error(`rivet-chat: tmux session ${name} already exists`);
  // A close not confirmed leaves the agent's pid on its finished entry: a new chat of the name would drop that record
  // while the agent may still run. Entries from before seenAt was kept say nothing either way.
  if (held?.seenAt && recordedGroupRunning(held)) throw new Error(`rivet-chat: ${name}'s last agent may still be running (process group ${held.pid}); end it, then start the chat again`);
  refuseSignedOut(ctx, provider);
  const entry = {
    name, session: name, worktree: dir, repo: originRepo(dir), provider, socket: ctx.socket, socketPath: ctx.socketPath,
    paneId: null, pid: null, status: "starting", started: iso(ctx.now()),
  };
  withRegistry(ctx, (doc) => {
    if (doc.chats[name] && doc.chats[name].status !== "finished") throw new Error(`rivet-chat: ${name} is already a chat`);
    doc.chats[name] = entry;
  });
  let pane;
  try {
    pane = startPane(ctx, entry, launch);
  } catch (error) {
    // A pane that may still run keeps its entry, as a running chat with the pid it was started with, so a retry never
    // starts a second chat of the name and a close checks that pid's group. A close that came between keeps its
    // finished status; the entry still gets the pane, pid and markFailed, so a later close can stop that pane.
    if (error instanceof StartLeftRunning) {
      const closed = withRegistry(ctx, (doc) => {
        const e = doc.chats[name];
        if (e?.started !== entry.started) return true;
        Object.assign(e, { paneId: error.paneId, pid: error.pid, seenAt: iso(ctx.now()), markFailed: true });
        if (e.status !== "starting") return true;
        e.status = "running";
        return false;
      });
      throw new Error(closed ? `rivet-chat: ${name} was closed while it started, and its agent may still be running: check its tmux session` : `${error.message}; it is kept as a running chat: check its tmux session, then close it`);
    }
    withRegistry(ctx, (doc) => {
      if (doc.chats[name]?.started === entry.started && doc.chats[name].status === "starting") delete doc.chats[name];
    });
    throw error;
  }
  // seenAt: the agent is known to run as `pid` from here, so a process of that pid started later is another's. Only
  // this start's entry, still starting, becomes running; one a close finished meanwhile keeps its status and gets the
  // pane, which is stopped here, and told as stopped only when that stop is confirmed.
  const seen = { ...pane, seenAt: iso(ctx.now()) };
  const running = withRegistry(ctx, (doc) => {
    const e = doc.chats[name];
    if (e?.started !== entry.started) return null;
    Object.assign(e, seen);
    if (e.status !== "starting") return null;
    e.status = "running";
    return { ...e };
  });
  if (!running) {
    let stopped = false;
    try {
      stopped = stopSession(ctx, { ...entry, ...seen }).stopped;
    } catch {}
    throw new Error(stopped ? `rivet-chat: ${name} was closed while it started; it is stopped` : `rivet-chat: ${name} was closed while it started, and its agent may still be running: check its tmux session`);
  }
  // A log that fails never undoes an open, which a caller would retry into a second chat.
  if (misplaced && !forceLogged) {
    try {
      logForced({ home: ctx.home, chat: name, forced, routed: misplaced.routed.id, reason: forceProject, now: ctx.now() });
    } catch (error) {
      ctx.log(`rivet-chat: ${name}'s forced open was not logged (${error.message})`);
    }
  }
  return running;
}

/** The registry chat `ref` names, refused when it runs on another tmux server than this context's. */
function chatHere(ctx, ref) {
  const entry = findChat(readRegistry(ctx), ref);
  if (entry.socketPath !== ctx.socketPath) throw new Error(`rivet-chat: ${entry.session} runs on tmux socket ${entry.socketPath}, not ${ctx.socketPath}`);
  return entry;
}

/** The chat with its live pane, refused when it has none. */
function runningChat(ctx, ref) {
  const entry = chatHere(ctx, ref);
  const pane = paneState(ctx, entry);
  if (pane.state === "gone") throw new Error(`rivet-chat: ${entry.session} has no tmux session`);
  if (pane.state === "foreign") throw new Error(`rivet-chat: tmux session ${entry.session} has no pane of the chat's`);
  return entry;
}

/** `text` in pieces tmux takes: one command over about 16 KB is refused as too long. Never splits a character. */
export function sendPieces(text) {
  const pieces = [];
  let piece = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > SEND_PIECE_BYTES) {
      pieces.push(piece);
      piece = "";
      bytes = 0;
    }
    piece += ch;
    bytes += size;
  }
  return piece ? [...pieces, piece] : pieces;
}

/** How recently a Claude chat was started for rivet-chat's send to read its screen around the send. */
const SEND_FRESH_MS = 60_000;

/**
 * Types `text` into the chat, then Enter. With `ctx.sendCheckMs` set (rivet-chat's own send), a Claude chat started in
 * the last SEND_FRESH_MS is read once first: a menu, prompt or dialog on it (menuLine) is sent nothing, an error naming
 * the line (rivet-chat exits 1), so a caller knows the text did not land. That long after the Enter the screen is read
 * once more, and a box still holding the text (a Claude still drawing its first screen can keep the text and lose the
 * Enter) is only logged. No key is ever sent beyond the text and its one Enter; `enter: false` sends the text alone (a
 * menu's digit, whose Enter could land in a draft the menu hid).
 */
export function send(ctx, ref, text, { enter = true } = {}) {
  const entry = runningChat(ctx, ref);
  const fresh = ctx.sendCheckMs > 0 && entry.provider === "claude" && ctx.now() - Date.parse(entry.started ?? "") < SEND_FRESH_MS;
  if (fresh) {
    const before = capturePane(ctx, entry);
    const asking = before === null ? undefined : menuLine(before);
    if (asking !== undefined) {
      throw new Error(`rivet-chat: ${entry.session} shows a menu, prompt or dialog ("${asking.trim().slice(0, 120)}"); nothing sent`);
    }
  }
  for (const keys of [...sendPieces(text).map((piece) => ["-l", "--", piece]), ...(enter ? [["Enter"]] : [])]) {
    const r = tmux(ctx, ["send-keys", "-t", entry.paneId, ...keys]);
    if (!r.ok) throw new Error(`rivet-chat: send to ${entry.session} failed (${r.stderr.trim().slice(0, 200)})`);
  }
  if (fresh) {
    pause(ctx.sendCheckMs);
    const after = capturePane(ctx, entry);
    const flat = (s) => s.replace(/\s+/g, " ").trim();
    if (after !== null && flat(text) && inputBox(after) === flat(text)) {
      ctx.log(`rivet-chat: ${entry.session}'s input box still holds the text after its Enter; nothing more keyed, check the chat`);
    }
  }
  return entry;
}

function capturePane(ctx, entry) {
  const r = tmux(ctx, ["capture-pane", "-p", "-J", "-t", entry.paneId]);
  return r.ok ? r.stdout : null;
}

// A rule of Claude's input box, the one above it followed by its prompt. Claude Code draws the top one with a --name
// chat's name near its right end ("──…── main-agent ─"); a label at its left end is read too. Short dashes on both
// sides ("─ Worked for 1m ─") are no rule. bridge/lib/chat-source.mjs keeps a copy (RULE_RE).
export const BOX_RULE_RE = /^\s*(?:─{10,}|─{10,} [^─\s](?:[^─]*[^─\s])? ─+|─{1,3} [^─\s](?:[^─]*[^─\s])? ─{10,})\s*$/;
const PROMPT_RE = /^\s*❯/;
// A menu Claude waits on, up only while one of its options carries the cursor below it, near the bottom of the screen:
// the same words in the conversation are no menu. Claude Code draws the hint in lower case too.
const MENU_RE = /[Ee]nter to confirm|[Ee]sc to cancel|Do you want to proceed|What do you want to do\?/;
const MENU_CURSOR_RE = /^\s*[❯›]\s*\d+\.\s+\S/;
const MENU_LINES = 20;

/**
 * The text in Claude's input box (the last rule followed by a ❯ line, down to the next rule), whitespace collapsed and
 * the ❯ left out: "" for an empty box, null when no whole box is drawn.
 */
export function inputBox(screen) {
  const lines = screen.replace(/\s+$/, "").split("\n");
  const top = lines.findLastIndex((l, i) => BOX_RULE_RE.test(l) && PROMPT_RE.test(lines[i + 1] ?? ""));
  if (top < 0) return null;
  const end = lines.findIndex((l, i) => i > top + 1 && BOX_RULE_RE.test(l));
  if (end < 0) return null;
  return lines.slice(top + 1, end).join(" ").replace(/^\s*❯/, "").replace(/\s+/g, " ").trim();
}

/**
 * A menu, prompt or dialog on a Claude screen, or undefined: in the last MENU_LINES lines above the input box (all of
 * them with no box drawn), a MENU_RE line with a numbered ❯ option (MENU_CURSOR_RE) below it. Gives that MENU_RE line.
 * Words such as "Allow" in the conversation, or an echoed prompt such as "❯ 1. do this", are not a menu. Else a dialog
 * drawn last above the box (footDialog), however many blank rows lie between them, or drawn last on the screen: a box
 * top quoted in the conversation above it is no box.
 */
export function menuLine(screen) {
  const lines = screen.replace(/\s+$/, "").split("\n");
  const top = lines.findLastIndex((l, i) => BOX_RULE_RE.test(l) && PROMPT_RE.test(lines[i + 1] ?? ""));
  const from = Math.max(lines.length - MENU_LINES, 0);
  const shown = lines.slice(from, top >= from ? top : lines.length);
  const menu = shown.findIndex((l) => MENU_RE.test(l));
  if (menu >= 0 && shown.slice(menu + 1).some((l) => MENU_CURSOR_RE.test(l))) return shown[menu];
  // A real box's own bottom rule ends a whole-screen walk from its footer, so that pass counts a dialog drawn under a
  // false top (or a hint row just above a box with one footer row: a false dialog, which only holds a key back).
  return footDialog(lines) ?? (top >= 0 ? footDialog(lines.slice(0, top)) : undefined);
}

// A dialog's hint row, with its hint anywhere in it ("Esc to cancel · Tab to amend", "Enter to select · ↑/↓ to
// navigate · Esc to cancel") and no conversation mark at its start (a reply naming one is no hint), an option row
// ("❯ 1. Yes", "  2. No"), and an option's wrapped text: indented, with no conversation mark (❯ prompt, ⏺ reply,
// ⎿ result, ✻ status, ! shell) at its start.
const DIALOG_HINT_RE = /^(?!\s*[❯›⏺⎿✻!]).*(?:[Ee]nter to confirm|[Ee]sc to cancel)/;
const FOOTER_RE = /^\s*(?:⏵⏵|⏸|\? for shortcuts)/;
const OPTION_RE = /^\s*[❯›]?\s*\d+\.\s+\S/;
const WRAPPED_RE = /^\s+[^\s❯›⏺⎿✻!─]/;
// The rows a hint or footer row may have under it: Claude's status rows ("ctx 82% · <model>", "1 shell · ↓ to manage").
const FOOT_ROWS = 6;

/**
 * A dialog drawn last above the input box, told by its shape, not by a row window: the non-blank rows just above the
 * box (`above`, the screen's rows over its top rule, or all of them with no box drawn) end in option rows, with their
 * wrapped text and any hint rows under them, one of them highlighted (MENU_CURSOR_RE). Blank rows between it and the
 * box do not hide it. Gives the row over its first option (its question), else the highlighted one, or undefined.
 * An old question with conversation under it is not drawn last, so it is no dialog; nor is an echoed "❯ 1. do this" or
 * a reply's own numbered list, with a reply or status row under it or no highlight.
 */
function footDialog(above) {
  const seen = above.filter((l) => l.trim());
  // Claude's footer rows ("⏵⏵ accept edits on", "⏸ plan mode on", "? for shortcuts") under a dialog drawn with no box,
  // and any status rows (a status line's own rule too) between or under those and its hint: a walk starts at each hint or
  // footer row in its last FOOT_ROWS rows, and at the last row, and any one that finds a dialog counts. A hint-like row in
  // the dialog's own body ("rg 'Esc to cancel'") so never hides it; a false dialog only holds a key back.
  const starts = seen.flatMap((l, i) => (i >= seen.length - FOOT_ROWS && (FOOTER_RE.test(l) || DIALOG_HINT_RE.test(l)) ? [i] : []));
  for (const start of [...starts, seen.length - 1]) {
    const found = walkDialog(seen, start);
    if (found !== undefined) return found;
  }
  return undefined;
}

function walkDialog(seen, start) {
  let at = start;
  while (at >= 0 && (FOOTER_RE.test(seen[at]) || DIALOG_HINT_RE.test(seen[at]))) at -= 1;
  let cursor = -1;
  let first = -1;
  for (; at >= 0 && (OPTION_RE.test(seen[at]) || WRAPPED_RE.test(seen[at])); at -= 1) {
    if (OPTION_RE.test(seen[at])) first = at;
    if (MENU_CURSOR_RE.test(seen[at])) cursor = at;
  }
  if (cursor < 0) return undefined;
  return first > 0 ? seen[first - 1] : seen[cursor];
}

/** Escape: the agent's own pause. */
export function interrupt(ctx, ref) {
  const entry = runningChat(ctx, ref);
  const r = tmux(ctx, ["send-keys", "-t", entry.paneId, "Escape"]);
  if (!r.ok) throw new Error(`rivet-chat: interrupt of ${entry.session} failed (${r.stderr.trim().slice(0, 200)})`);
  return entry;
}

/** The last `lines` lines of the chat's screen. */
export function read(ctx, ref, { lines = 60 } = {}) {
  const entry = runningChat(ctx, ref);
  const n = Math.max(1, Math.min(10_000, Number(lines) || 60));
  const r = tmux(ctx, ["capture-pane", "-p", "-J", "-t", entry.paneId, "-S", `-${n}`]);
  if (!r.ok) throw new Error(`rivet-chat: read of ${entry.session} failed (${r.stderr.trim().slice(0, 200)})`);
  return r.stdout.replace(/\s+$/, "").split("\n").slice(-n).join("\n");
}

/**
 * A plan's sign-in status from its own CLI (Copilot's from `copilot-status`), in the environment a pane gets:
 * { code, lines }, stdout then stderr (Codex says "Not logged in" on stderr). A CLI that would not start or ran out of
 * time has code null. It is read from the home folder, never a chat's own, whose project settings could answer for the plan.
 */
function signInStatus(ctx, plan) {
  const env = Object.fromEntries(PANE_ENV.filter((name) => ctx.env[name] !== undefined).map((name) => [name, ctx.env[name]]));
  const r = spawnSync(ctx.bins[STATUS_BIN[plan]] ?? STATUS_BIN[plan], [...STATUS_ARGS[plan]], { cwd: ctx.home, env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) return { code: null, lines: [], missing: /** @type {NodeJS.ErrnoException} */ (r.error).code === "ENOENT" };
  return { code: r.status, lines: plan === "claude" ? String(r.stdout ?? "").split("\n") : `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n"), missing: false };
}

/**
 * A hosted agent's chats whose screen ends on their plan's usage limit, each asked about once: when another plan is
 * signed in, `post` gets the card's words; no chat is ever moved to another plan. A chat's mark goes once its screen no
 * longer shows the limit, so a later limit asks again. Nothing is read on a machine with no agent file.
 * The agent runtime's supervisor calls it once a minute and posts each ask as a board card.
 * @param {ReturnType<typeof context>} ctx
 * `since` is when the chat's screen first showed this limit, the same on every ask about it until the screen clears;
 * `chat` is the chat itself, its name and start. A post that throws is logged and the next chat is asked.
 * @param {{ post: (ask: { chat: string, name: string, plan: string, until: string | null, since: string, text: string }) => Promise<unknown> | unknown, status?: typeof signInStatus }} d
 */
export async function limitCheck(ctx, { post, status = signInStatus }) {
  if (!plansOn(ctx.env)) return [];
  const asked = [];
  for (const entry of ps(ctx)) {
    if (entry.state !== "alive") continue;
    let lines;
    try {
      lines = read(ctx, entry.name, { lines: 40 }).split("\n");
    } catch {
      continue;
    }
    const plan = planOfProvider(entry.provider);
    const hit = screenLimit(entry.provider, lines);
    const mark = hit ? `${plan} ${hit.until ?? ""}` : null;
    // When this limit was first seen on the chat's screen: it tells one limit from the next, whatever it says or the day.
    const seen = !mark ? null : entry.limitSeen?.mark === mark ? entry.limitSeen : { mark, at: iso(ctx.now()) };
    if ((entry.limitAsked ?? null) === mark && (entry.limitSeen ?? null) === seen) continue;
    /** @param {string | null | undefined} asks the chat's asked mark, or undefined to leave it */
    const remember = (asks) =>
      withRegistry(ctx, (doc) => {
        const e = doc.chats[entry.name];
        if (!e || e.started !== entry.started) return;
        if (seen) e.limitSeen = seen;
        else delete e.limitSeen;
        if (asks) e.limitAsked = asks;
        else if (asks === null) delete e.limitAsked;
      });
    if (hit) {
      if (entry.limitSeen !== seen) remember(undefined);
      if ((entry.limitAsked ?? null) === mark) continue;
      // The first of the other plans that is signed in, in their order.
      const other = otherPlans(plan).find((one) => connected(one, status(ctx, one)) === true);
      if (!other) continue;
      const Other = PLAN_NAMES[other];
      const ask = {
        chat: `${entry.name} ${entry.started}`,
        name: entry.name,
        plan,
        until: hit.until,
        since: seen.at,
        text: `${limitWords(plan, hit.until)}. Chat ${entry.name} waits for it. ${Other} is ready: ask ${agentName(ctx.env) ?? "your agent"} to start a new chat on ${Other}. New chats start on the plan that goes first: change it on the Plans page.`,
      };
      try {
        await post(ask);
      } catch (err) {
        // One chat's post that fails leaves the others to be asked; this one is asked again next time.
        process.stderr.write(`rivet-chat: limit card for ${entry.name} not posted (${err instanceof Error ? err.message : String(err)})\n`);
        continue;
      }
      asked.push(ask);
    }
    remember(mark);
  }
  return asked;
}

/** Attaches this terminal to the chat. */
export function attach(ctx, ref) {
  const entry = runningChat(ctx, ref);
  return tmux(ctx, ["attach-session", "-t", `=${entry.session}`], { inherit: true }).status ?? 1;
}

const pgidOf = (pid) => {
  const r = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const pgid = Number(r.stdout?.trim());
  return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
};
const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

/**
 * Whether a process of group `pgid` runs: one that is not a zombie. A pane's agent that has exited stays a zombie until
 * tmux reaps it (tmux 3.4 on Linux can be slow to), and signal 0 still reaches it. A list that cannot be read counts
 * the group as running.
 */
function groupRunning(pgid) {
  if (!groupAlive(pgid)) return false;
  const r = spawnSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 32 << 20 });
  if (r.error || r.status !== 0 || !r.stdout?.trim()) return true;
  return r.stdout.split("\n").some((line) => {
    const [group, stat = ""] = line.trim().split(/\s+/);
    return Number(group) === pgid && !stat.startsWith("Z");
  });
}

/**
 * Ends the process group `pid` leads (SIGTERM, then SIGKILL), never this process's own. True only once no process of
 * the group is seen running: a pid with no group of its own, a pgid that cannot be read, or a group that outlives both
 * signals is not confirmed stopped.
 */
function endGroup(ctx, pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  // No process of the group runs: only zombies of it are left, or it has none and `pid` is gone too.
  if (!groupRunning(pid)) return groupAlive(pid) || pidDead(pid);
  if (pgidOf(pid) !== pid || pid === pgidOf(process.pid)) return false;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(-pid, signal);
    } catch {}
    const until = Date.now() + CLOSE_WAIT_MS;
    while (groupRunning(pid) && Date.now() < until) pause(50);
    if (!groupRunning(pid)) {
      // A nudge, so tmux reaps the pane's zombie and marks the pane dead.
      tmux(ctx, ["run-shell", "true"]);
      return true;
    }
  }
  return false;
}

/**
 * Whether the group of the agent `entry` records (its pid leads it) still runs. A pid whose process started after the
 * runner last saw the agent run as it (seenAt) was handed out again, which no pid is while a group of its number lives,
 * so the agent's group has ended; a start or a sighting that cannot be read proves nothing, and the group counts as running.
 */
function recordedGroupRunning(entry) {
  const pid = entry.pid;
  if (!Number.isInteger(pid) || pid <= 1 || !groupRunning(pid)) return false;
  const seen = Date.parse(entry.seenAt ?? "");
  const started = Number.isFinite(seen) ? startOf(pid) : null;
  return !(started !== null && started > seen);
}

/** The pane a start whose mark failed left running (markFailed), found by the pane id and pid it recorded; else null. */
function unmarkedStart(ctx, entry) {
  if (!entry.markFailed || !/^%\d+$/.test(entry.paneId ?? "") || !Number.isInteger(entry.pid) || entry.pid <= 1) return null;
  const r = tmux(ctx, ["list-panes", "-s", "-t", `=${entry.session}`, "-F", "#{pane_id} #{pane_dead} #{pane_pid}"]);
  if (!r.ok) return null;
  const pane = r.stdout.split("\n").map((line) => /^(%\d+) ([01]) (\d*)$/.exec(line)).find((m) => m && m[1] === entry.paneId && Number(m[3]) === entry.pid);
  if (!pane) return null;
  return pane[2] === "1" ? { state: "dead", paneId: pane[1] } : { state: "alive", paneId: pane[1], pid: entry.pid };
}

/**
 * Ends the chat's own process group (its pane's pid leads it), never anything found by name, and only once that group
 * is seen to end, its session. A session with no pane of the chat's is left alone, and so is an alive pane whose group
 * was not seen to end: it stays where the next close and the operator find it. A pane whose mark failed counts as the
 * chat's when it is the one its start recorded, by pane id and pid. Returns `stopped`, whether the chat's own process
 * is confirmed ended (no session, with a pid recorded, its recorded pane under no other and that pid's group not
 * running; a dead pane whose group no longer runs; or its group seen to end), and `sessionLeft`, whether its tmux session is still there.
 */
function stopSession(ctx, entry) {
  let pane = paneState(ctx, entry);
  if (pane.state === "gone") {
    // A session renamed, or its pane joined into another, leaves no session of the name while the pane runs on; a
    // server that went away hung its agent up, which no one saw land. With no pid recorded (a start still running, or
    // one whose pane could not be read) nothing says its agent ended.
    const elsewhere = /^%\d+$/.test(entry.paneId ?? "") && paneText(ctx, entry.paneId, "#{@rivet_chat}") === entry.name;
    const known = Number.isInteger(entry.pid) && entry.pid > 1;
    return { stopped: known && !elsewhere && !recordedGroupRunning(entry), sessionLeft: false };
  }
  if (pane.state === "foreign") pane = unmarkedStart(ctx, entry) ?? pane;
  if (pane.state === "foreign") return { stopped: false, sessionLeft: true };
  if (pane.state === "alive" && !endGroup(ctx, pane.pid)) return { stopped: false, sessionLeft: true };
  // A pane reads dead once its pty closes, while a job of its group that let go of the pty may run on.
  if (pane.state === "dead" && recordedGroupRunning({ ...entry, pid: pane.pid ?? entry.pid })) return { stopped: false, sessionLeft: true };
  tmux(ctx, ["kill-session", "-t", `=${entry.session}`]);
  return { stopped: true, sessionLeft: sessions(ctx).has(entry.session) };
}

/** Marks the chat finished, then stops its session; `stopUnconfirmed` when its agent was not confirmed stopped. */
export function close(ctx, ref) {
  const entry = chatHere(ctx, ref);
  const done = withRegistry(ctx, (doc) => {
    const e = doc.chats[entry.name];
    if (e && e.status !== "finished") Object.assign(e, { status: "finished", finishedAt: iso(ctx.now()) });
    return { ...(e ?? entry) };
  });
  const { stopped, sessionLeft } = stopSession(ctx, done);
  return { ...done, sessionLeft, ...(stopped ? {} : { stopUnconfirmed: true }), ...(archiveReport(ctx, entry.name) ? { reportArchived: true } : {}) };
}

/** Marks a chat's report read without closing the chat (a plan waiting on a go, a chat blocked on a decision). */
export function archive(ctx, ref) {
  return archiveReport(ctx, chatHere(ctx, ref).name);
}

/**
 * Moves a chat's report to read/<chat>-<stamp>.md, so the reports folder holds only unread ones. A missing
 * report is no error; a failed move is logged and never undoes the close.
 */
export function archiveReport(ctx, name) {
  const from = path.join(ctx.reports, `${name}.md`);
  try {
    if (!fs.lstatSync(from).isFile()) return false;
  } catch {
    return false;
  }
  try {
    const read = path.join(ctx.reports, "read");
    fs.mkdirSync(read, { recursive: true, mode: 0o700 });
    const stamp = `${name}-${iso(ctx.now()).replace(/[:.]/g, "-")}`;
    let to = path.join(read, `${stamp}.md`);
    // Two reads in one millisecond never overwrite the first.
    for (let n = 2; fs.existsSync(to); n += 1) to = path.join(read, `${stamp}-${n}.md`);
    fs.renameSync(from, to);
    return true;
  } catch (error) {
    ctx.log(`rivet-chat: ${name}'s report was not moved to read/ (${error.message})`);
    return false;
  }
}
