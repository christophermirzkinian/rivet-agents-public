import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { boundTickets, MERGED_TICKET_READS, MERGED_TICKETS, mergedTickets, PR_QUERY, PR_TICKET_QUERY, SNAPSHOT_BYTES_MAX } from "../lib/ops/github.mjs";
import { bodyImages, IMAGE_BYTES_MAX, prImages, prTicket, readAsset, releaseAsset } from "../lib/ops/pr-ticket.mjs";

const STILL = "https://github.com/example-org/example-repo/releases/download/pr-stills/9352-after.png";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
process.env.RIVET_REPOS = "example-org/example-repo";

// The shapes of real PR bodies: an ask line and a tier line in front, "What changes" for the plan.
const WHAT_CHANGES = `Ask a-1, slice S4 (Rivet).

Tier: high (computed: rivet server push/quiet and shared files)

## What changes

**A card push held back for the card on screen now rings once later.**
- Today the app skips a card push when it is open on that card. Now it rings once later.
- It rings only if a fresh read of the board still shows the card waiting.

## Stills

| Before | After |
|---|---|
| ![before](https://github.com/example-org/example-repo/releases/download/pr-stills/9352-before.png) | <img src="${STILL}" width="300"> |

## Tests
- vitest 412 passed
`;

const WHY_AND_WHAT = `Refs the reaper ask

## Why
In 24 h the scratch reaper freed 0 GB: each run kept 20 ended chats' folders as "holds a worktree".

## What
- A clone no longer keeps its ended session's folder once it is settled.
- \`pnpm test\` covers the new rules.

## Outcome
Freed 9.6 GB on the first run.
`;

test("prTicket reads a What changes body: the plan's lead and points, no problem, and its stills", () => {
  const ticket = prTicket(WHAT_CHANGES, [], ["rivet/src/server/push.ts"]);
  assert.equal(ticket.problem, undefined);
  assert.deepEqual(ticket.plan, {
    lead: "A card push held back for the card on screen now rings once later.",
    points: ["Today the app skips a card push when it is open on that card. Now it rings once later.", "It rings only if a fresh read of the board still shows the card waiting."],
  });
  assert.deepEqual(ticket.imageUrls, ["https://github.com/example-org/example-repo/releases/download/pr-stills/9352-before.png", STILL]);
  assert.equal(ticket.visual, undefined);
  assert.equal(ticket.summary, "A card push held back for the card on screen now rings once later.");
});

const review = (/** @type {string} */ body, /** @type {Partial<{ association: string, login: string }>} */ over = {}) => ({ body, association: "OWNER", login: "owner", ...over });

test("prTicket reads Why, What and Outcome headings, and counts the self-review rounds", () => {
  const comments = [review("Self-review (tier: standard, round 1)\nReviewed head: aaaaaaa1\n..."), review("a reply"), review("  Self-review (tier: standard, round 2)\nReviewed head: bbbbbbb2")];
  const ticket = prTicket(WHY_AND_WHAT, comments, ["rivet/web/src/views/chat-peek.ts"]);
  assert.equal(ticket.problem, `In 24 h the scratch reaper freed 0 GB: each run kept 20 ended chats' folders as "holds a worktree".`);
  assert.deepEqual(ticket.plan, { lead: "A clone no longer keeps its ended session's folder once it is settled.", points: ["pnpm test covers the new rules."] });
  assert.equal(ticket.outcome, "Freed 9.6 GB on the first run.");
  assert.equal(ticket.rounds, 2);
  assert.equal(ticket.visual, true);
});

test("prTicket counts a round once per reviewed head, only from a header line, and only by the PR's author or the repo's members", () => {
  const head = (/** @type {string} */ sha) => `Self-review (tier: standard, round 1)\nReviewed head: ${sha}`;
  const comments = [
    review(head("aaaaaaa1")),
    review(head("aaaaaaa1")),
    review("Not a Self-review (tier: standard)\nReviewed head: ccccccc3"),
    review("Quote:\n```\nSelf-review (tier: standard)\nReviewed head: ddddddd4\n```"),
    review(head("eeeeeee5"), { association: "NONE", login: "stranger" }),
    review(head("fffffff6"), { association: "CONTRIBUTOR", login: "pr-author" }),
    review("Self-review (tier: standard, round 3)"),
  ];
  assert.equal(prTicket(WHY_AND_WHAT, comments, [], { author: "pr-author" }).rounds, 2);
});

test("prTicket takes a body with no headings as its problem, past the routing lines, and an empty body as nothing", () => {
  const ticket = prTicket("Tier: standard\n\nThe banner's Play button sat under the bottom bar on a small screen.\n\nMore after.");
  assert.deepEqual(ticket, { problem: "The banner's Play button sat under the bottom bar on a small screen.", summary: "The banner's Play button sat under the bottom bar on a small screen." });
  assert.deepEqual(prTicket(""), {});
  assert.deepEqual(prTicket(null), {});
});

test("prTicket keeps a deeper heading inside its section and no fence line in a section's text", () => {
  const ticket = prTicket("## Why\nThe reason.\n### Detail\nMore of the reason.\n\n## What\n```\ncode\n```\n- One change\n### Also\n- Two change\n\n## Outcome\nIt works.");
  assert.equal(ticket.problem, "The reason. More of the reason.");
  assert.deepEqual(ticket.plan, { lead: "One change", points: ["Two change"] });
  assert.equal(ticket.outcome, "It works.");
});

test("prTicket reads the ticket sections under a title heading, and a ticket heading under another starts its own section", () => {
  const titled = prTicket("# Ticket\n## Why\nThe problem.\n## Plan\n- Make the change.\n## Outcome\nThe result.");
  assert.equal(titled.problem, "The problem.");
  assert.deepEqual(titled.plan, { lead: "Make the change.", points: [] });
  assert.equal(titled.outcome, "The result.");
  const nested = prTicket("## Why\nThe problem.\n### Outcome\nThe result.");
  assert.equal(nested.problem, "The problem.");
  assert.equal(nested.outcome, "The result.");
});

test("prTicket reads no HTML comment as ticket text or stills, and an unclosed one hides the rest", () => {
  const template = prTicket(`## Problem\n<!-- What is wrong. -->\n\n## Plan\n<!--\nThe steps.\n![still](${STILL})\n-->\n- \n\n## Notes\n<!--\nGuidance a reader never sees.\n-->`);
  assert.deepEqual(template, {});
  const filled = prTicket(`## Problem\nThe bar hid the button.<!-- a note -->\n\n## Plan\n- Lift the bar.\n<!-- unclosed\n## Outcome\nHidden.`);
  assert.equal(filled.problem, "The bar hid the button.");
  assert.deepEqual(filled.plan, { lead: "Lift the bar.", points: [] });
  assert.equal(filled.outcome, undefined);
});

test("prTicket reads a comment opener in code or mid-line as text, as GitHub shows it", () => {
  const spanned = prTicket("## Problem\nThe parser reads `<!--` as a comment.\n\n## Plan\n- Strip block comments only.");
  assert.equal(spanned.problem, "The parser reads <!-- as a comment.");
  assert.deepEqual(spanned.plan, { lead: "Strip block comments only.", points: [] });
  const fenced = prTicket("## Problem\n```\n<!--\n```\nShown.\n\n## Plan\n- Kept.");
  assert.equal(fenced.problem, "Shown.");
  assert.deepEqual(fenced.plan, { lead: "Kept.", points: [] });
  // A fence closes only on a run of its own character at least as long, with nothing after it but spaces.
  for (const [open, inner, close] of [["````", "```", "````"], ["~~~", "```", "~~~ "], ["   ```", "```js", "```"]]) {
    const ticket = prTicket(`## Problem\n${open}\n${inner}\n<!--\n${close}\nShown.\n\n## Plan\n- Kept.`);
    assert.equal(ticket.problem, "Shown.", open);
    assert.deepEqual(ticket.plan, { lead: "Kept.", points: [] }, open);
  }
  assert.equal(prTicket("## Problem\n    ```\nShown.").problem, "``` Shown.");
  assert.equal(prTicket("## Problem\n``` a`b\nShown.").problem, "`` ab Shown.");
  assert.equal(prTicket("## Problem\nText <!-- hidden --> shown.").problem, "Text shown.");
  assert.equal(prTicket("## Problem\n<!-- hidden --> The rest.").problem, undefined);
});

test("readAsset returns the asset's bytes and aborts a download past its cap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-asset-"));
  const small = path.join(dir, "small.sh");
  const big = path.join(dir, "big.sh");
  fs.writeFileSync(small, "#!/bin/sh\nprintf abc\n", { mode: 0o755 });
  fs.writeFileSync(big, `#!/bin/sh\nhead -c ${IMAGE_BYTES_MAX + 3_000_000} /dev/zero\n`, { mode: 0o755 });
  try {
    assert.equal((await readAsset(small, "o/r", 1))?.toString(), "abc");
    assert.equal(await readAsset(big, "o/r", 1), null);
    assert.equal(await readAsset(small, "o/r", 1, { max: 2 }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prTicket counts a diff past the files it reads as visual", () => {
  assert.equal(prTicket("## Why\nx", [], ["rivet/src/server/a.ts"], { changedFiles: 101 }).visual, true);
  assert.equal(prTicket("## Why\nx", [], ["rivet/src/server/a.ts"], { changedFiles: 100 }).visual, undefined);
  assert.equal(prTicket("## Why\nx", [], ["rivet/banner-app/src/a.ts"]).visual, true);
});

test("prTicket bounds each field and keeps a fenced heading out of the sections", () => {
  const long = "x".repeat(900);
  const ticket = prTicket(`## Why\n${long}\n\n## Plan\n\`\`\`\n## Outcome\nnot a heading\n\`\`\`\n- ${long}\n- b\n- c\n- d\n- e`);
  assert.ok(/** @type {string} */ (ticket.problem).length <= 300);
  assert.equal(ticket.outcome, undefined);
  assert.ok(/** @type {{ points: string[] }} */ (ticket.plan).points.length <= 4);
  assert.ok(/** @type {{ points: string[] }} */ (ticket.plan).points.every((p) => p.length <= 200));
});

test("bodyImages and releaseAsset take only https stills, and release assets of an allowed repo", () => {
  assert.deepEqual(bodyImages(`![a](http://x.test/a.png) ![b](${STILL}) ${"![c](https://x.test/c.png) ".repeat(9)}`), [STILL, "https://x.test/c.png"]);
  assert.deepEqual(releaseAsset(STILL), { repo: "example-org/example-repo", tag: "pr-stills", name: "9352-after.png", key: `${"example-org/example-repo".toLowerCase()}/pr-stills/9352-after.png` });
  assert.equal(releaseAsset(STILL.replace("after", "%61fter"))?.key, releaseAsset(STILL)?.key);
  assert.equal(releaseAsset(STILL.replace("after", "%E0%A4%A")), null);
  assert.equal(releaseAsset("https://github.com/someone/else/releases/download/t/a.png"), null);
  assert.equal(releaseAsset("https://github.com/user-attachments/assets/abc"), null);
});

/**
 * A gh that lists the release's assets with their ids and sizes, and a download of an asset by its id.
 * @param {Record<string, Buffer>} files @param {string[][]} runs
 */
const fakeGh = (files, runs) => {
  const names = Object.keys(files);
  const exec = async (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
    runs.push(args);
    return { stdout: JSON.stringify({ assets: names.map((name, i) => ({ id: i + 1, name, size: files[name].length })) }), stderr: "" };
  };
  const download = async (/** @type {string} */ _bin, /** @type {string} */ repo, /** @type {number} */ id) => {
    runs.push(["asset", repo, names[id - 1]]);
    return files[names[id - 1]];
  };
  return { exec: /** @type {any} */ (exec), download };
};
const asset = (/** @type {string} */ name) => `https://github.com/example-org/example-repo/releases/download/pr-stills/${name}`;

test("prImages fetches each release still once into the media store by sha256, and skips one too big or not an image", async () => {
  /** @type {string[][]} */
  const runs = [];
  const gh = fakeGh({ "a.png": PNG, "big.png": Buffer.alloc(IMAGE_BYTES_MAX + 1), "text.png": Buffer.from("not an image") }, runs);
  /** @type {string[]} */
  const put = [];
  const prs = () => [{ ticket: { imageUrls: [asset("a.png"), asset("%61.png"), asset("big.png"), asset("text.png"), "https://github.com/user-attachments/assets/abc"] } }];
  const cache = new Map();
  const first = /** @type {any[]} */ (prs());
  await prImages(first, { ...gh, ghBin: "gh", cache, put: async (sha) => void put.push(sha) });
  assert.equal(first[0].ticket.imageUrls, undefined);
  assert.equal(first[0].ticket.images.length, 1);
  assert.equal(first[0].ticket.images[0].type, "image/png");
  assert.match(first[0].ticket.images[0].sha256, /^[0-9a-f]{64}$/);
  const downloads = runs.filter((args) => args[0] === "asset");
  // By the listed asset's id, in the asset's repo; the big one is refused from its listed size, never downloaded; the
  // second spelling of a.png is the same asset.
  assert.deepEqual(downloads, [["asset", "example-org/example-repo", "a.png"], ["asset", "example-org/example-repo", "text.png"]]);
  const again = /** @type {any[]} */ (prs());
  const before = runs.length;
  await prImages(again, { ...gh, ghBin: "gh", cache, put: async (sha) => void put.push(sha) });
  assert.equal(runs.length, before);
  assert.equal(put.length, 1);
  assert.deepEqual(again[0].ticket.images, first[0].ticket.images);
});

test("prImages never throws: a bad URL or a failing upload leaves the PR without stills, and the log names no asset", async () => {
  /** @type {{ event: string, data: any }[]} */
  const logged = [];
  const prs = /** @type {any[]} */ ([{ number: 7, ticket: { imageUrls: [asset("%E0%A4%A.png"), asset("secret-name.png")] } }]);
  await prImages(prs, {
    ...fakeGh({ "secret-name.png": PNG }, []),
    ghBin: "gh",
    cache: new Map(),
    put: async () => {
      throw new Error("upload failed for secret-name.png");
    },
    log: (event, data) => void logged.push({ event, data }),
  });
  assert.equal(prs[0].ticket.imageUrls, undefined);
  assert.equal(prs[0].ticket.images, undefined);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].data.pr, 7);
  assert.match(logged[0].data.still, /^[0-9a-f]{10}$/);
  assert.doesNotMatch(JSON.stringify(logged), /secret-name/);
});

test("prImages fetches a remembered still again once the media store no longer has it", async () => {
  /** @type {string[][]} */
  const runs = [];
  const cache = new Map();
  let there = true;
  let now = 0;
  const deps = { ...fakeGh({ "a.png": PNG }, runs), ghBin: "gh", cache, put: async () => {}, exists: async () => there, now: () => now };
  await prImages(/** @type {any[]} */ ([{ ticket: { imageUrls: [asset("a.png")] } }]), deps);
  now += 11 * 60_000;
  await prImages(/** @type {any[]} */ ([{ ticket: { imageUrls: [asset("a.png")] } }]), deps);
  assert.equal(runs.filter((args) => args[0] === "asset").length, 1);
  there = false;
  now += 11 * 60_000;
  const back = /** @type {any[]} */ ([{ ticket: { imageUrls: [asset("a.png")] } }]);
  await prImages(back, deps);
  assert.equal(runs.filter((args) => args[0] === "asset").length, 2);
  assert.equal(back[0].ticket.images.length, 1);
});

test("prImages tries a still again after a failed fetch", async () => {
  let fail = true;
  const ok = fakeGh({ "9352-after.png": PNG }, []);
  const exec = async (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    if (fail) throw new Error("network down");
    return ok.exec(bin, args);
  };
  const cache = new Map();
  /** @type {string[]} */
  const logged = [];
  const deps = { exec: /** @type {any} */ (exec), download: ok.download, ghBin: "gh", cache, put: async () => {}, log: (/** @type {string} */ event) => void logged.push(event) };
  const one = /** @type {any[]} */ ([{ ticket: { imageUrls: [STILL] } }]);
  await prImages(one, deps);
  assert.equal(one[0].ticket.images, undefined);
  assert.deepEqual(logged, ["ops-pr-still-failed"]);
  fail = false;
  const two = /** @type {any[]} */ ([{ ticket: { imageUrls: [STILL] } }]);
  await prImages(two, deps);
  assert.equal(two[0].ticket.images.length, 1);
});

test("prImages remembers a refused still for ten minutes only, then fetches it again", async () => {
  /** @type {string[][]} */
  const runs = [];
  const files = { "late.png": Buffer.from("not an image") };
  const gh = fakeGh(files, runs);
  let clock = 0;
  const deps = { ...gh, ghBin: "gh", cache: new Map(), put: async () => {}, now: () => clock };
  const one = /** @type {any[]} */ ([{ ticket: { imageUrls: [asset("late.png")] } }]);
  await prImages(one, deps);
  assert.equal(one[0].ticket.images, undefined);
  files["late.png"] = PNG;
  clock = 9 * 60_000;
  const two = /** @type {any[]} */ ([{ ticket: { imageUrls: [asset("late.png")] } }]);
  await prImages(two, deps);
  assert.equal(two[0].ticket.images, undefined);
  clock = 10 * 60_000;
  const three = /** @type {any[]} */ ([{ ticket: { imageUrls: [asset("late.png")] } }]);
  await prImages(three, deps);
  assert.equal(three[0].ticket.images.length, 1);
  assert.equal(runs.filter((args) => args[0] === "asset").length, 2);
});

test("the PR queries ask for changed files", () => {
  for (const query of [PR_QUERY, PR_TICKET_QUERY]) {
    assert.match(query, /changedFiles/);
    assert.match(query, /files\(first: 100\) \{ nodes \{ path/);
  }
});

test("mergedTickets drops a cached ticket when the open PR's reading has none", async () => {
  const tickets = new Map();
  const gh = async () => {
    throw new Error("no merged reads here");
  };
  await mergedTickets([], [{ repo: "o/r", number: 1, ticket: { problem: "Old body." } }], tickets, gh, () => {});
  assert.equal(tickets.has("o/r#1"), true);
  await mergedTickets([], [{ repo: "o/r", number: 1 }], tickets, gh, () => {});
  assert.equal(tickets.has("o/r#1"), false);
});

test("mergedTickets reads a merged PR's body once, a few a pass, keeps an open PR's ticket, and tries a failed read again", async () => {
  /** @type {string[]} */
  const asked = [];
  let fail = true;
  const gh = async (/** @type {string[]} */ args) => {
    const number = args.find((arg) => arg.startsWith("number="))?.slice(7) ?? "";
    asked.push(number);
    if (number === "3" && fail) throw new Error("network down");
    return JSON.stringify({ data: { repository: { pullRequest: { body: `## Why\nReason ${number}.`, changedFiles: 1, files: { nodes: [] }, author: { login: "a" }, comments: { nodes: [] } } } } });
  };
  /** @type {string[]} */
  const logged = [];
  const tickets = new Map();
  const merged = () => /** @type {any[]} */ (Array.from({ length: MERGED_TICKET_READS + 2 }, (_, i) => ({ repo: "o/r", number: i + 1 })));
  const open = /** @type {any[]} */ ([{ repo: "o/r", number: 1, ticket: { problem: "From the open read." } }]);
  const first = merged();
  await mergedTickets(first, open, tickets, gh, (/** @type {string} */ event) => void logged.push(event));
  assert.equal(first[0].ticket.problem, "From the open read.");
  assert.equal(first[1].ticket.problem, "Reason 2.");
  assert.equal(first[2].ticket, undefined);
  assert.deepEqual(asked, ["2", "3", "4", "5", "6"]);
  assert.deepEqual(logged, ["ops-github-merged-ticket-failed"]);
  fail = false;
  const second = merged();
  await mergedTickets(second, [], tickets, gh, () => {});
  assert.deepEqual(asked.slice(5), ["3", "7"]);
  assert.ok(second.every((pr) => pr.ticket));
});

test("mergedTickets keeps the newest open reading on a pass with no merged refresh, and tickets only the newest merged", async () => {
  /** @type {string[]} */
  const asked = [];
  const gh = async (/** @type {string[]} */ args) => {
    asked.push(args.find((arg) => arg.startsWith("number="))?.slice(7) ?? "");
    return JSON.stringify({ data: { repository: { pullRequest: { body: "## Why\nRead after the merge.", changedFiles: 1, files: { nodes: [] }, author: { login: "a" }, comments: { nodes: [] } } } } });
  };
  const tickets = new Map();
  await mergedTickets([], [{ repo: "o/r", number: 1, ticket: { problem: "Old body." } }], tickets, gh, () => {});
  await mergedTickets([], [{ repo: "o/r", number: 1, ticket: { problem: "Edited body." } }], tickets, gh, () => {});
  const merged = /** @type {any[]} */ (Array.from({ length: MERGED_TICKETS + 1 }, (_, i) => ({ repo: "o/r", number: i + 1 })));
  merged[MERGED_TICKETS].ticket = { problem: "Attached on an earlier pass." };
  for (const pr of merged.slice(1, MERGED_TICKETS)) tickets.set(`o/r#${pr.number}`, null);
  await mergedTickets(merged, [], tickets, gh, () => {});
  assert.equal(merged[0].ticket.problem, "Edited body.");
  assert.equal(merged[MERGED_TICKETS].ticket, undefined);
  assert.deepEqual(asked, []);
});

test("boundTickets spends the room left on the repo owner's open PRs (ready, then drafts), then the newest merged, then others' PRs", () => {
  const ticket = { problem: "é".repeat(300), plan: { lead: "é".repeat(300), points: Array(4).fill("é".repeat(200)) }, outcome: "é".repeat(300) };
  const size = Buffer.byteLength(`,"ticket":${JSON.stringify(ticket)}`);
  const pr = (/** @type {number} */ number, /** @type {string} */ author, draft = false) => ({ repo: "o/r", number, author, draft, title: number === 4 ? "Names a-12" : "Tidy" });
  const base = { prs: [pr(1, "o", true), pr(2, "someone"), pr(3, "o"), pr(4, "someone", true)], merged: [{ number: 9 }, { number: 8 }] };
  const sized = (/** @type {number} */ room) => {
    const padding = "x".repeat(SNAPSHOT_BYTES_MAX - Buffer.byteLength(JSON.stringify({ padding: "", ...base })) - room * size - 10);
    return boundTickets({ padding, prs: base.prs.map((one) => ({ ...one, ticket })), merged: base.merged.map((one) => ({ ...one, ticket })) });
  };
  const ticketed = (/** @type {any} */ sent) => [...sent.prs, ...sent.merged].filter((one) => "ticket" in one).map((one) => one.number);
  assert.deepEqual(ticketed(sized(1)), [3]);
  assert.deepEqual(ticketed(sized(2)), [1, 3]);
  assert.deepEqual(ticketed(sized(3)), [1, 3, 9]);
  assert.deepEqual(ticketed(sized(4)), [1, 3, 9, 8]);
  assert.deepEqual(ticketed(sized(5)), [1, 2, 3, 9, 8]);
  assert.deepEqual(ticketed(sized(6)), [1, 2, 3, 4, 9, 8]);
  const sent = sized(2);
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) <= SNAPSHOT_BYTES_MAX);
  assert.deepEqual(boundTickets({ prs: [{ number: 1 }], merged: null }), { prs: [{ number: 1 }], merged: null });
});

test("boundTickets keeps a dropped ticket's visual flag, and counts each still as the media ref it becomes", () => {
  const visual = { visual: true, problem: "é".repeat(400) };
  const padding = "x".repeat(SNAPSHOT_BYTES_MAX - 200);
  const kept = boundTickets({ padding, prs: [{ number: 1, ticket: visual }], merged: null });
  assert.deepEqual(kept.prs[0], { number: 1, ticket: { visual: true } });
  const stills = { problem: "p", imageUrls: Array.from({ length: 20 }, (_, i) => `https://github.com/o/r/releases/download/s/${i}.png`) };
  const room = SNAPSHOT_BYTES_MAX - Buffer.byteLength(JSON.stringify({ padding: "", prs: [{ number: 1 }], merged: null })) - Buffer.byteLength(`,"ticket":${JSON.stringify(stills)}`) - 50;
  const out = boundTickets({ padding: "x".repeat(room), prs: [{ number: 1, ticket: stills }], merged: null });
  assert.equal("ticket" in out.prs[0], false);
});

test("boundTickets trims the oldest merged rows when the snapshot is past the server's size with no tickets", () => {
  const merged = Array.from({ length: 4000 }, (_, i) => ({ repo: "o/r", number: 4000 - i, title: "漢".repeat(60), at: "2026-11-29T00:00:00Z" }));
  const sent = boundTickets({ prs: [], merged });
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) <= SNAPSHOT_BYTES_MAX);
  const kept = /** @type {any[]} */ (sent.merged);
  assert.ok(kept.length > 0 && kept.length < merged.length);
  assert.equal(kept[0].number, 4000);
  assert.equal(merged.length, 4000);
});

// An open PR as parseOpenPrs sends it, at its largest: a 300-character multibyte title and ten failing check names.
const openPr = (/** @type {number} */ number, /** @type {object} */ extra = {}) => ({
  repo: "o/r",
  number,
  title: "漢".repeat(300),
  url: `https://github.com/o/r/pull/${number}`,
  draft: false,
  author: "someone",
  labels: [],
  updatedAt: `2026-11-${String(1 + (number % 28)).padStart(2, "0")}T00:00:${String(number % 60).padStart(2, "0")}Z`,
  checks: { state: "fail", passed: 1, failed: 10, pending: 0, failing: Array.from({ length: 10 }, (_, k) => `check-${k}-${"x".repeat(110)}`) },
  ...extra,
});
const heldLines = Array.from({ length: 20 }, (_, k) => `HOLD ${k}: ${"h".repeat(190)}`);
const logged = () => {
  /** @type {[string, any][]} */
  const events = [];
  return { events, log: (/** @type {string} */ event, /** @type {any} */ data) => events.push([event, data]) };
};

test("boundTickets with no merged rows left cuts open PRs' long titles first, oldest first, and keeps every PR and check name", () => {
  // 240 PRs at about 2.3 KiB each: past 480 KiB by under what their long titles weigh.
  const prs = Array.from({ length: 240 }, (_, i) => openPr(i + 1));
  const before = Buffer.byteLength(JSON.stringify({ prs, merged: null }));
  assert.ok(before > SNAPSHOT_BYTES_MAX);
  const { events, log } = logged();
  const sent = /** @type {any} */ (boundTickets({ prs, merged: null, prsComplete: true }, log));
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) <= SNAPSHOT_BYTES_MAX);
  assert.equal(sent.prs.length, 240);
  assert.equal(sent.prsComplete, true);
  assert.equal(sent.prsNotShown, undefined);
  assert.deepEqual(events, []);
  const oldestFirst = [...sent.prs].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  assert.equal([...oldestFirst[0].title].length, 80, "the oldest cut theirs");
  assert.equal(oldestFirst.at(-1).title.length, 300, "the newest kept theirs");
  assert.ok(sent.prs.every((/** @type {any} */ pr) => pr.checks.failed === 10 && pr.checks.failing.length === 10), "check names stay: dismissal reads them");
});

test("boundTickets leaves out the oldest PRs that hold nothing, counted and logged, never a held one", () => {
  // Every third PR holds eight hold lines (about 160 KiB together, which never shed); three more hold by their labels.
  const held = new Set(Array.from({ length: 100 }, (_, i) => 3 * (i + 1)));
  const holds = heldLines.slice(0, 8);
  // #4 by its label, #5 by a label redaction changed, #7 by the one-tap verdict on its raw labels, #10 by the shepherd's
  // verdict; #11 has a failure with no name, which the server will not let be dismissed.
  const labelled = new Set([4, 5, 7, 10, 11]);
  const prs = Array.from({ length: 300 }, (_, i) => {
    const number = i + 1;
    if (held.has(number)) return openPr(number, { hold: holds[0], holds });
    if (number === 4) return openPr(number, { labels: ["merge-hold"] });
    if (number === 5) return openPr(number, { labels: ["API_KEY=[redacted]"] });
    if (number === 7) return openPr(number, { oneTap: { eligible: false, reasons: ["hold label [redacted]"] } });
    if (number === 10) return openPr(number, { shepherd: { action: "idle", reason: "idle but held: push-queue" } });
    if (number === 11) return openPr(number, { checks: { ...openPr(number).checks, failed: 11 } });
    return openPr(number);
  });
  const { events, log } = logged();
  const sent = /** @type {any} */ (boundTickets({ prs, merged: null, prsComplete: true }, log));
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) <= SNAPSHOT_BYTES_MAX);
  const shown = new Set(sent.prs.map((/** @type {any} */ pr) => pr.number));
  for (const number of [...held, ...labelled]) assert.ok(shown.has(number), `held #${number} shown`);
  for (const pr of sent.prs.filter((/** @type {any} */ one) => held.has(one.number))) assert.deepEqual([pr.hold, pr.holds], [holds[0], holds], "a hold is never shed");
  assert.ok(sent.prs.every((/** @type {any} */ pr) => [...pr.title].length <= 80 && pr.checks.failing.length === 10), "titles cut, check names kept");
  assert.equal(sent.prsComplete, false);
  assert.equal(sent.prsNotShown, 300 - sent.prs.length);
  assert.ok(sent.prsNotShown > 0);
  const notShown = events.find(([event]) => event === "ops-github-prs-not-shown")?.[1];
  assert.equal(notShown.count, sent.prsNotShown);
  assert.deepEqual(new Set(notShown.prs), new Set(prs.map((pr) => pr.number).filter((n) => !shown.has(n))));
  // The ones left out are the oldest: none left out is newer than one shown that holds nothing.
  const at = (/** @type {number} */ n) => prs[n - 1].updatedAt;
  const newestOut = notShown.prs.map(at).sort().at(-1);
  assert.ok(sent.prs.filter((/** @type {any} */ pr) => !held.has(pr.number) && !labelled.has(pr.number)).every((/** @type {any} */ pr) => pr.updatedAt >= newestOut));
  assert.ok(!events.some(([event]) => event === "ops-github-snapshot-over"));
});

test("boundTickets never leaves out a held PR, even when the held ones alone are past the size", () => {
  const prs = Array.from({ length: 120 }, (_, i) => openPr(i + 1, { hold: heldLines[0], holds: heldLines }));
  const { events, log } = logged();
  const sent = /** @type {any} */ (boundTickets({ prs, merged: null, prsComplete: true }, log));
  assert.equal(sent.prs.length, 120);
  assert.ok(sent.prs.every((/** @type {any} */ pr) => pr.holds.length === 20));
  assert.equal(sent.prsNotShown, undefined);
  assert.equal(sent.prsComplete, true);
  assert.equal(events.at(-1)?.[0], "ops-github-snapshot-over");
  assert.equal(events.at(-1)?.[1].held, 120);
});
