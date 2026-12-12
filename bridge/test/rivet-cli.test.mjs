import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dropCardHold, holdForCard, releaseForYes } from "../lib/card-holds.mjs";
import { readHolds } from "../lib/holds-file.mjs";
import { readMergeHolds } from "../lib/merge-holds.mjs";
import { cardBody, parseArgs, run, stdinArgs } from "../../scripts/rivet.mjs";

const TOKEN = "cd".repeat(32);
const ENV = { RIVET_BRIDGE_DEV: "1", RIVET_BOARD_TOKEN: TOKEN, RIVET_URL: "http://localhost:5999", PATH: "" };
const NOW = new Date("2026-10-01T02:00:00.000Z");
// A video card holds only the main repository's PRs: the first of RIVET_REPOS.
process.env.RIVET_REPOS = "example-org/example-repo,example-org/other-repo";

/** @param {string} msg */
function usage(msg) {
  return (/** @type {any} */ err) => err.constructor.name === "UsageError" && err.message.includes(msg);
}

/** A board server in memory, enough of the real one's per-item routes to drive the CLI. */
function stubServer() {
  const state = {
    version: 0,
    /** @type {{ updatedAt: string, needs: any[] }} */
    board: { updatedAt: "", needs: [] },
    /** @type {Set<string>} */
    media: new Set(),
    /** @type {{ method: string, path: string, body?: any, ifMatch?: string, type?: string }[]} */
    calls: [],
    handled: /** @type {string[]} */ ([]),
    /** The conversation each card was filed in, by card id; the CLI's lookup after add is not counted in calls. */
    filed: /** @type {Record<string, { id: string, title: string, via: string }>} */ ({}),
    merges: /** @type {{ from: string, into: string }[]} */ ([]),
  };
  /** @param {number} status @param {unknown} doc */
  const reply = (status, doc) => new Response(JSON.stringify(doc), { status, headers: { "content-type": "application/json" } });
  /** @param {any} base @param {Record<string, unknown>} patch */
  const merge = (base, patch) => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) if (v === null) delete out[k];
    else out[k] = v;
    return out;
  };
  /** @param {string | URL | Request} url @param {RequestInit} [init] */
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (u.pathname.startsWith("/api/card-conversations/")) {
      const card = decodeURIComponent(u.pathname.slice("/api/card-conversations/".length));
      return reply(200, { card, conversation: state.filed[card] ?? null, ...(state.slips?.includes(card) ? { slip: true } : {}) });
    }
    const merging = /^\/api\/conversations\/([^/]+)\/merge$/.exec(u.pathname);
    if (merging && method === "POST") {
      if (merging[1] === body.into) return reply(409, { error: "a conversation cannot merge into itself" });
      state.merges.push({ from: merging[1], into: body.into });
      return reply(200, { moved: 3, conversation: { id: body.into, title: "Page packages" } });
    }
    state.calls.push({ method, path: `${u.pathname}${u.search}`, body, ifMatch: headers["if-match"], type: headers["content-type"] });
    if (headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: "unauthorized" });
    if (u.pathname.startsWith("/api/bridge/media/")) {
      state.media.add(u.pathname.slice("/api/bridge/media/".length));
      return reply(201, {});
    }
    if (u.pathname === "/api/board") return reply(200, { version: state.version, updatedAt: state.board.updatedAt || null, board: state.board });
    if (u.pathname === "/api/replies") return reply(200, { replies: [{ id: "r_01", handled: false }] });
    const handled = /^\/api\/replies\/([^/]+)\/handled$/.exec(u.pathname);
    if (handled) {
      if (handled[1] !== "r_01") return reply(404, { error: "no such reply" });
      state.handled.push(handled[1]);
      return reply(200, { id: handled[1], handled: true });
    }
    const m = /^\/api\/board\/needs\/([^/]+)$/.exec(u.pathname);
    if (!m) return reply(404, { error: "not found" });
    if (headers["if-match"] !== undefined && Number(headers["if-match"]) !== state.version)
      return reply(409, { error: "board version is stale", version: state.version });
    const key = decodeURIComponent(m[1]);
    const rows = state.board.needs;
    let index = rows.findIndex((/** @type {any} */ row) => row.id === key);
    if (method === "DELETE") {
      if (index < 0) return reply(404, { error: "no such card" });
      rows.splice(index, 1);
    } else if (method === "PUT") {
      if (u.searchParams.get("create") === "only" && index >= 0) return reply(409, { error: `card ${key} already exists` });
      const need = { ...body, id: key };
      if (index < 0) index = rows.push(need) - 1;
      else rows[index] = need;
    } else if (method === "PATCH") {
      if (index < 0) return reply(404, { error: "no such card" });
      rows[index] = merge(rows[index], body);
    } else return reply(405, { error: "method not allowed" });
    state.version += 1;
    state.board.updatedAt = NOW.toISOString();
    return reply(200, { version: state.version, updatedAt: NOW.toISOString(), ...(method === "DELETE" ? {} : { item: rows[index] }) });
  };
  return { state, fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)) };
}

/**
 * Runs the CLI with captured output.
 * @param {string[]} argv
 * @param {Partial<import("../../scripts/rivet.mjs").Deps>} [deps]
 */
async function cli(argv, deps = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env: ENV,
    now: () => NOW,
    bin: (name) => `/fake/${name}`,
    exec: async () => {
      throw new Error("no exec in this test");
    },
    tmpdir: fs.mkdtempSync(path.join(os.tmpdir(), "rivet-cli-")),
    folderRepo: async () => undefined,
    // Never the real ~/.rivet-agents/holds.json: a video card about a PR writes its hold there.
    holdsFile: holdsFile(),
    ...deps,
    stdout: (s) => void (stdout += s),
    stderr: (s) => void (stderr += s),
  });
  return { code, stdout, stderr };
}

test("verify prints the selected option detail from the saved reply", async () => {
  const saved = { id: "r_01", decision: "choice", choice: "Proceed", item: { choiceDetail: "Deploy to staging only" } };
  const result = await cli(["verify", "r_01"], { fetch: async () => new Response(JSON.stringify(saved), { status: 200 }) });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).item.choiceDetail, "Deploy to staging only");
});

test("verify and replies print an answer's stamp, and verify says when a device code's session gave it", async () => {
  const base = { id: "r_01", itemId: "ship-1", decision: "approve", at: "2026-11-27T01:00:00.000Z" };
  const coded = { via: "device-code", note: "answered from a code sign-in, not a passkey" };
  for (const [stamps, shown] of [
    [{ via: "device-code", item: { id: "ship-1", via: "device-code" } }, coded],
    [{ item: { id: "ship-1", via: "device-code" } }, coded],
    [{ passkey: true, item: { id: "ship-1", passkey: true } }, { passkey: true }],
    [{ item: { id: "ship-1" } }, {}],
  ]) {
    const saved = { ...base, ...stamps };
    const verify = await cli(["verify", "r_01"], { fetch: async () => new Response(JSON.stringify(saved), { status: 200 }) });
    assert.equal(verify.code, 0, verify.stderr);
    const { passkey, via, note } = JSON.parse(verify.stdout);
    assert.deepEqual(JSON.parse(JSON.stringify({ passkey, via, note })), shown);
    const replies = await cli(["replies"], { fetch: async () => new Response(JSON.stringify({ replies: [saved] }), { status: 200 }) });
    assert.equal(replies.code, 0, replies.stderr);
    assert.deepEqual(JSON.parse(replies.stdout).replies, [saved]);
  }
});

test("unhold's help says a code-made answer is not the owner's yes", async () => {
  const help = await cli(["help"]);
  assert.equal(help.stdout.match(/An answer from a code sign-in is not the owner's yes\n/g)?.length, 2);
});

test("verify omits malformed legacy choice detail and retains the full bounded detail", async () => {
  for (const detail of [null, {}, 4, [], "", "  ", "x".repeat(1001), "x\n".repeat(489) + "Deploy to staging only"]) {
    const saved = { id: "r_01", decision: "choice", choice: "Proceed", item: { choiceDetail: detail } };
    const result = await cli(["verify", "r_01"], { fetch: async () => new Response(JSON.stringify(saved), { status: 200 }) });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).item.choiceDetail, typeof detail === "string" && detail.trim() && detail.length <= 1000 ? detail : undefined);
  }
});

test("parses every command", () => {
  assert.equal(parseArgs([]).cmd, "help");
  assert.equal(parseArgs(["--help"]).cmd, "help");
  assert.deepEqual(parseArgs(["board", "--out", "b.json"]).out, "b.json");
  const add = parseArgs(["card", "add", "pick-one", "--title", "Pick", "--pr", "202", "--option", "A", "--recommended", "--short", "a", "--option", "B", "--text-option", "--link", "PR=https://github.com/x/y/pull/1", "--primary", "--replace", "--if-match", "4"]);
  assert.equal(add.sub, "add");
  assert.deepEqual(add.args, ["pick-one"]);
  assert.deepEqual(add.fields, { title: "Pick", pr: 202 });
  assert.deepEqual(add.options, [{ label: "A", recommended: true, short: "a" }, { label: "B", text: true }]);
  assert.deepEqual(add.links, [{ label: "PR", url: "https://github.com/x/y/pull/1", primary: true }]);
  assert.equal(add.replace, true);
  assert.equal(add.ifMatch, "4");
  const edit = parseArgs(["card", "edit", "pick-one", "--unset", "risk", "--unset", "media", "--json", "-", "--json-out"]);
  assert.deepEqual(edit.unset, ["risk", "media"]);
  assert.equal(edit.json, "-");
  assert.equal(edit.jsonOut, true);
  assert.deepEqual(parseArgs(["card", "add", "pick", "--ask", "Which?", "--ask-id", "a-1"]).fields, { ask: "Which?", askId: "a-1" });
  assert.deepEqual(parseArgs(["card", "drop", "a", "b", "--json"]).args, ["a", "b"]);
  assert.equal(parseArgs(["card", "add", "x", "--pr", "7", "--repo", "example-org/example-repo"]).fields.repo, "example-org/example-repo");
  assert.throws(() => parseArgs(["card", "add", "x", "--repo", "example-repo"]), /--repo is owner\/name/);
  assert.equal(parseArgs(["replies"]).cmd, "replies");
  assert.deepEqual(parseArgs(["handled", "r_01", "r_02"]).args, ["r_01", "r_02"]);
  assert.deepEqual(parseArgs(["verify", "r_01"]).args, ["r_01"]);
  assert.deepEqual(parseArgs(["media", "check", "a.mp4", "--viewport", "390x844"]).args, ["a.mp4"]);
  const ls = parseArgs(["chat", "ls", "--json"]);
  assert.deepEqual([ls.cmd, ls.sub, ls.jsonOut], ["chat", "ls", true]);
  const send = parseArgs(["chat", "send", "duel-trio", "--text", "hello"]);
  assert.deepEqual([send.sub, send.args, send.text], ["send", ["duel-trio"], "hello"]);
  assert.equal(parseArgs(["chat", "send", "duel-trio", "--text-file", "-"]).textFile, "-");
  const show = parseArgs(["conversation", "show", "m_1", "--json"]);
  assert.deepEqual([show.cmd, show.sub, show.args, show.jsonOut], ["thread", "show", ["m_1"], true]);
  assert.equal(parseArgs(["thread", "list", "--open"]).open, true);
  assert.equal(parseArgs(["conversation", "done", "m_1"]).sub, "done");
  const set = parseArgs(["thread", "set", "m_1", "--status", "none", "--tag", "Lobby", "--step", "PR #12", "--step", "Shipped it", "--kind", "shipped"]);
  assert.deepEqual([set.fields, set.threadSteps], [{ status: null, tag: "Lobby" }, [{ label: "PR #12", kind: "pr" }, { label: "Shipped it", kind: "shipped" }]]);
});

test("refuses bad usage", () => {
  const cases = /** @type {[string[], string][]} */ ([
    [["nope"], "unknown command"],
    [["card"], "card takes add, edit, drop"],
    [["card", "add"], "one card id"],
    [["card", "add", "a", "b"], "one card id"],
    [["card", "add", "bad id!"], "must match"],
    [["card", "add", "a", "--recommended"], "--option before it"],
    [["card", "add", "a", "--primary"], "--link before it"],
    [["card", "add", "a", "--link", "nourl"], "<label>=<https url>"],
    [["card", "add", "a", "--link", "x=http://x"], "<label>=<https url>"],
    [["card", "add", "a", "--pr", "0"], "positive whole number"],
    [["card", "add", "a", "--ask-id", "A 601"], "--ask-id takes an ask id"],
    [["card", "add", "a", "--reply", "yes"], "--reply takes text"],
    [["card", "add", "a", "--unset", "risk"], "unknown option --unset"],
    [["card", "edit", "a", "--replace"], "unknown option --replace"],
    [["card", "edit", "a"], "needs something to change"],
    [["card", "edit", "a", "--unset", "id"], "cannot unset id"],
    [["card", "edit", "a", "--risk", "money", "--unset", "risk"], "both set and unset"],
    [["card", "add", "a", "--ask", "x", "--ask-file", "f"], "pick one of --ask and --ask-file"],
    [["card", "add", "a", "--still", "a.gif"], "stills are jpg or png"],
    [["card", "add", "a", "--poster", "p.jpg"], "--poster, --skip-corner-check, --viewport, --allow-webm and --skip-preflight go with"],
    [["card", "add", "a", "--skip-preflight"], "--skip-preflight go with"],
    [["card", "add", "a", "--still", "s.png", "--viewport", "390"], "--viewport is WxH"],
    [["card", "drop", "a", "--allow-webm"], "unknown option --allow-webm"],
    [["media", "check"], "one or more files, or --before and --after"],
    [["media", "look", "a.mp4"], "media takes check"],
    [["card", "add", "a", "--title"], "--title needs a value"],
    [["card", "drop"], "one or more card ids"],
    [["card", "drop", "a", "--title", "x"], "unknown option --title"],
    [["board", "extra"], "no arguments"],
    [["verify"], "one reply id"],
    [["coming", "set", "2480"], "unknown command coming"],
    [["relay", "ace", "hi"], "unknown command relay"],
    [["chat", "set", "duel"], "chat takes ls, send"],
    [["chat", "ls", "extra"], "no arguments"],
    [["chat", "send", "a b", "--text", "hi"], "chat name"],
    [["chat", "send", "duel"], "needs --text or --text-file"],
    [["chat", "send", "duel", "--text", "hi", "--text-file", "f"], "not both"],
    [["chat", "send", "duel", "--text", " "], "--text is 1 to"],
    [["chat", "send", "duel", "--text", "hi", "--json"], "unknown option --json"],
    [["ask", "archive"], "ask takes open, set, status, close, list"],
    [["conversation", "split", "m_1"], "conversation takes show, list, done, undone, merge"],
    [["thread", "set", "m_1", "--project", "x"], "unknown option --project"],
  ]);
  for (const [argv, msg] of cases) assert.throws(() => parseArgs(argv), usage(msg), argv.join(" "));
});

test("usage errors exit 2 and help exits 0", async () => {
  const bad = await cli(["card", "add"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /card add takes one card id/);
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /rivet card add/);
  assert.equal((await cli([])).code, 2);
});

test("builds a card from flags over the JSON, with --unset as null", () => {
  const add = parseArgs(["card", "add", "cam", "--title", "From flags", "--option", "A", "--risk", "money"]);
  assert.deepEqual(cardBody(add, { title: "From JSON", ask: "Kept", options: [{ label: "old" }] }, NOW), {
    title: "From flags",
    ask: "Kept",
    options: [{ label: "A" }],
    risk: "money",
    kind: "decision",
    since: NOW.toISOString(),
  });
  assert.deepEqual(cardBody(parseArgs(["card", "add", "cam", "--kind", "question", "--since", "2026-09-01T00:00:00Z"]), {}, NOW), {
    kind: "question",
    since: "2026-09-01T00:00:00Z",
  });
  const edit = parseArgs(["card", "edit", "cam", "--title", "New", "--unset", "ask", "--unset", "risk"]);
  assert.deepEqual(cardBody(edit, { pr: 1 }, NOW), { pr: 1, title: "New", ask: null, risk: null });
});

test("--step builds a todo card's steps and --push sets its level", () => {
  const todo = parseArgs(["card", "add", "tax", "--kind", "todo", "--title", "Add the tax form", "--step", "Open it", "--step", "Paste it", "--push", "needs-you"]);
  assert.deepEqual(cardBody(todo, {}, NOW), {
    kind: "todo",
    title: "Add the tax form",
    push: "needs-you",
    steps: ["Open it", "Paste it"],
    since: NOW.toISOString(),
  });
  assert.equal(parseArgs(["card", "edit", "shipped", "--push", "fyi"]).fields.push, "fyi");
  assert.throws(() => parseArgs(["card", "add", "x", "--push", "loud"]), /--push is one of needs-you, fyi/);
  assert.throws(() => parseArgs(["card", "add", "x", "--step", " "]), /a step is 1 to 300 characters/);
  assert.throws(() => parseArgs(["card", "add", "x", ...Array.from({ length: 13 }, (_, n) => ["--step", `s${n}`]).flat()]), /at most 12 steps/);
  assert.throws(() => parseArgs(["card", "edit", "x", "--step", "a", "--unset", "steps"]), /steps is both set and unset/);
});

test("a card's --pr with no --repo is the working folder's repo's PR; outside any checkout it names no repo", async () => {
  const server = stubServer();
  let folder = /** @type {string | undefined} */ ("example-org/example-repo");
  let asked = 0;
  const folderRepo = async () => {
    asked += 1;
    return folder;
  };
  const added = await cli(["card", "add", "bb", "--title", "Build", "--ask", "Which?", "--pr", "27", "--option", "Merge"], { fetch: server.fetch, folderRepo });
  assert.equal(added.code, 0, added.stderr);
  assert.equal(server.state.board.needs[0].repo, "example-org/example-repo");

  // --repo is taken as given, and an edit that names no PR keeps the stored card's repo.
  const named = await cli(["card", "add", "ms", "--title", "Main", "--ask", "Which?", "--pr","7", "--repo", "example-org/other-repo"], { fetch: server.fetch, folderRepo });
  assert.equal(named.code, 0, named.stderr);
  assert.equal(server.state.board.needs[1].repo, "example-org/other-repo");
  const before = asked;
  assert.equal((await cli(["card", "edit", "bb", "--title", "Build, ready"], { fetch: server.fetch, folderRepo })).code, 0);
  assert.equal(asked, before);
  assert.equal(server.state.board.needs[0].repo, "example-org/example-repo");

  // A PR an edit's --json names is resolved as --pr is.
  const json = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rivet-card-")), "card.json");
  fs.writeFileSync(json, JSON.stringify({ pr: 29 }));
  const viaJson = await cli(["card", "edit", "ms", "--json", json], { fetch: server.fetch, folderRepo });
  assert.equal(viaJson.code, 0, viaJson.stderr);
  assert.equal(server.state.board.needs[1].repo, "example-org/example-repo");

  // Outside any checkout an edit naming a PR clears the stored repo, and an added card names none.
  folder = undefined;
  const retarget = await cli(["card", "edit", "bb", "--pr", "28"], { fetch: server.fetch, folderRepo });
  assert.equal(retarget.code, 0, retarget.stderr);
  assert.equal(server.state.board.needs[0].repo, undefined);
  const loose = await cli(["card", "add", "none", "--title", "Main", "--ask", "Which?", "--pr","8"], { fetch: server.fetch, folderRepo });
  assert.equal(loose.code, 0, loose.stderr);
  assert.equal(server.state.board.needs.find((/** @type {any} */ n) => n.id === "none").repo, undefined);

  // The folder's repo comes from its origin remote; a folder that is no checkout names none; an origin that is not a
  // GitHub URL is refused, nothing written.
  /** @param {(args: string[]) => { stdout: string }} answer */
  const git = (answer) => /** @type {import("../lib/config.mjs").Exec} */ (async (bin, args) => {
    assert.equal(bin, "/fake/git");
    assert.deepEqual(args.slice(2), ["remote", "get-url", "origin"]);
    return { ...answer(args), stderr: "" };
  });
  const viaGit = await cli(["card", "add", "g1", "--title", "G", "--ask", "Which?", "--pr", "4"], { fetch: server.fetch, folderRepo: undefined, exec: git(() => ({ stdout: "git@github.com:example-org/example-repo.git\n" })) });
  assert.equal(viaGit.code, 0, viaGit.stderr);
  assert.equal(server.state.board.needs.find((/** @type {any} */ n) => n.id === "g1").repo, "example-org/example-repo");
  const noCheckout = await cli(["card", "add", "g2", "--title", "G", "--ask", "Which?", "--pr", "4"], {
    fetch: server.fetch,
    folderRepo: undefined,
    exec: git(() => {
      throw Object.assign(new Error("git failed"), { stderrFirstLine: "fatal: not a git repository (or any of the parent directories): .git" });
    }),
  });
  assert.equal(noCheckout.code, 0, noCheckout.stderr);
  assert.equal(server.state.board.needs.find((/** @type {any} */ n) => n.id === "g2").repo, undefined);
  const count = server.state.board.needs.length;
  const elsewhere = await cli(["card", "add", "g3", "--title", "G", "--ask", "Which?", "--pr", "4"], { fetch: server.fetch, folderRepo: undefined, exec: git(() => ({ stdout: "https://example.com/x/y.git\n" })) });
  assert.equal(elsewhere.code, 2);
  assert.match(elsewhere.stderr, /origin is not a GitHub URL: give --repo/);
  assert.equal(server.state.board.needs.length, count);
});

test("card add, edit and drop against the board routes", async () => {
  const server = stubServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-card-"));
  const ask = path.join(dir, "ask.txt");
  fs.writeFileSync(ask, "Which camera?\n");
  const json = path.join(dir, "card.json");
  fs.writeFileSync(json, JSON.stringify({ title: "From JSON", links: [{ label: "Video", url: "https://example.com/v" }] }));

  const added = await cli(["card", "add", "pick-one", "--json", json, "--ask-file", ask, "--option", "Chase", "--recommended"], { fetch: server.fetch });
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, "added card pick-one, version 1\n");
  assert.equal(server.state.calls.at(-1)?.path, "/api/board/needs/pick-one?create=only");
  assert.deepEqual(server.state.board.needs[0], {
    title: "From JSON",
    links: [{ label: "Video", url: "https://example.com/v" }],
    ask: "Which camera?",
    options: [{ label: "Chase", recommended: true }],
    kind: "decision",
    since: NOW.toISOString(),
    id: "pick-one",
  });

  const again = await cli(["card", "add", "pick-one", "--title", "x", "--ask", "Which?"], { fetch: server.fetch });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /http 409: card pick-one already exists \(add --replace to overwrite it\)/);
  const replaced = await cli(["card", "add", "pick-one", "--title", "Replaced", "--ask", "Which?", "--replace", "--json-out"], { fetch: server.fetch });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.equal(JSON.parse(replaced.stdout).item.title, "Replaced");
  assert.equal(server.state.calls.at(-1)?.path, "/api/board/needs/pick-one");

  const png = path.join(dir, "shot.png");
  fs.writeFileSync(png, Buffer.from("89504e470d0a1a0a0000", "hex"));
  /** @type {import("../lib/config.mjs").Exec} */
  const probeExec = async (bin, args) => {
    if (bin === "/fake/ffprobe") return { stdout: JSON.stringify({ streams: [{ codec_name: "png", width: 780, height: 1688 }], format: { format_name: "png_pipe" } }), stderr: "" };
    fs.writeFileSync(/** @type {string} */ (args.at(-1)), Buffer.from(Array.from({ length: 64 * 64 * 4 }, (_, i) => (i % 4 === 3 ? 255 : (i * 37) % 256))));
    return { stdout: "", stderr: "" };
  };
  const edited = await cli(["card", "edit", "pick-one", "--unset", "since", "--still", png, "--if-match", "2"], { fetch: server.fetch, exec: probeExec });
  assert.equal(edited.code, 0, edited.stderr);
  assert.equal(edited.stdout, "edited card pick-one, version 3\n");
  const patch = server.state.calls.at(-1);
  assert.equal(patch?.method, "PATCH");
  assert.equal(patch?.ifMatch, "2");
  assert.deepEqual(Object.keys(patch?.body ?? {}), ["since", "media"]);
  assert.equal(patch?.body.since, null);
  assert.equal(patch?.body.media.kind, "stills");
  assert.ok(server.state.media.has(patch?.body.media.stills[0].sha256), "uploaded before the card names it");
  assert.equal(server.state.board.needs[0].since, undefined);

  const stale = await cli(["card", "edit", "pick-one", "--title", "x", "--if-match", "1"], { fetch: server.fetch });
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /http 409: board version is stale/);
  assert.equal((await cli(["card", "edit", "nope", "--title", "x"], { fetch: server.fetch })).code, 1);

  const dropped = await cli(["card", "drop", "pick-one", "gone"], { fetch: server.fetch });
  assert.equal(dropped.code, 1);
  assert.equal(dropped.stdout, "dropped card pick-one, version 4\n");
  assert.match(dropped.stderr, /card gone: http 404/);
  assert.deepEqual(server.state.board.needs, []);
});

test("board, replies and handled", async () => {
  const server = stubServer();
  for (const id of ["a", "b", "c", "d", "e"]) assert.equal((await cli(["card", "add", id, "--title", id.toUpperCase(), "--ask", "Which?"], { fetch: server.fetch })).code, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-board-"));
  const out = path.join(dir, "board.json");
  const board = await cli(["board", "--out", out], { fetch: server.fetch });
  assert.equal(board.stdout, `version 5 written to ${out}\n`);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).version, 5);
  assert.equal(JSON.parse((await cli(["board"], { fetch: server.fetch })).stdout).version, 5);

  assert.deepEqual(JSON.parse((await cli(["replies"], { fetch: server.fetch })).stdout), { replies: [{ id: "r_01", handled: false }] });
  const handled = await cli(["handled", "r_01", "r_02"], { fetch: server.fetch });
  assert.equal(handled.code, 1);
  assert.equal(handled.stdout, "handled r_01\n");
  assert.match(handled.stderr, /reply r_02: http 404/);
});

test("card drop with --if-match follows the version each drop returns", async () => {
  const server = stubServer();
  server.state.version = 5;
  server.state.board.needs.push({ id: "a", kind: "decision", title: "A" }, { id: "b", kind: "decision", title: "B" });
  const r = await cli(["card", "drop", "a", "b", "--if-match", "5"], { fetch: server.fetch });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "dropped card a, version 6\ndropped card b, version 7\n");
  assert.deepEqual(server.state.calls.map((call) => call.ifMatch), ["5", "6"]);

  server.state.board.needs.push({ id: "c", kind: "decision", title: "C" });
  server.state.version = 9;
  const stale = await cli(["card", "drop", "c", "--if-match", "7"], { fetch: server.fetch });
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /board version is stale/);
});

test("card add inside a chat names that chat, so the answer comes back to it; --chat wins and an edit names none", async () => {
  const server = stubServer();
  const inChat = { env: { ...ENV, RIVET_CHAT_NAME: "chat-dac06ed5e7f8" }, fetch: server.fetch };
  const own = await cli(["card", "add", "colours", "--title", "Pick a colour", "--ask", "Which?"], inChat);
  assert.equal(own.code, 0, own.stderr);
  assert.equal(server.state.board.needs.find((n) => n.id === "colours")?.chat, "chat-dac06ed5e7f8");
  const named = await cli(["card", "add", "named", "--title", "t", "--ask", "Which?", "--chat", "myproject"], inChat);
  assert.equal(named.code, 0, named.stderr);
  assert.equal(server.state.board.needs.find((n) => n.id === "named")?.chat, "myproject");
  assert.match(named.stderr, /card named names chat myproject, not this chat \(chat-dac06ed5e7f8\): its answer is typed there/);
  assert.doesNotMatch(own.stderr, /not this chat/);
  const edited = await cli(["card", "edit", "named", "--title", "t2"], inChat);
  assert.equal(edited.code, 0, edited.stderr);
  assert.equal(server.state.calls.at(-1)?.body?.chat, undefined);
  assert.doesNotMatch(edited.stderr, /not this chat/);
  const moved = await cli(["card", "edit", "named", "--chat", "elsewhere"], inChat);
  assert.equal(moved.code, 0, moved.stderr);
  assert.match(moved.stderr, /card named names chat elsewhere, not this chat/);
  const blank = await cli(["card", "edit", "named", "--chat", ""], inChat);
  assert.doesNotMatch(blank.stderr, /not this chat/);
  const outside = await cli(["card", "add", "plain", "--title", "t", "--ask", "Which?"], { fetch: server.fetch });
  assert.equal(outside.code, 0, outside.stderr);
  assert.equal(server.state.board.needs.find((n) => n.id === "plain")?.chat, undefined);
  const odd = await cli(["card", "add", "odd", "--title", "t", "--ask", "Which?"], { env: { ...ENV, RIVET_CHAT_NAME: "not a name" }, fetch: server.fetch });
  assert.equal(odd.code, 0, odd.stderr);
  assert.equal(server.state.board.needs.find((n) => n.id === "odd")?.chat, undefined);
});

test("card add --reply-to files it in your ask's conversation and says where; conversation merge moves a stray", async () => {
  const server = stubServer();
  assert.deepEqual(parseArgs(["card", "add", "page-v2-486", "--title", "t", "--reply-to", "9410d117-aaaa"]).fields, { title: "t", replyTo: "9410d117-aaaa" });
  assert.throws(() => parseArgs(["card", "add", "x", "--title", "t", "--reply-to", "not an id"]), usage("--reply-to"));
  const merge = parseArgs(["conversation", "merge", "ceaa1361", "--into", "9410d117"]);
  assert.deepEqual([merge.sub, merge.args, merge.into], ["merge", ["ceaa1361"], "9410d117"]);
  assert.throws(() => parseArgs(["conversation", "merge", "ceaa1361"]), usage("--into"));

  server.state.filed["page-v2-486"] = { id: "9410d117", title: "Page packages", via: "reply-to" };
  const added = await cli(["card", "add", "page-v2-486", "--title", "Lobby v2", "--ask", "Which?", "--reply-to", "9410d117"], { fetch: server.fetch });
  assert.equal(added.code, 0, added.stderr);
  assert.equal(server.state.board.needs[0].replyTo, "9410d117");
  assert.equal(added.stderr, "rivet: card page-v2-486 is in conversation \"Page packages\" (9410d117, by reply-to)\n");
  // A decision nothing links: the CLI says your answer would start a new one; an update card nothing links says nothing.
  const loose = await cli(["card", "add", "kids-cooking", "--title", "Pick one", "--ask", "Which?"], { fetch: server.fetch });
  assert.match(loose.stderr, /card kids-cooking joins no conversation yet: your answer starts a new one\. Pass --reply-to/);
  // A --reply-to the server reads as naming nothing is a slip, a short id most likely: the writer is told to use the
  // full id. One naming something real that still placed the card nowhere gets the usual line, never the slip's.
  const real = await cli(["card", "add", "dealer-real", "--title", "Ready?", "--ask", "Which?", "--reply-to", "lone-dealer-sound"], { fetch: server.fetch });
  assert.match(real.stderr, /card dealer-real joins no conversation yet: your answer starts a new one\./);
  server.state.slips = ["dealer-ready"];
  const short = await cli(["card", "add", "dealer-ready", "--title", "Ready?", "--ask", "Which?", "--reply-to", "d1e9c29a"], { fetch: server.fetch });
  assert.equal(short.stderr, "rivet: card dealer-ready joins no conversation: --reply-to d1e9c29a names no message or filed card (a short id?). Write it again with the full id.\n");
  const update = await cli(["card", "add", "upd-note", "--kind", "update", "--title", "Merged"], { fetch: server.fetch });
  assert.equal(update.code, 0, update.stderr);
  assert.equal(update.stderr, "");

  const merged = await cli(["conversation", "merge", "ceaa1361", "--into", "9410d117"], { fetch: server.fetch });
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(merged.stdout, "merged ceaa1361 into 9410d117: 3 message(s) moved · Page packages\n");
  assert.deepEqual(server.state.merges, [{ from: "ceaa1361", into: "9410d117" }]);
  const self = await cli(["conversation", "merge", "9410d117", "--into", "9410d117"], { fetch: server.fetch });
  assert.equal(self.code, 1);
  assert.match(self.stderr, /cannot merge into itself/);
});

test("card add --kind update takes a thread and a tag, and nothing that asks", async () => {
  const server = stubServer();
  const added = await cli(["card", "add", "rp-deployed", "--kind", "update", "--thread", "report-page", "--tag", "Deployed", "--title", "Second stage deployed", "--ask", "Marker found.", "--pr", "4021"], { fetch: server.fetch });
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual(server.state.board.needs[0], {
    kind: "update",
    thread: "report-page",
    tag: "Deployed",
    title: "Second stage deployed",
    ask: "Marker found.",
    pr: 4021,
    since: NOW.toISOString(),
    id: "rp-deployed",
  });
  for (const [flags, word] of /** @type {const} */ ([[["--option", "Yes"], "--option"], [["--reply", "text"], "--reply"], [["--risk", "money"], "--risk"], [["--step", "Do it"], "--step"]])) {
    const refused = await cli(["card", "add", "u2", "--kind", "update", "--title", "x", ...flags], { fetch: server.fetch });
    assert.equal(refused.code, 2, word);
    assert.match(refused.stderr, new RegExp(`an update card takes no ${word}`));
  }
  assert.equal(server.state.board.needs.length, 1);
});

test("a merged, shipped, info or briefing card is refused: finished work takes no card, and it names the decision and Got it cards", async () => {
  const server = stubServer();
  for (const kind of ["merged", "shipped", "info", "briefing"]) {
    const refused = await cli(["card", "add", "fyi", "--kind", kind, "--title", "Merged #402"], { fetch: server.fetch });
    assert.equal(refused.code, 2, kind);
    assert.match(refused.stderr, /finished work takes no card, close its ask with rivet ask close <id> done\|shipped; what you must confirm is --kind decision with an --option for each choice; progress and status are --kind decision --option "Got it"/);
  }
  const tagged = await cli(["card", "add", "q", "--title", "Ship it?", "--ask", "Which?", "--tag", "Merged"], { fetch: server.fetch });
  assert.equal(tagged.code, 2);
  assert.match(tagged.stderr, /--tag goes with --kind update/);
  assert.equal(server.state.board.needs.length, 0);
});

test("card add|edit <id> --args - reads the card's flags from stdin as a JSON array; anything else is refused", () => {
  const words = ["--title", "T", "--option", "Yes", "--recommended"];
  assert.deepEqual(stdinArgs(["card", "add", "x", "--args", "-", "--replace"], () => JSON.stringify(words)), ["card", "add", "x", ...words, "--replace"]);
  assert.deepEqual(stdinArgs(["card", "add", "x", "--title", "T"], () => assert.fail("no stdin read")), ["card", "add", "x", "--title", "T"]);
  const refused = (/** @type {string[]} */ argv, stdin = "[]") => assert.throws(() => stdinArgs(argv, () => stdin), /--args/);
  refused(["card", "drop", "x", "--args", "-"]);
  refused(["board", "--args", "-"]);
  refused(["card", "add", "--args", "-"]);
  refused(["card", "add", "x", "--args", "file.json"]);
  refused(["card", "add", "x", "--args", "-", "--args", "-"]);
  refused(["card", "add", "x", "--args", "-"], '{"title":"T"}');
  refused(["card", "add", "x", "--args", "-"], '["--title", 1]');
  refused(["card", "add", "x", "--args", "-"], '["--args", "-"]');
});

test("card note posts Rivet's answer for the server to put under the card", async () => {
  /** @type {{ method: string, path: string, body: any }[]} */
  const calls = [];
  const fetchFn = async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
    calls.push({ method: init.method ?? "GET", path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ version: 4, updatedAt: NOW.toISOString(), item: { id: "u1" } }), { status: 201, headers: { "content-type": "application/json" } });
  };
  const noted = await cli(["card", "note", "u1", "--text", "the lockfile is fixed"], { fetch: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn)) });
  assert.equal(noted.code, 0, noted.stderr);
  assert.equal(noted.stdout, "noted card u1, version 4\n");
  assert.deepEqual(calls, [{ method: "POST", path: "/api/board/needs/u1/comments", body: { text: "the lockfile is fixed" } }]);
  assert.throws(() => parseArgs(["card", "note", "u1"]), usage("card note needs --text"));
  assert.throws(() => parseArgs(["card", "note", "u1", "--text", " "]), usage("--text is 1 to 1000"));
  // The next flag swallowed as the words (say's `--text --stdin`) is refused for every value flag.
  assert.throws(() => parseArgs(["card", "note", "u1", "--text", "--stdin"]), usage('--text got "--stdin" as its value, a flag; give --text its own value'));
  assert.throws(() => parseArgs(["card", "add", "a-1", "--title", "--kind", "decision"]), usage('--title got "--kind" as its value'));
  assert.equal(parseArgs(["card", "note", "u1", "--text", "merged -- green"]).fields.text, "merged -- green");
  // A --help or -h right after --text is the swallowed flag, not a call for help that exits 0.
  assert.throws(() => parseArgs(["card", "note", "u1", "--text", "--help"]), usage('--text got "--help" as its value'));
  assert.throws(() => parseArgs(["card", "note", "u1", "--text", "-h"]), usage('--text got "-h" as its value'));
  assert.equal(parseArgs(["card", "note", "u1", "--help"]).cmd, "help");
  assert.equal(parseArgs(["card", "add", "a-1", "--replace", "--help"]).cmd, "help");
  assert.throws(() => parseArgs(["card", "add", "a-1", "--title", "Voices", "--audio", "/a/voice.mp3", "--label", "--skip-corner-check"]), usage('--label got "--skip-corner-check" as its value'));
});

test("card flags carry the card's proof, checked like the other card flags", async () => {
  const add = parseArgs(["card", "add", "p", "--title", "Ship?", "--ci", "red", "--ci-note", "2 failing", "--review", "findings", "--review-note", "1 open", "--why", "It changes the lobby", "--holding", "Video wait", "--holding", "Owner hold"]);
  assert.deepEqual(cardBody(add, {}, NOW).evidence, { ci: "red", ciNote: "2 failing", review: "findings", reviewNote: "1 open", why: "It changes the lobby", holding: ["Video wait", "Owner hold"] });
  assert.throws(() => parseArgs(["card", "add", "p", "--title", "x", "--ci", "yellow"]), usage("--ci is one of green, red, running"));
  assert.throws(() => parseArgs(["card", "add", "p", "--title", "x", "--review", "ok"]), usage("--review is one of clean, findings, running"));
  assert.throws(() => parseArgs(["card", "add", "p", "--title", "x", "--why", " "]), usage("--why is 1 to 300 characters"));
  assert.throws(() => parseArgs(["card", "add", "p", "--title", "x", "--ci-note", "n".repeat(121)]), usage("--ci-note is 1 to 120 characters"));
  assert.throws(() => parseArgs(["card", "add", "p", "--title", "x", ...Array.from({ length: 6 }, (_, n) => ["--holding", `h${n}`]).flat()]), usage("at most 5 --holding"));
  assert.throws(() => parseArgs(["card", "edit", "p", "--why", "x", "--unset", "evidence"]), usage("evidence is both set and unset"));
  assert.throws(() => parseArgs(["board", "--why", "x"]), usage("unknown option --why"));

  const server = stubServer();
  const update = await cli(["card", "add", "u", "--kind", "update", "--title", "Merged", "--why", "x"], { fetch: server.fetch });
  assert.equal(update.code, 2);
  assert.match(update.stderr, /an update card takes no --ci, --review, --why or --holding/);
  assert.equal(server.state.board.needs.length, 0);
});

test("replies --unacted reads the answers nobody has acted on", async () => {
  /** @type {string[]} */
  const paths = [];
  const fetchFn = async (/** @type {string} */ url) => {
    const u = new URL(url);
    paths.push(`${u.pathname}${u.search}`);
    return new Response(JSON.stringify({ replies: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const f = /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchFn));
  assert.equal((await cli(["replies", "--unacted"], { fetch: f })).code, 0);
  assert.equal((await cli(["replies"], { fetch: f })).code, 0);
  assert.deepEqual(paths, ["/api/replies?acted=false&limit=500", "/api/replies?handled=false"]);
  const capped = /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => new Response(JSON.stringify({ replies: [{ id: "r" }], total: 3 }), { status: 200, headers: { "content-type": "application/json" } })));
  const shown = await cli(["replies", "--unacted"], { fetch: capped });
  assert.match(shown.stderr, /newest 1 of 3 answers/);
  assert.throws(() => parseArgs(["board", "--unacted"]), usage("unknown option --unacted"));
});

test("chat ls and chat send go through the chat runner", async () => {
  /** @type {unknown[][]} */
  const calls = [];
  const rows = [{ name: "duel-trio", session: "duel-trio", status: "running", state: "alive", provider: "claude", worktree: path.join(os.tmpdir(), "duel-trio") }];
  const runner = {
    context: (/** @type {any} */ opts) => {
      calls.push(["context", opts.env === ENV]);
      return { ctx: 1 };
    },
    ps: (/** @type {any} */ ctx) => {
      calls.push(["ps", ctx]);
      return rows;
    },
    send: (/** @type {any} */ ctx, /** @type {string} */ name, /** @type {string} */ text) => {
      calls.push(["send", ctx, name, text]);
      return { ...rows[0], session: name };
    },
  };
  const fetchFn = /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => assert.fail("chat never calls the server")));
  const listed = await cli(["chat", "ls", "--json"], { runner, fetch: fetchFn });
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), rows);
  assert.deepEqual(calls, [["context", true], ["ps", { ctx: 1 }]]);
  const plain = await cli(["chat", "ls"], { runner, fetch: fetchFn });
  assert.equal(plain.stdout, `duel-trio  alive  claude  ${rows[0].worktree}\n`);

  calls.length = 0;
  const sent = await cli(["chat", "send", "duel-trio", "--text", "run the tests"], { runner, fetch: fetchFn });
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.stdout, "sent to duel-trio\n");
  assert.deepEqual(calls, [["context", true], ["send", { ctx: 1 }, "duel-trio", "run the tests"]]);
  const fromStdin = await cli(["chat", "send", "duel-trio", "--text-file", "-"], { runner, fetch: fetchFn, readStdin: () => "two\nlines\n" });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.deepEqual(calls.at(-1), ["send", { ctx: 1 }, "duel-trio", "two\nlines"]);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rivet-chat-")), "msg.txt");
  fs.writeFileSync(file, "from a file\n");
  assert.equal((await cli(["chat", "send", "duel-trio", "--text-file", file], { runner, fetch: fetchFn })).code, 0);
  assert.deepEqual(calls.at(-1), ["send", { ctx: 1 }, "duel-trio", "from a file"]);
  const blank = await cli(["chat", "send", "duel-trio", "--text-file", "-"], { runner, fetch: fetchFn, readStdin: () => "\n" });
  assert.equal(blank.code, 2);
  const failing = await cli(["chat", "send", "gone", "--text", "hi"], {
    runner: { ...runner, send: () => { throw new Error("rivet-chat: no chat gone"); } },
    fetch: fetchFn,
  });
  assert.equal(failing.code, 1);
  assert.match(failing.stderr, /no chat gone/);
});

/** @param {unknown} [doc] a holds.json in a temp folder, written when given */
function holdsFile(doc) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rivet-holds-")), "holds.json");
  if (doc !== undefined) fs.writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
  return file;
}

const OTHER_HOLD = { pr: 13, reason: "The owner: not yet" };

/** A file that stands in for a video, and the board stub's routes for the owner's holds. */
function clipFile() {
  const clip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rivet-card-")), "after.mp4");
  fs.writeFileSync(clip, "not really a video");
  return clip;
}

/** Two clips that are different videos to the card, and their sha256. */
function twoClips() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-card-"));
  const clip = (/** @type {string} */ name) => {
    const file = path.join(dir, `${name}.mp4`);
    fs.writeFileSync(file, `video ${name}`);
    return { file, sha256: createHash("sha256").update(`video ${name}`).digest("hex"), type: "video/mp4" };
  };
  return { a: clip("a"), b: clip("b") };
}

test("a video card about a PR holds its merge in holds.json before it is posted", async () => {
  const file = holdsFile([OTHER_HOLD]);
  const server = stubServer();
  const clip = clipFile();
  /** @type {string[]} */
  const atPut = [];
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method === "PUT" && String(url).includes("/api/board/needs/")) atPut.push(fs.readFileSync(file, "utf8"));
    return server.fetch(url, init);
  });
  const argv = ["card", "add", "vc-1", "--title", "Menu redesign: crests", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", clip, "--skip-preflight"];
  const r = await cli(argv, { fetch: fetchFn, holdsFile: file });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /rivet: held #41 until the owner's yes on video card vc-1 \(holds\.json\)\n/);
  assert.equal(atPut.length, 1);
  const { write, ...entry } = JSON.parse(atPut[0]).find((/** @type {any} */ h) => h.card === "vc-1");
  assert.match(write, /^[0-9a-f-]{36}$/);
  const video = createHash("sha256").update("not really a video").digest("hex");
  // The write's own entry, pending until it lands.
  assert.deepEqual(entry, { pr: 41, reason: "video card vc-1 waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card vc-1)", card: "vc-1", since: NOW.toISOString(), video, pending: true });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.pending, typeof h.version]), [[13, undefined, "undefined"], [41, undefined, "number"]]);
  // Again, and with --replace: one hold still.
  assert.equal((await cli([...argv, "--replace"], { fetch: fetchFn, holdsFile: file })).code, 0);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [13, 41]);
  const read = await readMergeHolds({ repo: "example-org/example-repo", pr: 41, gh: async (/** @type {string[]} */ args) => JSON.stringify(args[1] === "repos/example-org/example-repo/pulls/41" ? { number: 41, body: "", labels: [] } : []), holdsFile: file, forMerge: false });
  assert.ok(read.holds.some((line) => line.includes("video card vc-1 waits for the owner's yes")), JSON.stringify(read.holds));

  // A card with no video, or about another repo's PR, holds nothing.
  const plain = holdsFile([]);
  assert.equal((await cli(["card", "add", "p", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes"], { fetch: server.fetch, holdsFile: plain })).code, 0);
  const other = await cli(["card", "add", "g", "--title", "Other", "--ask", "Keep it?", "--pr", "5", "--repo", "example-org/other-repo", "--option", "Yes", "--after", clip, "--skip-preflight"], { fetch: server.fetch, holdsFile: plain });
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stderr, /card g is about example-org\/other-repo#5: holds\.json holds only example-org\/example-repo PRs/);
  assert.deepEqual(readHolds(plain).holds, []);
});

test("a video card whose hold cannot be written is not posted; a refused post takes its new hold back, an unsure one keeps it", async () => {
  const server = stubServer();
  const clip = clipFile();
  const argv = ["card", "add", "vc-2", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", clip, "--skip-preflight"];
  const bad = holdsFile("[{\"pr\": 1}]");
  const refused = await cli(argv, { fetch: server.fetch, holdsFile: bad });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /rivet: the video card's merge hold on #41 could not be written \(.*malformed.*\); nothing posted\n/);
  assert.equal(server.state.calls.filter((c) => c.path.startsWith("/api/board/needs/")).length, 0);

  /** @param {() => Response} answer */
  const putting = (answer) => /** @type {typeof fetch} */ (async (url, init) =>
    init?.method === "PUT" && String(url).includes("/api/board/needs/") ? answer() : server.fetch(url, init));
  const other = { pr: 41, reason: "video card vc-3 waits", card: "vc-3", since: NOW.toISOString() };
  const file = holdsFile([other]);
  const failed = await cli(argv, { fetch: putting(() => new Response(JSON.stringify({ error: "bad card" }), { status: 400 })), holdsFile: file });
  assert.equal(failed.code, 1);
  // Its own new hold goes; another card's stays.
  assert.deepEqual(readHolds(file).holds.map((h) => h.card), ["vc-3"]);
  assert.doesNotMatch(failed.stderr, /is kept/);

  // A refused duplicate add: the card that is up keeps its hold on the video it shows, the add's own goes, and the
  // owner's yes on that card releases what is left.
  const { a: shown, b: brought } = twoClips();
  const live = { pr: 41, reason: "video card vc-2 waits", card: "vc-2", since: NOW.toISOString(), video: shown.sha256, version: 3, write: "w-first" };
  const dup = holdsFile([live]);
  const again = await cli([...argv.slice(0, -3), "--after", brought.file, "--skip-preflight"], { fetch: putting(() => new Response(JSON.stringify({ error: "card vc-2 already exists" }), { status: 409 })), holdsFile: dup });
  assert.equal(again.code, 1);
  assert.doesNotMatch(again.stderr, /is kept/);
  assert.deepEqual(readHolds(dup).holds, [live]);
  assert.deepEqual(releaseForYes({ itemId: "vc-2", at: new Date(NOW.getTime() + 1_000).toISOString(), decision: "approve", item: { pr: 41, videoSha: shown.sha256, passkey: true } }, { file: dup }).released, [41]);
  assert.deepEqual(readHolds(dup).holds, []);

  // A server error, a lost answer: the card may be up, so the hold stays.
  for (const answer of [
    () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
    () => new Response("not json", { status: 200 }),
    () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
  ]) {
    const unsure = holdsFile([other]);
    const r = await cli(argv, { fetch: putting(answer), holdsFile: unsure });
    assert.equal(r.code, 1);
    assert.deepEqual(readHolds(unsure).holds.map((h) => h.card), ["vc-3", "vc-2"]);
    assert.match(r.stderr, /rivet: the merge hold on #41 is kept, as card vc-2 may be up; if it is not: rivet unhold --card vc-2\n/);
  }
});

test("an edit that puts a PR on a video card holds it, and a new video re-stamps the hold", async () => {
  const server = stubServer();
  const clip = clipFile();
  const file = holdsFile([]);
  const added = await cli(["card", "add", "vc-4", "--title", "Theme refresh", "--ask", "Keep it?","--option", "Yes, keep it", "--after", clip, "--skip-preflight"], { fetch: server.fetch, holdsFile: file });
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual(readHolds(file).holds, []);
  const edited = await cli(["card", "edit", "vc-4", "--pr", "41"], { fetch: server.fetch, holdsFile: file });
  assert.equal(edited.code, 0, edited.stderr);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card, h.since]), [[41, "vc-4", NOW.toISOString()]]);

  const later = new Date(NOW.getTime() + 60_000);
  const revideo = await cli(["card", "edit", "vc-4", "--after", clip, "--skip-preflight"], { fetch: server.fetch, holdsFile: file, now: () => later });
  assert.equal(revideo.code, 0, revideo.stderr);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card, h.since]), [[41, "vc-4", later.toISOString()]]);
  // A text edit leaves the stamp.
  assert.equal((await cli(["card", "edit", "vc-4", "--title", "Theme refresh 2"], { fetch: server.fetch, holdsFile: file, now: () => new Date(later.getTime() + 60_000) })).code, 0);
  assert.equal(readHolds(file).holds[0].since, later.toISOString());
});

test("an edit that makes a news video card a question holds its PR before the PATCH and settles at its version; a refused one takes it back, and new options on a question place nothing", async () => {
  const { a } = twoClips();
  /** @param {any[]} holds */
  const brief = (holds) => holds.map((h) => ({ pr: h.pr, card: h.card, video: h.video, ...(h.pending ? { pending: true } : {}), ...(h.version !== undefined ? { version: h.version } : {}) }));
  const argv = ["card", "edit", "vc-news", "--kind", "decision", "--option", "Yes, keep it", "--option", "No"];
  // The last is a Got it card that carries a "Send to the owner" option beside it: it asks nothing all the same.
  for (const stored of [
    { kind: "decision", options: [{ label: "Got it" }] },
    { kind: "update" },
    { kind: "decision", options: [{ label: "Got it" }, { label: "Send to the owner", short: "Send to the owner" }] },
  ]) {
    /**
     * A board at version 4 holding the news card, and the holds file as each PATCH arrived. `answer` may land the PATCH first.
     * @param {((land: () => Promise<Response>) => Response | Promise<Response>) | undefined} [answer]
     */
    const posted = (answer) => {
      const server = stubServer();
      server.state.version = 4;
      server.state.board.needs.push({ id: "vc-news", title: "Theme refresh", ask: "The new reel is up", pr: 41, media: { kind: "video", after: { sha256: a.sha256, type: a.type } }, ...stored });
      const file = holdsFile([]);
      /** @type {any[][]} */
      const atPatch = [];
      const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
        if (init?.method !== "PATCH") return server.fetch(url, init);
        atPatch.push(brief(readHolds(file).holds));
        return answer ? answer(() => server.fetch(url, init)) : server.fetch(url, init);
      });
      return { file, atPatch, fetch: fetchFn };
    };
    const pending = [{ pr: 41, card: "vc-news", video: a.sha256, pending: true }];

    const up = posted();
    const r = await cli(argv, { fetch: up.fetch, holdsFile: up.file });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(up.atPatch, [pending]);
    assert.deepEqual(brief(readHolds(up.file).holds), [{ pr: 41, card: "vc-news", video: a.sha256, version: 5 }]);
    assert.match(r.stderr, /rivet: held #41 until the owner's yes on video card vc-news \(holds\.json\)\n/);
    // Other choices on what is now a question: nothing new, after the owner's yes too.
    assert.deepEqual(releaseForYes({ itemId: "vc-news", at: new Date(NOW.getTime() + 1_000).toISOString(), decision: "approve", item: { pr: 41, videoSha: a.sha256, passkey: true } }, { file: up.file }).released, [41]);
    const reworded = await cli(["card", "edit", "vc-news", "--option", "Yes, ship it", "--option", "Not yet"], { fetch: up.fetch, holdsFile: up.file });
    assert.equal(reworded.code, 0, reworded.stderr);
    assert.deepEqual(up.atPatch, [pending, []]);
    assert.deepEqual(readHolds(up.file).holds, []);

    const no = posted(() => new Response(JSON.stringify({ error: "bad card" }), { status: 400 }));
    assert.equal((await cli(argv, { fetch: no.fetch, holdsFile: no.file })).code, 1);
    assert.deepEqual(no.atPatch, [pending]);
    assert.deepEqual(readHolds(no.file).holds, []);

    // A lost answer: the card may be a question now, so the hold stays. The board read after it still shows the news
    // card, which is not this write's card, so the entry stays pending.
    const down = () => new Response(JSON.stringify({ error: "down" }), { status: 503 });
    const lost = posted(down);
    const unsure = await cli(argv, { fetch: lost.fetch, holdsFile: lost.file });
    assert.equal(unsure.code, 1);
    assert.match(unsure.stderr, /rivet: the merge hold on #41 is kept, as card vc-news may be up; if it is not: rivet unhold --card vc-news\n/);
    assert.deepEqual(brief(readHolds(lost.file).holds), pending);
    // The write landed with its answer lost: the board shows the question, so the entry settles as of that read.
    const landed = posted(async (land) => {
      await land();
      return down();
    });
    assert.equal((await cli(argv, { fetch: landed.fetch, holdsFile: landed.file })).code, 1);
    assert.deepEqual(brief(readHolds(landed.file).holds), [{ pr: 41, card: "vc-news", video: a.sha256, version: 5 }]);
  }
});

test("a yes to the old video keeps the hold, whether the bridge takes it during the new video's write or after; a yes on the new one releases it", async () => {
  const { a, b } = twoClips();
  for (const during of [true, false]) {
    const server = stubServer();
    const file = holdsFile([]);
    assert.equal((await cli(["card", "add", "vc-5", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
    const later = new Date(NOW.getTime() + 60_000);
    const old = { itemId: "vc-5", at: new Date(later.getTime() + 500).toISOString(), decision: "approve", item: { pr: 41, videoSha: a.sha256, passkey: true } };
    const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
      if (during && init?.method === "PATCH") assert.deepEqual(releaseForYes(old, { file }).released, []);
      return server.fetch(url, init);
    });
    const r = await cli(["card", "edit", "vc-5", "--after", b.file, "--skip-preflight"], { fetch: fetchFn, holdsFile: file, now: () => later });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(releaseForYes(old, { file }), { released: [], kept: [{ pr: 41, card: "vc-5", why: "video" }] });
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.since, h.video]), [[41, later.toISOString(), b.sha256]]);
    assert.deepEqual(releaseForYes({ ...old, item: { pr: 41, videoSha: b.sha256, passkey: true } }, { file }).released, [41]);
  }
});

test("a before-only video edit: a yes to the old video taken during the write is undone once the write lands", async () => {
  const { a, b } = twoClips();
  const server = stubServer();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "vc-6", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  let t = NOW.getTime() + 60_000;
  const now = () => new Date((t += 1000));
  const old = { itemId: "vc-6", at: new Date(NOW.getTime() + 61_500).toISOString(), decision: "approve", item: { pr: 41, videoSha: a.sha256, passkey: true } };
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method === "PATCH") releaseForYes(old, { file });
    return server.fetch(url, init);
  });
  const r = await cli(["card", "edit", "vc-6", "--before", b.file, "--skip-preflight"], { fetch: fetchFn, holdsFile: file, now });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "vc-6"]]);
  assert.deepEqual(releaseForYes(old, { file }).released, []);
});

test("a before-only video edit whose answer is lost: the hold is placed again as if it landed, so a queued stale yes keeps it", async () => {
  const { a, b } = twoClips();
  const server = stubServer();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "vc-8", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  let t = NOW.getTime() + 60_000;
  const now = () => new Date((t += 1000));
  const old = { itemId: "vc-8", at: new Date(NOW.getTime() + 61_500).toISOString(), decision: "approve", item: { pr: 41, videoSha: a.sha256, passkey: true } };
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method !== "PATCH") return server.fetch(url, init);
    releaseForYes(old, { file });
    await server.fetch(url, init);
    throw new TypeError("fetch failed");
  });
  const r = await cli(["card", "edit", "vc-8", "--before", b.file, "--skip-preflight"], { fetch: fetchFn, holdsFile: file, now });
  assert.notEqual(r.code, 0);
  assert.deepEqual(releaseForYes(old, { file }).released, []);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "vc-8"]]);
});

test("a new-video edit that landed with its answer lost: the board is read once, and his yes to the new video leaves no hold on the old one", async () => {
  const { a, b } = twoClips();
  for (const boardUp of [true, false]) {
    const server = stubServer();
    const file = holdsFile([]);
    assert.equal((await cli(["card", "add", "vc-l", "--title", "Theme refresh", "--ask", "Keep it?", "--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
    let patched = false;
    let reads = 0;
    const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method === "PATCH") {
        await server.fetch(url, init);
        patched = true;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (patched && new URL(String(url)).pathname === "/api/board") {
        reads += 1;
        if (!boardUp) return new Response("{}", { status: 503 });
      }
      return server.fetch(url, init);
    });
    const r = await cli(["card", "edit", "vc-l", "--after", b.file, "--skip-preflight"], { fetch: fetchFn, holdsFile: file });
    assert.equal(r.code, 1);
    assert.equal(reads, 1);
    // Read: the write is known to have landed, so the old video's entry went with it. Not read: both hold, as before.
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video === b.sha256, h.pending]), boardUp ? [[41, true, undefined]] : [[41, false, undefined], [41, true, true]]);
    const yes = releaseForYes({ itemId: "vc-l", at: new Date(NOW.getTime() + 60_000).toISOString(), decision: "approve", item: { pr: 41, videoSha: b.sha256, passkey: true } }, { file });
    assert.deepEqual(yes.released, boardUp ? [41] : []);
    assert.deepEqual(readHolds(file).holds.length, boardUp ? 0 : 1, "an unread board leaves the old entry for `rivet unhold --card`");
  }
});

test("the hold placed again after the write is this write's: a same-id writer's refusal meanwhile leaves it", async () => {
  const { a, b } = twoClips();
  const server = stubServer();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "vc-9", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method === "PATCH") {
      // A yes cleared the hold, and a same-id writer placed its own before its refusal comes back.
      dropCardHold("vc-9", { file });
      holdForCard({ id: "vc-9", pr: 41, media: { after: { sha256: b.sha256, type: "video/mp4" } } }, { file, write: "w-y" });
    }
    return server.fetch(url, init);
  });
  assert.equal((await cli(["card", "edit", "vc-9", "--after", b.file, "--skip-preflight"], { fetch: fetchFn, holdsFile: file })).code, 0);
  assert.deepEqual(dropCardHold("vc-9", { file, prs: [41], write: "w-y" }), []);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "vc-9"]]);
});

test("a reused card id: a yes to the revision about the new PR and video releases that PR only", async () => {
  const { a, b } = twoClips();
  const server = stubServer();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "vid", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  const r = await cli(["card", "add", "vid", "--replace", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "50", "--option", "Yes, keep it", "--after", b.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file });
  assert.equal(r.code, 0, r.stderr);
  const yes = releaseForYes({ itemId: "vid", at: new Date(NOW.getTime() + 1_000).toISOString(), decision: "approve", item: { pr: 50, videoSha: b.sha256, passkey: true } }, { file });
  assert.deepEqual(yes, { released: [50], kept: [{ pr: 41, card: "vid", why: "unnamed" }] });
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [41]);
});

test("a --pr edit: a yes to the revision before it keeps the new PR's hold", async () => {
  const { a } = twoClips();
  const server = stubServer();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "vc-7", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  assert.equal((await cli(["card", "edit", "vc-7", "--pr", "50"], { fetch: server.fetch, holdsFile: file })).code, 0);
  const before = releaseForYes({ itemId: "vc-7", at: new Date(NOW.getTime() + 1_000).toISOString(), decision: "approve", item: { pr: 41, videoSha: a.sha256, passkey: true } }, { file });
  assert.deepEqual(before.kept, [{ pr: 50, card: "vc-7", why: "unnamed" }]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [50]);
});

test("the owner's yes taken before the CLI hears the write landed is not held over again; a yes to another video is", async () => {
  const { a, b } = twoClips();
  const argv = (/** @type {string} */ id) => ["card", "add", id, "--title", "Theme refresh", "--ask", "Keep it?", "--pr", "41", "--option", "Yes, keep it", "--after", a.file, "--skip-preflight"];
  const at = new Date(NOW.getTime() + 1_000).toISOString();
  for (const lost of [false, true]) {
    for (const [video, left] of /** @type {[string, number[]][]} */ ([[a.sha256, []], [b.sha256, [41]]])) {
      const server = stubServer();
      const file = holdsFile([]);
      const id = `vc-y${lost ? 1 : 0}`;
      const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
        if (init?.method !== "PUT" || !String(url).includes("/api/board/needs/")) return server.fetch(url, init);
        const res = await server.fetch(url, init);
        // The card is up, and the bridge takes the answer before the CLI reads the response.
        releaseForYes({ itemId: id, at, decision: "approve", item: { pr: 41, videoSha: video, passkey: true } }, { file });
        if (lost) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        return res;
      });
      const r = await cli(argv(id), { fetch: fetchFn, holdsFile: file });
      assert.equal(r.code, lost ? 1 : 0, r.stderr);
      assert.deepEqual(readHolds(file).holds.map((h) => h.pr), left, `lost ${lost}, yes to ${video === a.sha256 ? "this video" : "another"}`);
      if (!lost && !left.length) assert.match(r.stderr, /rivet: #41 is not held again: the owner's yes on video card vc-y0 came while it was posted\n/);
      if (!lost && !left.length) assert.doesNotMatch(r.stderr, /held #41 until/);
    }
  }
});

test("a refused writer takes back only the hold that is still its own: a same-id writer that took it meanwhile keeps it", async () => {
  const server = stubServer();
  const clip = clipFile();
  const file = holdsFile([]);
  const later = new Date(NOW.getTime() + 1_000);
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method !== "PUT" || !String(url).includes("/api/board/needs/")) return server.fetch(url, init);
    // Writer B posts vc-6 with a new video while A's write is on its way, and re-stamps A's hold.
    holdForCard({ id: "vc-6", pr: 41, media: { kind: "video", after: { sha256: "a".repeat(64), type: "video/mp4" } } }, { file, now: later, restamp: true, write: "w-b" });
    return new Response(JSON.stringify({ error: "bad card" }), { status: 400 });
  });
  const a = await cli(["card", "add", "vc-6", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", clip, "--skip-preflight"], { fetch: fetchFn, holdsFile: file });
  assert.equal(a.code, 1);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card, h.since]), [[41, "vc-6", later.toISOString()]]);
});

test("a same-id --pr edit with no new video, made during a refused writer's delayed answer, keeps its hold", async () => {
  const server = stubServer();
  const clip = clipFile();
  const file = holdsFile([]);
  assert.equal((await cli(["card", "add", "v", "--title", "Theme refresh", "--ask", "Keep it?","--option", "Yes, keep it", "--after", clip, "--skip-preflight"], { fetch: server.fetch, holdsFile: file })).code, 0);
  assert.deepEqual(readHolds(file).holds, []);
  /** @type {{ code: number, stderr: string } | undefined} */
  let b;
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => {
    if (init?.method !== "PUT" || !String(url).includes("/api/board/needs/")) return server.fetch(url, init);
    // Writer B edits v's PR while A's answer is on its way; then A is refused.
    b = await cli(["card", "edit", "v", "--pr", "41"], { fetch: server.fetch, holdsFile: file });
    return new Response(JSON.stringify({ error: "media unavailable" }), { status: 422 });
  });
  const a = await cli(["card", "add", "v", "--replace", "--title", "Theme refresh", "--ask", "Keep it?","--pr", "41", "--option", "Yes, keep it", "--after", clip, "--skip-preflight"], { fetch: fetchFn, holdsFile: file });
  assert.equal(a.code, 1);
  assert.equal(b?.code, 0, b?.stderr);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "v"]]);
});

/** The CLI with the owner's holds on the board stub and no GitHub: the steps after holds.json fail and say so. */
function holdDeps(/** @type {string} */ file) {
  const server = stubServer();
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) =>
    String(url).includes("/api/ops/holds/") ? new Response(JSON.stringify({ added: true, removed: 1 }), { status: 200 }) : server.fetch(url, init));
  return { fetch: fetchFn, holdsFile: file };
}

test("rivet hold places its own entry beside a video card's hold, and that card's yes leaves it", async () => {
  const card = { pr: 12, reason: "video card vc-1 waits", card: "vc-1", since: NOW.toISOString() };
  const file = holdsFile([card]);
  const r = await cli(["hold", "12", "--reason", "not until the review", "--repo", "example-org/example-repo"], holdDeps(file));
  assert.match(r.stdout, /^holds\.json: merge hold on #12 added\n/);
  assert.deepEqual(readHolds(file).holds, [card, { pr: 12, reason: "not until the review" }]);
  assert.deepEqual(releaseForYes({ itemId: "vc-1", at: new Date(NOW.getTime() + 1_000).toISOString(), decision: "approve", item: { pr: 12, passkey: true } }, { file }).released, [12]);
  assert.deepEqual(readHolds(file).holds, [{ pr: 12, reason: "not until the review" }]);
});

test("plain unhold leaves a video card's merge hold and names it", async () => {
  const card = { pr: 12, reason: "video card v1 waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card v1)", card: "v1", since: NOW.toISOString() };
  const file = holdsFile([{ pr: 12, reason: "x" }, card, { ...card, pr: 13 }]);
  const r = await cli(["unhold", "12", "--repo", "example-org/example-repo"], holdDeps(file));
  assert.deepEqual(readHolds(file).holds, [card, { ...card, pr: 13 }]);
  assert.match(r.stdout, /^holds\.json: removed merge hold on #12\nholds\.json: left video card v1's merge hold on #12 \(rivet unhold --card v1\)\n/);
  const again = await cli(["unhold", "12", "--repo", "example-org/example-repo"], holdDeps(file));
  assert.match(again.stdout, /^holds\.json: left video card v1's merge hold on #12 \(rivet unhold --card v1\)\n/);
});

test("unhold --card drops only that card's holds.json entries, and touches neither the server nor GitHub", async () => {
  assert.deepEqual(parseArgs(["unhold", "--card", "vc-1"]).fields.card, "vc-1");
  assert.deepEqual(parseArgs(["unhold", "--card", "vc-1", "41"]).args, ["41"]);
  assert.throws(() => parseArgs(["unhold", "--card", "vc 1"]), usage("--card is a card id"));
  assert.throws(() => parseArgs(["unhold", "--card", "vc-1", "41", "42"]), usage("at most one PR number with --card"));
  assert.throws(() => parseArgs(["unhold", "--card", "vc-1", "#41"]), usage("the PR is its number"));
  assert.throws(() => parseArgs(["unhold", "--card", "vc-1", "--reason", "ok"]), usage("unhold --card takes no --reason"));
  assert.throws(() => parseArgs(["unhold", "--card", "vc-1", "--repo", "example-org/example-repo"]), usage("unhold --card takes no --repo"));
  assert.throws(() => parseArgs(["hold", "41", "--reason", "x", "--card", "vc-1"]), usage("--card"));

  const since = NOW.toISOString();
  const owner = { pr: 41, reason: "The owner: not until the review" };
  const other = { pr: 41, reason: "video card vc-2 waits", card: "vc-2", since };
  const file = holdsFile([OTHER_HOLD, owner, { pr: 41, reason: "video card vc-1 waits", card: "vc-1", since }, other, { pr: 42, reason: "video card vc-1 waits", card: "vc-1", since }]);
  const untouched = { exec: async () => assert.fail("no gh"), fetch: async () => assert.fail("no server"), holdsFile: file };
  const one = await cli(["unhold", "--card", "vc-1", "41"], untouched);
  assert.equal(one.code, 0, one.stderr);
  assert.equal(one.stdout, "holds.json: removed video card vc-1's merge hold on #41\n");
  const rest = await cli(["unhold", "--card", "vc-1"], untouched);
  assert.equal(rest.stdout, "holds.json: removed video card vc-1's merge hold on #42\n");
  assert.deepEqual(readHolds(file).holds, [OTHER_HOLD, owner, other]);
  const none = await cli(["unhold", "--card", "vc-1"], untouched);
  assert.equal(none.code, 0);
  assert.equal(none.stdout, "holds.json: no merge hold of video card vc-1\n");
});

test("card add prints the card checker's warnings, and its refusal whole", async () => {
  const server = stubServer();
  const long = `card checker: card cam-pick: 3 options but 1 still; put every option's picture on the card (one --still each); card cam-pick: 2 private links, which the card would show cut as https:[redacted]; send them to the owner in one email to himself, then add an email button (rivet card add … --email-button "<subject>")`;
  let refuse = true;
  /** @type {typeof fetch} */
  const fetchFn = async (url, init) => {
    const method = init?.method ?? "GET";
    if (String(url).includes("/api/board/needs/") && (method === "PUT" || method === "PATCH")) {
      if (refuse) return new Response(JSON.stringify({ error: long }), { status: 422, headers: { "content-type": "application/json" } });
      const res = await server.fetch(url, init);
      return new Response(JSON.stringify({ ...(await res.json()), warnings: ["card cam-pick: the title has 13 words (at most 12); keep each item to a heading and at most 3 short bullets (detail goes in the saved file)"] }), { status: res.status });
    }
    return server.fetch(url, init);
  };
  const refused = await cli(["card", "add", "cam-pick", "--title", "Camera", "--ask", "Which?"], { fetch: fetchFn });
  assert.equal(refused.code, 1);
  assert.ok(refused.stderr.includes(`rivet: http 422: ${long}\n`), refused.stderr);
  refuse = false;
  const added = await cli(["card", "add", "cam-pick", "--title", "Camera", "--ask", "Which?"], { fetch: fetchFn });
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, "added card cam-pick, version 1\n");
  assert.match(added.stderr, /^rivet: card checker warning: card cam-pick: the title has 13 words \(at most 12\);/m);
  const edited = await cli(["card", "edit", "cam-pick", "--title", "Camera two"], { fetch: fetchFn });
  assert.equal(edited.code, 0, edited.stderr);
  assert.match(edited.stderr, /^rivet: card checker warning: card cam-pick: the title has 13 words/m);
});

test("card add and edit refuse fields a card does not have, an ask that is only an ask's id and a missing description, before any call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-fields-"));
  const write = (/** @type {any} */ card) => {
    const file = path.join(dir, "card.json");
    fs.writeFileSync(file, JSON.stringify(card));
    return file;
  };
  const server = stubServer();
  const add = (/** @type {any} */ card, /** @type {string[]} */ ...flags) => cli(["card", "add", "looks", "--json", write(card), ...flags], { fetch: server.fetch });
  const looks = { kind: "choice", title: "Looks", options: [{ label: "Calm" }, { label: "Bold" }] };
  for (const [card, what] of /** @type {[any, RegExp][]} */ ([
    [{ ...looks, ask: "Which?", heading: "Looks" }, /^rivet: card looks: a card has no field heading: put it in the ask text \(--ask or --ask-file\), bullets as lines starting "- "\n$/],
    [{ ...looks, ask: "Which?", bullets: ["one"] }, /a card has no field bullets: .*lines starting "- "/],
    [{ ...looks, ask: "Which?", options: [{ label: "Calm", image: "/tmp/a.png" }] }, /option 1 has no field image: put each picture on the card with --still <file>/],
    [{ ...looks, ask: "a-14" }, /the ask text is only an ask's id: name the ask with --ask-id a-N/],
    [{ ...looks, ask: "a-14 (option B)" }, /only an ask's id/],
    [looks, /a choice card needs a description: say in --ask/],
  ])) {
    const refused = await add(card);
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, what);
  }
  const bare = await cli(["card", "add", "looks", "--title", "Ship it?"], { fetch: server.fetch });
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /a decision card needs a description/);
  assert.deepEqual(server.state.calls, []);

  const added = await add(looks, "--ask", "Which?\n- Calm\n- Bold", "--ask-id", "a-14");
  assert.equal(added.code, 0, added.stderr);

  // A card stored with the old fields: an edit of something else and --unset heading go through, a new one does not.
  server.state.board.needs.push({ ...looks, id: "old", heading: "Looks", bullets: ["one"], ask: "a-14", since: NOW.toISOString() });
  const old = () => server.state.board.needs.find((/** @type {any} */ need) => need.id === "old");
  const edit = (/** @type {string[]} */ ...flags) => cli(["card", "edit", "old", ...flags], { fetch: server.fetch });
  assert.equal((await edit("--title", "Looks, again")).code, 0);
  // Its own JSON sent back with only the title changed, by edit and by add --replace.
  const { id: _id, since: _since, ...asStored } = old();
  assert.equal((await edit("--json", write({ ...asStored, title: "Looks, twice" }))).code, 0);
  assert.equal((await cli(["card", "add", "old", "--replace", "--json", write(asStored)], { fetch: server.fetch })).code, 0);
  assert.equal((await edit("--unset", "heading", "--unset", "bullets")).code, 0);
  assert.equal(old().title, "Looks, again");
  assert.ok(!("heading" in old()) && !("bullets" in old()));
  const before = JSON.stringify(old());
  for (const refused of [await edit("--json", write({ heading: "Again" })), await edit("--ask", "a-14 b")]) {
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, /^rivet: card old: /);
  }
  assert.equal(JSON.stringify(old()), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("card add and edit refuse text the redactor would change, by field, line and rule, before anything is sent", async () => {
  const server = stubServer();
  const token = `ghp_${"A1b2".repeat(9)}`;
  const refusal = (/** @type {string} */ found) =>
    `rivet: refused, nothing was sent: the redactor would take this out (a key, token, password, escape code or hidden line), and the board would show [redacted] there. Take it out and send it again:\n  ${found}\n`;

  const refused = await cli(["card", "add", "deploy-key", "--title", "Deploy key", "--ask", `Use this one?\n${token}`, "--option", "Yes"], { fetch: server.fetch });
  assert.equal(refused.code, 1);
  assert.equal(refused.stderr, refusal("--ask: line 2 (github token)"));
  assert.equal(refused.stdout, "");
  assert.deepEqual(server.state.calls, []);

  // A home folder shows as ~ on the board, which loses nothing: the card goes as written.
  const ask = `The log is at ${os.homedir()}/x.log`;
  const added = await cli(["card", "add", "deploy-key", "--title", "Deploy key", "--ask", ask, "--option", "Yes"], { fetch: server.fetch });
  assert.doesNotMatch(added.stderr, /refused|redact/);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(server.state.board.needs[0].ask, ask);

  const calls = server.state.calls.length;
  const edited = await cli(["card", "edit", "deploy-key", "--option", "Yes", "--detail", "DB_PASSWORD=hunter2hunter2", "--why", "Acme™ ships"], { fetch: server.fetch });
  assert.equal(edited.code, 1);
  assert.equal(
    edited.stderr,
    refusal("--option 1 detail: line 1 (a value named as a secret)\n  --why: line 1 (the whole line would be hidden: a look-alike form such as ™ or ² does that, write TM or 2)"),
  );
  assert.equal(server.state.calls.length, calls);
  assert.equal(server.state.board.needs[0].ask, ask);
  for (const { stderr } of [refused, edited]) assert.doesNotMatch(stderr, /A1b2|ghp_|hunter|Acme/);

  const noted = await cli(["card", "edit", "deploy-key", "--ask", `The build ${"a1b2c3d4".repeat(8)} is up`], { fetch: server.fetch });
  assert.equal(noted.stderr, "rivet: note: --ask: line 1 holds a long token-shaped value; the board shows [redacted] in its place\n");
  assert.equal(noted.code, 0);
  assert.equal(server.state.board.needs[0].ask, `The build ${"a1b2c3d4".repeat(8)} is up`);

  // A proof line and a sound clip's name are the card's text too, and a password in a URL is no long id.
  const before = server.state.calls.length;
  const held = await cli(["card", "edit", "deploy-key", "--holding", "CI green", "--holding", `db ${["postgres:", "", "app:Hunter2pwHunter2pw"].join("/")}@db.internal/app`], { fetch: server.fetch });
  assert.equal(held.stderr, refusal("--holding 2: line 1 (a secret-shaped value)"));
  const clip = await cli(["card", "edit", "deploy-key", "--audio", "/nowhere/a.mp3", "--label", token], { fetch: server.fetch });
  assert.equal(clip.stderr, refusal("--label 1: line 1 (github token)"));
  const oneWord = await cli(["card", "edit", "deploy-key", "--title", "Acme™"], { fetch: server.fetch });
  assert.equal(oneWord.stderr, refusal("--title: line 1 (the whole line would be hidden: a look-alike form such as ™ or ² does that, write TM or 2)"));
  for (const { code } of [held, clip, oneWord]) assert.equal(code, 1);
  assert.equal(server.state.calls.length, before);
});

test("--email-button adds a button opening the email of that subject", async () => {
  const server = stubServer();
  const added = await cli(["card", "add", "lab-links", "--title", "Lab links", "--ask", "Which?", "--email-button", 'Lab "links" & keys'], { fetch: server.fetch });
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual(server.state.board.needs[0].links, [{ label: "Open the email", url: `https://mail.google.com/mail/#search/${encodeURIComponent('subject:"Lab "links" & keys"')}` }]);
  await assert.rejects(async () => parseArgs(["card", "add", "x", "--email-button", " "]), usage("--email-button takes the email's subject"));
});
