// @vitest-environment happy-dom
// The Opus build of Talk in the app (web/src/talk/opus/index.ts), past the shared contract: a wrap after a line still
// being sent, a card answer that comes back in a new talk, a failed send, a line the Mac never had, the speech
// watchdog, a listener that will not start, Call with no Australian or British voice, and the sheet above the keyboard.
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { TALK_PATH, TALK_USE, type Talk, type TalkCard, type TalkLine } from "../src/shared/talk.js";
import type { writesHeld as WritesHeld } from "../web/src/held-writes.js";
import type { mount as Mount } from "../web/src/talk/opus/index.js";

// A fresh module each test: what the build holds past a mount (failed sends, answers it could not store) starts empty.
let mount: typeof Mount;
let writesHeld: typeof WritesHeld;

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

const talkOf = (over: Partial<Talk> = {}): Talk => ({ id: randomUUID(), startedAt: "2026-12-01T02:00:00.000Z", endedAt: null, build: "opus", wrapAt: null, card: null, ...over });
const AU = [{ name: "Karen", lang: "en-AU", voiceURI: "karen" }];

let calls: Call[];
let sources: FakeSource[];
let ears: FakeRecognition[];
let voices: { name: string; lang: string; voiceURI: string }[];
let voicesHeard: (() => void)[];
let spoken: { text: string; onend: (() => void) | null }[];
let cancels: number;
let endsSpeech: boolean;
let earStarts: boolean;
/** Answers a request, or null for the default. */
let route: (call: Call) => Promise<Response> | Response | null;
let talks: Talk[];
let unmount: (() => void) | null;
let host: HTMLElement;

class FakeSource {
  static CLOSED = 2;
  readyState = 1;
  private heard = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  constructor(readonly url: string) {
    sources.push(this);
  }
  addEventListener(event: string, fn: (event: MessageEvent<string>) => void) {
    this.heard.set(event, [...(this.heard.get(event) ?? []), fn]);
  }
  close() {
    this.readyState = 2;
  }
  tell(event: string, data: unknown) {
    for (const fn of this.heard.get(event) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
}

class FakeRecognition {
  lang = "";
  continuous = false;
  interimResults = false;
  onresult: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  started = 0;
  constructor() {
    ears.push(this);
  }
  start() {
    this.started += 1;
    if (!earStarts) throw new Error("InvalidStateError");
  }
  aborted = false;
  abort() {
    this.aborted = true;
  }
  hear(text: string) {
    this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
  }
  /** The phone's guess so far, in pieces as a recogniser reports them, none of them final. */
  partial(...pieces: string[]) {
    this.onresult?.({ resultIndex: 0, results: pieces.map((piece) => Object.assign([{ transcript: piece }], { isFinal: false })) });
  }
  end() {
    this.onend?.();
  }
}

const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const find = (use: string) => host.querySelector<HTMLElement>(`[data-use="${use}"]`);
const streamOf = (talk: Talk) => sources.filter((source) => source.url.endsWith(TALK_PATH.stream(talk.id))).at(-1)!;
const lineOf = (talk: Talk, body: Record<string, unknown>, over: Partial<TalkLine> = {}): TalkLine => ({ id: `line-${String(body.clientId)}`, talk: talk.id, who: "you", text: String(body.text), at: talk.startedAt, state: "done", ...over });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((done, fail) => ((resolve = done), (reject = fail)));
  return { promise, resolve, reject };
}

beforeEach(async () => {
  vi.resetModules();
  ({ mount } = await import("../web/src/talk/opus/index.js"));
  ({ writesHeld } = await import("../web/src/held-writes.js"));
  calls = [];
  sources = [];
  ears = [];
  voices = [...AU];
  voicesHeard = [];
  spoken = [];
  cancels = 0;
  endsSpeech = true;
  earStarts = true;
  route = () => null;
  talks = [talkOf()];
  unmount = null;
  localStorage.clear();
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("SpeechRecognition", FakeRecognition);
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      voice: unknown = null;
      lang = "";
      volume = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly text: string) {}
    },
  );
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => voices,
    speak: (utterance: { text: string; onend: (() => void) | null }) => {
      spoken.push(utterance);
      if (endsSpeech) queueMicrotask(() => utterance.onend?.());
    },
    cancel: () => void (cancels += 1),
    resume: () => {},
    addEventListener: (event: string, fn: () => void) => event === "voiceschanged" && voicesHeard.push(fn),
    removeEventListener: () => {},
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), "https://rivet.example").pathname;
    const call = { method: init.method ?? "GET", path, body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {} };
    calls.push(call);
    const own = await route(call);
    if (own) return own;
    const current = talks.at(-1)!;
    if (path === TALK_PATH.root) return call.method === "GET" ? json(200, { build: "opus", talks: [] }) : json(201, { talk: current });
    for (const talk of talks) {
      if (path === TALK_PATH.talk(talk.id)) return json(200, { talk, lines: [] });
      if (path === TALK_PATH.lines(talk.id)) return json(202, { line: lineOf(talk, call.body), wrap: false });
      if (path === TALK_PATH.wrap(talk.id)) return json(202, { talk });
    }
    return json(404, { error: "not found" });
  });
});

afterEach(() => {
  unmount?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(): void {
  host = document.createElement("div");
  document.body.replaceChildren(host);
  unmount = mount(host, { build: "opus", chat: document.createElement("section") });
  find(TALK_USE.open)!.click();
}

async function type(text: string): Promise<void> {
  const input = find(TALK_USE.input) as HTMLTextAreaElement;
  input.value = text;
  find(TALK_USE.send)!.click();
}

const posted = (path: string) => calls.filter((call) => call.method === "POST" && call.path === path);

test("Wrap up waits for a line still being sent, so the wrap never reaches the server first", async () => {
  const talk = talks[0]!;
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(talk.id) ? held.promise : null);
  start();
  await type("cut the side panel");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  find(TALK_USE.wrap)!.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(posted(TALK_PATH.wrap(talk.id))).toEqual([]);
  held.resolve(json(202, { line: lineOf(talk, posted(TALK_PATH.lines(talk.id))[0]!.body), wrap: false }));
  await vi.waitFor(() => expect(posted(TALK_PATH.wrap(talk.id))).toHaveLength(1));
  const order = calls.filter((call) => call.method === "POST").map((call) => call.path);
  expect(order.indexOf(TALK_PATH.lines(talk.id))).toBeLessThan(order.indexOf(TALK_PATH.wrap(talk.id)));
});

test("a card answer that comes back after a new talk began is still recorded on its own talk, and not drawn in the new one", async () => {
  const first = talks[0]!;
  const card: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: [], state: "offered" };
  const held = deferred<Response>();
  let answers = 0;
  route = (call) => {
    if (call.path !== TALK_PATH.answer(first.id)) return null;
    // The first try gets no answer from the server: the tap is tried again, as the same tap.
    return ++answers === 1 ? json(503, { error: "busy" }) : held.promise;
  };
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(first).tell("card", card);
  await vi.waitFor(() => expect(find(TALK_USE.cardAsk)).not.toBeNull());
  find(TALK_USE.cardAsk)!.click();
  // The talk ends and he starts another before the answer is back.
  streamOf(first).tell("talk", { ...first, endedAt: first.startedAt, card });
  const second = talkOf();
  talks.push(second);
  await type("next thing");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(second.id))).toHaveLength(1));
  await vi.waitFor(() => expect(answers).toBe(2), { timeout: 3_000 });
  held.resolve(json(200, { card: { ...card, state: "asked" }, ask: "a-1" }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const tries = posted(TALK_PATH.answer(first.id));
  expect(tries.map((call) => call.body)).toEqual([
    { clientId: tries[0]!.body.clientId, card: card.id, answer: "ask" },
    { clientId: tries[0]!.body.clientId, card: card.id, answer: "ask" },
  ]);
  expect(find(TALK_USE.card)).toBeNull();
  expect(host.textContent).not.toContain("Made it an ask");
});

test("each failed send stays in the talk with Send again, keeps its clientId, and holds Wrap up until it is sent", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  // He has typed on before the first one failed: the second fails too, and neither one's words are lost.
  await type("and the tiles");
  const rows = await vi.waitFor(() => {
    const failedRows = [...host.querySelectorAll<HTMLElement>("[data-failed]")];
    expect(failedRows.map((row) => row.textContent)).toEqual(["keep the banner", "and the tiles"]);
    return failedRows;
  });
  expect(host.querySelectorAll(".talk-resend")).toHaveLength(2);
  // The second waits behind the first: the first is tried again before it, and it is not sent while the first fails.
  expect(posted(TALK_PATH.lines(talk.id)).map((call) => call.body.text)).toEqual(["keep the banner", "keep the banner"]);
  const [one] = posted(TALK_PATH.lines(talk.id));
  find(TALK_USE.wrap)!.click();
  await vi.waitFor(() => expect(find(TALK_USE.offline)?.textContent).toContain("Send again"));
  expect(posted(TALK_PATH.wrap(talk.id))).toEqual([]);
  down = false;
  // The same words typed again are the same line; Send again on the other sends it as it was.
  await type("keep the banner");
  (rows[1]!.nextElementSibling as HTMLButtonElement).click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(4));
  const [, , three, four] = posted(TALK_PATH.lines(talk.id));
  expect(three!.body).toEqual(one!.body);
  expect(four!.body.text).toBe("and the tiles");
  expect(four!.body.clientId).toBe(rows[1]!.dataset.failed);
  await vi.waitFor(() => expect(host.querySelectorAll("[data-failed], .talk-resend")).toHaveLength(0));
  expect([...host.querySelectorAll("[data-line]")].map((row) => row.textContent)).toEqual(["keep the banner", "and the tiles"]);
  find(TALK_USE.wrap)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.wrap(talk.id))).toHaveLength(1));
  // Other words are a new line, with a new clientId.
  await type("and the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(5));
  expect([one, four].map((call) => call!.body.clientId)).not.toContain(posted(TALK_PATH.lines(talk.id))[4]!.body.clientId);
});

test("a card answer with no answer from the server is kept, and goes after a reload under the same tap", async () => {
  const talk = talks[0]!;
  const card: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: [], state: "offered" };
  route = (call) => (call.path === TALK_PATH.answer(talk.id) ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(talk).tell("card", card);
  await vi.waitFor(() => expect(find(TALK_USE.cardAsk)).not.toBeNull());
  find(TALK_USE.cardAsk)!.click();
  // A lost answer (api.ts reads it as 0) is tried again, not dropped.
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id)).length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
  expect(Object.keys(JSON.parse(localStorage.getItem("talk.opus.answers") ?? "{}"))).toEqual([card.id]);
  unmount!();
  route = (call) => (call.path === TALK_PATH.answer(talk.id) ? json(201, { card: { ...card, state: "asked" }, ask: "a-1" }) : null);
  const before = posted(TALK_PATH.answer(talk.id)).length;
  start();
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id)).length).toBe(before + 1));
  const tries = posted(TALK_PATH.answer(talk.id));
  expect(new Set(tries.map((call) => JSON.stringify(call.body)))).toEqual(new Set([JSON.stringify({ clientId: tries[0]!.body.clientId, card: card.id, answer: "ask" })]));
  await vi.waitFor(() => expect(localStorage.getItem("talk.opus.answers")).toBeNull());
});

test("a card tap still goes when the phone will not store it", async () => {
  const talk = talks[0]!;
  const card: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: [], state: "offered" };
  const store = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  route = (call) => (call.path === TALK_PATH.answer(talk.id) ? json(201, { card: { ...card, state: "asked" }, ask: "a-1" }) : null);
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(talk).tell("card", card);
  await vi.waitFor(() => expect(find(TALK_USE.cardAsk)).not.toBeNull());
  find(TALK_USE.cardAsk)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id))).toHaveLength(1));
  expect(posted(TALK_PATH.answer(talk.id))[0]!.body).toMatchObject({ card: card.id, answer: "ask" });
  store.mockRestore();
});

test("the page's reload for a new build waits while a card tap the phone will not store is not yet taken", async () => {
  const talk = talks[0]!;
  const card: TalkCard = { id: "card-held-tap", title: "Tidy the banner", points: [], state: "offered" };
  const store = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  let answers = 0;
  route = (call) => {
    if (call.path !== TALK_PATH.answer(talk.id)) return null;
    answers += 1;
    return answers === 1 ? json(503, { error: "offline" }) : json(201, { card: { ...card, state: "asked" }, ask: "a-1" });
  };
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(talk).tell("card", card);
  await vi.waitFor(() => expect(find(TALK_USE.cardAsk)).not.toBeNull());
  find(TALK_USE.cardAsk)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id))).toHaveLength(1));
  expect(writesHeld()).toBe(true);
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id))).toHaveLength(2), { timeout: 3_000 });
  await vi.waitFor(() => expect(writesHeld()).toBe(false));
  store.mockRestore();
});

test("a card tap is kept while Talk is switched off, and dropped only when its talk is gone", async () => {
  const talk = talks[0]!;
  const card: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: [], state: "offered" };
  let answers = 0;
  route = (call) => {
    if (call.path !== TALK_PATH.answer(talk.id)) return null;
    answers += 1;
    return answers === 1 ? json(404, { error: "not found" }) : json(404, { error: "no such talk" });
  };
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(talk).tell("card", card);
  await vi.waitFor(() => expect(find(TALK_USE.cardAsk)).not.toBeNull());
  find(TALK_USE.cardAsk)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.answer(talk.id))).toHaveLength(2), { timeout: 3_000 });
  await vi.waitFor(() => expect(localStorage.getItem("talk.opus.answers")).toBeNull());
  expect(find(TALK_USE.offline)?.textContent).toBe("No such talk.");
  expect((find(TALK_USE.cardAsk) as HTMLButtonElement).disabled).toBe(false);
});

test("words the server can never take go back in the box, and Wrap up is not held by them", async () => {
  const talk = talks[0]!;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && call.body.text === "too much" ? json(400, { error: "That line is too long." }) : null);
  start();
  const input = find(TALK_USE.input) as HTMLTextAreaElement;
  expect(input.maxLength).toBe(2000);
  await type("too much");
  await vi.waitFor(() => expect(input.value).toBe("too much"));
  expect(host.querySelectorAll("[data-failed], .talk-resend")).toHaveLength(0);
  expect(find(TALK_USE.offline)?.textContent).toBe("That line is too long.");
  find(TALK_USE.wrap)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.wrap(talk.id))).toHaveLength(1));
});

test("a line refused for a full talk goes back in the box, and Wrap up is not held by it", async () => {
  const talk = talks[0]!;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && call.body.text === "one more" ? json(409, { error: "a talk holds at most 200 of your lines: start a new one" }) : null);
  start();
  const input = find(TALK_USE.input) as HTMLTextAreaElement;
  await type("one more");
  await vi.waitFor(() => expect(input.value).toBe("one more"));
  expect(host.querySelectorAll("[data-failed], .talk-resend")).toHaveLength(0);
  find(TALK_USE.wrap)!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.wrap(talk.id))).toHaveLength(1));
});

test("his lines go one at a time, so typed wrap-up words never reach the server before the line before them", async () => {
  const talk = talks[0]!;
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && call.body.text === "cut the side panel" ? held.promise : null);
  start();
  await type("cut the side panel");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  await type("wrap up");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1);
  held.resolve(json(202, { line: lineOf(talk, posted(TALK_PATH.lines(talk.id))[0]!.body), wrap: false }));
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id)).map((call) => call.body.text)).toEqual(["cut the side panel", "wrap up"]));
});

test("typed wrap-up words never go while an earlier line has failed: they wait behind it", async () => {
  const talk = talks[0]!;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && call.body.text === "cut the side panel" ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("cut the side panel");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  await type("wrap up");
  await vi.waitFor(() => expect([...host.querySelectorAll("[data-failed]")].map((row) => row.textContent)).toEqual(["cut the side panel", "wrap up"]));
  expect(posted(TALK_PATH.lines(talk.id)).map((call) => call.body.text)).not.toContain("wrap up");
});

test("a send still on its way when the sheet closes, and lost, is there with Send again when it opens", async () => {
  const talk = talks[0]!;
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(talk.id) ? held.promise : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  unmount!();
  held.reject(new TypeError("Failed to fetch"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Opened again with the server out of reach: the row is on screen all the same.
  route = () => Promise.reject(new TypeError("Failed to fetch"));
  start();
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")?.textContent).toBe("keep the banner"));
  expect(host.querySelector(".talk-resend")).not.toBeNull();
});

test("in a call, a second Send again tap while the first goes does nothing", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  await type("and the tiles");
  await vi.waitFor(() => expect(host.querySelectorAll(".talk-resend")).toHaveLength(2));
  find(TALK_USE.call)!.click();
  await vi.waitFor(() => expect(ears.at(-1)?.onresult).toBeTruthy());
  down = false;
  const before = posted(TALK_PATH.lines(talk.id)).length;
  const [first, second] = [...host.querySelectorAll<HTMLButtonElement>(".talk-resend")];
  first!.click();
  second!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id)).length).toBe(before + 1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(posted(TALK_PATH.lines(talk.id)).length).toBe(before + 1);
});

test("a send that fails after the sheet closed and opened again is drawn in the sheet open now", async () => {
  const talk = talks[0]!;
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(talk.id) ? held.promise : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  unmount!();
  route = (call) => (call.path === TALK_PATH.root && call.method === "GET" ? json(200, { build: "opus", talks: [talk] }) : null);
  start();
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(talk.id)) && sources.indexOf(source) > 0)).toBe(true));
  held.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")?.textContent).toBe("keep the banner"));
  expect(host.querySelector(".talk-resend")).not.toBeNull();
});

test("words typed while the open talk is still loading go after that talk's failed line", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  down = false;
  const loading = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.root && call.method === "GET" ? loading.promise : null);
  start();
  await type("wrap up");
  loading.resolve(json(200, { build: "opus", talks: [talk] }));
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id)).map((call) => call.body.text)).toEqual(["keep the banner", "keep the banner", "wrap up"]));
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
});

test("in a call, Send again on a later row sends the earlier one first, and says only the tapped line's answer", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  await type("and the tiles");
  await vi.waitFor(() => expect(host.querySelectorAll(".talk-resend")).toHaveLength(2));
  find(TALK_USE.call)!.click();
  await vi.waitFor(() => expect(ears.at(-1)?.onresult).toBeTruthy());
  down = false;
  // The tapped line's post is held, and the earlier line's answer comes in meanwhile: it is shown, never said.
  const held = deferred<void>();
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && call.body.text === "and the tiles" ? held.promise.then(() => null as never) : null);
  host.querySelectorAll<HTMLButtonElement>(".talk-resend")[1]!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(4));
  const [, , one, two] = posted(TALK_PATH.lines(talk.id));
  expect([one!.body.text, two!.body.text]).toEqual(["keep the banner", "and the tiles"]);
  streamOf(talk).tell("line", { id: "r1", talk: talk.id, who: "rivet", text: "The banner stays.", at: talk.startedAt, state: "done", answers: `line-${String(one!.body.clientId)}` });
  await new Promise((resolve) => setTimeout(resolve, 20));
  route = () => null;
  held.resolve();
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
  streamOf(talk).tell("line", { id: "r2", talk: talk.id, who: "rivet", text: "The tiles too.", at: talk.startedAt, state: "done", answers: `line-${String(two!.body.clientId)}` });
  await vi.waitFor(() => expect(spoken.map((piece) => piece.text).join(" ")).toContain("The tiles too."));
  expect(spoken.map((piece) => piece.text).join(" ")).not.toContain("The banner stays.");
});

test("Send again in a call, reopened while the talk would not load, waits on the answer once it goes", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return down ? Promise.reject(new TypeError("Failed to fetch")) : json(200, { build: "opus", talks: [talk] });
    return null;
  };
  start();
  const again = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  // The talk's load on opening has failed before the phone is back online.
  await new Promise((resolve) => setTimeout(resolve, 20));
  down = false;
  find(TALK_USE.call)!.click();
  await vi.waitFor(() => expect(ears.at(-1)?.onresult).toBeTruthy());
  again.click();
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
  const mine = posted(TALK_PATH.lines(talk.id)).at(-1)!;
  streamOf(talk).tell("line", { id: "r1", talk: talk.id, who: "rivet", text: "The banner stays.", at: talk.startedAt, state: "done", answers: `line-${String(mine.body.clientId)}` });
  await vi.waitFor(() => expect(spoken.map((piece) => piece.text).join(" ")).toContain("The banner stays."));
});

test("a failed line of a talk that has since ended goes ahead of new words into the new talk", async () => {
  const [ended] = talks as [Talk];
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(ended.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  down = false;
  const next = talkOf();
  talks.push(next);
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [] });
    if (call.path === TALK_PATH.lines(ended.id)) return json(409, { error: "this talk has ended" });
    return null;
  };
  start();
  await type("wrap up");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.text)).toEqual(["keep the banner", "wrap up"]));
  expect(posted(TALK_PATH.lines(ended.id))).toHaveLength(1);
});

test("a send that fails after a newer talk opened in the sheet is that talk's, and goes before its wrap-up words", async () => {
  const [old] = talks as [Talk];
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(old.id) ? held.promise : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(old.id))).toHaveLength(1));
  unmount!();
  const next = talkOf();
  talks.push(next);
  route = (call) => (call.path === TALK_PATH.root && call.method === "GET" ? json(200, { build: "opus", talks: [next] }) : null);
  start();
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(next.id)))).toBe(true));
  held.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")?.textContent).toBe("keep the banner"));
  await type("wrap up");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.text)).toEqual(["keep the banner", "wrap up"]));
});

test("a talk whose page would not load is loaded again, stream and all, before Send again in a call", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  let pageFails = 1;
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [talk] });
    if (call.path === TALK_PATH.talk(talk.id) && pageFails-- > 0) return Promise.reject(new TypeError("Failed to fetch"));
    return null;
  };
  const before = sources.length;
  start();
  const again = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  down = false;
  find(TALK_USE.call)!.click();
  await vi.waitFor(() => expect(ears.at(-1)?.onresult).toBeTruthy());
  again.click();
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
  expect(sources.length).toBeGreaterThan(before);
  const mine = posted(TALK_PATH.lines(talk.id)).at(-1)!;
  streamOf(talk).tell("line", { id: "r1", talk: talk.id, who: "rivet", text: "The banner stays.", at: talk.startedAt, state: "done", answers: `line-${String(mine.body.clientId)}` });
  await vi.waitFor(() => expect(spoken.map((piece) => piece.text).join(" ")).toContain("The banner stays."));
});

test("a failed row leaves the open sheet once a closed sheet's queued line has sent it", async () => {
  const talk = talks[0]!;
  const held = deferred<Response>();
  let first = true;
  route = (call) => {
    if (call.path === TALK_PATH.lines(talk.id) && call.body.text === "keep the banner" && first) {
      first = false;
      return held.promise;
    }
    return null;
  };
  start();
  await type("keep the banner");
  await type("and the tiles");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  unmount!();
  route = (call) => (call.path === TALK_PATH.root && call.method === "GET" ? json(200, { build: "opus", talks: [talk] }) : null);
  start();
  await vi.waitFor(() => expect(sources.filter((source) => source.url.endsWith(TALK_PATH.stream(talk.id))).length).toBeGreaterThan(1));
  held.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id)).map((call) => call.body.text)).toEqual(["keep the banner", "keep the banner", "and the tiles"]));
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")).toBeNull());
});

test("in a call, a silence's listen-again never opens the mic while Send again is going", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  find(TALK_USE.call)!.click();
  const ear = await vi.waitFor(() => {
    const one = ears.at(-1)!;
    expect(one.onresult).toBeTruthy();
    return one;
  });
  // A silence: the phone stops listening, and the call means to listen again shortly.
  ear.onend?.();
  const held = deferred<Response>();
  down = false;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) ? held.promise : null);
  const count = ears.length;
  host.querySelector<HTMLButtonElement>(".talk-resend")!.click();
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(ears.length).toBe(count);
  held.resolve(json(202, { line: lineOf(talk, posted(TALK_PATH.lines(talk.id)).at(-1)!.body), wrap: false }));
});

test("a send whose answer was lost goes to the newer talk under an id of its own, and the wrap-up words after it", async () => {
  const [old] = talks as [Talk];
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.lines(old.id) ? held.promise : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(old.id))).toHaveLength(1));
  const first = String(posted(TALK_PATH.lines(old.id))[0]!.body.clientId);
  unmount!();
  const next = talkOf();
  talks.push(next);
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [next] });
    // The server stored the first send in the old talk: its clientId is that talk's.
    if (call.path === TALK_PATH.lines(next.id) && call.body.clientId === first) return json(409, { error: "clientId was already used for a different line" });
    return null;
  };
  start();
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(next.id)))).toBe(true));
  held.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")?.textContent).toBe("keep the banner"));
  await type("wrap up");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.text)).toEqual(["keep the banner", "wrap up"]));
  expect((find(TALK_USE.input) as HTMLTextAreaElement).value).toBe("");
});

test("Send again tapped while the same words go to a newer talk goes under the id they went under there", async () => {
  const [old] = talks as [Talk];
  route = (call) => (call.path === TALK_PATH.lines(old.id) ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  const next = talkOf();
  talks.push(next);
  const held = deferred<Response>();
  let first = true;
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [next] });
    if (call.path === TALK_PATH.lines(next.id) && first) {
      first = false;
      return held.promise;
    }
    return null;
  };
  start();
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(next.id)))).toBe(true));
  await type("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id))).toHaveLength(1));
  host.querySelector<HTMLButtonElement>(".talk-resend")!.click();
  const body = posted(TALK_PATH.lines(next.id))[0]!.body;
  held.resolve(json(202, { line: lineOf(next, body), wrap: false }));
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id))).toHaveLength(2));
  expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.clientId)).toEqual([body.clientId, body.clientId]);
});

test("a failed send tried in one talk, then another, then the first, goes to each under the id it had there", async () => {
  const [one] = talks as [Talk];
  const two = talkOf();
  talks.push(two);
  let open = one;
  let down = true;
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [open] });
    if ((call.path === TALK_PATH.lines(one.id) || call.path === TALK_PATH.lines(two.id)) && down) return Promise.reject(new TypeError("Failed to fetch"));
    return null;
  };
  const sheetOn = async (talk: Talk) => {
    unmount?.();
    open = talk;
    const before = sources.length;
    start();
    await vi.waitFor(() => expect(sources.slice(before).some((source) => source.url.endsWith(TALK_PATH.stream(talk.id)))).toBe(true));
  };
  await sheetOn(one);
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  for (const [talk, tries] of [[two, 1], [one, 2]] as const) {
    await sheetOn(talk);
    host.querySelector<HTMLButtonElement>(".talk-resend")!.click();
    await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(tries));
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>(".talk-resend")?.disabled).toBe(false));
  }
  down = false;
  await sheetOn(two);
  host.querySelector<HTMLButtonElement>(".talk-resend")!.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(two.id))).toHaveLength(2));
  const [inOne, inOneAgain] = posted(TALK_PATH.lines(one.id)).map((call) => call.body.clientId);
  const [inTwo, inTwoAgain] = posted(TALK_PATH.lines(two.id)).map((call) => call.body.clientId);
  expect(inOneAgain).toBe(inOne);
  expect(inTwoAgain).toBe(inTwo);
  expect(inTwo).not.toBe(inOne);
});

test("a closed sheet's retry to its ended talk leaves the row the open talk's, sent ahead of its wrap-up words", async () => {
  const [old] = talks as [Talk];
  const held = deferred<Response>();
  let first = true;
  route = (call) => {
    if (call.path !== TALK_PATH.lines(old.id)) return null;
    if (first) {
      first = false;
      return held.promise;
    }
    return json(409, { error: "this talk has ended" });
  };
  start();
  await type("keep the banner");
  await type("and the tiles");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(old.id))).toHaveLength(1));
  unmount!();
  const next = talkOf();
  talks.push(next);
  const lines = route;
  route = (call) => (call.path === TALK_PATH.root && call.method === "GET" ? json(200, { build: "opus", talks: [next] }) : lines(call));
  start();
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(next.id)))).toBe(true));
  held.reject(new TypeError("Failed to fetch"));
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(old.id))).toHaveLength(2));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-failed]")).toHaveLength(2));
  await type("wrap up");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.text)).toEqual(["keep the banner", "and the tiles", "wrap up"]));
});

test("an open talk whose page will not load keeps his words as a failed send, never starting another talk", async () => {
  const talk = talks[0]!;
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [talk] });
    if (call.path === TALK_PATH.talk(talk.id)) return Promise.reject(new TypeError("Failed to fetch"));
    return null;
  };
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")?.textContent).toBe("keep the banner"));
  expect(posted(TALK_PATH.root)).toHaveLength(0);
});

test("words typed again as a failed send of an ended talk go once to the new talk", async () => {
  const [ended] = talks as [Talk];
  route = (call) => (call.path === TALK_PATH.lines(ended.id) ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  unmount!();
  const next = talkOf();
  talks.push(next);
  route = (call) => (call.path === TALK_PATH.lines(ended.id) ? json(409, { error: "this talk has ended" }) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector("[data-failed]")).toBeNull());
  expect(posted(TALK_PATH.lines(next.id)).map((call) => call.body.text)).toEqual(["keep the banner"]);
});

test("a failed send is still there, with Send again, when the sheet is closed and opened again", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  await type("keep the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  const first = posted(TALK_PATH.lines(talk.id))[0]!;
  // Rivet's sheet closing unmounts Talk; the same page opens it again.
  unmount!();
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [talk] });
    if (call.path === TALK_PATH.lines(talk.id) && down) return Promise.reject(new TypeError("Failed to fetch"));
    return null;
  };
  start();
  const again = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  expect(host.querySelector("[data-failed]")!.textContent).toBe("keep the banner");
  down = false;
  again.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(2));
  expect(posted(TALK_PATH.lines(talk.id))[1]!.body).toEqual(first.body);
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
});

test("a line the Mac never had still offers Send again when the phone will not store it", async () => {
  const talk = talks[0]!;
  const store = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  route = (call) => (call.path === TALK_PATH.lines(talk.id) ? json(202, { line: lineOf(talk, call.body, { unsent: true }), wrap: false, offline: "Rivet's Mac is offline" }) : null);
  start();
  await type("ship the banner");
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).not.toBeNull());
  store.mockRestore();
});

test("kept answers and lines changed on the phone are dropped, never put in a request's path", async () => {
  const talk = talks[0]!;
  localStorage.setItem(
    "talk.opus.answers",
    JSON.stringify({
      [randomUUID()]: { talk: `${talk.id}/end?`, clientId: randomUUID(), choice: "ask" },
      [randomUUID()]: { talk: talk.id, clientId: randomUUID(), choice: "end" },
    }),
  );
  localStorage.setItem("talk.opus.unsent", JSON.stringify({ "line-1": { clientId: "../end?", text: "hi" } }));
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [talk] });
    if (call.path === TALK_PATH.talk(talk.id)) return json(200, { talk, lines: [{ id: "line-1", talk: talk.id, who: "you", text: "hi", at: talk.startedAt, state: "done", unsent: true }] });
    return null;
  };
  start();
  await vi.waitFor(() => expect(host.querySelector('[data-line="line-1"]')).not.toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  expect(host.querySelector(".talk-resend")).toBeNull();
});

test("Send again in a call stops the phone listening while it goes", async () => {
  const talk = talks[0]!;
  let down = true;
  route = (call) => (call.path === TALK_PATH.lines(talk.id) && down ? Promise.reject(new TypeError("Failed to fetch")) : null);
  start();
  find(TALK_USE.call)!.click();
  ears.at(-1)!.hear("what first?");
  const again = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  // The failed send hands the call back to listening.
  const listening = await vi.waitFor(() => {
    const ear = ears.at(-1)!;
    expect(ear.onresult).not.toBeNull();
    return ear;
  });
  down = false;
  again.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(2));
  expect(listening.aborted).toBe(true);
  expect(listening.onresult).toBeNull();
});

test("in a call his words show as he says them and only the final words are sent", async () => {
  const talk = talks[0]!;
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.some((source) => source.url.endsWith(TALK_PATH.stream(talk.id)))).toBe(true));
  find(TALK_USE.call)!.click();
  const ear = await vi.waitFor(() => {
    const listening = ears.at(-1)!;
    expect(listening.onresult).not.toBeNull();
    return listening;
  });
  expect(ear.interimResults).toBe(true);
  ear.partial("keep the");
  expect(host.querySelector(".talk-heard")?.textContent).toBe("keep the");
  ear.partial("keep the", " banner");
  expect(host.querySelectorAll(".talk-heard")).toHaveLength(1);
  expect(host.querySelector(".talk-heard")?.textContent).toBe("keep the banner");
  expect(host.querySelector(".talk-heard")?.getAttribute("aria-hidden")).toBe("true");
  expect(host.querySelector(".talk-lines")?.lastElementChild?.classList.contains("talk-heard")).toBe(true);
  // A line that comes in while he speaks goes above his words, which stay last.
  streamOf(talk).tell("line", { id: "r0", talk: talk.id, who: "rivet", text: "Go on.", at: talk.startedAt, state: "done" });
  await vi.waitFor(() => expect(host.querySelector('[data-line="r0"]')).not.toBeNull());
  expect(host.querySelector(".talk-lines")?.lastElementChild?.classList.contains("talk-heard")).toBe(true);
  expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1);
  ear.hear("keep the banner");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(2));
  expect(posted(TALK_PATH.lines(talk.id))[1]!.body.text).toBe("keep the banner");
  expect(host.querySelector(".talk-heard")).toBeNull();
});

test("his half-heard words go when the phone stops listening or the call ends, and a stopped ear's late guess is not shown", async () => {
  start();
  find(TALK_USE.call)!.click();
  const first = await vi.waitFor(() => {
    const listening = ears.at(-1)!;
    expect(listening.onresult).not.toBeNull();
    return listening;
  });
  first.partial("keep the");
  expect(host.querySelector(".talk-heard")).not.toBeNull();
  first.end();
  expect(host.querySelector(".talk-heard")).toBeNull();
  const second = await vi.waitFor(() => {
    const listening = ears.at(-1)!;
    expect(listening).not.toBe(first);
    expect(listening.onresult).not.toBeNull();
    return listening;
  });
  const onresult = second.onresult!;
  second.partial("and the");
  expect(host.querySelector(".talk-heard")?.textContent).toBe("and the");
  find(TALK_USE.callEnd)!.click();
  expect(host.querySelector(".talk-heard")).toBeNull();
  // A guess the phone sends after the call ended (the handler held before it was cleared) draws nothing.
  onresult({ resultIndex: 0, results: [Object.assign([{ transcript: "tiles" }], { isFinal: false })] });
  expect(host.querySelector(".talk-heard")).toBeNull();
});

test("a late answer to an older card never replaces the newer card of the same talk", async () => {
  const talk = talks[0]!;
  const older: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: [], state: "offered" };
  const newer: TalkCard = { id: randomUUID(), title: "Ship the tiles", points: [], state: "offered" };
  const held = deferred<Response>();
  route = (call) => (call.path === TALK_PATH.answer(talk.id) ? held.promise : null);
  start();
  await type("what first?");
  await vi.waitFor(() => expect(sources.length).toBe(1));
  streamOf(talk).tell("card", older);
  await vi.waitFor(() => expect(find(TALK_USE.cardNotNow)).not.toBeNull());
  find(TALK_USE.cardNotNow)!.click();
  streamOf(talk).tell("card", newer);
  await vi.waitFor(() => expect(find(TALK_USE.card)?.textContent).toContain("Ship the tiles"));
  held.resolve(json(200, { card: { ...older, state: "not-now" } }));
  await vi.waitFor(() => expect(localStorage.getItem("talk.opus.answers")).toBeNull());
  expect(find(TALK_USE.card)?.textContent).toContain("Ship the tiles");
  expect(find(TALK_USE.cardAsk)).not.toBeNull();
});

test("a line kept for Send again is kept as the server stored it, never with the words as typed", async () => {
  const talk = talks[0]!;
  route = (call) =>
    call.path === TALK_PATH.lines(talk.id) ? json(202, { line: lineOf(talk, call.body, { text: "the key is [redacted]", unsent: true }), wrap: false, offline: "Rivet's Mac is offline" }) : null;
  start();
  await type("the key is sk-live-123456");
  await vi.waitFor(() => expect(localStorage.getItem("talk.opus.unsent")).not.toBeNull());
  const kept = localStorage.getItem("talk.opus.unsent")!;
  expect(kept).toContain("the key is [redacted]");
  expect(kept).not.toContain("sk-live");
});

test("a line the Mac never had can be sent again under its own clientId, after a reload too", async () => {
  const talk = talks[0]!;
  let macOnline = false;
  route = (call) =>
    call.path === TALK_PATH.lines(talk.id) ? json(202, { line: lineOf(talk, call.body, macOnline ? {} : { unsent: true }), wrap: false, ...(macOnline ? {} : { offline: "Rivet's Mac is offline" }) }) : null;
  start();
  await type("ship the banner");
  const again = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  const first = posted(TALK_PATH.lines(talk.id))[0]!;
  const id = `line-${String(first.body.clientId)}`;
  // A reload: the app finds the open talk and its unsent line, and still offers to send it.
  unmount!();
  route = (call) => {
    if (call.path === TALK_PATH.root && call.method === "GET") return json(200, { build: "opus", talks: [talk] });
    if (call.path === TALK_PATH.talk(talk.id)) return json(200, { talk, lines: [lineOf(talk, first.body, { unsent: true })] });
    if (call.path === TALK_PATH.lines(talk.id)) return json(202, { line: lineOf(talk, call.body), wrap: false });
    return null;
  };
  expect(again.isConnected).toBe(false);
  macOnline = true;
  start();
  const reloaded = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>(".talk-resend");
    expect(button).not.toBeNull();
    return button!;
  });
  reloaded.click();
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(2));
  expect(posted(TALK_PATH.lines(talk.id))[1]!.body).toEqual(first.body);
  await vi.waitFor(() => expect(host.querySelector(".talk-resend")).toBeNull());
  expect(host.querySelector(`[data-line="${id}"]`)!.classList.contains("talk-unsent")).toBe(false);
  expect(localStorage.getItem("talk.opus.unsent")).toBeNull();
});

test("the speech watchdog cancels a piece whose end never came before the call goes on", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  endsSpeech = false;
  const talk = talks[0]!;
  start();
  find(TALK_USE.call)!.click();
  ears.at(-1)!.hear("what first?");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  await vi.waitFor(() => expect(sources.length).toBe(1));
  const mine = posted(TALK_PATH.lines(talk.id))[0]!;
  streamOf(talk).tell("line", { id: "r1", talk: talk.id, who: "rivet", text: "The side panel.", at: talk.startedAt, state: "done", answers: `line-${String(mine.body.clientId)}` });
  await vi.waitFor(() => expect(spoken.map((one) => one.text)).toContain("The side panel."));
  const before = cancels;
  const listening = ears.length;
  await vi.advanceTimersByTimeAsync(5_000 + "The side panel.".length * 150 + 10);
  expect(cancels).toBe(before + 1);
  expect(ears.length).toBe(listening + 1);
});

test("a stopped call's speech watchdog never cancels the next call's speech", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  endsSpeech = false;
  const talk = talks[0]!;
  const answer = (id: string, text: string) => {
    const mine = posted(TALK_PATH.lines(talk.id)).at(-1)!;
    streamOf(talk).tell("line", { id, talk: talk.id, who: "rivet", text, at: talk.startedAt, state: "done", answers: `line-${String(mine.body.clientId)}` });
  };
  start();
  find(TALK_USE.call)!.click();
  ears.at(-1)!.hear("what first?");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(1));
  await vi.waitFor(() => expect(sources.length).toBe(1));
  answer("r1", "Short.");
  await vi.waitFor(() => expect(spoken.map((one) => one.text)).toContain("Short."));
  // Closed (the call stops) and a new call begun before the first piece's watchdog is due.
  [...host.querySelectorAll<HTMLButtonElement>(".talk-chip")].find((chip) => chip.textContent === "Close")!.click();
  find(TALK_USE.open)!.click();
  find(TALK_USE.call)!.click();
  ears.at(-1)!.hear("and then?");
  await vi.waitFor(() => expect(posted(TALK_PATH.lines(talk.id))).toHaveLength(2));
  const long = "A much longer answer that is still being said when the first one's watchdog comes due.";
  answer("r2", long);
  await vi.waitFor(() => expect(spoken.map((one) => one.text)).toContain(long));
  const before = cancels;
  await vi.advanceTimersByTimeAsync(5_000 + "Short.".length * 150 + 10);
  expect(cancels).toBe(before);
});

test("a listener that will not start is tried a few times, then the call ends and he can type", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  earStarts = false;
  start();
  find(TALK_USE.call)!.click();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(ears.length).toBe(3);
  expect(find(TALK_USE.callEnd)!.closest("[hidden]")).not.toBeNull();
  expect(find(TALK_USE.input)!.closest("[hidden]")).toBeNull();
  expect(find(TALK_USE.offline)?.textContent).toContain("could not start listening");
});

test("Call is offered only with an Australian or British voice, and shows once the phone lists one", async () => {
  voices = [{ name: "Samantha", lang: "en-US", voiceURI: "samantha" }];
  start();
  expect(find(TALK_USE.call)!.hidden).toBe(true);
  voices = [...voices, ...AU];
  for (const fn of voicesHeard) fn();
  expect(find(TALK_USE.call)!.hidden).toBe(false);
});

test("inside Rivet's sheet, which starts lower than the window, the pane still ends at the keyboard", async () => {
  const viewport = { height: 400, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 900);
  // A fixed pane in a layer of its own is placed within it: its box starts 40px down, plus its own top.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { top: 40 + (parseFloat(this.style.top) || 0) } as DOMRect;
  });
  start();
  const pane = find(TALK_USE.pane)!;
  expect([pane.style.top, pane.style.height]).toEqual(["0px", "360px"]);
  vi.restoreAllMocks();
});

test("the open sheet ends above the keyboard, and lets go of the screen when closed", async () => {
  const heard: Record<string, () => void> = {};
  const viewport = { height: 400, offsetTop: 0, addEventListener: (event: string, fn: () => void) => (heard[event] = fn), removeEventListener: (event: string) => delete heard[event] };
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 900);
  start();
  const pane = find(TALK_USE.pane)!;
  expect(pane.style.height).toBe("400px");
  expect(pane.classList.contains("is-keyboard")).toBe(true);
  viewport.height = 900;
  heard.resize?.();
  expect(pane.style.height).toBe("900px");
  expect(pane.classList.contains("is-keyboard")).toBe(false);
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Close")!.click();
  expect(pane.getAttribute("style")).toBeNull();
  expect(heard.resize).toBeUndefined();
});
