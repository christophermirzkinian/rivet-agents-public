import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UNMARKED_ANSWERS_UNTIL } from "../lib/answer-acts.mjs";
import { cardHoldPrs, definitiveRefusal, dropCardHold, holdForCard, holdReopened, isVideoCard, isYes, rekeyCardHold, releaseForYes, sameVideo } from "../lib/card-holds.mjs";
import { fileHolds, readHolds } from "../lib/holds-file.mjs";

const VIDEO = { kind: "video", after: { sha256: "a".repeat(64), type: "video/mp4" } };
const MAIN = "example-org/example-repo";
// The main repository is the first of RIVET_REPOS, read on each call.
process.env.RIVET_REPOS = `${MAIN},example-org/other-repo`;
const OTHER = { pr: 9, reason: "The owner: not yet" };

/** A holds.json in a fresh folder. @param {unknown[]} [doc] */
function holdsFile(t, doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-holds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "holds.json");
  if (doc) fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

test("a video card is one with a before or after video; stills, audio and files are not", () => {
  assert.equal(isVideoCard({ media: VIDEO }), true);
  assert.equal(isVideoCard({ media: { kind: "video", before: { type: "video/webm" } } }), true);
  assert.equal(isVideoCard({ media: { kind: "stills", stills: [{ type: "image/png" }] } }), false);
  assert.equal(isVideoCard({ media: { kind: "video", after: { type: "image/jpeg" } } }), false);
  assert.equal(isVideoCard({}), false);
  assert.equal(isVideoCard({ media: null }), false);
});

test("the PRs a card holds: its main-repo PR and those its title or ask names; another repo's are not held", () => {
  assert.deepEqual(cardHoldPrs({ pr: 41 }), [41]);
  assert.deepEqual(cardHoldPrs({ pr: 41, repo: MAIN.toLowerCase() }), [41]);
  assert.deepEqual(cardHoldPrs({ title: "Menu redesign: PR #41 and pr 42", ask: "See pull request #43, PR#44. Not MPR 9 or PR #12a" }), [41, 42, 43, 44]);
  assert.deepEqual(cardHoldPrs({ pr: 7, title: "https://github.com/example-org/example-repo/pull/7 again" }), [7]);
  assert.deepEqual(cardHoldPrs({ pr: 5, repo: "example-org/other-repo", title: "PR #5" }), []);
  // A main-repo link is that repo's PR whatever the card's own repo.
  assert.deepEqual(cardHoldPrs({ pr: 5, repo: "example-org/other-repo", ask: "after https://github.com/example-org/example-repo/pull/41" }), [41]);
  assert.deepEqual(cardHoldPrs({ pr: 0, title: "PR #0" }), []);
});

test("a bare #n and example-repo#n are the main repo's PRs; another repo's #n, an HTML &#39; and one digit are not", () => {
  assert.deepEqual(cardHoldPrs({ title: "Checkout restyle (#41)" }), [41]);
  assert.deepEqual(cardHoldPrs({ ask: "PR: #41" }), [41]);
  assert.deepEqual(cardHoldPrs({ ask: "PRs #41, #42" }), [41, 42]);
  assert.deepEqual(cardHoldPrs({ ask: "PR #41 and #42" }), [41, 42]);
  assert.deepEqual(cardHoldPrs({ ask: "#41 is the one" }), [41]);
  assert.deepEqual(cardHoldPrs({ ask: "example-repo#41 and EXAMPLE-REPO#42" }), [41, 42]);
  assert.deepEqual(cardHoldPrs({ ask: "example-org/example-repo#41, EXAMPLE-ORG/Example-Repo#42" }), [41, 42]);
  assert.deepEqual(cardHoldPrs({ ask: "example-org/other-repo#5, someone/example-repo#6, x.example-repo#7, it&#39;s, a#81, path/#82, #8, #12a" }), []);
  // The main repo named in full holds whatever the card's own repo; a bare #n on another repo's card is that repo's.
  assert.deepEqual(cardHoldPrs({ repo: "example-org/other-repo", ask: "#55 after example-org/example-repo#41" }), [41]);
});

test("a card's links hold the main-repo PRs they point at; another repo's link does not", () => {
  assert.deepEqual(cardHoldPrs({ links: [{ label: "PR", url: "https://github.com/example-org/example-repo/pull/41" }] }), [41]);
  assert.deepEqual(cardHoldPrs({ repo: "example-org/other-repo", links: [{ label: "PR", url: "https://github.com/example-org/example-repo/pull/41" }] }), [41]);
  assert.deepEqual(cardHoldPrs({ links: [{ label: "PR", url: "https://github.com/example-org/other-repo/pull/5" }, { label: "x" }, null] }), []);
});

test("a new video re-stamps the card's holds; another card's stay as they were", (t) => {
  const old = { pr: 41, reason: "video card vc-1 waits", card: "vc-1", since: "2026-11-14T01:00:00.000Z" };
  const other = { pr: 41, reason: "video card vc-2 waits", card: "vc-2", since: "2026-11-14T01:00:00.000Z" };
  const file = holdsFile(t, [old, other]);
  const now = new Date("2026-11-14T05:00:00.000Z");
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: VIDEO }, { file, now }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds, [old, other], "no restamp asked, nothing changed");
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: VIDEO }, { file, now, restamp: true }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds, [{ ...old, since: now.toISOString(), video: VIDEO.after.sha256 }, other]);
  // A before-only video binds the hold to it (the server's videoSha), so a yes to the earlier after video keeps it.
  holdForCard({ id: "vc-1", pr: 41, media: { kind: "video", before: { sha256: "b".repeat(64), type: "video/mp4" } } }, { file, now, restamp: true });
  assert.deepEqual(readHolds(file).holds, [{ ...old, since: now.toISOString(), video: "b".repeat(64) }, other]);
});

test("rekeyCardHold moves a provisional id's holds to the card's id, once per PR", (t) => {
  const pending = { pr: 41, reason: "video card say-pending-1 waits", card: "say-pending-1", since: "2026-11-14T01:00:00.000Z" };
  const file = holdsFile(t, [OTHER, pending]);
  assert.deepEqual(rekeyCardHold("say-pending-1", "vc-1", { file }), [41]);
  assert.deepEqual(readHolds(file).holds, [
    OTHER,
    { pr: 41, reason: "video card vc-1 waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card vc-1)", card: "vc-1", since: pending.since },
  ]);
  assert.deepEqual(rekeyCardHold("say-pending-1", "vc-1", { file }), []);
});

test("rekeyCardHold keeps the moved hold beside one another write placed under the card's id, so that write's rollback leaves it", (t) => {
  const pending = { pr: 41, reason: "video card say-pending-2 waits", card: "say-pending-2", since: "2026-11-14T01:00:00.000Z" };
  const theirs = { pr: 41, reason: "video card vc-2 waits", card: "vc-2", since: "2026-11-14T01:00:01.000Z", write: "w-b" };
  const file = holdsFile(t, [theirs, pending]);
  assert.deepEqual(rekeyCardHold("say-pending-2", "vc-2", { file }), [41]);
  assert.deepEqual(dropCardHold("vc-2", { file, prs: [41], write: "w-b" }), [41]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "vc-2"]]);
});

test("a landed write's re-stamp records its board version, and an older write's late re-stamp changes nothing", (t) => {
  const card = (/** @type {string} */ sha) => ({ id: "vc-3", pr: 41, media: { after: { sha256: sha, type: "video/mp4" } } });
  const file = holdsFile(t, []);
  holdForCard(card("c".repeat(64)), { file, restamp: true, version: 6, now: new Date("2026-11-14T02:00:00.000Z") });
  const before = readHolds(file).holds;
  assert.deepEqual(before.map((h) => [h.video, h.version]), [["c".repeat(64), 6]]);
  assert.deepEqual(holdForCard(card("b".repeat(64)), { file, restamp: true, version: 5, now: new Date("2026-11-14T02:00:05.000Z") }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds, before);
});

test("a definitive refusal is a 4xx other than 408, 409 and 429", () => {
  for (const status of [400, 401, 403, 404, 412, 413, 422]) assert.equal(definitiveRefusal(status), true, String(status));
  for (const status of [408, 409, 429, 500, 502, 503, 200, NaN]) assert.equal(definitiveRefusal(status), false, String(status));
});

test("holdForCard holds each PR once per card, and nothing for a card with no video or no PR", (t) => {
  const file = holdsFile(t, [{ pr: 9, reason: "The owner: not yet" }]);
  const now = new Date("2026-11-14T03:00:00.000Z");
  assert.deepEqual(holdForCard({ id: "plain", pr: 41 }, { file, now }), []);
  assert.deepEqual(holdForCard({ id: "nopr", media: VIDEO, title: "Theme refresh" }, { file, now }), []);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify([{ pr: 9, reason: "The owner: not yet" }]));
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: VIDEO }, { file, now }), [{ pr: 41, added: true }]);
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: VIDEO, title: "and PR #42" }, { file, now }), [{ pr: 41, added: false }, { pr: 42, added: true }]);
  const { holds } = readHolds(file);
  assert.deepEqual(holds.slice(1), [
    { pr: 41, reason: "video card vc-1 waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card vc-1)", card: "vc-1", since: now.toISOString(), video: VIDEO.after.sha256 },
    { pr: 42, reason: "video card vc-1 waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card vc-1)", card: "vc-1", since: now.toISOString(), video: VIDEO.after.sha256 },
  ]);
  assert.deepEqual(dropCardHold("vc-1", { file, prs: [42] }), [42]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [9, 41]);
  assert.deepEqual(dropCardHold("vc-1", { file }), [41]);
  assert.deepEqual(readHolds(file).holds, [{ pr: 9, reason: "The owner: not yet" }]);
  assert.deepEqual(dropCardHold("vc-1", { file }), []);
});

test("a write marks the holds on its card's PRs, new and reused, and its rollback drops only those still marked", (t) => {
  const file = holdsFile(t, [OTHER]);
  const now = new Date("2026-11-14T03:00:00.000Z");
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: VIDEO }, { file, now, write: "w-a" }), [{ pr: 41, added: true }]);
  assert.equal(readHolds(file).holds[1].write, "w-a");
  // Writer B reuses A's hold with no new video, and takes it; B's own new hold is B's too.
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, title: "and #42", media: VIDEO }, { file, now, write: "w-b" }), [{ pr: 41, added: false }, { pr: 42, added: true }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.write]), [[9, undefined], [41, "w-b"], [42, "w-b"]]);
  assert.deepEqual(dropCardHold("vc-1", { file, prs: [41], write: "w-a" }), []);
  assert.deepEqual(dropCardHold("vc-1", { file, prs: [42], write: "w-b" }), [42]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [9, 41]);
});

test("holdForCard leaves the PRs in skip as they are, even when the card has no hold on them", (t) => {
  const file = holdsFile(t, []);
  const now = new Date("2026-11-14T03:00:00.000Z");
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, ask: "and PR #42", media: VIDEO }, { file, now, skip: [41] }), [{ pr: 42, added: true }]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [42]);
});

test("a yes is approve, a choice whose whole label is one, or a merge-arming answer; Keep it held is not", () => {
  for (const choice of ["Yes, keep it", " yes ", "Yes.", "Yes!", "Yes, merge it", "Yes, ship it", "Approve", "Approved", "OK", "okay", "Ship it", "Merge it", "LGTM", "Looks good."])
    assert.equal(isYes({ decision: "choice", choice }), true, choice);
  for (const choice of ["Keep it held", "Keep it on hold", "Keep it", "Change it", "Send to the owner", "Not yet", "Yesterday's was better", "okey", "okay ship", "Yes, but slower", "Yes!!", "Hold it"])
    assert.equal(isYes({ decision: "choice", choice }), false, choice);
  assert.equal(isYes({ decision: "approve" }), true);
  assert.equal(isYes({ decision: "choice", choice: "Merge", item: { merge: true } }), true);
  for (const decision of ["reject", "comment", "done", "dismiss", "seen"]) assert.equal(isYes({ decision, choice: "Yes" }), false, decision);
});

test("his yes releases only the answered card's holds; another card's on the same PR and the monitor's stay", (t) => {
  const older = { pr: 41, reason: "video card out-old waits", card: "out-old", since: "2026-11-14T01:00:00.000Z" };
  const mine = { pr: 41, reason: "video card out-new waits", card: "out-new", since: "2026-11-14T02:00:00.000Z" };
  const newer = { pr: 41, reason: "video card out-later waits", card: "out-later", since: "2026-11-14T03:00:00.000Z" };
  const elsewhere = { pr: 8200, reason: "video card out-x waits", card: "out-x", since: "2026-11-14T00:00:00.000Z" };
  const monitor = { pr: 41, reason: "deploy order" };
  const owner = { pr: 41, reason: "The owner: hold it", app: "example-app" };
  const file = holdsFile(t, [older, mine, newer, elsewhere, monitor, owner]);
  const before = fs.readFileSync(file, "utf8");
  const at = "2026-11-14T04:00:00.000Z";
  assert.deepEqual(releaseForYes({ itemId: "out-new", at, decision: "choice", choice: "Change it" }, { file }), { released: [], kept: [] });
  assert.deepEqual(releaseForYes({ itemId: "out-new", at, decision: "choice", choice: "Keep it held" }, { file }), { released: [], kept: [] });
  assert.deepEqual(releaseForYes({ itemId: "out-none", at, decision: "approve" }, { file }), { released: [], kept: [] });
  assert.equal(fs.readFileSync(file, "utf8"), before, "nothing changed, nothing written");
  assert.deepEqual(releaseForYes({ itemId: "out-new", at, decision: "choice", choice: "Yes, keep it", item: { pr: 41, passkey: true } }, { file }), {
    released: [41],
    kept: [{ pr: 41, card: "out-old" }, { pr: 41, card: "out-later" }],
  });
  assert.deepEqual(readHolds(file).holds, [older, newer, elsewhere, monitor, owner]);
  // A replay finds nothing left.
  assert.deepEqual(releaseForYes({ itemId: "out-new", at, decision: "approve", item: { pr: 41, passkey: true } }, { file }), { released: [], kept: [] });
});

test("a yes given before the card's newest video, or with no time, keeps its hold", (t) => {
  const restamped = { pr: 41, reason: "video card vc-1 waits", card: "vc-1", since: "2026-11-14T05:00:00.000Z" };
  const file = holdsFile(t, [restamped]);
  const before = fs.readFileSync(file, "utf8");
  const item = { pr: 41, passkey: true };
  const earlier = { released: [], kept: [{ pr: 41, card: "vc-1", why: "earlier" }] };
  assert.deepEqual(releaseForYes({ itemId: "vc-1", at: "2026-11-14T04:59:59.999Z", decision: "approve", item }, { file }), earlier);
  assert.deepEqual(releaseForYes({ itemId: "vc-1", decision: "approve", item }, { file }), earlier);
  assert.deepEqual(releaseForYes({ itemId: "vc-1", at: "not a time", decision: "approve", item }, { file }), earlier);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(releaseForYes({ itemId: "vc-1", at: restamped.since, decision: "approve", item }, { file }), { released: [41], kept: [] });
  assert.deepEqual(readHolds(file).holds, []);
});

test("only a yes the server marked as a passkey's releases its hold; a no releases nothing either way", (t) => {
  const held = { pr: 41, reason: "video card vc-1 waits", card: "vc-1", since: "2026-11-14T05:00:00.000Z" };
  const at = "2026-11-14T06:00:00.000Z";
  assert.ok(Date.parse(UNMARKED_ANSWERS_UNTIL) < Date.parse(held.since));
  const marked = { pr: 41, passkey: true };
  for (const yes of [{ decision: "approve" }, { decision: "choice", choice: "Yes, keep it" }, { decision: "choice", choice: "SHIP IT!" }]) {
    const file = holdsFile(t, [held]);
    const before = fs.readFileSync(file, "utf8");
    const refused = { released: [], kept: [{ pr: 41, card: "vc-1", why: "passkey" }] };
    assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...yes, item: { pr: 41 } }, { file }), refused);
    assert.deepEqual(releaseForYes({ itemId: "vc-1", ...yes, item: { pr: 41 } }, { file }), refused, "no time is no earlier time");
    assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...yes, item: { pr: 41, merge: true } }, { file }), refused);
    assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...yes, item: { pr: 41, via: "device-code" } }, { file }), refused);
    assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...yes, item: { ...marked, via: "device-code" } }, { file }), refused);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...yes, item: marked }, { file }), { released: [41], kept: [] });
    assert.deepEqual(readHolds(file).holds, []);
  }

  const file = holdsFile(t, [held]);
  for (const item of [marked, { pr: 41 }, { pr: 41, via: "device-code" }]) {
    for (const no of [{ decision: "reject" }, { decision: "comment" }, { decision: "choice", choice: "Change it" }]) {
      assert.deepEqual(releaseForYes({ itemId: "vc-1", at, ...no, item }, { file }), { released: [], kept: [] });
    }
  }
  assert.deepEqual(readHolds(file).holds, [held]);
});

test("his yes releases only the holds the revision he answered covers: the PRs it names and the video it showed", (t) => {
  const A = { sha256: "a".repeat(64), type: "video/mp4" };
  const B = { sha256: "b".repeat(64), type: "video/mp4" };
  const since = "2026-11-14T01:00:00.000Z";
  const onB = { pr: 41, reason: "video card vid waits", card: "vid", since, video: B.sha256 };
  const unbound = { pr: 42, reason: "video card vid waits", card: "vid", since };
  const file = holdsFile(t, [onB, unbound]);
  const at = "2026-11-14T02:00:00.000Z";
  // A yes to the old video A, whenever it is processed, keeps B's hold; an entry with no video goes by the PRs only.
  assert.deepEqual(releaseForYes({ itemId: "vid", at, decision: "approve", item: { pr: 41, title: "and #42", video: A, passkey: true } }, { file }), {
    released: [42],
    kept: [{ pr: 41, card: "vid", why: "video" }],
  });
  // A revision with no after video, or one that does not name the PR, keeps it too.
  assert.deepEqual(releaseForYes({ itemId: "vid", at, decision: "approve", item: { pr: 41, passkey: true } }, { file }).kept, [{ pr: 41, card: "vid", why: "video" }]);
  assert.deepEqual(releaseForYes({ itemId: "vid", at, decision: "approve", item: { pr: 50, video: B, passkey: true } }, { file }).kept, [{ pr: 41, card: "vid", why: "unnamed" }]);
  assert.deepEqual(readHolds(file).holds, [onB]);
  assert.deepEqual(releaseForYes({ itemId: "vid", at, decision: "approve", item: { pr: 41, video: B, passkey: true } }, { file }), { released: [41], kept: [] });
  assert.deepEqual(readHolds(file).holds, []);
});

test("a reused card id: a yes to the revision about the new PR and video releases that PR only", (t) => {
  const file = holdsFile(t, []);
  const A = { sha256: "a".repeat(64), type: "video/mp4" };
  const B = { sha256: "b".repeat(64), type: "video/mp4" };
  holdForCard({ id: "vid", pr: 41, media: { kind: "video", after: A } }, { file, now: new Date("2026-11-14T01:00:00.000Z") });
  const now = new Date("2026-11-14T02:00:00.000Z");
  holdForCard({ id: "vid", pr: 50, media: { kind: "video", after: B } }, { file, now, restamp: true });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video]), [[41, B.sha256], [50, B.sha256]]);
  const yes = releaseForYes({ itemId: "vid", at: "2026-11-14T03:00:00.000Z", decision: "approve", item: { pr: 50, video: B, passkey: true } }, { file });
  assert.deepEqual(yes, { released: [50], kept: [{ pr: 41, card: "vid", why: "unnamed" }] });
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [41]);
});

test("a hold is bound to the whole comparison, so a yes to the old before beside the same after keeps it", (t) => {
  const file = holdsFile(t, [OTHER]);
  const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(64));
  const at = "2026-11-14T06:00:00.000Z";
  const card = (before) => ({ id: "vc-9", pr: 41, media: { kind: "video", before: { sha256: before, type: "video/mp4" }, after: { sha256: B, type: "video/mp4" } } });
  holdForCard(card(C), { file, now: new Date("2026-11-14T05:00:00.000Z") });
  assert.equal(readHolds(file).holds[1].video, `${B}+${C}`);
  const yes = (videoSha) => ({ itemId: "vc-9", at, decision: "approve", item: { pr: 41, passkey: true, video: { sha256: B, type: "video/mp4" }, ...(videoSha ? { videoSha } : {}) } });
  // His yes on the old comparison (before A, after B), however late, keeps the hold on the new one (before C).
  assert.deepEqual(releaseForYes(yes(`${B}+${A}`), { file }), { released: [], kept: [{ pr: 41, card: "vc-9", why: "video" }] });
  // An older server sends only the after video: it matches no comparison, so the hold stays (fails safe).
  assert.deepEqual(releaseForYes(yes(), { file }).released, []);
  assert.deepEqual(releaseForYes(yes(`${B}+${C}`), { file }).released, [41]);
  assert.deepEqual(readHolds(file).holds, [OTHER]);
});

test("a before video beside an after image binds both, so a yes to the old after image keeps the new one held", (t) => {
  const file = holdsFile(t, [OTHER]);
  const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(64));
  const card = (after) => ({ id: "vc-10", pr: 41, media: { kind: "video", before: { sha256: A, type: "video/mp4" }, after: { sha256: after, type: "image/png" } } });
  holdForCard(card(C), { file, now: new Date("2026-11-14T05:00:00.000Z") });
  assert.equal(readHolds(file).holds[1].video, `${C}+${A}`);
  const yes = (videoSha) => ({ itemId: "vc-10", at: "2026-11-14T06:00:00.000Z", decision: "approve", item: { pr: 41, passkey: true, videoSha } });
  assert.deepEqual(releaseForYes(yes(`${B}+${A}`), { file }).released, []);
  assert.deepEqual(releaseForYes(yes(A), { file }).released, [], "an older server's before-only key matches nothing");
  assert.deepEqual(releaseForYes(yes(`${C}+${A}`), { file }).released, [41]);
});

test("with no repo in RIVET_REPOS no card holds a PR, and the next call reads the variable again", (t) => {
  const saved = process.env.RIVET_REPOS;
  t.after(() => (process.env.RIVET_REPOS = saved));
  process.env.RIVET_REPOS = "";
  assert.deepEqual(cardHoldPrs({ pr: 41, title: "PR #42", links: [{ label: "PR", url: "https://github.com/example-org/example-repo/pull/43" }] }), []);
  process.env.RIVET_REPOS = "example-org/second-repo";
  assert.deepEqual(cardHoldPrs({ pr: 41, title: "example-repo#42 and second-repo#44" }), [41, 44]);
});

// A write that brings a video holds under its own entry, and a yes the bridge took is recorded beside
// the holds file, so a later re-hold or rekey never brings back a hold that yes already released.
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const clip = (/** @type {string} */ sha) => ({ kind: "video", after: { sha256: sha, type: "video/mp4" } });
const yesTo = (/** @type {string} */ itemId, /** @type {string} */ sha, /** @type {string} */ at, /** @type {number} */ pr = 41) => ({ itemId, at, decision: "approve", item: { pr, videoSha: sha, passkey: true } });
const T0 = new Date("2026-11-27T01:00:00.000Z");
const T1 = new Date("2026-11-27T01:00:10.000Z");

test("a refused duplicate add leaves the live card's hold on the video the board shows, and his yes releases it", (t) => {
  const file = holdsFile(t, []);
  holdForCard({ id: "vc-1", pr: 41, media: clip(SHA_A) }, { file, now: new Date("2026-11-27T00:00:00.000Z"), restamp: true, write: "w-a" });
  holdForCard({ id: "vc-1", pr: 41, media: clip(SHA_A) }, { file, now: new Date("2026-11-27T00:00:01.000Z"), restamp: true, write: "w-a", version: 4, placed: new Date("2026-11-27T00:00:00.000Z") });
  // The duplicate add holds for its own video B, is refused (409), and takes only its own entry back.
  assert.deepEqual(holdForCard({ id: "vc-1", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" }), [{ pr: 41, added: true }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.video, h.write]), [[SHA_A, "w-a"], [SHA_B, "w-b"]]);
  assert.deepEqual(dropCardHold("vc-1", { file, prs: [41], write: "w-b" }), [41]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.video), [SHA_A]);
  assert.deepEqual(releaseForYes(yesTo("vc-1", SHA_A, T1.toISOString()), { file }).released, [41]);
  assert.deepEqual(readHolds(file).holds, []);
});

test("a yes taken during the write is not held again once the write lands or its answer is lost", (t) => {
  for (const version of [7, undefined]) {
    const file = holdsFile(t, []);
    holdForCard({ id: "vc-2", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" });
    assert.deepEqual(releaseForYes(yesTo("vc-2", SHA_B, "2026-11-27T01:00:05.000Z"), { file }).released, [41]);
    assert.deepEqual(holdForCard({ id: "vc-2", pr: 41, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-b", version, placed: T0 }), [{ pr: 41, added: false, approved: true }]);
    assert.deepEqual(readHolds(file).holds, [], `version ${version}`);
  }
});

test("only a yes to this card, this PR and this video, given after the write's hold, stops the re-hold", (t) => {
  /** @type {[string, any][]} */
  const cases = [
    ["another video", yesTo("vc-3", SHA_A, "2026-11-27T01:00:05.000Z")],
    ["another card", yesTo("vc-9", SHA_B, "2026-11-27T01:00:05.000Z")],
    ["another PR", yesTo("vc-3", SHA_B, "2026-11-27T01:00:05.000Z", 42)],
    ["before the hold", yesTo("vc-3", SHA_B, "2026-11-27T00:59:59.000Z")],
    ["no passkey", { ...yesTo("vc-3", SHA_B, "2026-11-27T01:00:05.000Z"), item: { pr: 41, videoSha: SHA_B, via: "device-code" } }],
    ["a no", { ...yesTo("vc-3", SHA_B, "2026-11-27T01:00:05.000Z"), decision: "choice", choice: "Change it" }],
  ];
  for (const [name, reply] of cases) {
    const file = holdsFile(t, []);
    releaseForYes(reply, { file });
    assert.deepEqual(holdForCard({ id: "vc-3", pr: 41, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-b", version: 7, placed: T0 }), [{ pr: 41, added: true }], name);
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card, h.video]), [[41, "vc-3", SHA_B]], name);
  }
});

test("a yes with no video, or a hold with none, never stops a re-hold", (t) => {
  const file = holdsFile(t, []);
  releaseForYes({ itemId: "vc-4", at: "2026-11-27T01:00:05.000Z", decision: "approve", item: { pr: 41, passkey: true } }, { file });
  const bare = { id: "vc-4", pr: 41, media: { kind: "video", after: { type: "video/mp4" } } };
  assert.deepEqual(holdForCard(bare, { file, now: T1, restamp: true, write: "w-b", version: 7, placed: T0 }), [{ pr: 41, added: true }]);
});

test("two writers on one card id each hold under their own video: a yes to the first leaves the second held", (t) => {
  const file = holdsFile(t, []);
  // X puts video B and stalls; Y puts video A and lands.
  holdForCard({ id: "vc-5", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-x" });
  holdForCard({ id: "vc-5", pr: 41, media: clip(SHA_A) }, { file, now: T0, restamp: true, write: "w-y" });
  holdForCard({ id: "vc-5", pr: 41, media: clip(SHA_A) }, { file, now: T1, restamp: true, write: "w-y", version: 5, placed: T0 });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.video, h.write, h.version, h.pending]), [[SHA_B, "w-x", undefined, true], [SHA_A, "w-y", 5, undefined]]);
  const yes = releaseForYes(yesTo("vc-5", SHA_A, "2026-11-27T01:00:20.000Z"), { file });
  assert.deepEqual(yes.released, [], "the PR is still held by the other write's entry");
  // Not "another video": he answered the card as it is; the entry kept is a write still on its way.
  assert.deepEqual(yes.kept, [{ pr: 41, card: "vc-5", why: "write" }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.video, h.write]), [[SHA_B, "w-x"]]);
  // X's PUT then publishes B over A: its hold stays, with the version, until a yes to B.
  holdForCard({ id: "vc-5", pr: 41, media: clip(SHA_B) }, { file, now: new Date("2026-11-27T01:00:30.000Z"), restamp: true, write: "w-x", version: 6, placed: T0 });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.video, h.version, h.pending]), [[SHA_B, 6, undefined]]);
  assert.deepEqual(releaseForYes(yesTo("vc-5", SHA_B, "2026-11-27T01:01:00.000Z"), { file }).released, [41]);
  assert.deepEqual(readHolds(file).holds, []);
});

test("a landed write takes the card's older entries with it; one a later write published over takes back its own", (t) => {
  const plain = { pr: 41, reason: "video card vc-6 waits", card: "vc-6", since: "2026-11-26T01:00:00.000Z", video: SHA_A };
  const unnamed = { pr: 8200, reason: "video card vc-6 waits", card: "vc-6", since: "2026-11-26T01:00:00.000Z", video: SHA_A };
  const file = holdsFile(t, [OTHER, plain, unnamed]);
  holdForCard({ id: "vc-6", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" });
  assert.equal(readHolds(file).holds.length, 4, "the old entries stay until the write lands");
  holdForCard({ id: "vc-6", pr: 41, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-b", version: 9, placed: T0 });
  // The PR the card no longer names stays held, moved to the new video as before.
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video, h.version]), [[9, undefined, undefined], [8200, SHA_B, 9], [41, SHA_B, 9]]);
  // A write that landed earlier (version 8) and hears late changes nothing but its own entry.
  holdForCard({ id: "vc-6", pr: 41, media: clip(SHA_A) }, { file, now: T0, restamp: true, write: "w-late" });
  holdForCard({ id: "vc-6", pr: 41, media: clip(SHA_A) }, { file, now: T1, restamp: true, write: "w-late", version: 8, placed: T0 });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video, h.version]), [[9, undefined, undefined], [8200, SHA_B, 9], [41, SHA_B, 9]]);
});

test("a write published over takes back its own entry even after his yes released the later write's", (t) => {
  const file = holdsFile(t, []);
  holdForCard({ id: "vc-7", pr: 41, media: clip(SHA_A) }, { file, now: T0, restamp: true, write: "w-early" });
  holdForCard({ id: "vc-7", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" });
  holdForCard({ id: "vc-7", pr: 41, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-b", version: 9, placed: T0 });
  releaseForYes(yesTo("vc-7", SHA_B, "2026-11-27T01:00:20.000Z"), { file });
  holdForCard({ id: "vc-7", pr: 41, media: clip(SHA_A) }, { file, now: T1, restamp: true, write: "w-early", version: 8, placed: T0 });
  assert.deepEqual(readHolds(file).holds, []);
});

test("a write that lands after his yes and his reopen leaves the reopen's hold: only what his yes came after goes", (t) => {
  const yesAt = "2026-11-27T01:00:05.000Z";
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const card = { id: "vc-9", pr: 41, media: clip(SHA_B) };
  // With an older entry on the video before, and with none.
  for (const before of [[{ pr: 41, reason: "video card vc-9 waits", card: "vc-9", since: "2026-11-26T01:00:00.000Z", video: SHA_A }], []]) {
    const file = holdsFile(t, before);
    holdForCard(card, { file, now: T0, restamp: true, write: "w-b" });
    assert.deepEqual(releaseForYes(yesTo("vc-9", SHA_B, yesAt), { file }).released, before.length ? [] : [41]);
    assert.deepEqual(holdReopened("vc-9", card, { file, now: reopened, version: 9 }).map((h) => h.pr), [41]);
    // Held by the reopen's entry, so the write is not told his yes freed the PR.
    assert.deepEqual(holdForCard(card, { file, now: T1, restamp: true, write: "w-b", version: 9, placed: T0 }), [{ pr: 41, added: false }]);
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video, h.since]), [[41, SHA_B, reopened.toISOString()]], `older entries: ${before.length}`);
    assert.deepEqual(releaseForYes(yesTo("vc-9", SHA_B, yesAt), { file }).released, [], "the yes he took back");
    assert.deepEqual(releaseForYes(yesTo("vc-9", SHA_B, "2026-11-27T01:00:20.000Z"), { file }).released, [41]);
  }
  // No reopen: the older entry his yes came after goes when the write lands.
  const file = holdsFile(t, [{ pr: 41, reason: "video card vc-9 waits", card: "vc-9", since: "2026-11-26T01:00:00.000Z", video: SHA_A }]);
  holdForCard(card, { file, now: T0, restamp: true, write: "w-b" });
  releaseForYes(yesTo("vc-9", SHA_B, yesAt), { file });
  holdForCard(card, { file, now: T1, restamp: true, write: "w-b", version: 9, placed: T0 });
  assert.deepEqual(readHolds(file).holds, []);
});

test("a reopen never lets a yes he gave before it release a hold: on the board or gone, heard late or not", (t) => {
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const early = yesTo("vc-14", SHA_A, "2026-11-27T01:00:05.000Z");
  const card = { id: "vc-14", pr: 41, media: clip(SHA_A) };
  // His yes was not heard before his reopen, and the card has left the board: the entry moves to the reopen's time.
  const gone = holdsFile(t, []);
  holdForCard(card, { file: gone, now: T0 });
  assert.deepEqual(holdReopened("vc-14", undefined, { file: gone, now: reopened }), []);
  assert.deepEqual(readHolds(gone).holds.map((h) => [h.pr, h.since, h.video]), [[41, reopened.toISOString(), SHA_A]]);
  assert.deepEqual(releaseForYes(early, { file: gone }).released, []);
  assert.deepEqual(releaseForYes(yesTo("vc-14", SHA_A, "2026-11-27T01:00:20.000Z"), { file: gone }).released, [41]);
  // A reopen heard after a later write placed its hold: that entry keeps its later time, so the yes from before the
  // write does not release it.
  const late = holdsFile(t, []);
  const placed = new Date("2026-11-27T01:00:30.000Z");
  holdForCard(card, { file: late, now: placed, restamp: true, write: "w-l" });
  holdForCard(card, { file: late, now: placed, restamp: true, write: "w-l", version: 4, placed });
  holdReopened("vc-14", card, { file: late, now: reopened, version: 4 });
  assert.deepEqual(readHolds(late).holds.map((h) => [h.pr, h.since]), [[41, placed.toISOString()]]);
  assert.deepEqual(releaseForYes(yesTo("vc-14", SHA_A, "2026-11-27T01:00:10.000Z"), { file: late }).released, []);
  // A card that now shows no video keeps the video its entry was placed for.
  const stills = holdsFile(t, []);
  holdForCard(card, { file: stills, now: T0 });
  holdReopened("vc-14", { id: "vc-14", pr: 41 }, { file: stills, now: reopened, version: 5 });
  assert.deepEqual(readHolds(stills).holds.map((h) => [h.pr, h.video]), [[41, SHA_A]]);
  // A write the board read did not have yet keeps its entry; the card's other PR is still held again.
  const ahead = holdsFile(t, [{ pr: 41, reason: "video card vc-14 waits", card: "vc-14", since: T1.toISOString(), video: SHA_B, version: 11 }]);
  assert.deepEqual(holdReopened("vc-14", { ...card, ask: "and #42" }, { file: ahead, now: reopened, version: 10 }), [{ pr: 41, added: false }, { pr: 42, added: true }]);
  assert.deepEqual(readHolds(ahead).holds.map((h) => [h.pr, h.video, h.version]), [[41, SHA_B, 11], [42, SHA_A, 10]]);
  assert.throws(() => holdReopened("vc-14", undefined, { file: gone, now: new Date("2026-13-01T00:00:00.000Z") }), /no usable time/);
});

test("a reopen moves every entry of the card to its time: a write still on its way, a newer write's, a gone card's", (t) => {
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const later = new Date("2026-11-27T01:00:30.000Z");
  const early = yesTo("vc-16", SHA_A, "2026-11-27T01:00:05.000Z");
  const card = { id: "vc-16", pr: 41, media: clip(SHA_A) };
  const entry = { pr: 41, reason: "video card vc-16 waits", card: "vc-16", since: T0.toISOString(), video: SHA_A };
  // The board has the write but its answer is not back: he reopens, the answer comes, then his yes from before the reopen.
  const flight = holdsFile(t, []);
  holdForCard(card, { file: flight, now: T0, restamp: true, write: "w-f" });
  holdReopened("vc-16", card, { file: flight, now: reopened, version: 4 });
  holdForCard(card, { file: flight, now: later, restamp: true, write: "w-f", version: 4, placed: T0 });
  assert.deepEqual(readHolds(flight).holds.map((h) => [h.pr, h.since, h.pending]), [[41, reopened.toISOString(), undefined]]);
  assert.deepEqual(releaseForYes(early, { file: flight }).released, []);
  assert.deepEqual(releaseForYes(yesTo("vc-16", SHA_A, "2026-11-27T01:00:40.000Z"), { file: flight }).released, [41]);
  // A write newer than the board the reopen read keeps its entry and version, at the reopen's time.
  const ahead = holdsFile(t, [{ ...entry, version: 11, write: "w-a" }]);
  holdReopened("vc-16", card, { file: ahead, now: reopened, version: 10 });
  assert.deepEqual(readHolds(ahead).holds.map((h) => [h.pr, h.since, h.version]), [[41, reopened.toISOString(), 11]]);
  assert.deepEqual(releaseForYes(early, { file: ahead }).released, []);
  // Gone from the board, with a yes to another video since the reopen: nothing new is held, the entries still move.
  const answered = holdsFile(t, [entry, { ...entry, pr: 42 }]);
  releaseForYes(yesTo("vc-16", SHA_B, "2026-11-27T01:00:20.000Z"), { file: answered });
  assert.deepEqual(holdReopened("vc-16", undefined, { file: answered, now: reopened }), []);
  assert.deepEqual(readHolds(answered).holds.map((h) => [h.pr, h.since]), [[41, reopened.toISOString()], [42, reopened.toISOString()]]);
  assert.deepEqual(releaseForYes(early, { file: answered }).released, []);
  // Gone from the board, with a write's entry still pending: it moves too.
  const pending = holdsFile(t, [{ ...entry, pr: 43, write: "w-p", pending: true }]);
  holdReopened("vc-16", undefined, { file: pending, now: reopened });
  assert.deepEqual(readHolds(pending).holds.map((h) => [h.pr, h.since, h.pending]), [[43, reopened.toISOString(), true]]);
  assert.deepEqual(releaseForYes(yesTo("vc-16", SHA_A, "2026-11-27T01:00:05.000Z", 43), { file: pending }).released, []);
});

test("a yes from before a write's hold never marks it published over, whatever version the yes carries", (t) => {
  const file = holdsFile(t, []);
  const card = { id: "vc-17", pr: 41, media: clip(SHA_A) };
  const later = new Date("2026-11-27T01:00:30.000Z");
  holdForCard(card, { file, now: T0, restamp: true, write: "w-1" });
  holdForCard(card, { file, now: later, restamp: true, write: "w-2" });
  // w-1's answer was lost: it settles at the board read's 10. His yes from before w-2 is heard next, and takes that 10.
  holdForCard(card, { file, now: later, restamp: true, write: "w-1", version: 10, placed: T0, read: true });
  assert.deepEqual(releaseForYes(yesTo("vc-17", SHA_A, "2026-11-27T01:00:05.000Z"), { file }).kept, [{ pr: 41, card: "vc-17", why: "earlier" }]);
  assert.deepEqual(holdForCard(card, { file, now: later, restamp: true, write: "w-2", version: 8, placed: later }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.write, h.version]), [[41, "w-2", 8]]);
});

test("a write one that landed after it was published over takes back its hold, though his yes came before its hold was placed", (t) => {
  const file = holdsFile(t, []);
  const shown = { id: "vc-19", pr: 41, media: clip(SHA_A) };
  const other = { id: "vc-19", pr: 41, media: clip(SHA_B) };
  const later = new Date("2026-11-27T01:00:30.000Z");
  holdForCard(shown, { file, now: T0, restamp: true, write: "w-a" });
  assert.deepEqual(releaseForYes(yesTo("vc-19", SHA_A, "2026-11-27T01:00:05.000Z"), { file }).released, [41]);
  holdForCard(other, { file, now: later, restamp: true, write: "w-b" });
  // The board took w-b at 8, then w-a at 9: it shows the video he said yes to.
  assert.deepEqual(holdForCard(shown, { file, now: later, restamp: true, write: "w-a", version: 9, placed: T0 }), [{ pr: 41, added: false, approved: true }]);
  assert.deepEqual(holdForCard(other, { file, now: later, restamp: true, write: "w-b", version: 8, placed: later }), [{ pr: 41, added: false, over: true }]);
  assert.deepEqual(readHolds(file).holds, []);
});

test("a reopen holds again every PR of the yes he took back: one a later yes left out, one the card no longer names", (t) => {
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const entry = (/** @type {number} */ pr) => ({ pr, reason: "video card vc-18 waits", card: "vc-18", since: T0.toISOString(), video: SHA_A });
  const both = { itemId: "vc-18", at: "2026-11-27T01:00:05.000Z", decision: "approve", item: { pr: 41, ask: "and #42", videoSha: SHA_A, passkey: true } };
  // Gone from the board; the reopen is heard after a yes that named only one of the two.
  const gone = holdsFile(t, [entry(41), entry(42)]);
  assert.deepEqual(releaseForYes(both, { file: gone }).released, [41, 42]);
  releaseForYes(yesTo("vc-18", SHA_A, "2026-11-27T01:00:20.000Z"), { file: gone });
  assert.deepEqual(holdReopened("vc-18", undefined, { file: gone, now: reopened }), [{ pr: 42, added: true }]);
  assert.deepEqual(readHolds(gone).holds.map((h) => [h.pr, h.video, h.since]), [[42, SHA_A, reopened.toISOString()]]);
  // On the board, edited since his yes to name one PR, or to show no video.
  for (const card of [{ id: "vc-18", pr: 41, media: clip(SHA_A) }, { id: "vc-18", pr: 41 }]) {
    const file = holdsFile(t, [entry(41), entry(42)]);
    releaseForYes(both, { file });
    assert.deepEqual(holdReopened("vc-18", card, { file, now: reopened, version: 4 }).map((r) => [r.pr, r.added]).sort(), [[41, true], [42, true]]);
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video]).sort(), [[41, SHA_A], [42, SHA_A]]);
  }
});

test("a reopen's hold is not a refused write's to take back: on the board or gone", (t) => {
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const card = { id: "vc-20", pr: 41, media: clip(SHA_A) };
  for (const seen of [card, undefined]) {
    const file = holdsFile(t, []);
    // An edit with no new video placed its hold, and is not answered yet.
    assert.deepEqual(holdForCard(card, { file, now: T0, write: "w-e" }), [{ pr: 41, added: true }]);
    holdReopened("vc-20", seen, { file, now: reopened, version: 4 });
    assert.deepEqual(dropCardHold("vc-20", { file, prs: [41], write: "w-e" }), []);
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.since, h.write]), [[41, reopened.toISOString(), undefined]]);
  }
});

test("a reopen leaves a write its entry on a PR the reopen does not hold, and a yes heard again keeps its version", (t) => {
  const reopened = new Date("2026-11-27T01:00:07.000Z");
  const card = { id: "vc-22", pr: 41, media: clip(SHA_A) };
  const file = holdsFile(t, []);
  // An edit with no new video names #42 too; the board still names only #41 when he reopens.
  assert.deepEqual(holdForCard({ ...card, ask: "and #42" }, { file, now: T0, write: "w-e" }), [{ pr: 41, added: true }, { pr: 42, added: true }]);
  holdReopened("vc-22", card, { file, now: reopened, version: 4 });
  assert.deepEqual(dropCardHold("vc-22", { file, prs: [41, 42], write: "w-e" }), [42]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.write]), [[41, undefined]]);
  // His yes takes the entry's version; heard again, when it releases nothing, the record keeps it.
  const yes = yesTo("vc-22", SHA_A, "2026-11-27T01:00:20.000Z");
  assert.deepEqual(releaseForYes(yes, { file }).released, [41]);
  releaseForYes(yes, { file });
  const later = new Date("2026-11-27T01:00:30.000Z");
  holdForCard({ ...card, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-z" });
  assert.deepEqual(holdForCard({ ...card, media: clip(SHA_B) }, { file, now: later, restamp: true, write: "w-z", version: 3, placed: T1 }), [{ pr: 41, added: false, over: true }]);
});

test("a write published over keeps its hold on a PR nothing published over it names", (t) => {
  const file = holdsFile(t, []);
  const one = { id: "vc-21", pr: 41, media: clip(SHA_A) };
  const two = { id: "vc-21", pr: 41, ask: "and #42", media: clip(SHA_A) };
  const later = new Date("2026-11-27T01:00:30.000Z");
  holdForCard(one, { file, now: T0, restamp: true, write: "w-x" });
  assert.deepEqual(releaseForYes(yesTo("vc-21", SHA_A, "2026-11-27T01:00:05.000Z"), { file }).released, [41]);
  holdForCard(two, { file, now: later, restamp: true, write: "w-y" });
  // The board took w-y at 9, then w-x at 10; w-x's answer is heard first and puts its 10 on his yes.
  holdForCard(one, { file, now: later, restamp: true, write: "w-x", version: 10, placed: T0 });
  assert.deepEqual(holdForCard(two, { file, now: later, restamp: true, write: "w-y", version: 9, placed: later }), [{ pr: 41, added: false, over: true }, { pr: 42, added: false }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.video, h.pending, h.version]), [[42, SHA_A, undefined, 10]]);
  // Heard again, his yes keeps the landed version on its record.
  releaseForYes(yesTo("vc-21", SHA_A, "2026-11-27T01:00:05.000Z"), { file });
  holdForCard({ ...one, media: clip(SHA_B) }, { file, now: later, restamp: true, write: "w-z" });
  assert.deepEqual(holdForCard({ ...one, media: clip(SHA_B) }, { file, now: later, restamp: true, write: "w-z", version: 8, placed: later }), [{ pr: 41, added: false, over: true }]);
});

test("a board read's version is never put on his yes: a later write with the same video keeps its hold", (t) => {
  const file = holdsFile(t, []);
  const card = { id: "vc-15", pr: 41, media: clip(SHA_A) };
  holdForCard(card, { file, now: T0, restamp: true, write: "w-1" });
  releaseForYes(yesTo("vc-15", SHA_A, "2026-11-27T01:00:05.000Z"), { file });
  const later = new Date("2026-11-27T01:00:30.000Z");
  holdForCard(card, { file, now: later, restamp: true, write: "w-2" });
  // w-1's answer was lost; the board it reads is at 10 (other cards' writes), above the 8 w-2 landed at.
  holdForCard(card, { file, now: later, restamp: true, write: "w-1", version: 10, placed: T0, read: true });
  assert.deepEqual(holdForCard(card, { file, now: later, restamp: true, write: "w-2", version: 8, placed: later }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.write, h.version]), [[41, "w-2", 8]]);
});

test("two writes in flight when he says yes to the later one's video: neither leaves a hold, whichever is heard first", (t) => {
  const early = { id: "vc-10", pr: 41, media: clip(SHA_A) };
  const late = { id: "vc-10", pr: 41, media: clip(SHA_B) };
  for (const order of [["late", "early"], ["early", "late"]]) {
    const file = holdsFile(t, []);
    holdForCard(early, { file, now: T0, restamp: true, write: "w-early" });
    holdForCard(late, { file, now: T0, restamp: true, write: "w-late" });
    // The board took w-early at version 6, then w-late at 7: it shows the later video, and he says yes to it.
    assert.deepEqual(releaseForYes(yesTo("vc-10", SHA_B, "2026-11-27T01:00:05.000Z"), { file }).kept, [{ pr: 41, card: "vc-10", why: "write" }]);
    for (const which of order) {
      if (which === "late") holdForCard(late, { file, now: T1, restamp: true, write: "w-late", version: 7, placed: T0 });
      else holdForCard(early, { file, now: T1, restamp: true, write: "w-early", version: 6, placed: T0 });
    }
    assert.deepEqual(readHolds(file).holds, [], order.join(" then "));
  }
});

test("a reopen offered again after his next yes holds nothing; a reopened card that has left the board is held from the yes taken back", (t) => {
  const card = { id: "vc-11", pr: 41, media: clip(SHA_A) };
  const file = holdsFile(t, [OTHER]);
  holdForCard(card, { file, now: T0 });
  releaseForYes(yesTo("vc-11", SHA_A, "2026-11-27T01:00:05.000Z"), { file });
  // Gone from the board: held on the video and PRs of the yes he took back.
  assert.deepEqual(holdReopened("vc-11", undefined, { file, now: T1 }), [{ pr: 41, added: true }]);
  assert.deepEqual(holdReopened("vc-11", undefined, { file, now: T1 }), [{ pr: 41, added: false }]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card, h.video, h.since]), [[9, undefined, undefined, undefined], [41, "vc-11", SHA_A, T1.toISOString()]]);
  assert.deepEqual(releaseForYes(yesTo("vc-11", SHA_A, "2026-11-27T01:00:20.000Z"), { file }).released, [41]);
  // Both forms of the reopen, offered again after that yes, hold nothing; a card he never said yes to has nothing to put back.
  assert.deepEqual(holdReopened("vc-11", undefined, { file, now: T1 }), []);
  assert.deepEqual(holdReopened("vc-11", card, { file, now: T1, version: 4 }), [{ pr: 41, added: false, approved: true }]);
  assert.deepEqual(holdReopened("vc-12", undefined, { file, now: T1 }), []);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [9]);
});

test("a card on the board is a lost write's only when it shows that write's video and names the same PRs", () => {
  const card = { id: "vc-13", pr: 41, media: clip(SHA_A) };
  assert.equal(sameVideo(card, { ...card, title: "Another title" }), true);
  assert.equal(sameVideo({ ...card, media: clip(SHA_B) }, card), false);
  // The same video under another PR is another write's card: settling on it would read that write as published over.
  assert.equal(sameVideo({ ...card, pr: 42 }, card), false);
  assert.equal(sameVideo({ ...card, ask: "Also #42?" }, card), false);
  assert.equal(sameVideo(undefined, card), false);
  assert.equal(sameVideo({ id: "vc-13", pr: 41 }, { id: "vc-13", pr: 41 }), false);
});

test("a write with no new video holds beside another write's pending entry, which stays that write's", (t) => {
  const file = holdsFile(t, []);
  holdForCard({ id: "vc-8", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-x" });
  // The pending entry goes if its write is refused, so the edit that names the PR holds it itself.
  assert.deepEqual(holdForCard({ id: "vc-8", pr: 41, media: clip(SHA_A) }, { file, now: T1, write: "w-edit" }), [{ pr: 41, added: true }]);
  holdForCard({ id: "vc-8", pr: 41, media: clip(SHA_A) }, { file, now: new Date("2026-11-27T01:00:20.000Z"), restamp: true });
  assert.deepEqual(readHolds(file).holds.map((h) => [h.video, h.write, h.since]), [[SHA_B, "w-x", T0.toISOString()], [SHA_A, "w-edit", "2026-11-27T01:00:20.000Z"]]);
  assert.deepEqual(dropCardHold("vc-8", { file, prs: [41], write: "w-x" }), [41]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.write), ["w-edit"]);
});

test("rekeyCardHold drops a provisional hold his yes on the named card already covers, and moves any other", (t) => {
  const pending = (/** @type {number} */ pr) => ({ pr, reason: "video card say-pending-3 waits", card: "say-pending-3", since: T0.toISOString(), video: SHA_A });
  const file = holdsFile(t, [pending(41), pending(42)]);
  // He answered before the POST response returned: nothing was under the card's id to release.
  assert.deepEqual(releaseForYes(yesTo("out-9", SHA_A, "2026-11-27T01:00:05.000Z"), { file }), { released: [], kept: [] });
  assert.deepEqual(rekeyCardHold("say-pending-3", "out-9", { file }), [42]);
  assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[42, "out-9"]]);
});

test("rekeyCardHold moves the hold when the yes was earlier, to another video, or to another card", (t) => {
  for (const reply of [yesTo("out-9", SHA_A, "2026-11-27T00:59:00.000Z"), yesTo("out-9", SHA_B, "2026-11-27T01:00:05.000Z"), yesTo("out-8", SHA_A, "2026-11-27T01:00:05.000Z")]) {
    const file = holdsFile(t, [{ pr: 41, reason: "video card say-pending-4 waits", card: "say-pending-4", since: T0.toISOString(), video: SHA_A }]);
    releaseForYes(reply, { file });
    assert.deepEqual(rekeyCardHold("say-pending-4", "out-9", { file }), [41]);
    assert.deepEqual(readHolds(file).holds.map((h) => [h.pr, h.card]), [[41, "out-9"]]);
  }
});

test("a card found after its post is not held for a PR his yes already covers", (t) => {
  const file = holdsFile(t, []);
  releaseForYes({ itemId: "out-10", at: "2026-11-27T01:00:05.000Z", decision: "approve", item: { pr: 41, title: "and #42", videoSha: SHA_A, passkey: true } }, { file });
  assert.deepEqual(holdForCard({ id: "out-10", pr: 41, title: "and #42 and #44", media: clip(SHA_A) }, { file, now: T1, placed: T0 }), [
    { pr: 41, added: false, approved: true },
    { pr: 42, added: false, approved: true },
    { pr: 44, added: true },
  ]);
  assert.deepEqual(readHolds(file).holds.map((h) => h.pr), [44]);
});

test("the record of his yeses is never a hold, and an unreadable one stops no re-hold", (t) => {
  const file = holdsFile(t, []);
  holdForCard({ id: "vc-11", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" });
  releaseForYes(yesTo("vc-11", SHA_B, "2026-11-27T01:00:05.000Z"), { file });
  assert.deepEqual(readHolds(file).holds, []);
  assert.deepEqual(fileHolds(41, { file, rngStop: path.join(path.dirname(file), "no-stop") }), []);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => !name.endsWith(".lock")).sort(), ["holds.json", "holds.json.yeses.json"]);
  fs.writeFileSync(`${file}.yeses.json`, "{not json");
  assert.deepEqual(holdForCard({ id: "vc-11", pr: 41, media: clip(SHA_B) }, { file, now: T1, restamp: true, write: "w-b", version: 7, placed: T0 }), [{ pr: 41, added: true }]);
});

test("two entries of one card on one PR read as one hold line", (t) => {
  const file = holdsFile(t, []);
  holdForCard({ id: "vc-12", pr: 41, media: clip(SHA_A) }, { file, now: T0, restamp: true, write: "w-a" });
  holdForCard({ id: "vc-12", pr: 41, media: clip(SHA_B) }, { file, now: T0, restamp: true, write: "w-b" });
  assert.equal(fileHolds(41, { file, rngStop: path.join(path.dirname(file), "no-stop") }).length, 1);
  assert.deepEqual(fileHolds(41, { file, rngStop: path.join(path.dirname(file), "no-stop"), ignoreCard: "vc-12" }), []);
});
