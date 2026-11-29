import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { releaseForYes } from "../lib/card-holds.mjs";
import { HOLDS_FILE, readHolds } from "../lib/holds-file.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "push-board.mjs");
const TOKEN = "cd".repeat(32);
// The main repository is the first of RIVET_REPOS, read on each call: here and in the push-board each test starts.
process.env.RIVET_REPOS = "example-org/example-repo,example-org/other-repo";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const video = (/** @type {string} */ sha) => ({ kind: "video", after: { sha256: sha, type: "video/mp4" } });
/** @param {string} id @param {number} pr @param {string} [sha] @param {Record<string, unknown>} [more] */
const card = (id, pr, sha = SHA_A, more = {}) => ({ id, kind: "decision", title: id, pr, media: video(sha), ...more });
const reason = (/** @type {string} */ id) => `video card ${id} waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card ${id})`;

/**
 * The server's board. Each PUT takes the next of `puts`: a status to answer with (a 409 after another writer's write),
 * `lands` to store the board all the same, `drop` to close the connection with no answer; with none left it stores the
 * board and answers with the new version. `atPut` is the holds file as each PUT arrived, `calls` every board request;
 * `onPut` runs once the board is stored, before the answer goes back.
 * @type {{ version: number, board: any, puts: { status?: number, lands?: boolean, drop?: boolean }[], holds: string, atPut: any[][], calls: string[], onPut?: () => void }}
 */
const stub = { version: 6, board: null, puts: [], holds: "", atPut: [], calls: [] };
function holdsNow() {
  try {
    return readHolds(stub.holds).holds;
  } catch {
    return [];
  }
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${TOKEN}` || req.url !== "/api/board") return res.writeHead(404).end("{}");
    stub.calls.push(String(req.method));
    if (req.method === "GET") return res.end(JSON.stringify({ version: stub.version, updatedAt: null, board: stub.board }));
    stub.atPut.push(holdsNow());
    const next = stub.puts.shift();
    const ifMatch = req.headers["if-match"];
    if (!next && ifMatch !== undefined && ifMatch !== String(stub.version)) return res.writeHead(409).end('{"error":"stale"}');
    if (!next || next.lands) stub.board = JSON.parse(body);
    if (!next || next.lands || next.status === 409) stub.version++;
    if (next?.drop) return req.socket.destroy();
    if (next) return res.writeHead(/** @type {number} */ (next.status)).end('{"error":"no"}');
    stub.onPut?.();
    res.end(JSON.stringify({ version: stub.version }));
  });
});
let origin = "";
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
after(() => server.close());

/**
 * A fresh home with a board.json of `needs`, the server holding `board` at version 6, and the holds file where
 * push-board keeps it under that home (holding `holds` when given). The real one is never read.
 * @param {import("node:test").TestContext} t @param {any[]} needs @param {any} board @param {unknown[]} [holds]
 */
function setup(t, needs, board, holds) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "push-holds-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "board.json");
  fs.writeFileSync(file, JSON.stringify({ updatedAt: "2026-11-28T00:00:00Z", needs, coming: [], chats: [] }));
  const holdsFile = path.join(home, path.relative(os.homedir(), HOLDS_FILE));
  if (holds) {
    fs.mkdirSync(path.dirname(holdsFile), { recursive: true });
    fs.writeFileSync(holdsFile, JSON.stringify(holds));
  }
  Object.assign(stub, { version: 6, board, puts: [], holds: holdsFile, atPut: [], calls: [], onPut: undefined });
  /** More of the child's environment, set by a test before it pushes. @type {Record<string, string>} */
  const env = {};
  /** @param {string[]} flags @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
  const push = (...flags) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [SCRIPT, file, ...flags],
        { env: { PATH: process.env.PATH, HOME: home, RIVET_URL: origin, RIVET_BRIDGE_DEV: "1", RIVET_BOARD_TOKEN: TOKEN, RIVET_REPOS: process.env.RIVET_REPOS, ...env }, timeout: 20_000 },
        (err, stdout, stderr) => resolve({ code: err ? Number(/** @type {any} */ (err).code) : 0, stdout, stderr }),
      );
    });
  return { file: holdsFile, home, env, push, holds: () => brief(readHolds(holdsFile).holds) };
}

/** A hold's card, PR, video and where its write stands. @param {any[]} holds */
const brief = (holds) =>
  holds.map(({ pr, card: id, video: sha, pending, version }) => ({ pr, card: id, video: sha, ...(pending ? { pending } : {}), ...(version !== undefined ? { version } : {}) }));

/** @param {string} itemId @param {string} sha @param {Record<string, unknown>} item */
const yes = (itemId, sha, item) => ({ itemId, at: new Date().toISOString(), decision: "approve", item: { ...item, videoSha: sha, passkey: true } });

test("a new video card's PR is held before the board is written, and the hold settles at the version the write returned", async (t) => {
  const s = setup(t, [card("vc-1", 41)], { needs: [] });
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "version 7\n");
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-1", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-1", video: SHA_A, version: 7 }]);
  assert.equal(readHolds(s.file).holds[0]?.reason, reason("vc-1"));
  assert.match(r.stderr, /push-board: held #41 until the owner's yes on video card vc-1 \(holds\.json\)\n/);
});

test("his yes after the push releases the hold, and the card pushed again as it is places nothing", async (t) => {
  const s = setup(t, [card("vc-2", 41)], { needs: [] });
  assert.equal((await s.push()).code, 0);
  assert.deepEqual(releaseForYes(yes("vc-2", SHA_A, { pr: 41 }), { file: s.file }), { released: [41], kept: [] });
  assert.deepEqual(s.holds(), []);
  // The server's keys come in another order than the file's.
  stub.board.needs = [{ media: { after: { type: "video/mp4", sha256: SHA_A }, kind: "video" }, pr: 41, title: "vc-2", kind: "decision", id: "vc-2", rev: "r1" }];
  stub.atPut = [];
  const again = await s.push();
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(stub.atPut, [[]]);
  assert.deepEqual(s.holds(), []);
  assert.doesNotMatch(again.stderr, /held/);
});

test("a changed video holds under its own write beside the entry the board's video has, and takes it when it lands", async (t) => {
  const older = { pr: 41, reason: reason("vc-3"), card: "vc-3", since: "2026-11-27T00:00:00.000Z", video: SHA_A };
  const s = setup(t, [card("vc-3", 41, SHA_B)], { needs: [card("vc-3", 41)] }, [older]);
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stub.atPut.map(brief), [
    [
      { pr: 41, card: "vc-3", video: SHA_A },
      { pr: 41, card: "vc-3", video: SHA_B, pending: true },
    ],
  ]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-3", video: SHA_B, version: 7 }]);
  // A yes to the video the card showed before releases nothing.
  assert.deepEqual(releaseForYes(yes("vc-3", SHA_A, { pr: 41 }), { file: s.file }).released, []);
  assert.deepEqual(releaseForYes(yes("vc-3", SHA_B, { pr: 41 }), { file: s.file }).released, [41]);
});

test("a title the server holds in other words places nothing: after his yes the card pushed again is not held", async (t) => {
  const s = setup(t, [card("vc-4", 41)], { needs: [] });
  assert.equal((await s.push()).code, 0);
  assert.deepEqual(releaseForYes(yes("vc-4", SHA_A, { pr: 41 }), { file: s.file }).released, [41]);
  // The server keeps a title in its own words (one it redacted), with the same video and PR.
  stub.board.needs = [card("vc-4", 41, SHA_A, { title: "vc-4, as the server words it" })];
  stub.atPut = [];
  const again = await s.push();
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(stub.atPut, [[]]);
  assert.deepEqual(s.holds(), []);
  assert.doesNotMatch(again.stderr, /held/);
});

test("a PR the title gains under the same video is held beside what the card holds, not as a new video", async (t) => {
  const older = { pr: 41, reason: reason("vc-19"), card: "vc-19", since: "2026-11-27T00:00:00.000Z", video: SHA_A, version: 5 };
  const s = setup(t, [card("vc-19", 41, SHA_A, { title: "vc-19, with PR #42" })], { needs: [card("vc-19", 41)] }, [older]);
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  const both = [
    { pr: 41, card: "vc-19", video: SHA_A, version: 5 },
    { pr: 42, card: "vc-19", video: SHA_A },
  ];
  assert.deepEqual(stub.atPut.map(brief), [both]);
  assert.deepEqual(s.holds(), both);
  assert.match(r.stderr, /push-board: held #42 until the owner's yes on video card vc-19 \(holds\.json\)\n/);
  assert.doesNotMatch(r.stderr, /#41/);
  // Pushed again as the server now holds it, nothing more.
  assert.equal((await s.push()).code, 0);
  assert.deepEqual(s.holds(), both);
});

for (const [stored, was] of /** @type {[string, Record<string, unknown>][]} */ ([
  ["a Got it card", { options: [{ label: "Got it" }] }],
  ["an update card", { kind: "update" }],
])) {
  test(`${stored} on the server that the file makes a question is held as a new card, on each try, whatever yes came before`, async (t) => {
    const asks = card("vc-20", 41, SHA_A, { options: [{ label: "Yes" }, { label: "No" }] });
    const s = setup(t, [asks], { needs: [card("vc-20", 41, SHA_A, was)] }, []);
    // A yes on record from before the push: the card asked nothing then.
    fs.writeFileSync(`${s.file}.yeses.json`, JSON.stringify([{ card: "vc-20", at: new Date(Date.now() - 60_000).toISOString(), video: SHA_A, prs: [41] }]));
    stub.puts = [{ status: 409 }];
    const r = await s.push();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "version 8\n");
    const pending = [{ pr: 41, card: "vc-20", video: SHA_A, pending: true }];
    assert.deepEqual(stub.atPut.map(brief), [pending, pending]);
    assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-20", video: SHA_A, version: 8 }]);
    assert.match(r.stderr, /push-board: held #41 until the owner's yes on video card vc-20 \(holds\.json\)\n/);
  });
}

test("a Got it card the server holds as it is places nothing, beside a new card that is held", async (t) => {
  const told = card("vc-21", 41, SHA_A, { options: [{ label: "Got it" }] });
  const s = setup(t, [told, card("vc-22", 42)], { needs: [told] });
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 42, card: "vc-22", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), [{ pr: 42, card: "vc-22", video: SHA_A, version: 7 }]);
});

test("a stale version's retry holds afresh under a new write: one settled hold, none stacked", async (t) => {
  const s = setup(t, [card("vc-5", 41)], { needs: [] });
  stub.puts = [{ status: 409 }];
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "version 8\n");
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-5", video: SHA_A, pending: true }], [{ pr: 41, card: "vc-5", video: SHA_A, pending: true }]]);
  assert.notEqual(stub.atPut[0][0].write, stub.atPut[1][0].write);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-5", video: SHA_A, version: 8 }]);
});

test("three stale versions leave no hold of the push", async (t) => {
  const s = setup(t, [card("vc-6", 41)], { needs: [] });
  stub.puts = [{ status: 409 }, { status: 409 }, { status: 409 }];
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.deepEqual(stub.atPut.map((holds) => holds.length), [1, 1, 1]);
  assert.deepEqual(s.holds(), []);
});

test("his yes to the card while its write is on its way is not held over when the write lands", async (t) => {
  const s = setup(t, [card("vc-12", 41)], { needs: [] });
  /** @type {number[] | undefined} */
  let released;
  stub.onPut = () => {
    released = releaseForYes(yes("vc-12", SHA_A, { pr: 41 }), { file: s.file }).released;
  };
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(released, [41]);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-12", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), []);
  assert.match(r.stderr, /push-board: #41 is not held again: the owner's yes on video card vc-12 came while it was posted\n/);
});

test("a refused board takes back the holds of this write and leaves another writer's and the monitor's", async (t) => {
  const theirs = { pr: 41, reason: reason("vc-7"), card: "vc-7", since: "2026-11-27T00:00:00.000Z", video: SHA_A, write: "another-write", pending: true };
  const monitors = { pr: 43, reason: "The owner: not yet" };
  const s = setup(t, [card("vc-7", 41, SHA_B, { ask: "with PR #42" })], { needs: [] }, [theirs, monitors]);
  stub.puts = [{ status: 400 }];
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.equal(stub.atPut[0].length, 4);
  assert.deepEqual(readHolds(s.file).holds, [theirs, monitors]);
  assert.doesNotMatch(r.stderr, /is kept/);
  // A stale --if-match is refused too.
  stub.atPut = [];
  const stale = await s.push("--if-match", "1");
  assert.equal(stale.code, 1);
  assert.equal(stub.atPut[0].length, 4);
  assert.deepEqual(readHolds(s.file).holds, [theirs, monitors]);
});

test("a lost answer keeps the hold, and one read of the board settles it when the card shows the video", async (t) => {
  const s = setup(t, [card("vc-8", 41)], { needs: [] });
  stub.puts = [{ status: 500, lands: true }];
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /push-board: the merge hold on #41 is kept, as card vc-8 may be up; if it is not: rivet unhold --card vc-8\n/);
  assert.deepEqual(stub.calls, ["GET", "PUT", "GET"]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-8", video: SHA_A, version: 7 }]);
  assert.deepEqual(releaseForYes(yes("vc-8", SHA_A, { pr: 41 }), { file: s.file }).released, [41]);
});

test("a connection lost with the card not up leaves the hold pending, after one read", async (t) => {
  const s = setup(t, [card("vc-9", 41)], { needs: [] });
  stub.puts = [{ drop: true }];
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /push-board: the merge hold on #41 is kept, as card vc-9 may be up; if it is not: rivet unhold --card vc-9\n/);
  assert.deepEqual(stub.calls, ["GET", "PUT", "GET"]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-9", video: SHA_A, pending: true }]);
});

test("a lost answer on a Got it card made a question leaves the hold pending while the board shows the Got it card, and settles it once the board asks", async (t) => {
  const told = card("vc-25", 41, SHA_A, { options: [{ label: "Got it" }] });
  const asks = card("vc-25", 41, SHA_A, { options: [{ label: "Yes" }, { label: "No" }] });
  const s = setup(t, [asks], { needs: [told] });
  stub.puts = [{ status: 500 }];
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /push-board: the merge hold on #41 is kept, as card vc-25 may be up; if it is not: rivet unhold --card vc-25\n/);
  assert.deepEqual(stub.calls, ["GET", "PUT", "GET"]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-25", video: SHA_A, pending: true }]);
  // The write landed with its answer lost: the board shows the question.
  const up = setup(t, [asks], { needs: [told] });
  stub.puts = [{ status: 500, lands: true }];
  assert.equal((await up.push()).code, 1);
  assert.deepEqual(up.holds(), [{ pr: 41, card: "vc-25", video: SHA_A, version: 7 }]);
});

test("a Got it card the server holds with the dropped Send to the owner option beside it is news all the same: made a question it is held as a new card", async (t) => {
  const told = card("vc-26", 41, SHA_A, { options: [{ label: "Got it" }, { label: "Send to the owner", short: "Send to the owner" }] });
  const asks = card("vc-26", 41, SHA_A, { options: [{ label: "Yes" }, { label: "No" }] });
  const s = setup(t, [asks], { needs: [told] }, []);
  fs.writeFileSync(`${s.file}.yeses.json`, JSON.stringify([{ card: "vc-26", at: new Date(Date.now() - 60_000).toISOString(), video: SHA_A, prs: [41] }]));
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-26", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-26", video: SHA_A, version: 7 }]);
});

test("a Got it card the server holds with Send to the owner beside it twice is news too: made a question it is held as a new card", async (t) => {
  const sends = { label: "Send to the owner", short: "Send to the owner" };
  const told = card("vc-28", 41, SHA_A, { options: [{ label: "Got it" }, sends, sends] });
  const asks = card("vc-28", 41, SHA_A, { options: [{ label: "Yes" }, { label: "No" }] });
  const s = setup(t, [asks], { needs: [told] }, []);
  fs.writeFileSync(`${s.file}.yeses.json`, JSON.stringify([{ card: "vc-28", at: new Date(Date.now() - 60_000).toISOString(), video: SHA_A, prs: [41] }]));
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-28", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), [{ pr: 41, card: "vc-28", video: SHA_A, version: 7 }]);
});

test("a video with no sha256 is told by its media: the card pushed again as it is places nothing, and one with other media is held as a new video", async (t) => {
  /** @param {string} url */
  const bare = (url) => ({ id: "vc-27", kind: "decision", title: "vc-27", pr: 41, media: { kind: "video", after: { type: "video/mp4", url } } });
  const settled = [{ pr: 41, card: "vc-27", video: undefined, version: 7 }];
  const s = setup(t, [bare("/media/a.mp4")], { needs: [] });
  assert.equal((await s.push()).code, 0);
  assert.deepEqual(s.holds(), settled);
  const again = await s.push();
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-27", video: undefined, pending: true }], settled]);
  assert.deepEqual(s.holds(), settled);
  assert.doesNotMatch(again.stderr, /held #41/);
  // Other media under the same card is another video.
  const changed = setup(t, [bare("/media/b.mp4")], { needs: [bare("/media/a.mp4")] }, []);
  assert.equal((await changed.push()).code, 0);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 41, card: "vc-27", video: undefined, pending: true }]]);
  assert.deepEqual(changed.holds(), [{ pr: 41, card: "vc-27", video: undefined, version: 7 }]);
});

test("a card naming two PRs holds both, on --replace as on a merge", async (t) => {
  const two = card("vc-10", 41, SHA_A, { ask: "Goes with PR #42" });
  const s = setup(t, [two], { needs: [] });
  const r = await s.push("--replace");
  assert.equal(r.code, 0, r.stderr);
  const pending = [41, 42].map((pr) => ({ pr, card: "vc-10", video: SHA_A, pending: true }));
  assert.deepEqual(stub.atPut.map(brief), [pending]);
  assert.deepEqual(s.holds(), [41, 42].map((pr) => ({ pr, card: "vc-10", video: SHA_A, version: 7 })));
  assert.match(r.stderr, /held #41 until the owner's yes on video card vc-10 \(holds\.json\)\npush-board: held #42 until the owner's yes on video card vc-10/);
  assert.deepEqual(releaseForYes(yes("vc-10", SHA_A, { pr: 41, ask: two.ask }), { file: s.file }).released, [41, 42]);
});

test("a card the server holds as it is places nothing on --replace or --if-match either, beside a new card that is held: the board is read for it", async (t) => {
  const held = card("vc-17", 41);
  const s = setup(t, [held, card("vc-23", 42)], { needs: [held] });
  for (const flags of [["--replace"], ["--if-match", "6"]]) {
    Object.assign(stub, { version: 6, board: { needs: [held] }, calls: [], atPut: [] });
    fs.rmSync(s.file, { force: true });
    const r = await s.push(...flags);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(stub.calls, ["GET", "PUT"]);
    assert.deepEqual(stub.atPut.map(brief), [[{ pr: 42, card: "vc-23", video: SHA_A, pending: true }]]);
    assert.deepEqual(s.holds(), [{ pr: 42, card: "vc-23", video: SHA_A, version: 7 }]);
  }
});

test("a write a later one was published over takes back its own hold and says so", async (t) => {
  const s = setup(t, [card("vc-16", 41)], { needs: [] });
  const later = { pr: 41, reason: reason("vc-16"), card: "vc-16", since: new Date().toISOString(), video: SHA_B, version: 9, write: "later" };
  stub.onPut = () => fs.writeFileSync(s.file, JSON.stringify([...readHolds(s.file).holds, later]));
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /push-board: this write placed no hold on #41: a later write to video card vc-16 was published over it, and the card's holds are that write's\n/);
  assert.deepEqual(readHolds(s.file).holds, [later]);
});

test("a later card's hold that cannot be written takes back the earlier cards' holds of the same push, and nothing is pushed", async (t) => {
  const s = setup(t, [card("vc-14", 41), card("vc-15", 42)], { needs: [] });
  // No card's hold fails on its own from outside the child, so the child is started with its second write of the
  // holds file failing, and keeps the file as it was at that point: the first card's hold is in it by then.
  const preload = path.join(s.home, "second-write-fails.mjs");
  const seen = path.join(s.home, "seen.json");
  fs.writeFileSync(
    preload,
    [
      'import fs from "node:fs";',
      "const open = fs.openSync;",
      "let writes = 0;",
      "fs.openSync = (file, ...rest) => {",
      "  const tmp = /^(.*holds\\.json)\\.\\d+\\.\\d+\\.tmp$/.exec(String(file));",
      "  if (tmp && ++writes === 2) {",
      `    fs.copyFileSync(tmp[1], ${JSON.stringify(seen)});`,
      '    throw new Error("disk full");',
      "  }",
      "  return open(file, ...rest);",
      "};",
      "",
    ].join("\n"),
  );
  s.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.deepEqual(stub.calls, ["GET"]);
  assert.match(r.stderr, /push-board: card vc-15: the video card's merge hold on #42 could not be written \(disk full\); nothing was pushed\n/);
  assert.deepEqual(brief(JSON.parse(fs.readFileSync(seen, "utf8"))), [{ pr: 41, card: "vc-14", video: SHA_A, pending: true }]);
  assert.deepEqual(s.holds(), []);
});

test("a card with no video and an update card hold nothing, beside a video card that is held", async (t) => {
  const plain = { id: "plain", kind: "decision", title: "PR #41 is ready" };
  const update = { ...card("told", 42), kind: "update" };
  const s = setup(t, [plain, update, card("vc-24", 43)], { needs: [] });
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stub.atPut.map(brief), [[{ pr: 43, card: "vc-24", video: SHA_A, pending: true }]]);
  assert.deepEqual(s.holds(), [{ pr: 43, card: "vc-24", video: SHA_A, version: 7 }]);
});

test("a card about another repository's PR holds nothing and says so", async (t) => {
  const s = setup(t, [card("vc-13", 41, SHA_A, { repo: "someone/else" })], { needs: [] });
  const r = await s.push();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /push-board: card vc-13 is about someone\/else#41: holds\.json holds only the main repository's PRs, so no merge hold was placed\n/);
  assert.deepEqual(s.holds(), []);
});

test("a hold that cannot be written pushes nothing", async (t) => {
  const s = setup(t, [card("vc-11", 41)], { needs: [] });
  fs.mkdirSync(path.dirname(s.file), { recursive: true });
  fs.writeFileSync(s.file, "not json");
  const r = await s.push();
  assert.equal(r.code, 1);
  assert.deepEqual(stub.calls, ["GET"]);
  assert.match(r.stderr, /push-board: card vc-11: the video card's merge hold on #41 could not be written \(.+\); nothing was pushed\n/);
});
