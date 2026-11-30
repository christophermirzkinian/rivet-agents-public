
// The Fable build's talk runner (lib/talk/fable.mjs): the session path that the shared contract's model seam stands in
// for (rivet/test/talk-contract.ts), and the edges of sending an answer and reading a card.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { CARD_PROMPT, NO_WORDS, TALK_EFFORT, TALK_MODEL, cardLine, createRunner, heard, openSession, readCard, recap, sendAnswer, sessionArgs, sessionModel } from "../lib/talk/fable.mjs";

// Plain names, not the server's ids: the runner passes an id on and never reads its shape.
const TALK = "talk-one";
const LINE = "line-one";
const LINE_TWO = "line-two";

/** A `claude` that is a pair of pipes: `wrote` is what it was sent, `prints` writes a line of its output. */
function fakeClaude({ diesOnTerm = true } = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.signals = /** @type {string[]} */ ([]);
  child.kill = (/** @type {string} */ signal) => {
    child.signals.push(signal);
    if (signal === "SIGKILL" || diesOnTerm) queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  };
  /** @type {string[]} */
  child.wrote = [];
  child.stdin.on("data", (/** @type {Buffer} */ chunk) => child.wrote.push(...String(chunk).split("\n").filter(Boolean)));
  child.prints = (/** @type {unknown} */ line) => child.stdout.write(`${JSON.stringify(line)}\n`);
  child.words = (/** @type {string} */ text) => child.prints({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  child.ends = (/** @type {Record<string, unknown>} */ more = {}) => child.prints({ type: "result", subtype: "success", is_error: false, result: "", ...more });
  return child;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
/** The text of the user turn a fake `claude` was sent, by its place. */
const sentTurn = (/** @type {any} */ child, /** @type {number} */ at) => JSON.parse(child.wrote[at]).message.content[0].text;

/** A context that takes every post and keeps it. */
function context({ page = null, replyStatus = () => 200 } = /** @type {any} */ ({})) {
  /** @type {any[]} */
  const replies = [];
  /** @type {any[]} */
  const cards = [];
  /** @type {[string, any][]} */
  const logs = [];
  return {
    replies,
    cards,
    logs,
    ctx: {
      log: (/** @type {string} */ event, /** @type {any} */ fields) => void logs.push([event, fields]),
      reply: async (/** @type {any} */ body) => {
        replies.push(body);
        const answer = replyStatus(replies.length, body);
        if (answer === "throw") throw new Error("timed out");
        return typeof answer === "number" ? { status: answer } : answer;
      },
      card: async (/** @type {any} */ body) => {
        cards.push(body);
        return 201;
      },
      page: async () => page,
    },
  };
}

async function* say(/** @type {string[]} */ ...pieces) {
  for (const piece of pieces) yield piece;
}

test("the session is Opus 5.5 at high effort with no tools, settings, MCP servers, slash commands or saved session", () => {
  const args = sessionArgs();
  const value = (/** @type {string} */ flag) => args[args.indexOf(flag) + 1];
  assert.equal(TALK_MODEL, "claude-opus-5-5");
  assert.equal(TALK_EFFORT, "high");
  assert.equal(value("--model"), "claude-opus-5-5");
  assert.equal(value("--effort"), "high");
  assert.equal(value("--tools"), "");
  assert.equal(value("--setting-sources"), "");
  for (const flag of ["-p", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
  for (const flag of ["--mcp-config", "--resume", "--continue", "--add-dir", "--allowedTools", "--dangerously-skip-permissions"]) assert.ok(!args.includes(flag), flag);
  // The one setting it is given turns off `@file` mentions, which attach a file to a turn even with no tools.
  assert.deepEqual(JSON.parse(value("--settings")), { env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" } });
  // Its own words, in place of the CLI's: one sentence per line is what lets each be spoken as it lands.
  assert.match(value("--system-prompt"), /one sentence per line/);
});

test("the session starts in an empty folder, on the account pick, without the bridge's tokens", () => {
  /** @type {any} */
  let started;
  const spawn = /** @type {any} */ ((/** @type {string} */ bin, /** @type {string[]} */ args, /** @type {any} */ options) => ((started = { bin, args, options }), fakeClaude()));
  openSession({ bin: "/bin/claude", spawn, cwd: "/empty", env: { PATH: "/bin" } });
  assert.equal(started.bin, "/bin/claude");
  assert.deepEqual(started.args, sessionArgs());
  assert.equal(started.options.cwd, "/empty");
  assert.equal(started.options.shell, false);
  // File mentions are off in its environment too, whatever the environment it was given says.
  assert.deepEqual(started.options.env, { PATH: "/bin", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" });
  openSession({ bin: "/bin/claude", spawn, cwd: "/empty", env: { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0" } });
  assert.equal(started.options.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
  process.env.RIVET_BRIDGE_TOKEN = "t".repeat(64);
  try {
    openSession({ bin: "/bin/claude", spawn, cwd: "/empty" });
    assert.equal(Object.keys(started.options.env).some((key) => /^RIVET_.*TOKEN/i.test(key)), false);
    assert.equal(started.options.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
  } finally {
    delete process.env.RIVET_BRIDGE_TOKEN;
  }
});

test("a line of the session's output is more words, the end of a turn, or nothing", () => {
  assert.deepEqual(heard(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } } })), { words: "Hi" });
  assert.equal(heard(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hm" } } })), null);
  assert.equal(heard(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hi" }] } })), null);
  assert.deepEqual(heard(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Hi" })), { end: true, failed: false, said: "Hi" });
  assert.deepEqual(heard(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true })), { end: true, failed: true, said: "" });
  assert.equal(heard("not json"), null);
});

test("a session takes a turn at a time: its words as they come, then the next turn on the same session", async () => {
  const child = fakeClaude();
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  /** @type {string[]} */
  const got = [];
  const first = (async () => {
    for await (const piece of session.say("what first?")) got.push(piece);
  })();
  await tick();
  assert.equal(sentTurn(child, 0), "what first?");
  await assert.rejects(session.say("too soon").next(), /cannot take a turn/);
  child.words("The side ");
  child.words("panel.\n");
  await tick();
  assert.deepEqual(got, ["The side ", "panel.\n"]);
  child.ends();
  await first;
  assert.equal(session.usable(), true);

  const second = (async () => {
    let all = "";
    for await (const piece of session.say("and then?")) all += piece;
    return all;
  })();
  await tick();
  assert.equal(sentTurn(child, 1), "and then?");
  // Words that came in no pieces are taken from the turn's end.
  child.ends({ result: "The header." });
  assert.equal(await second, "The header.");
  assert.deepEqual(child.signals, []);
});

test("a failed turn throws and closes the session, and one that ignores SIGTERM gets SIGKILL after the grace", async () => {
  const child = fakeClaude({ diesOnTerm: false });
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {}, graceMs: 15 });
  const turn = (async () => {
    for await (const piece of session.say("hello")) void piece;
  })();
  await tick();
  child.ends({ is_error: true, subtype: "error_during_execution" });
  await assert.rejects(turn, /the turn failed/);
  assert.equal(session.usable(), false);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  await assert.rejects(session.say("again").next(), /cannot take a turn/);
});

test("a turn that runs out of time fails, and a session that exits on SIGTERM gets no SIGKILL", async () => {
  const child = fakeClaude();
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {}, graceMs: 15 });
  await assert.rejects(session.say("hello", 10).next(), /ran out of time/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("a session that dies in the middle of a turn fails that turn", async () => {
  const child = fakeClaude();
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  const turn = session.say("hello").next();
  await tick();
  child.emit("exit", 1, null);
  await assert.rejects(turn, /the session ended/);
  assert.equal(session.usable(), false);
});

test("an answer goes out as it is written, each post from the offset before it, and done rides the last", async () => {
  const { ctx, replies } = context();
  await sendAnswer(say("One.\n", "Two.\n", "Three."), { talk: TALK, line: LINE }, /** @type {any} */ (ctx));
  assert.equal(replies.map((reply) => reply.delta ?? "").join(""), "One.\nTwo.\nThree.");
  let offset = 0;
  for (const reply of replies) {
    assert.equal(reply.offset, offset);
    offset += (reply.delta ?? "").length;
  }
  assert.deepEqual(replies.map((reply) => reply.done === true), [...replies.slice(1).map(() => false), true]);
});

test("a post that did not arrive is sent again as it was, and a refusal that names no offset ends the sending", async () => {
  const lost = context({ replyStatus: (/** @type {number} */ count) => (count === 1 ? "throw" : count === 2 ? 502 : 200) });
  await sendAnswer(say("One."), { talk: TALK, line: LINE }, /** @type {any} */ (lost.ctx), { retryMs: [1, 1] });
  assert.deepEqual(lost.replies.slice(0, 3), [
    { talk: TALK, line: LINE, offset: 0, delta: "One." },
    { talk: TALK, line: LINE, offset: 0, delta: "One." },
    { talk: TALK, line: LINE, offset: 0, delta: "One." },
  ]);
  assert.equal(lost.replies.at(-1).done, true);

  const finished = context({ replyStatus: () => 409 });
  await sendAnswer(say("One.", "Two."), { talk: TALK, line: LINE }, /** @type {any} */ (finished.ctx));
  assert.equal(finished.replies.length, 1);
  assert.deepEqual(finished.logs.map(([event]) => event), ["talk-reply-refused"]);
});

test("a post that did not arrive is not sent again once the talk has ended", async () => {
  const { ctx, replies, logs } = context({ replyStatus: () => 503 });
  // The talk ends while the first post is out.
  await sendAnswer(say("One."), { talk: TALK, line: LINE }, /** @type {any} */ (ctx), { retryMs: [1, 1], live: () => replies.length === 0 });
  assert.equal(replies.length, 1);
  assert.deepEqual(logs, []);
});

test("a 409 with an offset is answered from that offset, never past the words in hand", async () => {
  const back = context({ replyStatus: (/** @type {number} */ count) => (count === 2 ? { status: 409, expected: 2 } : 200) });
  await sendAnswer(say("One.", "Two."), { talk: TALK, line: LINE }, /** @type {any} */ (back.ctx));
  assert.deepEqual(back.replies.at(-1), { talk: TALK, line: LINE, offset: 2, delta: "e.Two.", done: true });

  const ahead = context({ replyStatus: () => ({ status: 409, expected: 500 }) });
  await sendAnswer(say("One."), { talk: TALK, line: LINE }, /** @type {any} */ (ahead.ctx));
  assert.equal(ahead.replies.length, 1);
});

test("an answer with no words, or a model that fails before its first, is answered with NO_WORDS and done", async () => {
  const none = context();
  await sendAnswer(say(), { talk: TALK, line: LINE }, /** @type {any} */ (none.ctx));
  assert.deepEqual(none.replies, [{ talk: TALK, line: LINE, offset: 0, delta: NO_WORDS, done: true }]);

  const blank = context();
  await sendAnswer(say("\n", " "), { talk: TALK, line: LINE }, /** @type {any} */ (blank.ctx));
  assert.equal(blank.replies.map((reply) => reply.delta ?? "").join("").trim(), NO_WORDS);
  assert.equal(blank.replies.at(-1).done, true);

  const failed = context();
  await sendAnswer(
    (async function* () {
      throw new Error("the session ended");
    })(),
    { talk: TALK, line: LINE },
    /** @type {any} */ (failed.ctx),
  );
  assert.deepEqual(failed.replies, [{ talk: TALK, line: LINE, offset: 0, delta: NO_WORDS, done: true }]);
  assert.deepEqual(failed.logs.map(([event]) => event), ["talk-answer-failed"]);
});

test("a model that fails part way ends the answer where it stopped", async () => {
  const { ctx, replies } = context();
  await sendAnswer(
    (async function* () {
      yield "One.\n";
      throw new Error("the session ended");
    })(),
    { talk: TALK, line: LINE },
    /** @type {any} */ (ctx),
  );
  assert.equal(replies.map((reply) => reply.delta ?? "").join(""), "One.\n");
  assert.equal(replies.at(-1).done, true);
});

test("an answer is cut at the server's cap, in pieces no longer than one post may be, and the model's turn is closed", async () => {
  const { ctx, replies, logs } = context();
  let closed = false;
  await sendAnswer(
    (async function* () {
      try {
        for (;;) yield "x".repeat(1500);
      } finally {
        closed = true;
      }
    })(),
    { talk: TALK, line: LINE },
    /** @type {any} */ (ctx),
  );
  assert.equal(replies.map((reply) => reply.delta ?? "").join("").length, 8000);
  assert.ok(replies.every((reply) => (reply.delta ?? "").length <= 2000));
  assert.equal(replies.at(-1).done, true);
  assert.equal(closed, true);
  assert.deepEqual(logs.map(([event]) => event), ["talk-answer-cut"]);
});

test("a card line is plain words on one line, cut between words and never inside a character", () => {
  assert.equal(cardLine("  - **Fewer** tiles‮\t on\u0000 the banner ", 160), "Fewer tiles on the banner");
  assert.equal(cardLine("2. Bigger names", 160), "Bigger names");
  assert.equal(cardLine("Title: “Tidy the banner”", 80), "Tidy the banner");
  assert.equal(cardLine(42, 80), "");
  const long = cardLine(`${"word ".repeat(30)}end`, 80);
  assert.ok(long.length <= 80);
  assert.match(long, /word…$/);
  const faces = cardLine("😀".repeat(60), 80);
  assert.ok(faces.length <= 80);
  assert.equal(/[\uD800-\uDBFF]$/.test(faces.slice(0, -1)), false);
  assert.equal([...faces].at(-1), "…");
});

test("the card is the first line with words as its title and the next three as its points", () => {
  assert.deepEqual(readCard("Tidy the banner\n\n- Fewer tiles\n- Bigger names\n- One row of filters\n- A fourth that is dropped\n"), {
    title: "Tidy the banner",
    points: ["Fewer tiles", "Bigger names", "One row of filters"],
  });
  assert.deepEqual(readCard("   \n"), { title: "", points: [] });
});

test("a session started in the middle of a talk is told the talk so far, without the line it is answering", () => {
  const lines = [
    { id: "a", who: "you", text: "what would you cut first?" },
    { id: "r-a", who: "rivet", text: "The side panel.", answers: "a" },
    { id: "b", who: "you", text: "never sent", unsent: true },
    { id: LINE, who: "you", text: "and then?" },
    { id: `r-${LINE}`, who: "rivet", text: "Half an ans", answers: LINE },
  ];
  const told = recap(lines, LINE);
  assert.match(told, /He said: what would you cut first\?\nYou said: The side panel\./);
  assert.doesNotMatch(told, /never sent|and then|Half an ans/);
  assert.equal(recap([{ id: LINE, who: "you", text: "hello" }], LINE), "");
  // The wrap of a talk that came with no line of its own is told all of it.
  assert.match(recap(lines.slice(0, 2)), /The side panel\./);
  // Two lines sent close together: the server stores the answer to the first after the second. That answer is told,
  // and a line of his still waiting behind the one being answered is not.
  const close = [
    { id: "a", who: "you", text: "pick one to cut" },
    { id: LINE, who: "you", text: "why that one?" },
    { id: "r-a", who: "rivet", text: "The side panel.", answers: "a" },
    { id: "c", who: "you", text: "and after that?" },
    { id: "r-c", who: "rivet", text: "Not said yet.", answers: "c" },
  ];
  const heldBack = recap(close, LINE);
  assert.match(heldBack, /He said: pick one to cut\nYou said: The side panel\./);
  assert.doesNotMatch(heldBack, /why that one|and after that|Not said yet/);
});

test("each talk has its own session, reused for its next line and for the wrap, and End lets go of it", async () => {
  /** @type {any[]} */
  const opened = [];
  const open = () => {
    const child = fakeClaude();
    opened.push(child);
    return openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  };
  const runner = createRunner({ bin: "/bin/claude", open });
  const { ctx, replies, cards } = context();
  const answering = runner.line({ talk: TALK, line: LINE, text: "what first?" }, /** @type {any} */ (ctx));
  // A second line of the same talk waits for the first answer.
  const next = runner.line({ talk: TALK, line: LINE_TWO, text: "and then?" }, /** @type {any} */ (ctx));
  await tick();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].wrote.length, 1);
  opened[0].words("The side panel.\n");
  opened[0].ends();
  await answering;
  await tick();
  assert.equal(sentTurn(opened[0], 1), "and then?");
  opened[0].words("The header.\n");
  opened[0].ends();
  await next;
  assert.deepEqual([...new Set(replies.map((reply) => reply.line))], [LINE, LINE_TWO]);

  const wrapping = runner.wrap({ talk: TALK }, /** @type {any} */ (ctx));
  await tick();
  assert.equal(opened.length, 1);
  assert.equal(sentTurn(opened[0], 2), CARD_PROMPT);
  opened[0].words("Tidy the banner\nFewer tiles\n");
  opened[0].ends();
  await wrapping;
  assert.deepEqual(cards, [{ talk: TALK, title: "Tidy the banner", points: ["Fewer tiles"] }]);

  await runner.end({ talk: TALK }, /** @type {any} */ (ctx));
  assert.deepEqual(opened[0].signals, ["SIGTERM"]);
});

test("End stops the turn under way and drops the talk's events still waiting, with no more posts for it", async () => {
  /** @type {any[]} */
  const opened = [];
  const open = () => {
    const child = fakeClaude();
    opened.push(child);
    return openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  };
  const runner = createRunner({ bin: "/bin/claude", open });
  const { ctx, replies, cards, logs } = context();
  const first = runner.line({ talk: TALK, line: LINE, text: "what first?" }, /** @type {any} */ (ctx));
  const second = runner.line({ talk: TALK, line: LINE_TWO, text: "and then?" }, /** @type {any} */ (ctx));
  const card = runner.wrap({ talk: TALK }, /** @type {any} */ (ctx));
  await tick();
  opened[0].words("The side ");
  await tick();
  const posted = replies.length;
  assert.equal(posted, 1);

  await runner.end({ talk: TALK }, /** @type {any} */ (ctx));
  await Promise.all([first, second, card]);
  // The session was closed in the middle of its turn, and the line and the wrap behind it never reached one.
  assert.deepEqual(opened[0].signals, ["SIGTERM"]);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].wrote.length, 1);
  assert.equal(replies.length, posted);
  assert.deepEqual(cards, []);
  assert.deepEqual(logs.map(([event]) => event).filter((event) => event === "talk-failed"), []);

  // Another talk is untouched by it, and the ended talk's id is not held on to.
  const other = runner.line({ talk: "talk-two", line: "line-three", text: "hello" }, /** @type {any} */ (ctx));
  await tick();
  opened[1].words("Hello.\n");
  opened[1].ends();
  await other;
  assert.equal(replies.at(-1).done, true);
});

test("an End that arrives while a session is being opened for the talk opens none", async () => {
  /** @type {any[]} */
  const opened = [];
  const open = () => {
    const child = fakeClaude();
    opened.push(child);
    return openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  };
  /** @type {(page: any) => void} */
  let give = () => {};
  const { ctx, replies } = context();
  ctx.page = () => new Promise((resolve) => (give = resolve));
  const runner = createRunner({ bin: "/bin/claude", open });
  const answering = runner.line({ talk: TALK, line: LINE, text: "what first?" }, /** @type {any} */ (ctx));
  await tick();
  const ending = runner.end({ talk: TALK }, /** @type {any} */ (ctx));
  give({ talk: {}, lines: [] });
  await Promise.all([answering, ending]);
  assert.equal(opened.length, 0);
  assert.deepEqual(replies, []);
});

test("a talk whose session has gone gets a new one that is told the talk so far", async () => {
  /** @type {any[]} */
  const opened = [];
  const open = () => {
    const child = fakeClaude();
    opened.push(child);
    return openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  };
  const page = { talk: {}, lines: [{ id: "a", who: "you", text: "what first?" }, { id: "r-a", who: "rivet", text: "The side panel.", answers: "a" }, { id: LINE, who: "you", text: "and then?" }] };
  const { ctx, replies, logs } = context({ page });
  const runner = createRunner({ bin: "/bin/claude", open });
  const answering = runner.line({ talk: TALK, line: LINE, text: "and then?" }, /** @type {any} */ (ctx));
  await tick();
  assert.match(sentTurn(opened[0], 0), /^This talk was already under way[\s\S]*You said: The side panel\.[\s\S]*\n\nand then\?$/);
  // The session dies in the middle of the answer: the answer ends where it stopped, and the next line opens another.
  opened[0].words("The header.\n");
  await tick();
  opened[0].emit("exit", 1, null);
  await answering;
  assert.equal(replies.at(-1).done, true);
  assert.deepEqual(logs.map(([event]) => event), ["talk-answer-failed"]);

  const again = runner.line({ talk: TALK, line: LINE_TWO, text: "go on" }, /** @type {any} */ (ctx));
  await tick();
  assert.equal(opened.length, 2);
  opened[1].words("Right.\n");
  opened[1].ends();
  await again;
});

test("a fourth talk makes room by closing the session spoken to longest ago, never one in a turn", async () => {
  /** @type {Record<string, any>} */
  const byTalk = {};
  let clock = 0;
  /** @type {any[]} */
  const opened = [];
  const open = () => {
    const child = fakeClaude();
    opened.push(child);
    return openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  };
  const model = sessionModel({ bin: "/bin/claude", open, now: () => ++clock });
  const { ctx } = context();
  const talkId = (/** @type {number} */ n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
  for (const n of [1, 2, 3]) {
    const turn = model.answer({ talk: talkId(n), line: LINE, text: "hello" }, /** @type {any} */ (ctx));
    const reading = (async () => {
      for await (const piece of turn) void piece;
    })();
    await tick();
    byTalk[n] = opened.at(-1);
    // Talk 1 is left in the middle of its turn; 2 and 3 finish theirs.
    if (n !== 1) {
      byTalk[n].ends({ result: "Hi." });
      await reading;
    }
  }
  assert.deepEqual(model.open(), [talkId(1), talkId(2), talkId(3)]);
  const fourth = model.answer({ talk: talkId(4), line: LINE, text: "hello" }, /** @type {any} */ (ctx)).next();
  await tick();
  // Talk 1 is the oldest, and busy: talk 2 goes.
  assert.deepEqual(model.open(), [talkId(1), talkId(3), talkId(4)]);
  assert.deepEqual(byTalk[2].signals, ["SIGTERM"]);
  assert.deepEqual(byTalk[1].signals, []);
  opened.at(-1).ends({ result: "Hi." });
  await fourth;
});

test("an idle session is closed, and a wrap with no title sends no card", async () => {
  const child = fakeClaude();
  const open = () => openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), cwd: "/empty", env: {} });
  const runner = createRunner({ bin: "/bin/claude", open, idleMs: 20 });
  const { ctx, cards, logs } = context();
  const wrapping = runner.wrap({ talk: TALK }, /** @type {any} */ (ctx));
  await tick();
  child.words("  \n");
  child.ends();
  await wrapping;
  assert.deepEqual(cards, []);
  assert.deepEqual(logs.map(([event]) => event), ["talk-failed"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(child.signals, ["SIGTERM"]);
});
