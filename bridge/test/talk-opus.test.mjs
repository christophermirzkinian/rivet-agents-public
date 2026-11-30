// The Opus build's own Claude session path (lib/talk/opus.mjs), which the shared contract replaces with its model
// seam: the CLI's flags, its stream-json lines, the session's turns and hard stop, the card parse, a blank answer, and
// which talk makes room for a fifth.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { NO_ANSWER, TALK_MODEL, createRunner, openSession, parseCard, readStreamLine, sendAnswer, talkArgs } from "../lib/talk/opus.mjs";

const quiet = () => {};

/** A stand-in `claude` child: stdin is read as lines, stdout is written by the test. */
function fakeChild({ exitsOnTerm = true } = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.written = [];
  child.signals = [];
  child.stdin.on("data", (/** @type {Buffer} */ chunk) => child.written.push(...chunk.toString().split("\n").filter(Boolean)));
  child.kill = (/** @type {string} */ signal) => {
    child.signals.push(signal);
    if (signal === "SIGKILL" || exitsOnTerm) setImmediate(() => child.emit("exit", null, signal));
    return true;
  };
  child.say = (/** @type {string} */ text) => child.stdout.write(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } })}\n`);
  child.end = (isError = false) => child.stdout.write(`${JSON.stringify({ type: "result", is_error: isError })}\n`);
  return child;
}

test("the session is Opus 5.5 at high effort with no tools, settings, MCP servers, slash commands or saved session", () => {
  const args = talkArgs();
  const at = (/** @type {string} */ flag) => args[args.indexOf(flag) + 1];
  assert.equal(at("--model"), TALK_MODEL);
  assert.equal(TALK_MODEL, "claude-opus-5-5");
  assert.equal(at("--effort"), "high");
  assert.equal(at("--tools"), "");
  assert.equal(at("--setting-sources"), "");
  assert.equal(at("--input-format"), "stream-json");
  assert.equal(at("--output-format"), "stream-json");
  for (const flag of ["-p", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--include-partial-messages", "--settings", "--system-prompt"]) assert.ok(args.includes(flag), flag);
  assert.ok(Object.isFrozen(args));
});

test("a stream-json line is a piece of text, the end of a turn, or nothing", () => {
  assert.equal(readStreamLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi." } } })), "Hi.");
  assert.deepEqual(readStreamLine(JSON.stringify({ type: "result", is_error: false })), { end: { error: false } });
  assert.deepEqual(readStreamLine(JSON.stringify({ type: "result", is_error: true })), { end: { error: true } });
  assert.equal(readStreamLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } } })), null);
  assert.equal(readStreamLine(JSON.stringify({ type: "assistant" })), null);
  assert.equal(readStreamLine("not json"), null);
});

test("a session answers each line in a turn, piece by piece, and a turn waits for the one before", async () => {
  const child = fakeChild();
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), env: {}, log: quiet });
  const first = session.ask("one")[Symbol.asyncIterator]();
  const firstPiece = first.next();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.parse(child.written[0]).message.content[0].text, "one");
  child.say("A.");
  assert.deepEqual(await firstPiece, { value: "A.", done: false });
  const second = (async () => {
    let text = "";
    for await (const piece of session.ask("two")) text += piece;
    return text;
  })();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.written.length, 1, "the second line waits for the first turn to end");
  child.end();
  assert.equal((await first.next()).done, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.written.length, 2);
  child.say("B.");
  child.end();
  assert.equal(await second, "B.");
  session.close();
});

test("a failed turn throws, and a closed session that ignores SIGTERM gets SIGKILL after the grace", async () => {
  const child = fakeChild({ exitsOnTerm: false });
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), env: {}, log: quiet, killGraceMs: 20 });
  const turn = (async () => {
    for await (const _ of session.ask("x"));
  })();
  await new Promise((resolve) => setImmediate(resolve));
  child.end(true);
  await assert.rejects(turn, /turn failed/);
  session.close();
  assert.equal(session.alive, false);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("a session that exits on SIGTERM gets no SIGKILL", async () => {
  const child = fakeChild();
  const session = openSession({ bin: "/bin/claude", spawn: /** @type {any} */ (() => child), env: {}, log: quiet, killGraceMs: 20 });
  session.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("the card is plain one-line text: no control or format characters, cut by whole characters", () => {
  assert.equal(parseCard("no json"), null);
  assert.equal(parseCard('{"title": ""}'), null);
  const card = parseCard(`Sure: {"title": "Fix\\u202e the\\u200b\\u0007 thing.", "points": ["a\\nb", "", "${"😀".repeat(200)}", "c", "d"]}`);
  assert.ok(card);
  assert.equal(card.title, "Fix the thing");
  assert.equal(card.points.length, 3);
  assert.equal(card.points[0], "a b");
  // The server counts UTF-16 units: 80 emoji are 160 of them.
  assert.equal(card.points[1].length, 160);
  assert.equal([...card.points[1]].length, 80);
  assert.doesNotMatch(card.points[1], /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  assert.equal(card.points[2], "c");
});

test("a turn that gave no words is answered with NO_ANSWER and done, never a blank", async () => {
  /** @type {any[]} */
  const posts = [];
  const ctx = /** @type {any} */ ({ reply: async (/** @type {any} */ body) => (posts.push(body), { status: 200 }), log: quiet });
  const none = { async *[Symbol.asyncIterator]() { throw new Error("claude is not on PATH"); } };
  assert.equal(await sendAnswer(none, { talk: "t", line: "l" }, ctx), true);
  assert.deepEqual(posts, [{ talk: "t", line: "l", offset: 0, delta: NO_ANSWER, done: true }]);
  // Only spaces, then a failed turn: nothing went out before a visible word, so it is NO_ANSWER all the same.
  posts.length = 0;
  const blank = { async *[Symbol.asyncIterator]() { yield "\n"; await new Promise((resolve) => setTimeout(resolve, 10)); yield " "; throw new Error("rate limited"); } };
  assert.equal(await sendAnswer(blank, { talk: "t", line: "l" }, ctx), true);
  assert.deepEqual(posts, [{ talk: "t", line: "l", offset: 0, delta: NO_ANSWER, done: true }]);
});

test("a fifth talk makes room by ending the talk heard from longest ago with no turn under way", async () => {
  /** @type {Map<string, { closed: boolean }>} */
  const opened = new Map();
  /** @type {(() => void) | null} */
  let release = null;
  let n = 0;
  const open = () => {
    const me = { closed: false, alive: true, name: "" };
    const id = `s${++n}`;
    me.name = id;
    opened.set(id, me);
    return {
      get alive() { return !me.closed; },
      close() { me.closed = true; },
      ask() {
        return {
          async *[Symbol.asyncIterator]() {
            if (id === "s1") await new Promise((resolve) => (release = () => resolve(undefined)));
            yield "ok.";
          },
        };
      },
    };
  };
  let clock = 0;
  const runner = createRunner({ bin: "/bin/claude", open: /** @type {any} */ (open), now: () => ++clock });
  const ctx = /** @type {any} */ ({ reply: async () => ({ status: 200 }), page: async () => ({ lines: [] }), log: quiet });
  const busy = runner.line({ talk: "a", line: "a1", text: "hi" }, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  for (const talk of ["b", "c", "d"]) await runner.line({ talk, line: `${talk}1`, text: "hi" }, ctx);
  await runner.line({ talk: "e", line: "e1", text: "hi" }, ctx);
  assert.equal(opened.get("s1")?.closed, false, "the talk mid-answer keeps its session");
  assert.equal(opened.get("s2")?.closed, true, "the oldest idle talk made room");
  /** @type {() => void} */ (/** @type {unknown} */ (release))();
  await busy;
  for (const talk of ["a", "c", "d", "e"]) await runner.end({ talk }, ctx);
});

test("an end is heard at once: the turn under way is cut, and no answer or card goes out for the ended talk", async () => {
  /** @type {{ closed: boolean }[]} */
  const opened = [];
  /** @type {(() => void) | null} */
  let more = null;
  const open = () => {
    const me = { closed: false };
    opened.push(me);
    /** @type {(() => void) | null} */
    let cut = null;
    return {
      get alive() { return !me.closed; },
      close() {
        me.closed = true;
        cut?.();
      },
      ask() {
        return {
          async *[Symbol.asyncIterator]() {
            yield "First line.\n";
            // Waits for the test, or for the session to close (which fails the turn, as openSession's does).
            const closed = await new Promise((resolve) => {
              more = () => resolve(false);
              cut = () => resolve(true);
            });
            if (closed) throw new Error("the talk turn failed");
            yield "Second line.";
          },
        };
      },
    };
  };
  /** @type {any[]} */
  const replies = [];
  /** @type {any[]} */
  const cards = [];
  const ctx = /** @type {any} */ ({
    reply: async (/** @type {any} */ body) => (replies.push(body), { status: 200 }),
    card: async (/** @type {any} */ body) => (cards.push(body), 201),
    page: async () => ({ lines: [] }),
    log: quiet,
  });
  const runner = createRunner({ bin: "/bin/claude", open: /** @type {any} */ (open) });
  const running = runner.line({ talk: "t", line: "l1", text: "hi" }, ctx);
  const queued = runner.line({ talk: "t", line: "l2", text: "and this" }, ctx);
  const wrap = runner.wrap({ talk: "t" }, ctx);
  while (!more) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replies.length, 1, "the first line went out before the end");
  const ending = runner.end({ talk: "t" }, ctx);
  assert.equal(opened[0]?.closed, true, "the session closes as the end comes, not after the turn");
  await Promise.all([running, queued, wrap, ending]);
  assert.equal(replies.length, 1, "nothing more of the answer, and no done, for an ended talk");
  assert.ok(!replies.some((body) => body.done), "no done post");
  assert.equal(opened.length, 1, "the queued line opened no session");
  assert.deepEqual(cards, [], "no card for an ended talk");
  // Only what came before the end is let go: an event after it runs as any other (the shared contract's wrap).
  more = null;
  const after = runner.line({ talk: "t", line: "l3", text: "later" }, ctx);
  while (!more) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 2, "a new session for the line after the end");
  /** @type {() => void} */ (/** @type {unknown} */ (more))();
  await after;
  assert.equal(replies.at(-1)?.done, true, "a line after the end is answered");
});

test("lines and a wrap queued before an end stay let go after hundreds of other talks end", async () => {
  let opened = 0;
  const open = () => {
    opened += 1;
    return {
      alive: true,
      close() {},
      ask() {
        return {
          async *[Symbol.asyncIterator]() {
            yield "An answer.";
          },
        };
      },
    };
  };
  /** @type {(() => void) | null} */
  let release = null;
  const held = new Promise((resolve) => (release = () => resolve({ status: 200 })));
  /** @type {any[]} */
  const cards = [];
  const ctx = /** @type {any} */ ({
    reply: async () => (opened === 1 ? held : { status: 200 }),
    card: async (/** @type {any} */ body) => (cards.push(body), 201),
    page: async () => ({ lines: [] }),
    log: quiet,
  });
  const runner = createRunner({ bin: "/bin/claude", open: /** @type {any} */ (open) });
  const running = runner.line({ talk: "t", line: "l1", text: "hi" }, ctx);
  const queued = runner.line({ talk: "t", line: "l2", text: "and this" }, ctx);
  const wrap = runner.wrap({ talk: "t" }, ctx);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await runner.end({ talk: "t" }, ctx);
  for (let i = 0; i < 300; i++) await runner.end({ talk: `other-${i}` }, ctx);
  /** @type {() => void} */ (/** @type {unknown} */ (release))();
  await Promise.all([running, queued, wrap]);
  assert.equal(opened, 1, "the queued line opened no session");
  assert.deepEqual(cards, [], "no card for the ended talk");
});

test("hundreds of other talks ending never stop a talk that is still open", async () => {
  const open = () => ({
    alive: true,
    close() {},
    ask() {
      return {
        async *[Symbol.asyncIterator]() {
          yield '{"title":"Tidy the banner","points":[]}';
        },
      };
    },
  });
  /** @type {(() => void) | null} */
  let release = null;
  const held = new Promise((resolve) => (release = () => resolve({ status: 200 })));
  let replies = 0;
  /** @type {any[]} */
  const cards = [];
  const ctx = /** @type {any} */ ({
    reply: async () => (++replies === 1 ? held : { status: 200 }),
    card: async (/** @type {any} */ body) => (cards.push(body), 201),
    page: async () => ({ lines: [] }),
    log: quiet,
  });
  const runner = createRunner({ bin: "/bin/claude", open: /** @type {any} */ (open) });
  const running = runner.line({ talk: "a", line: "l1", text: "hi" }, ctx);
  const queued = runner.line({ talk: "a", line: "l2", text: "and this" }, ctx);
  const wrap = runner.wrap({ talk: "a" }, ctx);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 300; i++) await runner.end({ talk: `other-${i}` }, ctx);
  /** @type {() => void} */ (/** @type {unknown} */ (release))();
  await Promise.all([running, queued, wrap]);
  assert.ok(replies >= 2, "the queued line was answered");
  assert.equal(cards.length, 1, "the wrap still made its card");
});

test("sendAnswer stops posting once the talk is over", async () => {
  /** @type {any[]} */
  const posts = [];
  let over = false;
  const ctx = /** @type {any} */ ({ reply: async (/** @type {any} */ body) => (posts.push(body), { status: 200 }), log: quiet });
  const pieces = {
    async *[Symbol.asyncIterator]() {
      yield "One.";
      await new Promise((resolve) => setTimeout(resolve, 5));
      over = true;
      yield " Two.";
    },
  };
  assert.equal(await sendAnswer(pieces, { talk: "t", line: "l" }, ctx, () => over), false);
  assert.deepEqual(posts.map((body) => body.delta ?? null), ["One."]);
  assert.ok(!posts.some((body) => body.done));
});
