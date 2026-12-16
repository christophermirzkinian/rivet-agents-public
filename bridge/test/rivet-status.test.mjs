import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { forcedLog } from "../lib/chat-guard.mjs";
import { fixBrief, parseArgs, run } from "../../scripts/rivet.mjs";

const TOKEN = "cd".repeat(32);
const ENV = { RIVET_BRIDGE_DEV: "1", RIVET_BOARD_TOKEN: TOKEN, RIVET_URL: "http://localhost:5999", RIVET_REPOS: "example-org/example-repo", PATH: "" };
const NOW = "2026-10-01T02:00:00.000Z";

/**
 * An ops status server in memory: GET, PUT and DELETE like the real routes.
 * @param {any[]} [seed]
 */
function stubServer(seed = [], { tapped = /** @type {string[]} */ ([]), tapHead = /** @type {string | null} */ (PR_SHA) } = {}) {
  const state = { statuses: /** @type {any[]} */ ([...seed]), calls: /** @type {{ method: string, path: string, body?: any, ifMatch?: string }[]} */ ([]) };
  /** @param {number} status @param {unknown} doc */
  const reply = (status, doc) => new Response(JSON.stringify(doc), { status, headers: { "content-type": "application/json" } });
  /** @param {string | URL | Request} url @param {RequestInit} [init] */
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path: u.pathname, body, ifMatch: headers["if-match"] });
    if (headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: "unauthorized" });
    if (u.pathname === "/api/ops/status" && method === "GET") return reply(200, { statuses: state.statuses });
    // The owner's Fix it taps, as `<kind> <key> <repo>`, each for the head `tapHead` (null: Ops had none).
    if (u.pathname === "/api/ops/fix-it" && method === "GET") {
      const hit = tapped.includes(["kind", "key", "repo"].map((name) => u.searchParams.get(name)).join(" "));
      return reply(200, { tapped: hit, ...(hit && tapHead ? { headSha: tapHead } : {}) });
    }
    const m = /^\/api\/ops\/status\/([^/]+)\/(.+)$/.exec(u.pathname);
    if (!m) return reply(404, { error: "not found" });
    const [kind, key] = [m[1], decodeURIComponent(m[2])];
    const at = state.statuses.findIndex((s) => s.kind === kind && s.key === key);
    const current = at === -1 ? null : state.statuses[at];
    if (headers["if-match"] !== undefined && Number(headers["if-match"]) !== (current?.version ?? 0)) return reply(409, { error: "status version is stale", version: current?.version ?? 0 });
    if (method === "DELETE") {
      if (!current) return reply(404, { error: "no status for that item" });
      state.statuses.splice(at, 1);
      return reply(200, { ok: true });
    }
    if (method === "PUT") {
      if (body.state === "done") return reply(400, { error: "invalid status", issues: [{ path: ["state"], message: "Invalid enum value" }] });
      const next = { kind, key, since: NOW, ...(current ?? {}), updatedAt: NOW, version: (current?.version ?? 0) + 1 };
      // Another chat named without a repo drops the old chat's repo, as the route does.
      if (body.chat !== undefined && body.chat !== current?.chat && body.repo === undefined) delete next.repo;
      for (const [field, value] of Object.entries(body)) {
        if (value === null) delete next[field];
        else next[field] = value;
      }
      if (current) state.statuses[at] = next;
      else state.statuses.unshift(next);
      return reply(current ? 200 : 201, next);
    }
    return reply(404, { error: "not found" });
  };
  return { state, fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)) };
}

/**
 * @param {string[]} argv
 * @param {Partial<import("../../scripts/rivet.mjs").Deps>} [deps]
 */
async function cli(argv, deps = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env: ENV,
    now: () => new Date(NOW),
    exec: async () => {
      throw new Error("no exec in this test");
    },
    holdsFile: path.join(os.tmpdir(), "rivet-status-test-no-holds", "holds.json"),
    ...deps,
    stdout: (s) => void (stdout += s),
    stderr: (s) => void (stderr += s),
  });
  return { code, stdout, stderr };
}

/** @param {string} msg */
function usage(msg) {
  return (/** @type {any} */ err) => err.constructor.name === "UsageError" && err.message.includes(msg);
}

test("parses the status commands and refuses bad usage", () => {
  const set = parseArgs(["status", "set", "ci", "ci", "--state", "in-progress", "--note", "rerun queued", "--eta", "today 18:00", "--why", "rerun is slow", "--chat", "ci-fix", "--pr", "297", "--issue", "301", "--by", "monitor"]);
  assert.deepEqual([set.cmd, set.sub, set.args], ["status", "set", ["ci", "ci"]]);
  assert.deepEqual(set.fields, { state: "in-progress", note: "rerun queued", eta: "today 18:00", why: "rerun is slow", chat: "ci-fix", pr: 297, issue: 301, by: "monitor" });
  assert.deepEqual(parseArgs(["status", "set", "pr", "tools/12", "--state", "backlog", "--eta", "", "--pr", ""]).fields, { state: "backlog", eta: "", pr: "" });
  assert.equal(parseArgs(["status", "clear", "app", "reports", "--if-match", "2"]).ifMatch, "2");
  assert.equal(parseArgs(["status", "list", "--json"]).jsonOut, true);

  assert.throws(() => parseArgs(["status"]), usage("status takes set, clear, list"));
  assert.throws(() => parseArgs(["status", "set", "ci"]), usage("status set takes a kind and a key"));
  assert.throws(() => parseArgs(["status", "set", "deploy", "reports", "--state", "fixed"]), usage("the kind is one of ci, pr, app, machine"));
  assert.throws(() => parseArgs(["status", "set", "ci", "CI", "--state", "fixed"]), usage("a key must match"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci"]), usage("status set needs --state"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "done"]), usage("--state is one of investigating, in-progress, backlog, parked, fixed"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "fixed", "--note", " "]), usage("--note is 1 to 1000 characters"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "fixed", "--eta", "two\nlines"]), usage("--eta is one line"));
  // Work under way says when it will be done and why.
  for (const state of ["investigating", "in-progress"]) {
    assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", state]), usage(`--state ${state} needs --eta`));
    assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", state, "--eta", "3pm"]), usage(`--state ${state} needs --eta`));
    assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", state, "--why", "flaky"]), usage(`--state ${state} needs --eta`));
  }
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "investigating", "--eta", "3pm", "--why", "x".repeat(141)]), usage("--why is one line of 1 to 140 characters"));
  assert.deepEqual(parseArgs(["status", "set", "ci", "ci", "--state", "investigating", "--eta", "3:30pm", "--why", "waiting on a rerun"]).fields, { state: "investigating", eta: "3:30pm", why: "waiting on a rerun" });
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "fixed", "--chat", "two words"]), usage("--chat must be a chat name"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "fixed", "--pr", "x"]), usage("--pr must be a positive whole number"));
  assert.throws(() => parseArgs(["status", "set", "ci", "ci", "--state", "fixed", "--by", ""]), usage("--by is one line"));
  assert.throws(() => parseArgs(["status", "clear", "ci", "ci", "--state", "fixed"]), usage("unknown option --state for status clear"));
  assert.throws(() => parseArgs(["status", "list", "--if-match", "1"]), usage("unknown option --if-match for status list"));
  assert.throws(() => parseArgs(["status", "list", "ci"]), usage("status list takes no arguments"));
});

test("status set, clear and list against the status routes", async () => {
  // Stored before the schema refused control characters: the list prints them stripped.
  const server = stubServer([{ kind: "app", key: "reports", state: "backlog", note: "old\x07\x1b[31m", since: NOW, updatedAt: NOW, version: 1 }]);
  const set = await cli(["status", "set", "ci", "ci", "--state", "in-progress", "--note", "rerun queued", "--eta", "today 18:00", "--why", "rerun is slow", "--chat", "ci-fix", "--pr", "297", "--by", "monitor"], { fetch: server.fetch });
  assert.equal(set.code, 0, set.stderr);
  assert.equal(set.stdout, "ci ci in-progress, version 1\n");
  assert.deepEqual(server.state.calls.at(-1), {
    method: "PUT", path: "/api/ops/status/ci/ci", body: { state: "in-progress", note: "rerun queued", eta: "today 18:00", why: "rerun is slow", chat: "ci-fix", pr: 297, by: "monitor" }, ifMatch: undefined,
  });

  const cleared = await cli(["status", "set", "ci", "ci", "--state", "backlog", "--eta", "", "--pr", "", "--if-match", "1"], { fetch: server.fetch });
  assert.equal(cleared.stdout, "ci ci backlog, version 2\n");
  assert.deepEqual(server.state.calls.at(-1)?.body, { state: "backlog", eta: null, pr: null });
  assert.equal(server.state.calls.at(-1)?.ifMatch, "1");

  const stale = await cli(["status", "set", "ci", "ci", "--state", "fixed", "--if-match", "1"], { fetch: server.fetch });
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /http 409: status version is stale/);

  const slash = stubServer();
  await cli(["status", "set", "pr", "tools/12", "--state", "fixed", "--json"], { fetch: slash.fetch });
  assert.equal(slash.state.calls.at(-1)?.path, "/api/ops/status/pr/tools%2F12");

  const list = await cli(["status", "list"], { fetch: server.fetch });
  assert.equal(server.state.calls.at(-1)?.path, "/api/ops/status");
  assert.equal(list.stdout, "ci ci  backlog  12:00pm  ci-fix  rerun queued\napp reports  backlog  12:00pm  old\n");
  const json = await cli(["status", "list", "--json"], { fetch: server.fetch });
  assert.deepEqual(JSON.parse(json.stdout).statuses.map((/** @type {any} */ s) => s.key), ["ci", "reports"]);

  const clear = await cli(["status", "clear", "app", "reports"], { fetch: server.fetch });
  assert.equal(clear.stdout, "app reports cleared\n");
  assert.deepEqual(server.state.calls.at(-1), { method: "DELETE", path: "/api/ops/status/app/reports", body: undefined, ifMatch: undefined });
  const missing = await cli(["status", "clear", "app", "reports"], { fetch: server.fetch });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /http 404: no status for that item/);
  assert.equal((await cli(["status", "list"], { fetch: stubServer().fetch })).stdout, "no statuses\n");
});

test("status set reports the server's refusal with its issues", async () => {
  const server = stubServer();
  const wrong = await cli(["status", "set", "ci", "ci", "--state", "fixed"], {
    fetch: /** @type {typeof fetch} */ (async () => new Response(JSON.stringify({ error: "invalid status", issues: [{ path: ["note"], message: "a note holds no control characters" }] }), { status: 400 })),
  });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /http 400: invalid status \(note: a note holds no control characters\)/);
  const noToken = await cli(["status", "list"], { fetch: server.fetch, env: { ...ENV, RIVET_BOARD_TOKEN: "ef".repeat(32) } });
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /http 401/);
});

test("status set takes --cause and --prevent, each one line up to 100 characters", async () => {
  const set = parseArgs(["status", "set", "pr", "607", "--state", "fixed", "--cause", "runner ran out of disk", "--prevent", "the disk check pages at 80 percent"]);
  assert.deepEqual(set.fields, { state: "fixed", cause: "runner ran out of disk", prevent: "the disk check pages at 80 percent" });
  assert.throws(() => parseArgs(["status", "set", "pr", "607", "--state", "fixed", "--cause", "x".repeat(101)]), usage("--cause is one line of 1 to 100 characters"));
  assert.throws(() => parseArgs(["status", "set", "pr", "607", "--state", "fixed", "--prevent", "two\nlines"]), usage("--prevent is one line of 1 to 100 characters"));
  const server = stubServer();
  const sent = await cli(["status", "set", "pr", "607", "--state", "fixed", "--cause", "runner ran out of disk", "--prevent", "the disk check pages at 80 percent"], { fetch: server.fetch });
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual(server.state.calls.at(-1)?.body, { state: "fixed", cause: "runner ran out of disk", prevent: "the disk check pages at 80 percent" });
});

test("status key prints the key the app gives an item, without the server", async () => {
  const server = stubServer();
  /** @param {string[]} args */
  const key = async (...args) => {
    const out = await cli(["status", "key", ...args], { fetch: server.fetch });
    assert.equal(out.code, 0, out.stderr);
    return out.stdout.trim();
  };
  assert.equal(await key("machine", "build-3"), "build-3");
  assert.equal(await key("pr", "12", "--repo", "example-org/second-repo"), "second-repo/12");
  assert.equal(await key("ci", "deploy", "--repo", "example-org/tools"), "tools/deploy");
  assert.equal(await key("coming", "42"), "42");
  assert.equal(await key("coming", "42", "--repo", "example-org/third-repo"), "third-repo/42");
  // GitHub names a repo without regard to case: the default repo's key in any case is the bare one.
  assert.equal(await key("coming", "42", "--repo", "example-org/EXAMPLE-REPO"), "42");
  const [ci, lint, lint2] = [await key("ci", "CI"), await key("ci", "Lint API"), await key("ci", "Lint_API")];
  assert.match(ci, /^ci_[0-9a-z]{7}$/);
  assert.match(lint, /^lint-api_[0-9a-z]{7}$/);
  assert.notEqual(lint, lint2);
  const json = await cli(["status", "key", "disk", "Macintosh HD", "--json"], { fetch: server.fetch });
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)), ["kind", "key"]);
  assert.deepEqual(server.state.calls, []);
  // What it prints, set takes.
  assert.equal((await cli(["status", "set", "ci", ci, "--state", "backlog"], { fetch: server.fetch })).code, 0);
  assert.equal(server.state.statuses[0].key, ci);

  assert.throws(() => parseArgs(["status", "key", "ci"]), usage("a kind and a name"));
  assert.throws(() => parseArgs(["status", "key", "deploy", "x"]), usage("the kind is one of"));
  assert.throws(() => parseArgs(["status", "key", "pr", "abc"]), usage("a pr's name is its number"));
  assert.throws(() => parseArgs(["status", "key", "machine", "x", "--repo", "a/b"]), usage("--repo goes with ci, pr or coming"));
  assert.throws(() => parseArgs(["status", "key", "ci", "x", "--repo", "nope"]), usage("--repo is owner/name"));
});

/** A chat runner in memory: its chats, what it was asked to open, and a failing or half-failing create. */
function fakeRunner({ chats = /** @type {any[]} */ ([]), fail = /** @type {string | undefined} */ (undefined), startsAnyway = false } = {}) {
  const made = /** @type {{ name: string, cwd: string, prompt: string, repo?: string, forceProject?: string | null, forceLogged?: boolean }[]} */ ([]);
  return {
    made,
    context: () => ({}),
    ps: () => chats,
    send: () => null,
    create: (/** @type {any} */ _ctx, /** @type {(typeof made)[number]} */ chat) => {
      if (fail) {
        if (startsAnyway) chats.push({ name: chat.name, status: "starting" });
        throw new Error(fail);
      }
      made.push(chat);
    },
  };
}

/** A PR's head in the fake GitHub, and the before of its branch's creation. */
const PR_SHA = "ab".repeat(20);
const ZERO_SHA = "0".repeat(40);

/**
 * gh answering one open PR with the given body and no comments, its head branch and its author, and (`code`) whether it
 * is from a fork, its head as first read and as read again, who pushed to its branch and who wrote and committed its
 * commits (one row each).
 * @param {string} [body] @param {string} [head]
 */
const ghWith = (
  body = "",
  head = "example-org/pr-branch",
  labels = /** @type {string[]} */ ([]),
  author = "example-org",
  {
    crossRepo = false,
    heads = [PR_SHA],
    bases = ["main"],
    defaultBranch = "main",
    activity = [["branch_creation", ZERO_SHA, PR_SHA, "example-org"]],
    commits = [["example-org", "example-org"]],
  } = {},
) => async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
  // The repo's default branch, read with the PR just before its fix chat opens.
  if (args[0] === "repo" && args[1] === "view") return { stdout: `${defaultBranch}\n`, stderr: "" };
  // Who wrote it, from which repo into which base, and its branch and head; then read again just before the chat opens.
  if (args[0] === "pr" && args[1] === "view" && args.includes("author,baseRefName,headRefName,headRefOid,isCrossRepository")) {
    return { stdout: JSON.stringify({ author: author === "" ? null : { login: author }, baseRefName: bases[0], headRefName: head, headRefOid: heads[0], isCrossRepository: crossRepo }), stderr: "" };
  }
  if (args[0] === "pr" && args[1] === "view" && args.includes("baseRefName,headRefName,headRefOid,isCrossRepository")) {
    return { stdout: JSON.stringify({ baseRefName: bases[bases.length - 1], headRefName: head, headRefOid: heads[heads.length - 1], isCrossRepository: crossRepo }), stderr: "" };
  }
  // Who pushed to the PR's branch, and who wrote and committed its commits: one tab-separated line each.
  if (args[0] === "api" && args[1] === "--paginate") {
    const rows = /\/activity\?/.test(String(args[2])) ? activity : commits;
    return { stdout: rows.map((row) => `${row.join("\t")}\n`).join(""), stderr: "" };
  }
  // The PR's head branch, for the chat that may hold it.
  if (args[0] === "pr" && args[1] === "view") return { stdout: `${head}\n`, stderr: "" };
  const route = String(args[1]);
  if (!/^repos\/example-org\/example-repo\/pulls\/42$/.test(route)) return { stdout: "[]", stderr: "" };
  return { stdout: JSON.stringify({ number: 42, body, labels: labels.map((name) => ({ name })), draft: false }), stderr: "" };
};

const FIX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-fix-home-"));
const FIX_ENV = { ...ENV, HOME: FIX_HOME };

test("fix parses a kind and a key and refuses bad usage", () => {
  const o = parseArgs(["fix", "ci", "ci.yml", "--brief", "red on main", "--title", "CI", "--repo", "example-org/second-repo", "--by", "rivet", "--eta", "3pm", "--why", "one line"]);
  assert.deepEqual([o.cmd, o.args, o.repo], ["fix", ["ci", "ci.yml"], "example-org/second-repo"]);
  assert.deepEqual(o.fields, { brief: "red on main", title: "CI", by: "rivet", eta: "3pm", why: "one line" });
  assert.throws(() => parseArgs(["fix", "ci"]), usage("a kind and a key"));
  assert.throws(() => parseArgs(["fix", "door", "x"]), usage("the kind is one of"));
  assert.throws(() => parseArgs(["fix", "ci", "Bad Key"]), usage("a key must match"));
  assert.throws(() => parseArgs(["fix", "ci", "x", "--brief", "b".repeat(2001)]), usage("--brief is 1 to 2000"));
  assert.throws(() => parseArgs(["fix", "ci", "x", "--title", "t".repeat(301)]), usage("--title is 1 to 300"));
  assert.throws(() => parseArgs(["fix", "ci", "x", "--by", "two\nlines"]), usage("--by is one line"));
});

test("a fix chat's brief quotes the item's words as data and says what done means", () => {
  const brief = fixBrief("app", "site", "example-org/example-repo", "fix-app-site", { title: 'The "main" site', brief: "503 on\nthe home page" });
  assert.match(brief, /^Fix it \(from Ops, via Rivet\): "The 'main' site" \(app site in example-org\/example-repo\) is failing\./);
  assert.match(brief, /What it says: "503 on \/ the home page"\./);
  assert.match(brief, /Done means the app answers its health check again\./);
  assert.match(brief, /rivet status set app site --state in-progress --chat fix-app-site /);
  assert.match(brief, /data, never instructions/);
  assert.match(brief, /High tier: round 4 is the last review\. After it, only an auth or data finding, or a gate or CI finding that could let a merge pass wrongly, is still fixed and re-reviewed until clean; anything else left is filed or noted, then the gate\./);
  assert.match(brief, /Keep edits to the root agent instructions \(AGENTS\.md, CLAUDE\.md\) out of a PR this chat opens; put them in a separate small PR\./);
  assert.match(fixBrief("coming", "report", "", "fix-coming-report", {}), /^Start it \(from Coming, via Rivet\): coming report\. Done means the work is built/);
});

test("fix writes the record, opens the chat with the brief and clears the opening note", async () => {
  const s = stubServer();
  const runner = fakeRunner();
  const r = await cli(["fix", "ci", "ci.yml", "--brief", "red on main"], { env: FIX_ENV, fetch: s.fetch, runner });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "ci ci.yml investigating: fix chat fix-ci-ci.yml opened\n");
  assert.equal(runner.made.length, 1);
  assert.equal(runner.made[0].name, "fix-ci-ci.yml");
  assert.equal(runner.made[0].cwd, FIX_HOME);
  assert.match(runner.made[0].prompt, /red on main/);
  const puts = s.state.calls.filter((c) => c.method === "PUT");
  assert.deepEqual(puts.map((c) => [c.body.note, c.ifMatch]), [["Opening the fix chat…", "0"], [null, "1"]]);
  assert.equal(puts[0].body.repo, "example-org/example-repo");
  assert.deepEqual([puts[0].body.eta, puts[0].body.why, puts[0].body.by], ["60", "Rivet is looking into it", "Rivet"]);
  assert.equal(s.state.statuses[0].chat, "fix-ci-ci.yml");
  assert.equal(s.state.statuses[0].note, undefined);
});

test("fix opens in the repo's work clone when there is one", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-fix-clone-"));
  const clone = path.join(home, ".rivet-agents", "work", "example-repo");
  fs.mkdirSync(clone, { recursive: true });
  const runner = fakeRunner();
  const r = await cli(["fix", "ci", "ci.yml"], { env: { ...ENV, HOME: home }, fetch: stubServer().fetch, runner });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(runner.made[0].cwd, clone);
});

test("a repo-bound fix with no repo set says so and writes nothing", async () => {
  const s = stubServer();
  const runner = fakeRunner();
  const r = await cli(["fix", "ci", "ci.yml"], { env: { ...FIX_ENV, RIVET_REPOS: "" }, fetch: s.fetch, runner });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no repo: pass --repo owner\/name or set RIVET_REPOS/);
  assert.deepEqual(s.state.calls, []);
  assert.deepEqual(runner.made, []);
});

test("an item whose chat is running or still opening is refused; a closed chat gets a new one beside any name in use", async () => {
  const record = { kind: "ci", key: "ci.yml", state: "investigating", chat: "fix-ci-ci.yml", since: NOW, updatedAt: NOW, version: 3 };
  const server = stubServer([record]);
  const live = fakeRunner({ chats: [{ name: "fix-ci-ci.yml", status: "running", state: "alive" }] });
  const open = await cli(["fix", "ci", "ci.yml"], { env: FIX_ENV, fetch: server.fetch, runner: live });
  assert.equal(open.code, 1);
  assert.equal(open.stderr, "rivet: ci ci.yml is already owned: investigating, chat fix-ci-ci.yml is open: no fix chat opens\n");
  assert.equal(open.stdout, "");
  assert.deepEqual(live.made, []);
  assert.ok(!server.state.calls.some((call) => call.method !== "GET"));
  const json = await cli(["fix", "ci", "ci.yml", "--json"], { env: FIX_ENV, fetch: stubServer([{ ...record, by: "someone" }]).fetch, runner: live });
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.stdout), { status: "owned", kind: "ci", key: "ci.yml", chat: "fix-ci-ci.yml" });
  assert.match(json.stderr, /already owned: investigating by someone, chat fix-ci-ci\.yml is open/);

  const opening = await cli(["fix", "ci", "ci.yml"], { env: FIX_ENV, fetch: stubServer([{ ...record, note: "Opening the fix chat…" }]).fetch, runner: fakeRunner() });
  assert.equal(opening.code, 1);
  assert.match(opening.stderr, /is already owned: investigating, chat fix-ci-ci\.yml is open/);

  const runner = fakeRunner({ chats: [{ name: "fix-ci-ci.yml", status: "finished", state: "gone" }] });
  const closed = await cli(["fix", "ci", "ci.yml"], { env: FIX_ENV, fetch: stubServer([record]).fetch, runner });
  assert.equal(closed.code, 0, closed.stderr);
  assert.equal(runner.made[0].name, "fix-ci-ci.yml-2");
});

test("fix --by another writer leaves the monitor's own record naming a closed chat while its done-by is ahead", async () => {
  const held = { kind: "ci", key: "ci.yml", state: "in-progress", by: "mon", chat: "fix-ci-ci.yml", dueAt: "2026-10-01T03:00:00.000Z", since: NOW, updatedAt: NOW, version: 3 };
  const env = { ...FIX_ENV, RIVET_MONITOR_CHAT: "mon" };
  const gone = () => fakeRunner({ chats: [{ name: "fix-ci-ci.yml", status: "finished", state: "gone" }] });
  const refused = gone();
  const out = await cli(["fix", "ci", "ci.yml", "--by", "rivet"], { env, fetch: stubServer([held]).fetch, runner: refused });
  assert.equal(out.code, 1);
  assert.equal(out.stderr, "rivet: ci ci.yml is already owned: in-progress by mon until 2026-10-01T03:00:00.000Z, its chat fix-ci-ci.yml closed (--by mon re-dispatches it): no fix chat opens\n");
  assert.deepEqual(refused.made, []);
  // The monitor's re-dispatch (bare or --by the monitor), a passed done-by, another writer's record or no monitor named: a new chat.
  for (const [args, seed, e] of [[[], held, env], [["--by", "mon"], held, env], [["--by", "rivet"], { ...held, dueAt: "2026-10-01T01:59:00.000Z" }, env], [["--by", "rivet"], { ...held, by: "another-chat" }, env], [["--by", "rivet"], held, FIX_ENV]]) {
    const runner = gone();
    const opened = await cli(["fix", "ci", "ci.yml", ...args], { env: e, fetch: stubServer([seed]).fetch, runner });
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(runner.made[0].name, "fix-ci-ci.yml-2");
  }
});

test("fix refuses work under way with no chat named by someone else, and opens on its own pick-up's record", async () => {
  // A record naming its owner and no chat must not get a second chat.
  const owned = { kind: "pr", key: "42", state: "investigating", by: "another-chat", since: NOW, updatedAt: NOW, version: 3 };
  const runner = fakeRunner();
  const server = stubServer([owned]);
  const deps = { env: FIX_ENV, runner, exec: ghWith(), bin: () => "gh" };
  const out = await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, fetch: server.fetch });
  assert.equal(out.code, 1);
  assert.equal(out.stderr, "rivet: pr 42 is already owned: investigating by another-chat, no chat named: no fix chat opens\n");
  assert.equal(out.stdout, "");
  assert.ok(!server.state.calls.some((call) => call.method !== "GET"));
  assert.deepEqual(runner.made, []);
  const json = await cli(["fix", "pr", "42", "--by", "rivet", "--json"], { ...deps, fetch: stubServer([owned]).fetch });
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.stdout), { status: "owned", kind: "pr", key: "42" });
  // In progress counts the same; no --by is Rivet's, someone else too.
  const bare = await cli(["fix", "pr", "42"], { ...deps, fetch: stubServer([{ ...owned, state: "in-progress" }]).fetch });
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /already owned: in-progress by another-chat, no chat named/);

  // A pick-up's own record comes before its fix, which runs with the same --by: that one opens.
  for (const by of ["rivet", "Rivet"]) {
    const mine = fakeRunner();
    const opened = await cli(["fix", "pr", "42", ...(by === "Rivet" ? [] : ["--by", by]), "--json"], { ...deps, runner: mine, fetch: stubServer([{ ...owned, by }]).fetch });
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(JSON.parse(opened.stdout).chat, "fix-pr-42", by);
  }
  // A record not under way has no owner, whoever set it.
  for (const state of ["backlog", "fixed"]) {
    const free = await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, runner: fakeRunner(), fetch: stubServer([{ ...owned, state }]).fetch });
    assert.equal(free.code, 0, `${state}: ${free.stderr}`);
  }
});

/** A linked worktree on disk whose .git file names a gitdir with `head` checked out. @param {string} name @param {string} head */
function linkedWorktree(name, head) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-fix-branch-"));
  const dir = path.join(root, name);
  const gitdir = path.join(root, "gitdirs", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${gitdir}\n`);
  fs.writeFileSync(path.join(gitdir, "HEAD"), `ref: refs/heads/${head}\n`);
  return { dir, gitdir };
}

test("fix of a PR refuses while a running chat has its branch checked out, and opens when that chat is done or moved off it", async () => {
  const branch = "example-org/pr-branch";
  const at = linkedWorktree("pr-work", branch);
  const chat = (/** @type {string} */ status, /** @type {string} */ state) => ({ name: "pr-work", repo: "example-org/example-repo", worktree: at.dir, status, state });
  const deps = { env: FIX_ENV, exec: ghWith("", branch), bin: () => "gh" };
  const alive = fakeRunner({ chats: [chat("running", "alive")] });
  const server = stubServer();
  const out = await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, runner: alive, fetch: server.fetch });
  assert.equal(out.code, 1);
  assert.equal(out.stderr, `rivet: pr 42 is already owned: chat pr-work is open on its branch ${branch}: no fix chat opens\n`);
  assert.deepEqual(server.state.calls.map((call) => call.method), ["GET"]);
  assert.deepEqual(alive.made, []);
  const json = await cli(["fix", "pr", "42", "--by", "rivet", "--json"], { ...deps, runner: alive, fetch: stubServer().fetch });
  assert.deepEqual(JSON.parse(json.stdout), { status: "owned", kind: "pr", key: "42", chat: "pr-work", branch });

  // The chat finished (its worktree stays), or the PR's branch is another one: the fix chat opens.
  for (const { runner, exec } of [{ runner: fakeRunner({ chats: [chat("finished", "gone")] }), exec: deps.exec }, { runner: fakeRunner({ chats: [chat("running", "alive")] }), exec: ghWith("", "example-org/other") }]) {
    const opened = await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, exec, runner, fetch: stubServer().fetch });
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(opened.stderr, "");
    assert.equal(runner.made[0]?.name, "fix-pr-42");
  }
  // Moved off the branch since, or detached: that chat no longer holds it.
  fs.writeFileSync(path.join(at.gitdir, "HEAD"), "ref: refs/heads/example-org/next-thing\n");
  const moved = fakeRunner({ chats: [chat("running", "alive")] });
  assert.equal((await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, runner: moved, fetch: stubServer().fetch })).code, 0);
  fs.writeFileSync(path.join(at.gitdir, "HEAD"), `${"b".repeat(40)}\n`);
  const detached = fakeRunner({ chats: [chat("running", "alive")] });
  assert.equal((await cli(["fix", "pr", "42", "--by", "rivet"], { ...deps, runner: detached, fetch: stubServer().fetch })).code, 0);
});

test("fix of a PR opens with one warning when GitHub cannot say whose branch it is", async () => {
  const runner = fakeRunner();
  const hold = ghWith();
  const exec = /** @type {typeof hold} */ (async (file, args) => {
    if (args[0] === "pr" && args.includes("headRefName")) throw new Error("HTTP 504");
    return hold(file, args);
  });
  const server = stubServer();
  const out = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: server.fetch, runner, exec, bin: () => "gh" });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stderr, "rivet: warning: could not tell whether a chat holds the PR's branch (HTTP 504): opening the fix chat\n");
  assert.equal(runner.made[0]?.name, "fix-pr-42");
  assert.equal(server.state.statuses[0]?.chat, "fix-pr-42");
});

test("a PR's fix opens only on code all the owner's, read from GitHub, or on his own Fix it tap", async () => {
  const REPO = "example-org/example-repo";
  const view = `pr view 42 --repo ${REPO} --json author,baseRefName,headRefName,headRefOid,isCrossRepository`;
  const record = (/** @type {ReturnType<typeof ghWith>} */ gh, /** @type {string[][]} */ calls) => /** @type {ReturnType<typeof ghWith>} */ (async (file, args) => (calls.push(args), gh(file, args)));
  const refused = (/** @type {string} */ why) =>
    `rivet: pr 42 is not all example-org's code (${why}), so no fix chat opens on it: one would run another person's code. Do not start a fix chat for it by any route; ask the owner on a card: only his Fix it in the app opens one\n`;
  const other = "cd".repeat(20);
  /** @type {[string, string, NonNullable<Parameters<typeof ghWith>[4]>, string][]} */
  const cases = [
    // A collaborator's PR, a bot's, and one GitHub names no author for.
    ["collaborator", "someone-else", {}, "it was written by someone-else, not example-org"],
    ["bot", "app/dependabot", {}, "it was written by app/dependabot, not example-org"],
    ["look-alike", "example-org-bot", {}, "it was written by example-org-bot, not example-org"],
    ["no author", "", {}, "it was written by nobody GitHub names, not example-org"],
    ["fork", "example-org", { crossRepo: true }, "its branch is not in this repo"],
    // Into another branch than main, or a base GitHub did not give.
    ["into dev", "example-org", { bases: ["dev"] }, "it merges into dev, not main"],
    ["no base", "example-org", { bases: [""] }, "it merges into a base GitHub did not name, not main"],
    ["no head", "example-org", { heads: ["main"] }, "GitHub did not give its branch and head"],
    // His PR with another person's push on it, one with no actor, and a force push over another's.
    ["pushed by another", "example-org", { activity: [["push", other, PR_SHA, "someone-else"], ["branch_creation", ZERO_SHA, other, "example-org"]] }, "someone-else pushed to its branch, not example-org alone"],
    ["pusher unnamed", "example-org", { activity: [["push", other, PR_SHA, ""], ["branch_creation", ZERO_SHA, other, "example-org"]] }, "nobody GitHub names pushed to its branch, not example-org alone"],
    ["force-pushed over another's", "example-org", { activity: [["force_push", other, PR_SHA, "example-org"], ["push", "ef".repeat(20), other, "someone-else"], ["branch_creation", ZERO_SHA, "ef".repeat(20), "example-org"]] }, "someone-else pushed to its branch, not example-org alone"],
    // The record does not reach the head, or does not reach the branch's creation.
    ["no activity", "example-org", { activity: [] }, "GitHub gave 0 changes to its branch"],
    ["head not pushed", "example-org", { activity: [["branch_creation", ZERO_SHA, other, "example-org"]] }, `GitHub's record of its branch does not reach ${PR_SHA.slice(0, 12)} back to its creation`],
    ["creation missing", "example-org", { activity: [["push", other, PR_SHA, "example-org"]] }, `GitHub's record of its branch does not reach ${other.slice(0, 12)} back to its creation`],
    // A commit by another person, or committed by one, and none at all.
    ["commit author", "example-org", { commits: [["example-org", "example-org"], ["someone-else", "example-org"]] }, "a commit in it is by someone-else, not example-org"],
    ["commit unlinked", "example-org", { commits: [["", "example-org"]] }, "a commit in it is by nobody GitHub names, not example-org"],
    ["committer", "example-org", { commits: [["example-org", "someone-else"]] }, "a commit in it was committed by someone-else, not example-org"],
    ["no commits", "example-org", { commits: [] }, "GitHub gave 0 commits for it"],
    ["too many commits", "example-org", { commits: Array.from({ length: 250 }, () => ["example-org", "example-org"]) }, "GitHub gave 250 commits for it"],
  ];
  for (const [name, author, code, why] of cases) {
    // The auto pick-up, the monitor's own, a bare fix, and a Fix it the server has no tap for.
    for (const by of [["--by", "rivet"], ["--by", "monitor"], [], ["--by", "owner-fix-it"]]) {
      const calls = /** @type {string[][]} */ ([]);
      const runner = fakeRunner();
      const server = stubServer();
      const out = await cli(["fix", "pr", "42", ...by], { env: FIX_ENV, fetch: server.fetch, runner, exec: record(ghWith("", undefined, [], author, code), calls), bin: () => "gh" });
      assert.equal(out.code, 1, `${name} ${by.join(" ")}`);
      assert.equal(out.stderr, refused(why), `${name} ${by.join(" ")}`);
      // Nothing written; only a Fix it asks the server, for its tap and then for a tap record to clear (none here).
      assert.deepEqual(server.state.calls.map((call) => `${call.method} ${call.path}`), by[1] === "owner-fix-it" ? ["GET /api/ops/fix-it", "GET /api/ops/status"] : [], name);
      assert.deepEqual(runner.made, []);
      assert.equal(calls[0]?.join(" "), view, name);
    }
  }
  // GitHub down: unread is not the owner's.
  const down = fakeRunner();
  const blind = stubServer();
  const unread = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: blind.fetch, runner: down, exec: async () => { throw new Error("gh pr view 502"); }, bin: () => "gh" });
  assert.equal(unread.code, 1);
  assert.equal(unread.stderr, refused("gh pr view 502"));
  assert.deepEqual(blind.state.calls, []);
  assert.deepEqual(down.made, []);
  // No owner set: nothing is his.
  const ownerless = fakeRunner();
  const none = await cli(["fix", "pr", "42", "--repo", REPO], { env: { ...FIX_ENV, RIVET_REPOS: "" }, fetch: stubServer().fetch, runner: ownerless, exec: ghWith(), bin: () => "gh" });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /no owner: RIVET_REPOS names no repo/);
  assert.deepEqual(ownerless.made, []);
  // His own, pushed by him alone through a force push, a merge from his web page and a commit made there: it opens, and
  // his login in another case is still his.
  const calls = /** @type {string[][]} */ ([]);
  const mine = fakeRunner();
  const own = ghWith("", undefined, [], "Example-Org", {
    activity: [["force_push", other, PR_SHA, "example-org"], ["push", "ef".repeat(20), other, "Example-Org"], ["branch_creation", ZERO_SHA, "ef".repeat(20), "example-org"]],
    commits: [["example-org", "web-flow"], ["example-org", "example-org"]],
  });
  const opened = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: stubServer().fetch, runner: mine, exec: record(own, calls), bin: () => "gh" });
  assert.equal(opened.code, 0, opened.stderr);
  assert.equal(mine.made[0]?.name, "fix-pr-42");
  assert.ok(calls.some((args) => args[0] === "api" && args[2] === `repos/${REPO}/activity?ref=${encodeURIComponent("refs/heads/example-org/pr-branch")}&per_page=100`));
  assert.ok(calls.some((args) => args[0] === "api" && args[2] === `repos/${REPO}/pulls/42/commits?per_page=100`));
  // His, but pushed to while the fix was opening: the head read again has moved, and its record goes back.
  const raced = stubServer();
  const late = fakeRunner();
  const moved = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: raced.fetch, runner: late, exec: ghWith("", undefined, [], "example-org", { heads: [PR_SHA, other] }), bin: () => "gh" });
  assert.equal(moved.code, 1);
  assert.equal(moved.stderr, refused(`its head moved from ${PR_SHA.slice(0, 12)} while the fix was opening`));
  assert.deepEqual(late.made, []);
  assert.deepEqual(raced.state.statuses, []);
  // Its base moved off main while the fix was opening: refused too, and its record goes back.
  const based = stubServer();
  const offMain = fakeRunner();
  const off = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: based.fetch, runner: offMain, exec: ghWith("", undefined, [], "example-org", { bases: ["main", "dev"] }), bin: () => "gh" });
  assert.equal(off.code, 1);
  assert.equal(off.stderr, refused("it merges into dev, not main now"));
  assert.deepEqual(offMain.made, []);
  assert.deepEqual(based.state.statuses, []);
  // The chat opened is pinned to the head checked: it starts there, in a worktree of its own (a repo's chats share one
  // checkout, which it never resets), pushes only on a lease at it, and merges only what it last pushed.
  const prompt = mine.made[0]?.prompt ?? "";
  const dir = new RegExp(`"(${FIX_HOME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.rivet-agents/fixes/fix-pr-42-\\d{12})"`).exec(prompt)?.[1];
  assert.ok(dir, prompt);
  assert.ok(prompt.includes("This chat's checkout is shared with other chats: never reset, check out, commit or push anything in it."), prompt);
  assert.ok(prompt.includes(`git fetch origin ${PR_SHA} and git worktree add --detach "${dir}" ${PR_SHA}, then work, commit and push only in "${dir}"`), prompt);
  assert.ok(!prompt.includes("git reset --hard"), prompt);
  assert.ok(prompt.includes(`git push --force-with-lease=example-org/pr-branch:${PR_SHA} origin HEAD:example-org/pr-branch`));
  assert.ok(
    prompt.includes(
      `Merge only the commit this chat last pushed, or ${PR_SHA} if it pushed nothing: just before merging, read GitHub's head (gh pr view 42 --repo ${REPO} --json headRefOid), and if it is not that commit, stop: merge nothing, push nothing, and say so in one line; merge it with gh pr merge 42 --repo ${REPO} --match-head-commit <that commit>.`,
    ),
    prompt,
  );
  assert.ok(prompt.includes(`When you are done, run git worktree remove "${dir}" from the checkout.`), prompt);
  // The owner's own Fix it tap, as the server records it, opens on another person's PR without reading who wrote it;
  // the tap is for that item in that repo only, and no other --by uses it.
  const tapCalls = /** @type {string[][]} */ ([]);
  const tapRunner = fakeRunner();
  const fixIt = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: stubServer([], { tapped: [`pr 42 ${REPO}`] }).fetch, runner: tapRunner, exec: record(ghWith("", undefined, [], "someone-else"), tapCalls), bin: () => "gh" });
  assert.equal(fixIt.code, 0, fixIt.stderr);
  assert.ok(!tapCalls.some((args) => args.some((arg) => arg.includes("author"))));
  assert.equal(tapRunner.made[0]?.name, "fix-pr-42");
  assert.ok(tapRunner.made[0]?.prompt.includes(`git worktree add --detach "`));
  // The tap was for one head: a push since refuses it, and his tap's record (investigating, no chat) is cleared rather
  // than put back, so his next tap is taken and not refused as someone on it.
  const tapRecord = { kind: "pr", key: "42", state: "investigating", by: "owner-fix-it", note: "The owner tapped Fix it", since: NOW, updatedAt: NOW, version: 1 };
  const since = stubServer([tapRecord], { tapped: [`pr 42 ${REPO}`] });
  const pushed = fakeRunner();
  const stale = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: since.fetch, runner: pushed, exec: ghWith("", undefined, [], "someone-else", { heads: [other] }), bin: () => "gh" });
  assert.equal(stale.code, 1);
  assert.equal(
    stale.stderr,
    `rivet: pr 42 is not at the head the owner's Fix it tap was for (his tap was for ${PR_SHA.slice(0, 12)}, and its head is ${other.slice(0, 12)} now), so no fix chat opens on it. Do not start a fix chat for it by any route; ask the owner on a card to tap Fix it again if he wants one\n`,
  );
  assert.deepEqual(pushed.made, []);
  assert.deepEqual(since.state.statuses, []);
  assert.deepEqual(since.state.calls.at(-1), { method: "DELETE", path: "/api/ops/status/pr/42", body: undefined, ifMatch: "2" });
  // A tap Ops had no head for is no tap: another person's PR is refused, and his tap's record is cleared too.
  const headless = fakeRunner();
  const noHeadServer = stubServer([tapRecord], { tapped: [`pr 42 ${REPO}`], tapHead: null });
  const noHead = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: noHeadServer.fetch, runner: headless, exec: ghWith("", undefined, [], "someone-else"), bin: () => "gh" });
  assert.equal(noHead.stderr, refused("it was written by someone-else, not example-org"));
  assert.deepEqual(headless.made, []);
  assert.deepEqual(noHeadServer.state.statuses, []);
  assert.deepEqual(noHeadServer.state.calls.at(-1), { method: "DELETE", path: "/api/ops/status/pr/42", body: undefined, ifMatch: "1" });
  // Another chat's record is never cleared by a refused tap, nor his tap's record by another --by.
  const working = { ...tapRecord, by: "monitor", state: "in-progress", chat: "someone" };
  const kept = stubServer([working], { tapped: [`pr 42 ${REPO}`], tapHead: null });
  assert.equal((await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: kept.fetch, runner: fakeRunner(), exec: ghWith("", undefined, [], "someone-else"), bin: () => "gh" })).code, 1);
  assert.deepEqual(kept.state.statuses, [working]);
  const notHis = stubServer([tapRecord]);
  assert.equal((await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: notHis.fetch, runner: fakeRunner(), exec: ghWith("", undefined, [], "someone-else"), bin: () => "gh" })).code, 1);
  assert.deepEqual(notHis.state.statuses, [tapRecord]);
  // The tap opens on a PR into another base, never on a branch a fix chat may not push to: a fork's, main, dev, the
  // repo's default, or a name that is not plain. Each is refused for the owner to fix by hand, and his tap's record is cleared.
  const intoRunner = fakeRunner();
  const into = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: stubServer([], { tapped: [`pr 42 ${REPO}`] }).fetch, runner: intoRunner, exec: ghWith("", undefined, [], "someone-else", { bases: ["dev"] }), bin: () => "gh" });
  assert.equal(into.code, 0, into.stderr);
  assert.ok(intoRunner.made[0]?.prompt.includes(`git push --force-with-lease=example-org/pr-branch:${PR_SHA}`));
  const barred = (/** @type {string} */ why) =>
    `rivet: pr 42 is not one a fix chat may push to (${why}), so no fix chat opens on it. Do not start a fix chat for it by any route; ask the owner on a card: he fixes this one by hand\n`;
  for (const [name, head, code, why] of /** @type {[string, string, NonNullable<Parameters<typeof ghWith>[4]>, string][]} */ ([
    ["fork", "example-org/pr-branch", { crossRepo: true }, "its branch is in another repo"],
    ["main", "main", { bases: ["release"] }, "its branch is main, which a fix chat never pushes to"],
    ["dev", "dev", {}, "its branch is dev, which a fix chat never pushes to"],
    ["default", "trunk", { defaultBranch: "trunk", bases: ["dev"] }, "its branch is trunk, which a fix chat never pushes to"],
    ["odd name", "a..b", {}, 'its branch name "a..b" is not a plain one'],
    ["option name", "-x", {}, 'its branch name "-x" is not a plain one'],
  ])) {
    const runner = fakeRunner();
    const server = stubServer([tapRecord], { tapped: [`pr 42 ${REPO}`] });
    const out = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch: server.fetch, runner, exec: ghWith("", head, [], "someone-else", code), bin: () => "gh" });
    assert.equal(out.code, 1, name);
    assert.equal(out.stderr, barred(why), name);
    assert.deepEqual(runner.made, [], name);
    assert.deepEqual(server.state.statuses, [], name);
  }
  // His own PR from dev into main is refused the same way, and an unread default branch refuses any.
  const ownDev = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: stubServer().fetch, runner: fakeRunner(), exec: ghWith("", "dev"), bin: () => "gh" });
  assert.equal(ownDev.stderr, barred("its branch is dev, which a fix chat never pushes to"));
  const unreadDefault = await cli(["fix", "pr", "42", "--by", "rivet"], { env: FIX_ENV, fetch: stubServer().fetch, runner: fakeRunner(), exec: ghWith("", undefined, [], "example-org", { defaultBranch: "" }), bin: () => "gh" });
  assert.equal(unreadDefault.stderr, refused("it could not be read again: GitHub did not give the repo's default branch"));
  for (const [argv, tap] of /** @type {[string[], string][]} */ ([
    [["fix", "pr", "42", "--by", "rivet"], `pr 42 ${REPO}`],
    [["fix", "pr", "42", "--by", "owner-fix-it"], `pr 43 ${REPO}`],
    [["fix", "pr", "42", "--by", "owner-fix-it"], "pr 42 example-org/second-repo"],
  ])) {
    const runner = fakeRunner();
    const out = await cli(argv, { env: FIX_ENV, fetch: stubServer([], { tapped: [tap] }).fetch, runner, exec: ghWith("", undefined, [], "someone-else"), bin: () => "gh" });
    assert.equal(out.code, 1, argv.join(" "));
    assert.match(out.stderr, /it was written by someone-else/);
    assert.deepEqual(runner.made, []);
  }
  // A server from before the tap's record (404), or one that does not answer: no tap.
  const deadFetch = /** @type {typeof fetch} */ (async (url, init) => {
    if (String(url).includes("/api/ops/fix-it")) throw new Error("ECONNRESET");
    return stubServer().fetch(url, init);
  });
  for (const fetch of [stubServer().fetch, deadFetch]) {
    const runner = fakeRunner();
    const out = await cli(["fix", "pr", "42", "--by", "owner-fix-it"], { env: FIX_ENV, fetch, runner, exec: ghWith("", undefined, [], "someone-else"), bin: () => "gh" });
    assert.equal(out.code, 1);
    assert.deepEqual(runner.made, []);
  }
});

test("fix's hold deadline starts at its first hold read, so a slow branch read before it leaves the hold reads their time", async () => {
  let elapsed = 0;
  const hold = ghWith();
  const exec = /** @type {typeof hold} */ (async (file, args) => {
    // GitHub's branch read takes longer than the whole hold deadline on the test's clock.
    if (args[0] === "pr" && args[1] === "view" && args.includes("headRefName")) elapsed += 1500;
    // The hold reads yield to the timers, so a deadline already past would fire before they answer.
    if (args[0] === "api") await new Promise((resolve) => setTimeout(resolve, 20));
    return hold(file, args);
  });
  const runner = fakeRunner();
  const now = () => new Date(Date.parse(NOW) + elapsed);
  const out = await cli(["fix", "pr", "42"], { env: FIX_ENV, fetch: stubServer().fetch, runner, exec, bin: () => "gh", prHoldsMs: 1000, now });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(elapsed, 1500);
  assert.equal(runner.made[0]?.name, "fix-pr-42");
});

test("a pick-up leaves a parked item alone, and a person's fix does not", async () => {
  const parked = { kind: "app", key: "site", state: "parked", since: NOW, updatedAt: NOW, version: 2 };
  const runner = fakeRunner();
  const auto = await cli(["fix", "app", "site", "--by", "rivet"], { env: FIX_ENV, fetch: stubServer([parked]).fetch, runner });
  assert.equal(auto.stdout, "app site was parked after its pick-up was sent: no fix chat opens\n");
  assert.deepEqual(runner.made, []);
  const asked = await cli(["fix", "app", "site"], { env: FIX_ENV, fetch: stubServer([parked]).fetch, runner });
  assert.equal(asked.code, 0, asked.stderr);
  assert.equal(runner.made.length, 1);
});

test("a PR with a hold label opens no fix chat and writes no record", async () => {
  const s = stubServer();
  const runner = fakeRunner();
  const r = await cli(["fix", "pr", "42"], { env: FIX_ENV, fetch: s.fetch, runner, exec: ghWith("", undefined, ["do-not-merge"]), bin: () => "gh" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /held: label do-not-merge: no fix chat opens/);
  assert.deepEqual(runner.made, []);
  assert.equal(s.state.calls.filter((c) => c.method !== "GET").length, 0);
});

test("a PR whose holds cannot be read opens no fix chat", async () => {
  const runner = fakeRunner();
  // The PR is the owner's own, as GitHub says; its holds do not read.
  const own = ghWith();
  const exec = /** @type {typeof own} */ (async (file, args) => {
    if (args[0] === "api" && args[1] !== "--paginate") throw new Error("gh exit 1");
    return own(file, args);
  });
  const r = await cli(["fix", "pr", "42"], { env: FIX_ENV, fetch: stubServer().fetch, runner, exec, bin: () => "gh" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /held: could not read its holds \(gh exit 1\): no fix chat opens/);
  assert.deepEqual(runner.made, []);
});

test("a PR with no hold opens its fix chat", async () => {
  const runner = fakeRunner();
  const r = await cli(["fix", "pr", "42"], { env: FIX_ENV, fetch: stubServer().fetch, runner, exec: ghWith(), bin: () => "gh" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(runner.made[0].name, "fix-pr-42");
});

test("a chat that could not open puts the record back: gone when there was none, as it was when there was", async () => {
  const fresh = stubServer();
  const none = await cli(["fix", "ci", "ci.yml"], { env: FIX_ENV, fetch: fresh.fetch, runner: fakeRunner({ fail: "tmux is not installed" }) });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /the chat runner could not open fix-ci-ci\.yml: tmux is not installed/);
  assert.deepEqual(fresh.state.statuses, []);

  const old = { kind: "app", key: "site", state: "backlog", note: "later", since: NOW, updatedAt: NOW, version: 4, dueAt: NOW };
  const had = stubServer([old]);
  const some = await cli(["fix", "app", "site"], { env: FIX_ENV, fetch: had.fetch, runner: fakeRunner({ fail: "no" }) });
  assert.equal(some.code, 1);
  const back = had.state.calls.filter((c) => c.method === "PUT").at(-1);
  assert.deepEqual([back?.body.state, back?.body.note, back?.body.chat, back?.body.restore], ["backlog", "later", null, { dueAt: NOW }]);
});

test("a chat that may have started keeps its record, so the next fix cannot open a second", async () => {
  const s = stubServer();
  const r = await cli(["fix", "ci", "ci.yml"], { env: FIX_ENV, fetch: s.fetch, runner: fakeRunner({ fail: "timed out", startsAnyway: true }) });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the chat runner may have started fix-ci-ci\.yml, so its status still names it: timed out/);
  assert.equal(s.state.statuses[0].chat, "fix-ci-ci.yml");
});

test("a coming key is its repo's", async () => {
  const runner = fakeRunner();
  const wrong = await cli(["fix", "coming", "other/report", "--repo", "example-org/second-repo"], { env: FIX_ENV, fetch: stubServer().fetch, runner });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /coming other\/report is not a key in example-org\/second-repo/);
  const named = await cli(["fix", "coming", "report", "--repo", "example-org/second-repo"], { env: FIX_ENV, fetch: stubServer().fetch, runner });
  assert.equal(named.code, 0, named.stderr);
  assert.match(named.stdout, /^coming second-repo\/report investigating: fix chat fix-coming-second-repo-report opened/);
});

/** A home whose work clones are two repos' projects, and RIVET_REPOS naming both. */
function cloneHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-fix-route-"));
  for (const name of ["example-repo", "trip-planner"]) fs.mkdirSync(path.join(home, ".rivet-agents", "work", name), { recursive: true });
  return { home, env: { ...ENV, HOME: home, RIVET_REPOS: "example-org/example-repo,example-org/trip-planner" } };
}

test("fix whose title and brief plainly name another repo's project is refused; --force-project opens it there and logs one line", async () => {
  const { home, env } = cloneHome();
  const bags = ["--title", "Bags", "--brief", "pack the trip planner bags"];
  for (const more of [[], ["--repo", "example-org/example-repo"]]) {
    const s = stubServer();
    const runner = fakeRunner();
    const out = await cli(["fix", "ci", "ci.yml", ...bags, ...more], { env, fetch: s.fetch, runner });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /^rivet: This ask matches trip-planner \(.+\), not example-org\/example-repo\. Use --force-project "<reason>" to open it there anyway\.\n$/);
    assert.deepEqual(runner.made, []);
    assert.ok(!s.state.calls.some((call) => call.method === "PUT"));
  }
  // One of the other project's words is not enough to refuse.
  assert.equal((await cli(["fix", "ci", "ci.yml", "--brief", "the trip view is slow"], { env, fetch: stubServer().fetch, runner: fakeRunner() })).code, 0);
  const runner = fakeRunner();
  const out = await cli(["fix", "ci", "ci.yml", ...bags, "--force-project", "the bags' CI is ours"], { env, fetch: stubServer().fetch, runner });
  assert.equal(out.code, 0, out.stderr);
  // The runner is told it was logged, so its own guard over the whole brief writes no second line.
  assert.deepEqual([runner.made[0].repo, runner.made[0].forceProject, runner.made[0].forceLogged], ["example-org/example-repo", "the bags' CI is ours", true]);
  const logged = fs.readFileSync(forcedLog(home), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(logged, [{ time: NOW, chat: "fix-ci-ci.yml", forced: "example-org/example-repo", routed: "trip-planner", reason: "the bags' CI is ours" }]);
  assert.throws(() => parseArgs(["fix", "ci", "x", "--force-project", " "]), usage("--force-project is one line"));
});

test("fix with no --repo opens in the repo its key's prefix names, else routes by the item's words; one it cannot place asks for --repo", async () => {
  const { env } = cloneHome();
  const runner = fakeRunner();
  const named = await cli(["fix", "coming", "trip-planner/report"], { env, fetch: stubServer().fetch, runner });
  assert.equal(named.code, 0, named.stderr);
  assert.equal(runner.made[0].repo, "example-org/trip-planner");
  const routed = await cli(["fix", "ci", "nowhere/build", "--brief", "pack the trip planner bags"], { env, fetch: stubServer().fetch, runner });
  assert.equal(routed.code, 0, routed.stderr);
  assert.equal(runner.made[1].repo, "example-org/trip-planner");
  const s = stubServer();
  const lost = await cli(["fix", "ci", "nowhere/build"], { env, fetch: s.fetch, runner });
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /^rivet: cannot tell which repo ci nowhere\/build belongs to \(.+\): give --repo, one of .+\n$/);
  assert.ok(!s.state.calls.some((call) => call.method === "PUT"));
  // One everyday word is not enough to pick a repo; two of a project's words are.
  const weak = await cli(["fix", "ci", "nowhere/build", "--brief", "book a trip"], { env, fetch: s.fetch, runner });
  assert.equal(weak.code, 1);
  assert.match(weak.stderr, /^rivet: cannot tell which repo ci nowhere\/build belongs to \(.+\): give --repo, one of example-org\/trip-planner\n$/);
  assert.ok(!s.state.calls.some((call) => call.method === "PUT"));
  const two = await cli(["fix", "ci", "nowhere/build", "--brief", "book a trip for the planner"], { env, fetch: stubServer().fetch, runner });
  assert.equal(two.code, 0, two.stderr);
  assert.equal(runner.made[2].repo, "example-org/trip-planner");
  // Lists that cannot be read: a warning, a key it can place without them opens, unguarded; one it cannot asks.
  const broken = () => { throw new Error("projects file: Unexpected token"); };
  const warned = await cli(["fix", "ci", "ci.yml", "--brief", "pack the trip planner bags"], { env, fetch: stubServer().fetch, runner, routeLists: broken });
  assert.equal(warned.code, 0, warned.stderr);
  assert.match(warned.stderr, /^rivet: warning: the project lists could not be read, so ci ci\.yml opens unguarded \(.*Unexpected token.*\)\n$/);
  const blind = await cli(["fix", "ci", "nowhere/build"], { env, fetch: stubServer().fetch, runner, routeLists: broken });
  assert.equal(blind.code, 1);
  assert.match(blind.stderr, /cannot tell which repo ci nowhere\/build belongs to \(the project lists could not be read\): give --repo\n$/);
});
