import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { askCreateSchema, MAX_ASKS } from "../../shared/asks.js";
import type { AuditEntry, ChatMessage } from "../../shared/command.js";
import { APP_NAME } from "../../shared/names.js";
import {
  MAX_OPEN_TALKS,
  MAX_TALK_LINES,
  MAX_TALK_REPLY,
  TALK_EVENT,
  TALK_ID_PATTERN,
  TALK_IDLE_MS,
  TALK_KEEP_MS,
  TALK_OFFLINE,
  TALK_PATH,
  TALK_STREAM,
  talkFeature,
  wrapAsked,
  type Talk,
  type TalkAnswered,
  type TalkCard,
  type TalkLine,
  type TalkLineEvent,
  type TalkPage,
  type TalkReplyGap,
  type TalkRunner,
  type TalkSent,
  type TalkState,
  type TalkWrapEvent,
} from "../../shared/talk.js";
import { BehavioursStore } from "../behaviours.js";
import type { CommandStore } from "../commandstore.js";
import { HttpError, json, readJson, requireBearer, requireSameOrigin } from "../httputil.js";
import { parseRedacted, redactText } from "../redact.js";
import { cardWords, replyId, talkAnswerSchema, talkBuild, talkCardSchema, talkLineSchema, talkReplySchema, talkStartSchema } from "../talk.js";
import { ensureAsk, nextAskId } from "./asks.js";
import type { Router } from "./router.js";

// Talk (shared/talk.ts). A line of his is stored and sent to the Mac as a talk event, and that is all: no audit row, no
// chat message, no ask, no push. The one way out is the card's "Make it an ask", which opens one ask and sends one chat
// line as Start work does (routes/backlog.ts), so it is registered beside it with the chat's own store and sender.

const BODY_MAX = 16 * 1024;
const STREAM_PING_MS = 25_000;
const NOT_FOUND = "not found";
const NO_TALK = "no such talk";
/** Answers held as their runner sent them (`raws`); past this many the oldest is let go, and its runner sends it again. */
const RAWS_MAX = 32;

/** The action "Make it an ask" stores: one per talk. */
const askKey = (talk: string): string => `talk-ask-${talk}`;

/**
 * How much of an answer is whole lines: up to its last line feed. The redactor reads a line as a whole (a key word can
 * take the rest of its line, an escape sequence can hold spaces), so a line is shown only once all of it is in. A line
 * ending in a backslash is joined to the next by the redactor, so its line feed ends nothing here.
 */
function wholeLines(text: string): number {
  for (let end = text.lastIndexOf("\n"); end >= 0; end = text.lastIndexOf("\n", end - 1)) {
    const before = text[end - 1] === "\r" ? end - 2 : end - 1;
    if (text[before] !== "\\") return end + 1;
  }
  return 0;
}

export function registerTalk(router: Router, commands: CommandStore, deps: { broadcast(message: ChatMessage): void; toMonitor(entry: AuditEntry): void }): void {
  const { config, store, bridge, requireSession, refreshWaits, now } = router.deps;
  const behaviours = new BehavioursStore(config.dataDir);
  /** A talk's streams and the request that opened each, so its session is checked again on every write. */
  const streams = new Map<ServerResponse, { opener: IncomingMessage; talk: string }>();
  /**
   * Each answer still streaming, as its runner sent it, by the answer's id. It is held here and nowhere at rest: what
   * is stored and shown is its whole lines, redacted (TalkLine.text). A restart empties it.
   */
  const raws = new Map<string, string>();
  router.onClose(() => {
    for (const stream of streams.keys()) stream.end();
    streams.clear();
    raws.clear();
    behaviours.close();
  });

  /** The build that is on. While it is off no talk route is there for anyone let in, and no one else learns which. */
  function on(): TalkRunner {
    const build = talkBuild(behaviours);
    if (build === "off") throw new HttpError(404, NOT_FOUND);
    return build;
  }

  function owner(request: IncomingMessage): void {
    requireSameOrigin(request, config.origin);
    requireSession(request);
  }

  /**
   * A stop between the ask's two stores leaves its chat line sent and the card still offered. Every route reads a talk
   * through here, so that ask is finished before anything else is done with the card: "Not now" finds it answered.
   */
  function mend(talk: Talk): Talk {
    const card = talk.card;
    const entry = card && card.state !== "asked" ? commands.getActionByClientId(askKey(talk.id)) : null;
    if (card && entry?.ask?.words) asked(talk, card, entry, now().toISOString());
    return talk;
  }

  function talkOf(id: string): Talk {
    const talk = TALK_ID_PATTERN.test(id) ? store.getTalk(id) : null;
    if (!talk) throw new HttpError(404, NO_TALK);
    return mend(talk);
  }

  /** The talks still open. */
  const openTalks = (): Talk[] => store.openTalks().filter((talk) => !mend(talk).endedAt);

  /** Ends the talks left idle and drops the ones long ended, when the talks are listed and when one is started. */
  function tidy(): void {
    const at = now();
    for (const talk of store.idleTalks(new Date(at.getTime() - TALK_IDLE_MS).toISOString())) end(talk, at.toISOString());
    store.pruneTalks(new Date(at.getTime() - TALK_KEEP_MS).toISOString());
  }

  function writeStream(stream: ServerResponse, frame: string): void {
    const held = streams.get(stream);
    if (!held) return;
    try {
      requireSession(held.opener);
      // A stream opened while a build was on closes at its next write once the build is off.
      on();
    } catch {
      streams.delete(stream);
      stream.end();
      return;
    }
    stream.write(frame);
  }

  function tell(talk: string, event: string, data: Talk | TalkLine | TalkCard): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [stream, held] of [...streams]) if (held.talk === talk) writeStream(stream, frame);
  }

  /** His line to the Mac: false when no bridge that runs the talk's build is connected. Nothing waits for one. */
  function toRunner(talk: Talk, line: TalkLine, wrap: boolean): boolean {
    if (!bridge.liveWith(talkFeature(talk.build))) return false;
    if (wrap) return bridge.sendEvent(TALK_EVENT.wrap, line.id, { talk: talk.id, build: talk.build, line: line.id } satisfies TalkWrapEvent);
    return bridge.sendEvent(TALK_EVENT.line, line.id, { talk: talk.id, line: line.id, text: line.text, build: talk.build } satisfies TalkLineEvent);
  }

  function wrapNow(talk: Talk, at: string): void {
    talk.wrapAt = at;
    store.putTalk(talk);
    tell(talk.id, TALK_STREAM.talk, talk);
  }

  function end(talk: Talk, at: string): void {
    if (talk.endedAt) return;
    talk.endedAt = at;
    store.putTalk(talk);
    tell(talk.id, TALK_STREAM.talk, talk);
    if (bridge.liveWith(talkFeature(talk.build))) bridge.sendEvent(TALK_EVENT.end, randomUUID(), { talk: talk.id, build: talk.build } satisfies TalkWrapEvent);
  }

  /** The card's ask, opened from the stored action if it is not there yet, and the talk ended with it. */
  function asked(talk: Talk, card: TalkCard, entry: AuditEntry, at: string): string {
    const askId = ensureAsk(store, entry);
    if (!askId) throw new HttpError(409, "this talk's ask could not be opened");
    card.state = "asked";
    card.askId = askId;
    // An open talk's card is stored by the write that ends it, so no stop leaves an asked talk open.
    if (talk.endedAt) store.putTalk(talk);
    tell(talk.id, TALK_STREAM.card, card);
    end(talk, at);
    refreshWaits();
    if (entry.status === "queued") deps.toMonitor(entry);
    return askId;
  }

  router.on("GET", TALK_PATH.root, ({ request, response }) => {
    requireSession(request);
    const build = on();
    tidy();
    json(response, 200, { build, talks: openTalks() } satisfies TalkState);
  });

  router.on("POST", TALK_PATH.root, async ({ request, response }) => {
    owner(request);
    on();
    const parsed = talkStartSchema.safeParse(await readJson(request, BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid talk");
    // The build is read after the body, so a talk never starts on one switched off or over while its body came in.
    const build = on();
    const prior = store.talkByClientId(parsed.data.clientId);
    if (prior) {
      json(response, 200, { talk: mend(prior) });
      return;
    }
    tidy();
    if (openTalks().length >= MAX_OPEN_TALKS) throw new HttpError(409, `at most ${MAX_OPEN_TALKS} talks open at once: end one first`);
    const talk: Talk = { id: randomUUID(), startedAt: now().toISOString(), endedAt: null, build, wrapAt: null, card: null };
    store.addTalk(talk, parsed.data.clientId);
    json(response, 201, { talk });
  });

  router.onPrefix("GET", `${TALK_PATH.root}/`, ({ request, response, url }) => {
    requireSession(request);
    on();
    const [id = "", ...rest] = url.pathname.slice(TALK_PATH.root.length + 1).split("/");
    const talk = talkOf(id);
    const what = rest.join("/");
    if (what === "") {
      json(response, 200, { talk, lines: store.talkLines(talk.id) } satisfies TalkPage);
      return;
    }
    if (what !== "stream") throw new HttpError(404, NOT_FOUND);
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.write(": connected\n\n");
    streams.set(response, { opener: request, talk: talk.id });
    const ping = setInterval(() => writeStream(response, `event: ${TALK_STREAM.ping}\ndata: 1\n\n`), STREAM_PING_MS);
    response.on("close", () => {
      clearInterval(ping);
      streams.delete(response);
    });
  });

  router.onPrefix("POST", `${TALK_PATH.root}/`, async ({ request, response, url }) => {
    owner(request);
    on();
    const [id = "", ...rest] = url.pathname.slice(TALK_PATH.root.length + 1).split("/");
    const talk = talkOf(id);
    const what = rest.join("/");
    if (what === "lines") return line(id, request, response);
    if (what === "wrap") return wrap(talk, response);
    if (what === "end") {
      end(talk, now().toISOString());
      json(response, 200, { talk });
      return;
    }
    if (what === "card/answer") return answer(id, request, response);
    throw new HttpError(404, NOT_FOUND);
  });

  async function line(id: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsed = parseRedacted(talkLineSchema, await readJson(request, BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid line");
    const { clientId, text } = parsed.data;
    const at = now().toISOString();
    // The talk is read here, after the body: a whole talk row is written below, and one read before the await would
    // write back over an end, a card or an answer that came in while the body did. From here on there is no await.
    const talk = talkOf(id);
    const prior = store.talkLineByClientId(clientId);
    if (prior && (prior.talk !== talk.id || prior.text !== text)) throw new HttpError(409, "clientId was already used for a different line");
    if (!prior || prior.unsent) {
      if (talk.endedAt) throw new HttpError(409, "this talk has ended");
      if (!prior && store.countTalkLines(talk.id) >= MAX_TALK_LINES) throw new HttpError(409, `a talk holds at most ${MAX_TALK_LINES} of your lines: start a new one`);
    }
    const mine: TalkLine = prior ?? { id: randomUUID(), talk: talk.id, who: "you", text, at, state: "done" };
    const asksWrap = wrapAsked(mine.text);
    if (!prior || prior.unsent) {
      if (toRunner(talk, mine, asksWrap)) delete mine.unsent;
      else mine.unsent = true;
      store.putTalkLine(mine, clientId);
      tell(talk.id, TALK_STREAM.line, mine);
      if (asksWrap && !mine.unsent) wrapNow(talk, at);
    }
    json(response, 202, { line: mine, wrap: asksWrap, ...(mine.unsent ? { offline: TALK_OFFLINE } : {}) } satisfies TalkSent);
  }

  function wrap(talk: Talk, response: ServerResponse): void {
    if (talk.card?.state === "asked") throw new HttpError(409, "this talk is already an ask");
    if (!bridge.liveWith(talkFeature(talk.build)) || !bridge.sendEvent(TALK_EVENT.wrap, randomUUID(), { talk: talk.id, build: talk.build } satisfies TalkWrapEvent)) {
      throw new HttpError(503, TALK_OFFLINE);
    }
    wrapNow(talk, now().toISOString());
    json(response, 202, { talk });
  }

  async function answer(id: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsed = talkAnswerSchema.safeParse(await readJson(request, BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid answer");
    // Read after the body, as a line's talk is, and mended: two taps that cross find one card state, the first one's.
    const talk = talkOf(id);
    const card = talk.card;
    if (!card || card.id !== parsed.data.card) throw new HttpError(409, "that card has gone");
    const want = parsed.data.answer === "ask" ? "asked" : "not-now";
    // A second tap, and a retry, find the card answered: its state is what keeps one tap to one ask.
    if (card.state !== "offered") {
      if (card.state !== want) throw new HttpError(409, "this card is already answered");
      json(response, 200, { card, ...(card.askId ? { ask: card.askId } : {}) } satisfies TalkAnswered);
      return;
    }
    if (want === "not-now") {
      card.state = "not-now";
      store.putTalk(talk);
      tell(talk.id, TALK_STREAM.card, card);
      json(response, 200, { card } satisfies TalkAnswered);
      return;
    }
    // One per talk, by the action's key: a stop after it is stored is mended by the next read of the talk (mend).
    if (store.countAsks() >= MAX_ASKS) throw new HttpError(507, `${APP_NAME} holds at most ${MAX_ASKS} asks`);
    // The card route took the card only with words an ask can hold (talkCardSchema), so this never refuses one.
    const ask = askCreateSchema.parse({ id: nextAskId(store), words: cardWords(card), who: "owner", source: `talk:${talk.id}` });
    const text = [`${card.title} (ask ${ask.id}, from Talk)`, ...card.points.map((point) => `- ${point}`)].join("\n");
    const at = now().toISOString();
    const { entry, message, created } = commands.addActionWithMessage({ id: randomUUID(), clientId: askKey(talk.id), kind: "chat", request: { text, ask }, at }, { from: "owner", text });
    if (created && message) deps.broadcast(message);
    json(response, 201, { card, ask: asked(talk, card, entry, at) } satisfies TalkAnswered);
  }

  // The runner's side, behind the bridge token.

  router.on("POST", TALK_PATH.bridgeReply, async ({ request, response }) => {
    requireBearer(request, config.bridgeTokenDigest);
    on();
    const parsed = talkReplySchema.safeParse(await readJson(request, BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid reply");
    const { offset, done } = parsed.data;
    const piece = parsed.data.delta ?? "";
    const talk = talkOf(parsed.data.talk);
    const his = store.getTalkLine(parsed.data.line);
    if (!his || his.talk !== talk.id || his.who !== "you") throw new HttpError(404, "no such line");
    const id = replyId(his.id);
    const prior = store.getTalkLine(id);
    if (prior?.state === "done") {
      // The last piece sent again finds the answer finished; a piece with more to come after it does not belong.
      if (!done) throw new HttpError(409, "this answer is finished");
      json(response, 200, { line: prior });
      return;
    }
    const raw = raws.get(id) ?? "";
    const fits = offset === raw.length;
    // A piece sent twice: what it holds is already there, at its offset, and a `done` on it ends the answer where it ends.
    const again = !fits && offset + piece.length <= raw.length && raw.startsWith(piece, offset) && (!done || offset + piece.length === raw.length);
    if (!fits && !again) {
      json(response, 409, { error: "this piece is out of place", expected: raw.length } satisfies TalkReplyGap);
      return;
    }
    const next = fits ? raw + piece : raw;
    if (next === "") throw new HttpError(409, "no answer to finish");
    if (next.length > MAX_TALK_REPLY) throw new HttpError(413, `an answer holds at most ${MAX_TALK_REPLY} characters`);
    // Held newest last, so the answer let go past the cap is the one longest without a piece.
    const hold = (): void => {
      raws.delete(id);
      raws.set(id, next);
      if (raws.size > RAWS_MAX) raws.delete(raws.keys().next().value!);
    };
    if (prior && !done && wholeLines(next) === wholeLines(raw)) {
      hold();
      json(response, 200, { line: prior });
      return;
    }
    // The whole answer is redacted each time, never a piece alone, and the line still coming is not shown: a secret is
    // read whole, with all of its line, before any of it is stored or sent to the app.
    const whole = done ? next : next.slice(0, wholeLines(next));
    const text = redactText(whole);
    // An answer sent again from its start (after a restart here) catches up unseen: what is stored and shown never
    // shrinks. Only while the redactor changes nothing: text it has now masked always replaces what was stored.
    if (prior && !done && text === whole && prior.text.startsWith(text)) {
      hold();
      json(response, 200, { line: prior });
      return;
    }
    const reply: TalkLine = { id, talk: talk.id, who: "rivet", text, at: prior?.at ?? now().toISOString(), state: done ? "done" : "streaming", answers: his.id };
    if (done) raws.delete(id);
    else hold();
    store.putTalkLine(reply);
    tell(talk.id, TALK_STREAM.line, reply);
    json(response, 200, { line: reply });
  });

  router.on("POST", TALK_PATH.bridgeCard, async ({ request, response }) => {
    requireBearer(request, config.bridgeTokenDigest);
    on();
    const parsed = parseRedacted(talkCardSchema, await readJson(request, BODY_MAX));
    if (!parsed.success) throw new HttpError(400, "invalid card");
    const talk = talkOf(parsed.data.talk);
    if (talk.card?.state === "asked") throw new HttpError(409, "this talk is already an ask");
    // The card comes when he asks for it and never before: each wrap takes one card.
    if (!talk.wrapAt) throw new HttpError(409, "no wrap was asked for");
    const card: TalkCard = { id: randomUUID(), title: parsed.data.title, points: parsed.data.points, state: "offered" };
    talk.card = card;
    talk.wrapAt = null;
    store.putTalk(talk);
    tell(talk.id, TALK_STREAM.card, card);
    tell(talk.id, TALK_STREAM.talk, talk);
    json(response, 201, { card });
  });

  // A runner that started again reads the talk so far from here.
  router.onPrefix("GET", TALK_PATH.bridgeTalk(""), ({ request, response, url }) => {
    requireBearer(request, config.bridgeTokenDigest);
    on();
    const talk = talkOf(url.pathname.slice(TALK_PATH.bridgeTalk("").length));
    json(response, 200, { talk, lines: store.talkLines(talk.id) } satisfies TalkPage);
  });
}
