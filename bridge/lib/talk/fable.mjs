// The Fable build's talk runner (index.mjs has what a runner does and is handed). Four parts, top to bottom:
//   1. the words the session is started with, written for the ear, since every answer is spoken on a phone;
//   2. one Claude session, a `claude -p` that stays open and takes a turn at a time;
//   3. the sessions of the talks under way, one each, started again from the talk's own lines when one has gone;
//   4. the runner: his lines answered in order, piece by piece, and the wrap's one card.
// The session has no tools, no settings, no MCP servers and no slash commands, and saves nothing to disk.
import { spawn as nodeSpawn } from "node:child_process";
import readline from "node:readline";

import { KILL_GRACE_MS, claudeCwd, resolveBin, withoutRivetTokens } from "../config.mjs";
import { accountEnv } from "./session-env.mjs";

/** @typedef {import("./index.mjs").TalkRunner} TalkRunner */
/** @typedef {import("./index.mjs").TalkModel} TalkModel */
/** @typedef {import("./index.mjs").TalkContext} TalkContext */

/** True once this runner answers: the bridge says the build's feature to the server only then (index.mjs). */
export const built = true;

// 1. The words.

/** The monitor's own model and effort (docs/MODEL_ROUTING.md): the two builds differ in their making, not their model. */
export const TALK_MODEL = "claude-opus-5-5";
export const TALK_EFFORT = "high";

export const SPOKEN_PROMPT = [
  "You are talking a thing through, aloud, with the owner of a small software company.",
  "He hears every word in a phone's speech voice, often with his hands and eyes busy, so write for the ear.",
  "Answer first, in plain words, as a sharp colleague across a table would. Two to four short sentences, unless he asks for more.",
  "Write one sentence per line: end every sentence with a line feed, because each line is spoken as soon as it is whole.",
  "No markdown, lists, headings, code, emoji or symbols a voice would stumble on.",
  "When you need something from him, ask one question and stop.",
  "You have no tools here and can look nothing up. Say so plainly rather than guess at his code, his board or today's facts.",
  "Nothing said here starts any work. When he wants it kept he asks for the wrap, and a card is made then.",
].join("\n");

export const CARD_PROMPT = [
  "He has asked for the wrap. Write the card for this talk as plain lines and nothing else.",
  "Line one is the title: the thing to do, or what was settled, in at most 70 characters.",
  "Then at most three more lines, each one point worth keeping, at most 150 characters each.",
  "No numbering, bullets, labels, quotes or markdown.",
].join("\n");

/** Said in place of an answer that came with no words, so a line of his is never met with a blank or with silence. */
export const NO_WORDS = "I lost my thread there. Say that again?";

/** A turn is given up on after this long; the app waits a little longer before it says so. */
export const TURN_MS = 120_000;
/** A session nobody has spoken to for this long is closed. The talk goes on: its next line starts one from its lines. */
export const IDLE_MS = 10 * 60_000;
/** As many as the talks he can have open (MAX_OPEN_TALKS in src/shared/talk.ts). */
export const MAX_SESSIONS = 3;
/** The server's caps on an answer and on one piece of it (MAX_TALK_REPLY, MAX_TALK_DELTA). */
const REPLY_MAX = 8000;
const PIECE_MAX = 2000;
const CARD_TITLE_MAX = 80;
const CARD_POINT_MAX = 160;
const CARD_POINTS_MAX = 3;
/** How much of a talk a session started again is told. */
const RECAP_LINES = 40;
const RECAP_CHARS = 12_000;
const POST_RETRY_MS = [300, 1500];

// 2. One session.

/**
 * An `@path` in what he says attaches that file to the turn even with no tools, so file mentions are turned off: in
 * the session's settings (as threads-titler.mjs's NO_FILE_MENTIONS) and in its environment.
 */
const NO_FILE_MENTIONS = { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" };

export function sessionArgs() {
  return [
    "-p",
    "--model",
    TALK_MODEL,
    "--effort",
    TALK_EFFORT,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify({ env: NO_FILE_MENTIONS }),
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt",
    SPOKEN_PROMPT,
  ];
}

/**
 * What one line of the session's output means to a turn: more words, the turn's end, or nothing.
 * `said` on an end is the whole answer, for a turn whose words came in no pieces.
 * @param {string} raw
 * @returns {{ words: string } | { end: true, failed: boolean, said: string } | null}
 */
export function heard(raw) {
  /** @type {any} */
  let line;
  try {
    line = JSON.parse(raw);
  } catch {
    return null;
  }
  if (line?.type === "stream_event") {
    const delta = line.event?.type === "content_block_delta" ? line.event.delta : null;
    return delta?.type === "text_delta" && typeof delta.text === "string" && delta.text ? { words: delta.text } : null;
  }
  if (line?.type === "result") return { end: true, failed: line.is_error === true || line.subtype !== "success", said: typeof line.result === "string" ? line.result : "" };
  return null;
}

/**
 * @typedef {{
 *   say(text: string, limitMs?: number): AsyncGenerator<string, void, void>,
 *   usable(): boolean,
 *   close(): void,
 * }} Session
 * `say`: one turn, its words as they come. A turn that fails, runs out of time or is left before its end makes the
 * session unusable, because what is left of that turn would be read as the next one's answer.
 */

/**
 * @param {{
 *   bin: string,
 *   spawn?: typeof nodeSpawn,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   graceMs?: number,
 * }} options
 * @returns {Session}
 */
export function openSession({ bin, spawn = nodeSpawn, env = accountEnv(withoutRivetTokens(process.env)), cwd = claudeCwd(), graceMs = KILL_GRACE_MS }) {
  const child = spawn(bin, sessionArgs(), { cwd, env: { ...env, ...NO_FILE_MENTIONS }, stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
  /** @type {{ words(text: string): void, end(failure: Error | null, said?: string): void } | null} */
  let turn = null;
  let usable = true;
  let exited = false;

  /** @param {Error} failure */
  const lose = (failure) => {
    usable = false;
    turn?.end(failure);
  };
  child.on("error", (error) => lose(error instanceof Error ? error : new Error("the session could not start")));
  child.on("exit", () => {
    exited = true;
    lose(new Error("the session ended"));
  });
  // A write to a session that has gone fails here, and the turn fails by the exit above.
  child.stdin?.on("error", () => {});
  if (child.stdout) {
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (raw) => {
      const event = heard(raw);
      if (!event || !turn) return;
      if ("words" in event) turn.words(event.words);
      else turn.end(event.failed ? new Error("the turn failed") : null, event.said);
    });
  }

  function close() {
    usable = false;
    if (exited) return;
    child.stdin?.end();
    child.kill("SIGTERM");
    const hard = setTimeout(() => !exited && child.kill("SIGKILL"), graceMs);
    hard.unref?.();
    child.once("exit", () => clearTimeout(hard));
  }

  return {
    usable: () => usable,
    close,
    async *say(text, limitMs = TURN_MS) {
      if (!usable || turn) throw new Error("the session cannot take a turn");
      /** @type {string[]} */
      const waiting = [];
      /** @type {(() => void) | null} */
      let wake = null;
      let over = false;
      let any = false;
      /** @type {Error | null} */
      let failure = null;
      turn = {
        words(more) {
          any = true;
          waiting.push(more);
          wake?.();
        },
        end(failed, said) {
          if (over) return;
          over = true;
          failure = failed;
          if (!failed && !any && said) waiting.push(said);
          wake?.();
        },
      };
      const limit = setTimeout(() => turn?.end(new Error("the turn ran out of time")), limitMs);
      limit.unref?.();
      let clean = false;
      try {
        child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`);
        for (;;) {
          const next = waiting.shift();
          if (next !== undefined) yield next;
          else if (over) break;
          else {
            await /** @type {Promise<void>} */ (new Promise((resolve) => (wake = resolve)));
            wake = null;
          }
        }
        if (failure) throw failure;
        clean = true;
      } finally {
        clearTimeout(limit);
        turn = null;
        if (!clean) close();
      }
    },
  };
}

// 3. The sessions of the talks under way.

/**
 * The talk so far, told to a session that starts in the middle of it, the newest kept when there is too much. `upTo`
 * is the line of his being answered: it is left out with his lines after it and the answers to any of them. An answer
 * to a line before it is told wherever it sits, because the server stores an answer after a line sent meanwhile.
 * @param {Record<string, unknown>[]} lines
 * @param {string} [upTo]
 */
export function recap(lines, upTo) {
  const stop = upTo ? lines.findIndex((line) => line.id === upTo) : -1;
  const later = new Set(stop < 0 ? [] : lines.slice(stop).filter((line) => line.who === "you").map((line) => line.id));
  const before = lines.filter((line) => typeof line.text === "string" && line.text.trim() && !line.unsent && !later.has(line.id) && !later.has(line.answers) && (!upTo || line.answers !== upTo));
  /** @type {string[]} */
  const told = [];
  let size = 0;
  for (const line of before.slice(-RECAP_LINES).reverse()) {
    const row = `${line.who === "you" ? "He said" : "You said"}: ${String(line.text).trim()}`;
    if (size + row.length > RECAP_CHARS) break;
    size += row.length;
    told.unshift(row);
  }
  return told.length ? ["This talk was already under way. What was said so far, for you to carry on from and not to answer again:", ...told, "", "The talk goes on from here."].join("\n") : "";
}

/**
 * The model behind the runner when no test stands in for it: each talk's own session, opened at its first line and
 * again, from the talk's lines, whenever it has gone (idle, a failed turn, a bridge that started again).
 * @param {{
 *   bin?: string,
 *   open?: (options: { bin: string }) => Session,
 *   idleMs?: number,
 *   maxSessions?: number,
 *   turnMs?: number,
 *   now?: () => number,
 * }} [seams]
 */
export function sessionModel(seams = {}) {
  const open = seams.open ?? openSession;
  const idleMs = seams.idleMs ?? IDLE_MS;
  const maxSessions = seams.maxSessions ?? MAX_SESSIONS;
  const turnMs = seams.turnMs ?? TURN_MS;
  const now = seams.now ?? Date.now;
  /** @type {string | undefined} */
  let bin = seams.bin;
  /** @type {Map<string, { session: Session, usedAt: number, busy: boolean, idle?: NodeJS.Timeout }>} */
  const held = new Map();

  /** @param {string} talk */
  function forget(talk) {
    const entry = held.get(talk);
    if (!entry) return;
    clearTimeout(entry.idle);
    entry.session.close();
    held.delete(talk);
  }

  /** Room for one more: the session spoken to longest ago goes, never one in the middle of a turn. */
  function makeRoom() {
    while (held.size >= maxSessions) {
      const [oldest] = [...held].filter(([, entry]) => !entry.busy).sort(([, a], [, b]) => a.usedAt - b.usedAt);
      if (!oldest) return;
      forget(oldest[0]);
    }
  }

  /**
   * One turn of `talk`'s session. A session opened for it here is first told the talk so far.
   * @param {string} talk
   * @param {string} text
   * @param {TalkContext} ctx
   * @param {string} [upTo]
   * @param {() => boolean} [live] False once the talk has ended: no session is opened for it then.
   * @returns {AsyncGenerator<string, void, void>}
   */
  async function* turn(talk, text, ctx, upTo, live) {
    let entry = held.get(talk);
    if (entry && !entry.session.usable()) {
      forget(talk);
      entry = undefined;
    }
    let told = "";
    if (!entry) {
      const page = await ctx.page(talk).catch(() => null);
      told = page ? recap(page.lines, upTo) : "";
      if (live && !live()) throw new Error("the talk has ended");
      // Another event of this talk never gets here meanwhile: the runner takes one talk's events one at a time.
      makeRoom();
      bin ??= resolveBin("claude");
      entry = { session: open({ bin }), usedAt: now(), busy: false };
      held.set(talk, entry);
    }
    const mine = entry;
    clearTimeout(mine.idle);
    mine.busy = true;
    try {
      yield* mine.session.say(told ? `${told}\n\n${text}` : text, turnMs);
    } finally {
      mine.busy = false;
      mine.usedAt = now();
      if (held.get(talk) === mine) {
        if (!mine.session.usable()) forget(talk);
        else {
          mine.idle = setTimeout(() => held.get(talk) === mine && !mine.busy && forget(talk), idleMs);
          mine.idle.unref?.();
        }
      }
    }
  }

  return {
    /** @param {{ talk: string, line: string, text: string }} event @param {TalkContext} ctx @param {() => boolean} [live] */
    answer: (event, ctx, live) => turn(event.talk, event.text, ctx, event.line, live),
    /** @param {{ talk: string, line?: string }} event @param {TalkContext} ctx @param {() => boolean} [live] */
    async card(event, ctx, live) {
      let written = "";
      for await (const piece of turn(event.talk, CARD_PROMPT, ctx, event.line, live)) written += piece;
      return readCard(written);
    },
    forget,
    /** The talks with a session open, for a test. */
    open: () => [...held.keys()],
  };
}

// 4. The runner.

/**
 * One line of a card: plain words on one line, no control or format characters, at most `max` long, cut between words
 * where it can be and never inside a character.
 * @param {unknown} value
 * @param {number} max
 */
export function cardLine(value, max) {
  const plain = String(typeof value === "string" ? value : "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/^[\s>#*_`~-]+/, "")
    .replace(/^\d{1,2}[.)]\s+/, "")
    .replace(/^(?:title|point(?: \d)?)\s*:\s*/i, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“‘](.*)["'”’]$/u, "$1")
    .trim();
  const letters = [...plain];
  let size = 0;
  let keep = 0;
  while (keep < letters.length && size + letters[keep].length <= max) size += letters[keep++].length;
  if (keep === letters.length) return plain;
  // Room for the mark that says it was cut, then back to the end of a word when one ends near enough.
  while (keep > 0 && size + 1 > max) size -= letters[--keep].length;
  const cut = letters.slice(0, keep).join("");
  const word = cut.lastIndexOf(" ");
  return `${(word > cut.length - 24 && word > 0 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/**
 * The card in what the session wrote: its first line with words is the title, the next three its points.
 * @param {string} written
 * @returns {{ title: string, points: string[] }}
 */
export function readCard(written) {
  const [title = "", ...points] = written
    .split(/[\n\r]+/)
    .map((line) => cardLine(line, CARD_POINT_MAX))
    .filter(Boolean);
  return { title: cardLine(title, CARD_TITLE_MAX), points: points.slice(0, CARD_POINTS_MAX) };
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends an answer as it is written. One post is under way at a time and carries all the words that came in since the
 * one before, so a quick model costs no more posts than the network can take. The last post says `done`.
 * A post that fails to arrive is sent again as it was. A 409 that names an offset no further on than the words in hand
 * is answered from that offset; any other refusal ends the sending.
 * An answer with no words, or a model that fails before its first word, is answered with NO_WORDS.
 * @param {AsyncIterable<string>} pieces
 * @param {{ talk: string, line: string }} event
 * @param {TalkContext} ctx
 * @param {{ retryMs?: number[], live?: () => boolean }} [options] `live`: false once the talk has ended, and nothing
 *   more of the answer is sent, NO_WORDS included.
 */
export async function sendAnswer(pieces, event, ctx, { retryMs = POST_RETRY_MS, live = () => true } = {}) {
  let whole = "";
  let ended = false;
  /** @type {(() => void) | null} */
  let wake = null;
  const reading = (async () => {
    try {
      for await (const piece of pieces) {
        if (typeof piece !== "string" || !piece) continue;
        whole += piece;
        if (whole.length >= REPLY_MAX) {
          // Never half of a character at the cut.
          const cut = /[\uD800-\uDBFF]/.test(whole[REPLY_MAX - 1] ?? "") ? REPLY_MAX - 1 : REPLY_MAX;
          whole = whole.slice(0, cut);
          ctx.log("talk-answer-cut", { build: "fable", talk: event.talk });
          break;
        }
        wake?.();
      }
    } catch (error) {
      ctx.log("talk-answer-failed", { build: "fable", talk: event.talk, error: error instanceof Error ? error.message : "failed" });
    } finally {
      ended = true;
      wake?.();
    }
  })();

  let sent = 0;
  let rewinds = 0;
  for (;;) {
    if (!live()) break;
    if (!ended && sent >= whole.length) {
      await /** @type {Promise<void>} */ (new Promise((resolve) => (wake = resolve)));
      wake = null;
      continue;
    }
    // Added after any blank already sent, so what the server holds is still the start of it.
    if (ended && !whole.trim()) whole += NO_WORDS;
    const delta = whole.slice(sent, sent + PIECE_MAX);
    const last = ended && sent + delta.length >= whole.length;
    /** @type {{ talk: string, line: string, offset: number, delta?: string, done?: true }} */
    const body = { talk: event.talk, line: event.line, offset: sent, ...(delta ? { delta } : {}), ...(last ? { done: true } : {}) };
    /** @type {{ status: number, expected?: number } | null} */
    let answer = null;
    for (let attempt = 0; ; attempt += 1) {
      answer = await ctx.reply(body).catch(() => null);
      if ((answer && answer.status < 500) || attempt >= retryMs.length) break;
      await sleep(retryMs[attempt]);
      // An End during the wait: the piece is not posted again.
      if (!live()) break;
    }
    if (!live()) break;
    if (answer?.status === 409 && typeof answer.expected === "number" && answer.expected !== sent && answer.expected <= whole.length && rewinds < 5) {
      rewinds += 1;
      sent = answer.expected;
      continue;
    }
    if (!answer || answer.status < 200 || answer.status > 299) {
      ctx.log("talk-reply-refused", { build: "fable", talk: event.talk, status: answer?.status ?? 0 });
      break;
    }
    sent += delta.length;
    if (last) break;
  }
  // Left before its end, the model's turn is closed here, and with it a session that is still writing.
  await /** @type {{ return?: () => Promise<unknown> }} */ (/** @type {unknown} */ (pieces)).return?.().catch(() => {});
  await reading;
}

/**
 * @param {Parameters<typeof sessionModel>[0] & { model?: TalkModel }} [seams] `model`: stands in for the build's own
 *   Claude session, for a test. The rest are sessionModel's.
 * @returns {TalkRunner}
 */
export function createRunner(seams = {}) {
  const { model, ...rest } = seams;
  const sessions = model ? null : sessionModel(rest);
  /** @type {{ answer(event: { talk: string, line: string, text: string }, ctx: TalkContext, live?: () => boolean): AsyncIterable<string>, card(event: { talk: string, line?: string }, ctx: TalkContext, live?: () => boolean): Promise<{ title: string, points: string[] }> }} */
  const mind = model ?? /** @type {NonNullable<typeof sessions>} */ (sessions);
  /** @type {Map<string, Promise<void>>} */
  const turns = new Map();
  /** The talks ended while an event of theirs was under way or waiting; each goes when its events have drained. */
  const over = new Set();

  /**
   * One talk's events one at a time, in the order they came; the next waits whether or not this one failed. An event
   * still waiting when its talk ends is dropped.
   * @param {string} talk
   * @param {string} what
   * @param {TalkContext} ctx
   * @param {() => Promise<void>} job
   */
  function inTurn(talk, what, ctx, job) {
    const run = (turns.get(talk) ?? Promise.resolve()).then(async () => {
      if (over.has(talk)) return;
      try {
        await job();
      } catch (error) {
        // An End stops the turn under way: that is no failure.
        if (!over.has(talk)) ctx.log("talk-failed", { build: "fable", event: what, talk, error: error instanceof Error ? error.message : "failed" });
      }
    });
    turns.set(talk, run);
    void run.then(() => {
      if (turns.get(talk) !== run) return;
      turns.delete(talk);
      over.delete(talk);
    });
    return run;
  }

  return {
    line: (event, ctx) => {
      const live = () => !over.has(event.talk);
      return inTurn(event.talk, "talk.line", ctx, () => sendAnswer(mind.answer(event, ctx, live), event, ctx, { live }));
    },
    wrap: (event, ctx) =>
      inTurn(event.talk, "talk.wrap", ctx, async () => {
        const live = () => !over.has(event.talk);
        const card = await mind.card(event, ctx, live);
        if (!live()) return;
        const title = cardLine(card.title, CARD_TITLE_MAX);
        const points = (Array.isArray(card.points) ? card.points : [])
          .map((point) => cardLine(point, CARD_POINT_MAX))
          .filter(Boolean)
          .slice(0, CARD_POINTS_MAX);
        if (!title) throw new Error("the card had no title");
        const status = await ctx.card({ talk: event.talk, title, points });
        if (status < 200 || status > 299) ctx.log("talk-card-refused", { build: "fable", talk: event.talk, status });
      }),
    // Never behind the talk's other events: the turn under way is stopped, and what waits is dropped.
    async end(event) {
      const under = turns.get(event.talk);
      if (under) over.add(event.talk);
      sessions?.forget(event.talk);
      await under;
    },
  };
}
