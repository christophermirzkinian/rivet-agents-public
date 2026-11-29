import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error the bridge is plain ESM without type declarations
import { built as fableBuilt } from "../bridge/lib/talk/fable.mjs";
// @ts-expect-error the bridge is plain ESM without type declarations
import { createTalkFamily, talk as talkFamily, TALK_BUILDS as BRIDGE_BUILDS, TALK_EVENTS } from "../bridge/lib/talk/index.mjs";
// @ts-expect-error the bridge is plain ESM without type declarations
import { built as opusBuilt } from "../bridge/lib/talk/opus.mjs";
import { ALL_BEHAVIOURS } from "../src/server/behaviours.js";
import { parseFeatures } from "../src/server/events.js";
import type { PushSender } from "../src/server/push.js";
import type { Ask } from "../src/shared/asks.js";
import type { ChatMessage } from "../src/shared/command.js";
import {
  MAX_CARD_POINT,
  MAX_CARD_TITLE,
  MAX_OPEN_TALKS,
  MAX_TALK_DELTA,
  MAX_TALK_LINES,
  MAX_TALK_REPLY,
  MAX_TALK_TEXT,
  TALK_BUILD_ID,
  TALK_BUILDS,
  TALK_EVENT,
  TALK_IDLE_MS,
  TALK_KEEP_MS,
  TALK_OFFLINE,
  TALK_PATH,
  talkFeature,
  wrapAsked,
  type Talk,
  type TalkAnswered,
  type TalkBuild,
  type TalkCard,
  type TalkLine,
  type TalkPage,
  type TalkReplyGap,
  type TalkSent,
  type TalkState,
} from "../src/shared/talk.js";
import { BOARD_TOKEN, BRIDGE_TOKEN, bearer, browser, fakeClock, startServer, type TestServer } from "./helpers.js";

// What both Talk builds stand on (a-16): nothing said in a talk is an ask, a chat line, a push or a line to the
// monitor chat, and the one way out is the card's "Make it an ask".

/** The Talk build row is one of the owner's rows: the public tree has none, and there Talk can only be off. */
const HAS_ROW = ALL_BEHAVIOURS.some((row) => row.id === TALK_BUILD_ID);
const VAPID = { RIVET_VAPID_PUBLIC_KEY: "BPublicKeyForTests", RIVET_VAPID_PRIVATE_KEY: "private-key-for-tests", RIVET_VAPID_SUBJECT: "mailto:ops@example.com" };
const SOME_ID = randomUUID();
/** A bridge that takes every chat line as well as both builds' talks, so a chat event that went out would arrive. */
const TALKS = `${talkFeature("fable")},${talkFeature("opus")},image,chat-window,long-chat,images,files`;

let server: TestServer;
let cookie: string;
let pushed: string[];
const clock = fakeClock(Date.parse("2026-11-28T02:00:00Z"));
const sender: PushSender = {
  send: async (_subscription, payload) => {
    pushed.push(payload);
    return 201;
  },
};

beforeEach(async () => {
  pushed = [];
  server = await startServer(VAPID, { pushSender: sender, now: clock.now });
  cookie = server.cookie();
});

afterEach(async () => {
  await server.close();
});

const post = (path: string, body?: unknown, headers: Record<string, string> = browser(cookie)) =>
  fetch(`${server.base}${path}`, { method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const get = (path: string, headers: Record<string, string> = { cookie }) => fetch(`${server.base}${path}`, { headers });
const fromBridge = (path: string, body: unknown) => post(path, body, bearer(BRIDGE_TOKEN));

async function setBuild(build: TalkBuild): Promise<void> {
  const response = await fetch(`${server.base}/api/behaviours/${TALK_BUILD_ID}`, { method: "PUT", headers: browser(cookie), body: JSON.stringify({ build }) });
  expect(response.status).toBe(200);
}

async function start(): Promise<Talk> {
  const response = await post(TALK_PATH.root, { clientId: randomUUID() });
  expect(response.status).toBe(201);
  return ((await response.json()) as { talk: Talk }).talk;
}

async function say(talk: Talk, text: string, clientId = randomUUID()): Promise<TalkSent> {
  const response = await post(TALK_PATH.lines(talk.id), { clientId, text });
  expect(response.status).toBe(202);
  return (await response.json()) as TalkSent;
}

const page = async (talk: Talk) => (await (await get(TALK_PATH.talk(talk.id))).json()) as TalkPage;
const offer = (talk: Talk, title = "Tidy the banner", points = ["Fewer tiles", "Bigger names"]) => fromBridge(TALK_PATH.bridgeCard, { talk: talk.id, title, points });
const tap = (talk: Talk, card: string, answer: "ask" | "not-now", clientId = randomUUID()) => post(TALK_PATH.answer(talk.id), { clientId, card, answer });

/** A wrap he asked for and the card it brought. */
async function wrapped(talk: Talk): Promise<TalkCard> {
  expect((await post(TALK_PATH.wrap(talk.id))).status).toBe(202);
  const response = await offer(talk);
  expect(response.status).toBe(201);
  return ((await response.json()) as { card: TalkCard }).card;
}

/** Everything a line could have become, read where the app and the monitor would read it. */
async function outside(): Promise<{ asks: Ask[]; chat: ChatMessage[]; audit: unknown[]; pushes: number }> {
  const asks = ((await (await get("/api/asks?all=1")).json()) as { asks: Ask[] }).asks;
  const chat = ((await (await get("/api/chat?limit=100")).json()) as { messages: ChatMessage[] }).messages;
  const audit = ((await (await get("/api/audit?limit=100")).json()) as { entries: unknown[] }).entries;
  return { asks, chat, audit, pushes: pushed.length };
}
const NOTHING = { asks: [], chat: [], audit: [], pushes: 0 };

interface Stream {
  events(): { event: string; id: string; data: Record<string, unknown> }[];
  waitFor(count: number): Promise<void>;
  abort(): void;
}

/** Reads an event stream into its events: the bridge's, or the app's stream of one talk. */
async function listen(path: string, headers: Record<string, string>): Promise<Stream> {
  const controller = new AbortController();
  const response = await fetch(`${server.base}${path}`, { headers, signal: controller.signal });
  expect(response.status).toBe(200);
  let buffer = "";
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
      }
    } catch {
      // aborted
    }
  })();
  const events = () =>
    buffer
      .split("\n\n")
      .filter((block) => block.startsWith("event:") && block.includes("\ndata: "))
      .map((block) => {
        const fields = Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]));
        return { event: fields.event!, id: fields.id ?? "", data: JSON.parse(fields.data!) as Record<string, unknown> };
      })
      .filter((event) => event.event !== "ping");
  const waitFor = async (count: number) => {
    for (let i = 0; i < 300 && events().length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events().length).toBeGreaterThanOrEqual(count);
  };
  return { events, waitFor, abort: () => controller.abort() };
}

const mac = (features = TALKS) => listen("/api/bridge/events", { ...bearer(BRIDGE_TOKEN), "x-rivet-bridge-features": features });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** His POST with a body that comes in two parts: `between` runs while the server waits for the second. */
function slowPost(path: string, body: unknown, between: () => Promise<void>): Promise<number> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${server.base}${path}`, { method: "POST", headers: { ...browser(cookie), "content-length": Buffer.byteLength(text) } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode!));
    });
    request.on("error", reject);
    request.write(text.slice(0, 5));
    void pause(100)
      .then(between)
      .then(() => request.end(text.slice(5)), reject);
  });
}

describe("wrapAsked", () => {
  it.each(["wrap up", "Wrap up.", "  WRAP UP  ", "wrap it up", "wrap this up", "OK, wrap up", "okay wrap up now", "wrap up please", "Rivet, wrap up", "let's wrap up", "Let’s wrap it up", "action this", "Action this!", "action that", "action it", "right, action this please", "wrap up, thanks"])(
    "takes %j as asking for the wrap",
    (text) => {
      expect(wrapAsked(text)).toBe(true);
    },
  );

  it.each([
    "",
    "   ",
    "wrap",
    "up",
    "action",
    "wrap up the PR tomorrow",
    "can you wrap up the release notes",
    "we should wrap up soon",
    "don't wrap up",
    "do not wrap up yet",
    "action this ticket",
    "what does action this do",
    "wrap up and action this",
    "wrap up\nand fix the build first",
    "I said wrap up",
    "wrapup",
    "that's a wrap",
    "ok",
    "please",
  ])("takes %j as a line to answer", (text) => {
    expect(wrapAsked(text)).toBe(false);
  });
});

describe("the bridge's side of Talk", () => {
  it("names the events, builds and features the server uses", () => {
    expect([...TALK_EVENTS].sort()).toEqual(Object.values(TALK_EVENT).sort());
    expect([...BRIDGE_BUILDS]).toEqual(TALK_BUILDS.filter((build) => build !== "off"));
    for (const build of ["fable", "opus"] as const) expect(parseFeatures(`image,${talkFeature(build)}`).has(talkFeature(build))).toBe(true);
    expect(parseFeatures("image,talk").size).toBe(1);
  });

  it("says a build's feature only when that build's runner is built, so a stub is never sent a line", () => {
    expect(createTalkFamily({ built: [] }).feature).toBeUndefined();
    expect(createTalkFamily({ built: ["opus"] }).feature).toBe(talkFeature("opus"));
    expect(createTalkFamily({ built: ["fable", "opus"] }).feature).toBe(`${talkFeature("fable")},${talkFeature("opus")}`);
    const built = [...(fableBuilt ? [talkFeature("fable")] : []), ...(opusBuilt ? [talkFeature("opus")] : [])];
    expect(talkFamily.feature).toBe(built.length ? built.join(",") : undefined);
  });

  it("tells a runner the offset to send from when a piece of its answer is out of place", async () => {
    const sent: unknown[] = [];
    const got: unknown[] = [];
    const answers = [new Response(JSON.stringify({ error: "this piece is out of place", expected: 0 } satisfies TalkReplyGap), { status: 409 }), new Response("{}", { status: 200 }), new Response(JSON.stringify({ error: "this answer is finished" }), { status: 409 })];
    const deps = {
      origin: "https://rivet.example",
      token: "t".repeat(64),
      log: () => {},
      fetch: async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(init.body as string));
        return answers.shift()!;
      },
    };
    const piece = { talk: SOME_ID, line: SOME_ID, offset: 4, delta: "side" };
    const runner = {
      line: async (_event: unknown, ctx: { reply(body: unknown): Promise<unknown> }) => {
        for (const body of [piece, { ...piece, offset: 0, delta: "The side" }, { ...piece, offset: 8, delta: "." }]) got.push(await ctx.reply(body));
      },
    };
    expect(await createTalkFamily({ runners: { fable: runner } }).handle(TALK_EVENT.line, { talk: SOME_ID, line: SOME_ID, text: "hi", build: "fable" }, { deps })).toBe("delivered");
    expect(got).toEqual([{ status: 409, expected: 0 }, { status: 200 }, { status: 409 }]);
    expect(sent).toEqual([piece, { ...piece, offset: 0, delta: "The side" }, { ...piece, offset: 8, delta: "." }]);
  });
});

describe("Talk while its build is off", () => {
  it("has no route for anyone let in, and turns everyone else away as it does when on", async () => {
    const owner = browser(cookie);
    const bridge = bearer(BRIDGE_TOKEN);
    const bare = { "content-type": "application/json" };
    const calls: [string, string, Record<string, string>, number][] = [
      ["GET", TALK_PATH.root, owner, 404],
      ["POST", TALK_PATH.root, owner, 404],
      ["GET", TALK_PATH.talk(SOME_ID), owner, 404],
      ["GET", TALK_PATH.stream(SOME_ID), owner, 404],
      ["POST", TALK_PATH.lines(SOME_ID), owner, 404],
      ["POST", TALK_PATH.wrap(SOME_ID), owner, 404],
      ["POST", TALK_PATH.end(SOME_ID), owner, 404],
      ["POST", TALK_PATH.answer(SOME_ID), owner, 404],
      ["POST", TALK_PATH.bridgeReply, bridge, 404],
      ["POST", TALK_PATH.bridgeCard, bridge, 404],
      ["GET", TALK_PATH.bridgeTalk(SOME_ID), bridge, 404],
      ["GET", TALK_PATH.root, bare, 401],
      ["GET", TALK_PATH.talk(SOME_ID), bare, 401],
      ["GET", TALK_PATH.stream(SOME_ID), bare, 401],
      ["POST", TALK_PATH.root, browser(""), 401],
      ["POST", TALK_PATH.lines(SOME_ID), browser(""), 401],
      ["POST", TALK_PATH.root, { ...bare, cookie }, 403],
      ["POST", TALK_PATH.answer(SOME_ID), { ...owner, origin: "https://evil.example" }, 403],
      ["POST", TALK_PATH.bridgeReply, bare, 401],
      ["POST", TALK_PATH.bridgeCard, owner, 401],
      ["GET", TALK_PATH.bridgeTalk(SOME_ID), bearer(BOARD_TOKEN), 401],
    ];
    for (const [method, path, headers, status] of calls) {
      const response = await fetch(`${server.base}${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify({ clientId: randomUUID(), text: "hello" }) } : {}) });
      expect(response.status, `${method} ${path} ${status}`).toBe(status);
    }
    expect(await outside()).toEqual(NOTHING);
  });

  it.skipIf(!HAS_ROW)("goes again when the build is turned off, and a talk keeps the build it started on", async () => {
    await setBuild("fable");
    const bridge = await mac();
    const first = await start();
    expect(first.build).toBe("fable");
    await setBuild("opus");
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).build).toBe("opus");
    const second = await start();
    expect(second.build).toBe("opus");
    await say(first, "still the first build");
    await say(second, "the second");
    await bridge.waitFor(2);
    expect(bridge.events().map((event) => event.data.build)).toEqual(["fable", "opus"]);
    await setBuild("off");
    expect((await get(TALK_PATH.talk(first.id))).status).toBe(404);
    expect((await post(TALK_PATH.lines(first.id), { clientId: randomUUID(), text: "hello" })).status).toBe(404);
    expect((await fromBridge(TALK_PATH.bridgeReply, { talk: first.id, line: SOME_ID, offset: 0, delta: "hi" })).status).toBe(404);
    bridge.abort();
  });
});

describe.skipIf(!HAS_ROW)("Talk", () => {
  beforeEach(async () => {
    await setBuild("fable");
    await fetch(`${server.base}/api/push/subscribe`, { method: "POST", headers: browser(cookie), body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/device-1", keys: { p256dh: "BKey1", auth: "auth1" } }) });
  });

  it("keeps twenty lines to the talk: no ask, no chat line, no audit row, no push, and no chat event to the Mac", async () => {
    const bridge = await mac();
    const talk = await start();
    for (let i = 1; i <= 20; i += 1) expect(await say(talk, `Idea ${i}: what if the banner had fewer tiles?`)).toMatchObject({ wrap: false, line: { who: "you", state: "done" } });
    await bridge.waitFor(20);
    const lines = (await page(talk)).lines;
    expect(lines).toHaveLength(20);
    expect(lines.some((line) => line.unsent)).toBe(false);
    expect(bridge.events().map((event) => event.event)).toEqual(Array(20).fill(TALK_EVENT.line));
    expect(bridge.events()[0]).toEqual({ event: TALK_EVENT.line, id: lines[0]!.id, data: { talk: talk.id, line: lines[0]!.id, text: lines[0]!.text, build: "fable" } });
    expect(await outside()).toEqual(NOTHING);

    // The once-a-second sweeps that send, chase and tidy chat lines find nothing of a talk, however late it gets.
    clock.advance(3 * 60 * 60_000);
    await pause(1300);
    expect(bridge.events()).toHaveLength(20);
    expect(await outside()).toEqual(NOTHING);

    // Nor does a Mac that connects again get any of it a second time, as it would a queued chat line.
    bridge.abort();
    const again = await mac();
    await pause(300);
    expect(again.events()).toEqual([]);
    again.abort();

    // The sender is live: a card on the board does push.
    await fetch(`${server.base}/api/board/needs/fresh-card`, { method: "PUT", headers: bearer(BOARD_TOKEN), body: JSON.stringify({ kind: "decision", title: "Fresh", ask: "Ship it?" }) });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
  });

  it("stores a line said while the Mac is offline, says so, and queues nothing", async () => {
    const talk = await start();
    const clientId = randomUUID();
    const sent = await say(talk, "are you there?", clientId);
    expect(sent).toMatchObject({ offline: TALK_OFFLINE, wrap: false, line: { unsent: true, text: "are you there?" } });
    expect(TALK_OFFLINE).toBe("Rivet's Mac is offline");
    expect((await page(talk)).lines).toEqual([sent.line]);

    // A Mac that does not run this talk's build is no better than none, whatever else it runs.
    const old = await mac(`${talkFeature("opus")},talk,image,chat-window,long-chat`);
    expect(await say(talk, "and now?")).toMatchObject({ offline: TALK_OFFLINE });
    const wrap = await post(TALK_PATH.wrap(talk.id));
    expect(wrap.status).toBe(503);
    expect(((await wrap.json()) as { error: string }).error).toBe(TALK_OFFLINE);
    expect(await say(talk, "wrap up")).toMatchObject({ offline: TALK_OFFLINE, wrap: true });
    expect((await offer(talk)).status).toBe(409);
    await pause(300);
    expect(old.events()).toEqual([]);
    old.abort();

    const bridge = await mac();
    await pause(300);
    expect(bridge.events()).toEqual([]);
    // He sends it again himself: the same line, once.
    expect(await say(talk, "are you there?", clientId)).toEqual({ line: { ...sent.line, unsent: undefined }, wrap: false });
    await say(talk, "are you there?", clientId);
    await bridge.waitFor(1);
    await pause(100);
    expect(bridge.events()).toEqual([{ event: TALK_EVENT.line, id: sent.line.id, data: { talk: talk.id, line: sent.line.id, text: "are you there?", build: "fable" } }]);
    expect((await page(talk)).lines).toHaveLength(3);
    expect(await outside()).toEqual(NOTHING);
    bridge.abort();
  });

  it("takes Rivet's answer piece by piece and streams each line whole to the app", async () => {
    const bridge = await mac();
    const talk = await start();
    const app = await listen(TALK_PATH.stream(talk.id), { cookie });
    const { line } = await say(talk, "what would you cut first?");
    const reply = (body: Record<string, unknown>) => fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: line.id, ...body });
    const gap = async (body: Record<string, unknown>) => {
      const response = await reply(body);
      expect(response.status).toBe(409);
      return ((await response.json()) as TalkReplyGap).expected;
    };
    expect((await reply({ offset: 0, done: true })).status).toBe(409);
    const first = await reply({ offset: 0, delta: "The side\n" });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { line: TalkLine }).line).toMatchObject({ who: "rivet", text: "The side\n", state: "streaming", answers: line.id, talk: talk.id });
    // The line still coming is held back, and a piece whose post is sent again is taken once.
    for (let sent = 0; sent < 3; sent += 1) expect(((await (await reply({ offset: 9, delta: "panel." })).json()) as { line: TalkLine }).line.text).toBe("The side\n");
    expect((await reply({ offset: 0, delta: "The side\n" })).status).toBe(200);
    // A piece that skips ahead, one that differs from what was sent, and a `done` short of the end are told where to send from.
    expect(await gap({ offset: 16, delta: "x" })).toBe(15);
    expect(await gap({ offset: 9, delta: "table." })).toBe(15);
    expect(await gap({ offset: 9, delta: "panel. And" })).toBe(15);
    expect(await gap({ offset: 9, done: true })).toBe(15);
    expect((await page(talk)).lines[1]).toMatchObject({ text: "The side\n", state: "streaming" });
    const last = ((await (await reply({ offset: 15, done: true })).json()) as { line: TalkLine }).line;
    expect(last).toMatchObject({ who: "rivet", text: "The side\npanel.", state: "done" });
    expect((await reply({ offset: 15, done: true })).status).toBe(200);
    expect((await reply({ offset: 9, delta: "panel.", done: true })).status).toBe(200);
    expect((await reply({ offset: 15, delta: "more" })).status).toBe(409);
    expect((await page(talk)).lines).toEqual([line, last]);

    expect((await fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: SOME_ID, offset: 0, delta: "x" })).status).toBe(404);
    const other = await start();
    expect((await fromBridge(TALK_PATH.bridgeReply, { talk: other.id, line: line.id, offset: 0, delta: "x" })).status).toBe(404);
    for (const body of [{}, { delta: "x" }, { offset: 0 }, { offset: 0, delta: "" }, { offset: 0, delta: "x".repeat(MAX_TALK_DELTA + 1) }, { offset: -1, delta: "x" }, { offset: 0.5, delta: "x" }, { offset: MAX_TALK_REPLY + 1, delta: "x" }]) {
      expect((await reply(body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }

    const long = (await say(talk, "and at length?")).line;
    for (let sent = 0; sent + MAX_TALK_DELTA <= MAX_TALK_REPLY; sent += MAX_TALK_DELTA) {
      expect((await fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: long.id, offset: sent, delta: "word word\n".repeat(MAX_TALK_DELTA / 10) })).status).toBe(200);
    }
    expect((await fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: long.id, offset: MAX_TALK_REPLY, delta: "y" })).status).toBe(413);

    const card = await wrapped(talk);
    await vi.waitFor(() => expect(app.events().filter((event) => event.event === "card" || event.event === "talk")).toHaveLength(3));
    const heard = app.events();
    expect(heard.filter((event) => event.event === "line" && event.data.id === last.id).map((event) => [event.data.text, event.data.state])).toEqual([
      ["The side\n", "streaming"],
      ["The side\npanel.", "done"],
    ]);
    expect(heard.find((event) => event.event === "line")!.data).toEqual(line);
    expect(heard.find((event) => event.event === "card")!.data).toEqual(card);
    expect(heard.filter((event) => event.event === "talk").map((event) => Boolean(event.data.wrapAt))).toEqual([true, false]);
    expect((await fromBridge(TALK_PATH.bridgeTalk(talk.id), undefined)).status).toBe(404);
    expect(((await (await get(TALK_PATH.bridgeTalk(talk.id), bearer(BRIDGE_TOKEN))).json()) as TalkPage).lines).toHaveLength(4);
    expect(await outside()).toEqual(NOTHING);
    app.abort();
    bridge.abort();
  });

  it("never shrinks an answer whose runner is told to send it again from the start", async () => {
    const bridge = await mac();
    const talk = await start();
    const app = await listen(TALK_PATH.stream(talk.id), { cookie });
    const { line } = await say(talk, "what would you cut first?");
    const reply = (to: string, body: Record<string, unknown>) => fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: to, ...body });
    expect((await reply(line.id, { offset: 0, delta: "The side panel first\n" })).status).toBe(200);
    // More answers left streaming than the server holds as sent: the first one's is let go, as a restart lets all go.
    for (let other = 0; other < 33; other += 1) {
      const next = (await say(talk, `and number ${other}?`)).line;
      expect((await reply(next.id, { offset: 0, delta: "One\n" })).status).toBe(200);
    }
    const gap = await reply(line.id, { offset: 21, delta: "and then\n" });
    expect(gap.status).toBe(409);
    expect(((await gap.json()) as TalkReplyGap).expected).toBe(0);
    expect(((await (await reply(line.id, { offset: 0, delta: "The " })).json()) as { line: TalkLine }).line.text).toBe("The side panel first\n");
    expect(((await (await reply(line.id, { offset: 4, delta: "side panel first\n" })).json()) as { line: TalkLine }).line.text).toBe("The side panel first\n");
    expect(((await (await reply(line.id, { offset: 21, delta: "and then\n" })).json()) as { line: TalkLine }).line.text).toBe("The side panel first\nand then\n");
    const shown = () => app.events().filter((event) => event.event === "line" && event.data.answers === line.id).map((event) => event.data.text);
    await vi.waitFor(() => expect(shown()).toEqual(["The side panel first\n", "The side panel first\nand then\n"]));
    app.abort();
    bridge.abort();
  });

  it("shows an answer a whole line at a time: no space, invisible character, escape or backslash break ends one", async () => {
    const bridge = await mac();
    const talk = await start();
    const { line } = await say(talk, "what is it?");
    let offset = 0;
    const more = async (delta: string) => {
      const response = await fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: line.id, offset, delta });
      offset += delta.length;
      return ((await response.json()) as { line: TalkLine }).line.text;
    };
    expect(await more("It is\n")).toBe("It is\n");
    for (const delta of ["abc﻿def ghi​ ", "jkl\\\n", "mno\\\r\n", "pqr\u001b]0; x", "\u0007stu\r", " vwx\u0085 \t"]) expect(await more(delta)).toBe("It is\n");
    const shown = await more(" end\n");
    expect(shown.startsWith("It is\n")).toBe(true);
    expect(shown.length).toBeGreaterThan("It is\n".length);
    // No escape or bell reaches what is stored and shown.
    // eslint-disable-next-line no-control-regex
    expect(shown).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    bridge.abort();
  });

  it("shows no part of a secret that comes in pieces: the answer is redacted whole, never piece by piece", async () => {
    const bridge = await mac();
    const talk = await start();
    const app = await listen(TALK_PATH.stream(talk.id), { cookie });
    const key = `AKIA${"ABCDEFGHIJKLMNOP"}`;
    const answer = async (to: TalkLine, pieces: string[]): Promise<TalkLine> => {
      let offset = 0;
      for (const [i, delta] of pieces.entries()) {
        const response = await fromBridge(TALK_PATH.bridgeReply, { talk: talk.id, line: to.id, offset, delta, ...(i === pieces.length - 1 ? { done: true } : {}) });
        expect(response.status).toBe(200);
        expect(JSON.stringify(await response.json())).not.toMatch(/AKIA|hunter2/);
        expect(JSON.stringify(await page(talk))).not.toMatch(/AKIA|hunter2/);
        offset += delta.length;
      }
      return (await page(talk)).lines.find((line) => line.answers === to.id)!;
    };

    const middle = await answer((await say(talk, "which key is it?")).line, [`The key is ${key.slice(0, 8)}`, key.slice(8, 14), `${key.slice(14)} for now,\n`, "and no other."]);
    expect(middle).toMatchObject({ text: "The key is [redacted aws key] for now,\nand no other.", state: "done" });
    // A secret that ends the answer is never followed by a space: `done` is what lets it be read.
    const atEnd = await answer((await say(talk, "and the other?")).line, [`It is ${key.slice(0, 11)}`, key.slice(11)]);
    expect(atEnd).toMatchObject({ text: "It is [redacted aws key]", state: "done" });
    // What the redactor takes out can begin in words already shown: the line is sent whole each time, so they go too.
    const named = await answer((await say(talk, "and the password?")).line, ["password: ", "hunter2hunter2 ", "is the old one"]);
    expect(named).toMatchObject({ text: "password: [redacted]", state: "done" });

    // The redactor reads no line past 4,096 characters and takes a longer one out whole (MAX_TALK_DELTA): a runner
    // that sends a long answer as one line has all of it taken out.
    const oneLine = await answer((await say(talk, "and at length, in one line?")).line, Array<string>(3).fill("word ".repeat(MAX_TALK_DELTA / 5)));
    expect(oneLine).toMatchObject({ text: "[redacted]", state: "done" });

    await app.waitFor(4);
    await pause(100);
    const heard = app.events().filter((event) => event.event === "line");
    expect(JSON.stringify(heard)).not.toMatch(/AKIA|hunter2/);
    const texts = (id: string) => heard.filter((event) => event.data.id === id).map((event) => event.data.text);
    expect(texts(middle.id)[0]).toBe("");
    expect(texts(middle.id).at(-1)).toBe("The key is [redacted aws key] for now,\nand no other.");
    expect(texts(named.id)).toEqual(["", "password: [redacted]"]);
    expect(await outside()).toEqual(NOTHING);
    app.abort();
    bridge.abort();
  });

  it("keeps a talk an ask however a slow line or a second tap crosses the tap that made it", async () => {
    const bridge = await mac();
    const talk = await start();
    await say(talk, "the banner has too many tiles");
    const card = await wrapped(talk);
    // His "wrap up" is still coming in when "Make it an ask" ends the talk: the line is too late, and no wrap follows.
    const late = await slowPost(TALK_PATH.lines(talk.id), { clientId: randomUUID(), text: "wrap up" }, async () => {
      expect((await tap(talk, card.id, "ask")).status).toBe(201);
    });
    expect(late).toBe(409);
    const kept = await page(talk);
    expect(kept.talk).toMatchObject({ wrapAt: null, card: { id: card.id, state: "asked" } });
    expect(kept.talk.endedAt).not.toBeNull();
    expect(kept.lines).toHaveLength(1);
    expect((await offer(talk, "A second card")).status).toBe(409);
    // "Not now" crossing the same tap answers nothing either.
    expect(await slowPost(TALK_PATH.answer(talk.id), { clientId: randomUUID(), card: card.id, answer: "not-now" }, async () => {})).toBe(409);
    await bridge.waitFor(4);
    await pause(200);
    expect(bridge.events().map((event) => event.event)).toEqual([TALK_EVENT.line, TALK_EVENT.wrap, TALK_EVENT.end, "chat"]);
    expect((await page(talk)).talk).toEqual(kept.talk);
    const after = await outside();
    expect([after.asks.length, after.chat.length]).toEqual([1, 1]);
    bridge.abort();
  });

  it("gives two taps that cross one outcome, the first one's, never both", async () => {
    const bridge = await mac();
    const asked = await start();
    const first = await wrapped(asked);
    const notNow = await slowPost(TALK_PATH.answer(asked.id), { clientId: randomUUID(), card: first.id, answer: "not-now" }, async () => {
      expect((await tap(asked, first.id, "ask")).status).toBe(201);
    });
    expect(notNow).toBe(409);
    expect((await page(asked)).talk).toMatchObject({ card: { state: "asked" } });
    expect((await page(asked)).talk.endedAt).not.toBeNull();
    let after = await outside();
    expect([after.asks.length, after.chat.length]).toEqual([1, 1]);

    const left = await start();
    const second = await wrapped(left);
    const ask = await slowPost(TALK_PATH.answer(left.id), { clientId: randomUUID(), card: second.id, answer: "ask" }, async () => {
      expect((await tap(left, second.id, "not-now")).status).toBe(200);
    });
    expect(ask).toBe(409);
    expect((await page(left)).talk).toMatchObject({ endedAt: null, card: { state: "not-now" } });
    after = await outside();
    expect([after.asks.length, after.chat.length]).toEqual([1, 1]);
    await pause(200);
    expect(bridge.events().filter((event) => event.event === "chat")).toHaveLength(1);
    bridge.abort();
  });

  it("finishes an ask that stopped after its chat line was stored, whatever is asked of the talk next", async () => {
    const bridge = await mac();
    const talk = await start();
    await say(talk, "the banner has too many tiles");
    const card = await wrapped(talk);
    const made = (await (await tap(talk, card.id, "ask")).json()) as TalkAnswered;
    // The stop: the action and its chat line are stored, and the ask, the card's answer and the end are not.
    const stopHere = () => {
      const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
      db.prepare("DELETE FROM asks WHERE id = ?").run(made.ask!);
      db.close();
      server.app.store.putTalk({ ...talk, card: { ...card, state: "offered" } });
    };
    stopHere();
    expect((await outside()).asks).toEqual([]);

    expect((await tap(talk, card.id, "not-now")).status).toBe(409);
    const mended = (await page(talk)).talk;
    expect(mended.card).toEqual({ ...card, state: "asked", askId: made.ask });
    expect(mended.endedAt).not.toBeNull();
    let after = await outside();
    expect(after.asks.map((ask) => ask.id)).toEqual([made.ask]);
    expect(after.chat).toHaveLength(1);

    // A card, a line and a wrap find it finished too, and the list of open talks does not hold it.
    for (const next of [() => offer(talk, "A second card"), () => post(TALK_PATH.lines(talk.id), { clientId: randomUUID(), text: "one more thing" }), () => post(TALK_PATH.wrap(talk.id))]) {
      stopHere();
      expect((await next()).status).toBe(409);
      expect((await page(talk)).talk.card).toEqual(mended.card);
    }
    stopHere();
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks).toEqual([]);
    const again = await tap(talk, card.id, "ask");
    expect(again.status).toBe(200);
    expect(((await again.json()) as TalkAnswered).ask).toBe(made.ask);
    after = await outside();
    expect([after.asks.length, after.chat.length, after.audit.length]).toEqual([1, 1, 1]);
    await pause(200);
    // Each finish sends the Mac the one stored line again while it is unanswered, as a retried Start work does: one id.
    expect(new Set(bridge.events().filter((event) => event.event === "chat").map((event) => event.id)).size).toBe(1);
    bridge.abort();
  });

  it("ends a talk left a day without a line, and drops an ended talk and its lines after thirty", async () => {
    const bridge = await mac();
    const talks = [await start(), await start(), await start()];
    await say(talks[1]!, "an early thought");
    expect((await post(TALK_PATH.root, { clientId: randomUUID() })).status).toBe(409);
    clock.advance(TALK_IDLE_MS - 60_000);
    await say(talks[0]!, "still talking");
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks).toHaveLength(3);
    clock.advance(2 * 60_000);
    // Starting one makes the room: the two left idle are ended first, as End ends one.
    const fresh = await start();
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks.map((talk) => talk.id)).toEqual([fresh.id, talks[0]!.id]);
    expect((await page(talks[1]!)).talk.endedAt).toBe(clock.now().toISOString());
    expect((await post(TALK_PATH.lines(talks[1]!.id), { clientId: randomUUID(), text: "too late" })).status).toBe(409);
    await bridge.waitFor(4);
    expect(bridge.events().map((event) => event.event).sort()).toEqual([TALK_EVENT.end, TALK_EVENT.end, TALK_EVENT.line, TALK_EVENT.line]);

    expect([TALK_IDLE_MS, TALK_KEEP_MS]).toEqual([24 * 60 * 60_000, 30 * 24 * 60 * 60_000]);
    clock.advance(TALK_KEEP_MS - 60_000);
    cookie = server.cookie();
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks).toEqual([]);
    expect((await page(talks[1]!)).lines).toHaveLength(1);
    clock.advance(2 * 60_000);
    await get(TALK_PATH.root);
    expect((await get(TALK_PATH.talk(talks[1]!.id))).status).toBe(404);
    expect((await get(TALK_PATH.talk(talks[2]!.id))).status).toBe(404);
    expect(server.app.store.talkLines(talks[1]!.id)).toEqual([]);
    // The two ended a moment ago are kept, lines and all.
    expect((await page(talks[0]!)).lines).toHaveLength(1);
    expect((await page(fresh)).talk.endedAt).not.toBeNull();
    expect(await outside()).toEqual(NOTHING);
    bridge.abort();
  });

  it("refuses a card until he asks for the wrap, and holds one card at a time", async () => {
    const bridge = await mac();
    const talk = await start();
    await say(talk, "let's talk about the banner");
    expect((await offer(talk)).status).toBe(409);
    expect((await page(talk)).talk.card).toBeNull();

    const first = await wrapped(talk);
    expect(first).toMatchObject({ title: "Tidy the banner", points: ["Fewer tiles", "Bigger names"], state: "offered" });
    expect((await page(talk)).talk).toMatchObject({ card: first, wrapAt: null, endedAt: null });
    // One wrap, one card.
    expect((await offer(talk, "A second card")).status).toBe(409);
    expect((await page(talk)).talk.card).toEqual(first);

    // Saying it is asking for it: the line goes to the Mac as the wrap, not as a line to answer.
    const said = await say(talk, "OK, wrap up");
    expect(said.wrap).toBe(true);
    await bridge.waitFor(3);
    expect(bridge.events().map((event) => event.event)).toEqual([TALK_EVENT.line, TALK_EVENT.wrap, TALK_EVENT.wrap]);
    expect(bridge.events()[2]!.data).toEqual({ talk: talk.id, build: "fable", line: said.line.id });
    const second = ((await (await offer(talk, "Tidy the banner, take two", [])).json()) as { card: TalkCard }).card;
    expect(second.id).not.toBe(first.id);
    expect((await page(talk)).talk.card).toEqual({ ...second, points: [] });
    // A tap that was on its way to the card it replaced answers nothing.
    expect((await tap(talk, first.id, "ask")).status).toBe(409);
    expect((await page(talk)).talk.card!.state).toBe("offered");

    await post(TALK_PATH.wrap(talk.id));
    expect((await offer(talk, "x", ["1", "2", "3", "4"])).status).toBe(400);
    expect((await offer(talk, "x".repeat(MAX_CARD_TITLE + 1))).status).toBe(400);
    expect((await offer(talk, "x", ["y".repeat(MAX_CARD_POINT + 1)])).status).toBe(400);
    expect((await offer(talk, "two\nlines")).status).toBe(400);
    expect((await offer(talk, " ")).status).toBe(400);
    // Words an ask would refuse are refused here, where the runner hears of it, not at his tap on "Make it an ask".
    expect((await offer(talk, "Tidy\tthe banner")).status).toBe(400);
    expect((await offer(talk, "x", ["Fewer‮ tiles"])).status).toBe(400);
    expect((await offer(talk, "x", ["a\u0007bell"])).status).toBe(400);
    expect((await page(talk)).talk.card).toEqual({ ...second, points: [] });
    expect((await fromBridge(TALK_PATH.bridgeCard, { talk: SOME_ID, title: "x", points: [] })).status).toBe(404);
    expect(await outside()).toEqual(NOTHING);
    bridge.abort();
  });

  it("opens exactly one ask and sends the monitor one line on Make it an ask, however often it is tapped", async () => {
    const bridge = await mac();
    const talk = await start();
    await say(talk, "the banner has too many tiles");
    const card = await wrapped(talk);
    expect(await outside()).toEqual(NOTHING);

    const clientId = randomUUID();
    const made = await tap(talk, card.id, "ask", clientId);
    expect(made.status).toBe(201);
    const answered = (await made.json()) as TalkAnswered;
    expect(answered.card).toMatchObject({ id: card.id, state: "asked", askId: answered.ask });
    for (const again of [await tap(talk, card.id, "ask", clientId), await tap(talk, card.id, "ask"), await tap(talk, card.id, "ask")]) {
      expect(again.status).toBe(200);
      expect(((await again.json()) as TalkAnswered).ask).toBe(answered.ask);
    }
    expect((await tap(talk, card.id, "not-now")).status).toBe(409);

    const after = await outside();
    expect(after.asks).toHaveLength(1);
    expect(after.asks[0]).toMatchObject({ id: answered.ask, who: "owner", stage: "queued", source: `talk:${talk.id}`, words: "Tidy the banner\n- Fewer tiles\n- Bigger names" });
    expect(after.chat).toHaveLength(1);
    expect(after.chat[0]).toMatchObject({ from: "owner", text: `Tidy the banner (ask ${answered.ask}, from Talk)\n- Fewer tiles\n- Bigger names` });
    expect(after.audit).toHaveLength(1);
    await bridge.waitFor(4);
    await pause(200);
    const chats = bridge.events().filter((event) => event.event === "chat");
    expect(chats).toHaveLength(1);
    expect(chats[0]!.data).toMatchObject({ text: after.chat[0]!.text });
    expect(bridge.events().map((event) => event.event)).toEqual([TALK_EVENT.line, TALK_EVENT.wrap, TALK_EVENT.end, "chat"]);

    // The talk is over: no more lines, no second card, no second ask.
    const ended = (await page(talk)).talk;
    expect(ended.endedAt).not.toBeNull();
    expect(ended.card).toEqual(answered.card);
    expect((await post(TALK_PATH.lines(talk.id), { clientId: randomUUID(), text: "one more thing" })).status).toBe(409);
    expect((await post(TALK_PATH.wrap(talk.id))).status).toBe(409);
    expect((await offer(talk)).status).toBe(409);
    expect((await outside()).asks).toHaveLength(1);
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks).toEqual([]);
    bridge.abort();
  });

  it("does nothing on Not now, and a later wrap can still become the one ask", async () => {
    const bridge = await mac();
    const talk = await start();
    const card = await wrapped(talk);
    const left = await tap(talk, card.id, "not-now");
    expect(left.status).toBe(200);
    expect(((await left.json()) as TalkAnswered).card).toMatchObject({ id: card.id, state: "not-now" });
    expect((await tap(talk, card.id, "not-now")).status).toBe(200);
    expect((await tap(talk, card.id, "ask")).status).toBe(409);
    expect((await tap(talk, card.id, "later" as "ask")).status).toBe(400);
    expect(await outside()).toEqual(NOTHING);
    expect((await page(talk)).talk).toMatchObject({ endedAt: null, card: { state: "not-now" } });

    await say(talk, "actually, one more thought");
    const next = await wrapped(talk);
    expect((await tap(talk, next.id, "ask")).status).toBe(201);
    const after = await outside();
    expect(after.asks).toHaveLength(1);
    expect(after.chat).toHaveLength(1);
    await pause(200);
    expect(bridge.events().filter((event) => event.event === "chat")).toHaveLength(1);
    bridge.abort();
  });

  it("ends a talk with no card, and an ended talk can still be wrapped up", async () => {
    const bridge = await mac();
    const talk = await start();
    await say(talk, "that will do");
    const ended = await post(TALK_PATH.end(talk.id));
    expect(ended.status).toBe(200);
    expect(((await ended.json()) as { talk: Talk }).talk).toMatchObject({ card: null, wrapAt: null });
    expect((await page(talk)).talk.endedAt).not.toBeNull();
    expect((await post(TALK_PATH.end(talk.id))).status).toBe(200);
    expect((await post(TALK_PATH.lines(talk.id), { clientId: randomUUID(), text: "wait" })).status).toBe(409);
    expect((await offer(talk)).status).toBe(409);
    await bridge.waitFor(2);
    expect(bridge.events().map((event) => event.event)).toEqual([TALK_EVENT.line, TALK_EVENT.end]);
    expect(await outside()).toEqual(NOTHING);
    const card = await wrapped(talk);
    expect((await tap(talk, card.id, "not-now")).status).toBe(200);
    expect(await outside()).toEqual(NOTHING);
    bridge.abort();
  });

  it("needs his session and this origin, and the bridge's token for the Mac's routes", async () => {
    const talk = await start();
    const { line } = await say(talk, "hello");
    const body = { clientId: randomUUID(), text: "hello", card: SOME_ID, answer: "ask" };
    for (const path of [TALK_PATH.root, TALK_PATH.lines(talk.id), TALK_PATH.wrap(talk.id), TALK_PATH.end(talk.id), TALK_PATH.answer(talk.id)]) {
      expect((await post(path, body, browser(""))).status, path).toBe(401);
      expect((await post(path, body, { ...bearer(BRIDGE_TOKEN), origin: browser("").origin!, "x-rivet": "1" })).status, path).toBe(401);
      expect((await post(path, body, { ...browser(cookie), origin: "https://evil.example" })).status, path).toBe(403);
      expect((await post(path, body, { cookie, "content-type": "application/json" })).status, path).toBe(403);
    }
    for (const path of [TALK_PATH.root, TALK_PATH.talk(talk.id), TALK_PATH.stream(talk.id)]) expect((await get(path, {})).status, path).toBe(401);
    for (const headers of [{ "content-type": "application/json" }, browser(cookie), bearer(BOARD_TOKEN)]) {
      expect((await post(TALK_PATH.bridgeReply, { talk: talk.id, line: line.id, offset: 0, delta: "hi" }, headers)).status).toBe(401);
      expect((await post(TALK_PATH.bridgeCard, { talk: talk.id, title: "x", points: [] }, headers)).status).toBe(401);
      expect((await get(TALK_PATH.bridgeTalk(talk.id), headers)).status).toBe(401);
    }
    expect((await page(talk)).lines).toEqual([line]);
    expect((await page(talk)).talk).toMatchObject({ endedAt: null, wrapAt: null, card: null });
  });

  it("refuses bad bodies, a clientId used twice, and anything past its limits", async () => {
    const talk = await start();
    const lines = TALK_PATH.lines(talk.id);
    const clientId = randomUUID();
    for (const body of [{}, { clientId }, { clientId, text: "" }, { clientId, text: "  \n " }, { clientId: "one", text: "hi" }, { clientId, text: "x".repeat(MAX_TALK_TEXT + 1) }, { clientId, text: "hi", chat: "monitor" }, { clientId, text: 5 }]) {
      expect((await post(lines, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect((await post(lines, { clientId, text: "x".repeat(MAX_TALK_TEXT) })).status).toBe(202);
    expect((await post(lines, { clientId, text: "something else" })).status).toBe(409);
    const other = await start();
    expect((await post(TALK_PATH.lines(other.id), { clientId, text: "x".repeat(MAX_TALK_TEXT) })).status).toBe(409);
    expect((await page(talk)).lines).toHaveLength(1);

    for (const path of [TALK_PATH.talk(SOME_ID), TALK_PATH.talk("nope"), `${TALK_PATH.talk(talk.id)}/nope`, `${TALK_PATH.talk(talk.id)}/lines`]) expect((await get(path)).status, path).toBe(404);
    for (const path of [TALK_PATH.lines(SOME_ID), `${TALK_PATH.talk(talk.id)}/nope`, `${TALK_PATH.talk(talk.id)}/card`]) expect((await post(path, { clientId: randomUUID(), text: "hi" })).status, path).toBe(404);
    expect((await post(TALK_PATH.root, {})).status).toBe(400);
    expect((await post(TALK_PATH.root, { clientId: randomUUID(), build: "opus" })).status).toBe(400);
    expect((await post(TALK_PATH.answer(talk.id), { clientId: randomUUID(), answer: "ask" })).status).toBe(400);
    expect((await tap(talk, SOME_ID, "ask")).status).toBe(409);

    // A talk started twice by one tap is one talk, and only so many stay open at once.
    const again = randomUUID();
    const third = (await (await post(TALK_PATH.root, { clientId: again })).json()) as { talk: Talk };
    const retried = await post(TALK_PATH.root, { clientId: again });
    expect(retried.status).toBe(200);
    expect(((await retried.json()) as { talk: Talk }).talk.id).toBe(third.talk.id);
    expect(MAX_OPEN_TALKS).toBe(3);
    expect((await post(TALK_PATH.root, { clientId: randomUUID() })).status).toBe(409);
    expect(((await (await get(TALK_PATH.root)).json()) as TalkState).talks.map((open) => open.id)).toEqual([third.talk.id, other.id, talk.id]);
    await post(TALK_PATH.end(other.id));
    const fresh = await start();

    for (let i = 0; i < MAX_TALK_LINES; i += 1) await say(fresh, `line ${i}`);
    expect((await post(TALK_PATH.lines(fresh.id), { clientId: randomUUID(), text: "one too many" })).status).toBe(409);
    expect((await page(fresh)).lines).toHaveLength(MAX_TALK_LINES);
    expect(await outside()).toEqual(NOTHING);
  });
});
