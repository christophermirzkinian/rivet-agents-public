// @vitest-environment happy-dom
// The Fable build's sheet (web/src/talk/fable/index.ts) where two things happen at once: a wrap asked for while a line
// is on its way, an answer that comes back to another talk, two reads of the talk, a send that got no reply, lines the
// Mac never had, and a call that ends before it began. What both builds must do is talk-contract.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TALK_OFFLINE, TALK_USE, type Talk, type TalkCard, type TalkLine } from "../src/shared/talk.js";

const api = vi.hoisted(() => ({
  talkState: vi.fn(),
  getTalk: vi.fn(),
  startTalk: vi.fn(),
  sendTalkLine: vi.fn(),
  wrapTalk: vi.fn(),
  endTalk: vi.fn(),
  answerTalkCard: vi.fn(),
  talkStream: vi.fn(),
}));
vi.mock("../web/src/talk/api.js", () => api);

import { CALL_STOPPED } from "../web/src/talk/fable/call.js";
import { mount } from "../web/src/talk/fable/index.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}
function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Sent = { line: TalkLine; wrap: boolean; offline?: string };
type StreamHandlers = { line(row: TalkLine): void; card(card: TalkCard): void; talk(talk: Talk): void; open(): void; closed(): void };

let n = 0;
let voices: { name: string; lang: string; voiceURI: string }[];
let spoken: string[];
let ears: FakeEar[];
let earStarts: boolean;
let unmount: () => void;

class FakeUtterance {
  voice: unknown = null;
  lang = "";
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeEar {
  lang = "";
  continuous = true;
  interimResults = false;
  onresult: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  constructor() {
    ears.push(this);
  }
  start() {
    if (!earStarts) throw new Error("the phone will not listen");
  }
  abort() {}
  hear(transcript: string) {
    this.onresult?.({ results: [Object.assign([{ transcript }], { isFinal: true })] });
  }
}

const newTalk = (more: Partial<Talk> = {}): Talk => ({ id: `talk-${(n += 1)}`, startedAt: "2026-12-01T00:00:00.000Z", endedAt: null, build: "fable", wrapAt: null, card: null, ...more });
const mine = (talk: Talk, text: string, more: Partial<TalkLine> = {}): TalkLine => ({ id: `line-${(n += 1)}`, talk: talk.id, who: "you", text, state: "done", at: "2026-12-01T00:00:01.000Z", ...more }) as TalkLine;
const CARD: TalkCard = { id: "card-1", title: "Tidy the banner", points: ["Fewer tiles"], state: "offered" };

const flush = () => vi.advanceTimersByTimeAsync(0);
const one = <T extends HTMLElement = HTMLElement>(use: string): T | null => document.querySelector<T>(`.ft-pane [data-use="${use}"]`);
const tap = (use: string): void => one(use)!.click();
const stream = (): StreamHandlers => api.talkStream.mock.calls.at(-1)![1] as StreamHandlers;

async function openSheet(): Promise<void> {
  document.querySelector<HTMLElement>(`[data-use="${TALK_USE.open}"]`)!.click();
  await flush();
}

/** Opens the sheet on a talk he left open. */
async function openOn(talk: Talk, lines: TalkLine[] = []): Promise<void> {
  api.talkState.mockResolvedValue({ talks: [talk] });
  api.getTalk.mockResolvedValue({ talk, lines });
  await openSheet();
}

function type(text: string): void {
  one<HTMLTextAreaElement>(TALK_USE.input)!.value = text;
  tap(TALK_USE.send);
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const fn of Object.values(api)) fn.mockReset();
  api.talkState.mockResolvedValue({ talks: [] });
  api.talkStream.mockReturnValue(() => {});
  api.endTalk.mockResolvedValue({});
  api.wrapTalk.mockResolvedValue({});
  voices = [{ name: "English Australia", lang: "en_AU", voiceURI: "au" }];
  spoken = [];
  ears = [];
  earStarts = true;
  localStorage.clear();
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  vi.stubGlobal("speechSynthesis", { getVoices: () => voices, resume() {}, cancel() {}, speak: (said: FakeUtterance) => void spoken.push(said.text) });
  vi.stubGlobal("SpeechRecognition", FakeEar);
  const host = document.createElement("div");
  document.body.append(host);
  unmount = mount(host, {} as never);
});

afterEach(() => {
  unmount();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Fable build's sheet", () => {
  it("asks for the card only after a line of his still on its way has gone", async () => {
    const talk = newTalk();
    await openOn(talk);
    const sending = defer<Sent>();
    api.sendTalkLine.mockReturnValue(sending.promise);
    type("and one more thing");
    await flush();
    tap(TALK_USE.wrap);
    await flush();
    expect(api.wrapTalk).not.toHaveBeenCalled();
    // A second tap while it waits asks for nothing more.
    expect(one<HTMLButtonElement>(TALK_USE.wrap)!.disabled).toBe(true);
    sending.resolve({ line: mine(talk, "and one more thing"), wrap: false });
    await flush();
    expect(api.wrapTalk.mock.calls).toEqual([[talk.id]]);
  });

  it("sends a line the Mac missed before his next line, and before a wrap that waits behind it", async () => {
    const talk = newTalk();
    await openOn(talk);
    const missed = mine(talk, "first", { unsent: true });
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: false, offline: TALK_OFFLINE });
    type("first");
    await flush();
    // The Mac is back, and the missed line is slow to go.
    const again = defer<Sent>();
    api.sendTalkLine.mockReturnValueOnce(again.promise).mockResolvedValueOnce({ line: mine(talk, "second"), wrap: false });
    type("second");
    await flush();
    tap(TALK_USE.wrap);
    await flush();
    expect(api.sendTalkLine.mock.calls.map((call) => call[2])).toEqual(["first", "first"]);
    expect(api.wrapTalk).not.toHaveBeenCalled();
    again.resolve({ line: { ...missed, unsent: undefined }, wrap: false });
    await flush();
    expect(api.sendTalkLine.mock.calls.map((call) => call[2])).toEqual(["first", "first", "second"]);
    expect(api.sendTalkLine.mock.calls[1]![1]).toBe(api.sendTalkLine.mock.calls[0]![1]);
    expect(api.wrapTalk.mock.calls).toEqual([[talk.id]]);
    expect(api.wrapTalk.mock.invocationCallOrder[0]!).toBeGreaterThan(api.sendTalkLine.mock.invocationCallOrder[2]!);
  });

  it("tries a line the Mac missed once more before a wrap asked for with no new line", async () => {
    const talk = newTalk();
    await openOn(talk);
    const missed = mine(talk, "first", { unsent: true });
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: false, offline: TALK_OFFLINE }).mockResolvedValueOnce({ line: { ...missed, unsent: undefined }, wrap: false });
    type("first");
    await flush();
    tap(TALK_USE.wrap);
    await flush();
    expect(api.sendTalkLine.mock.calls.map((call) => call[2])).toEqual(["first", "first"]);
    expect(api.wrapTalk.mock.calls).toEqual([[talk.id]]);
    expect(api.wrapTalk.mock.invocationCallOrder[0]!).toBeGreaterThan(api.sendTalkLine.mock.invocationCallOrder[1]!);
  });

  it("asks for no card while a line the Mac missed has not gone, and asks once it has", async () => {
    const talk = newTalk();
    await openOn(talk);
    const missed = mine(talk, "first", { unsent: true });
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: false, offline: TALK_OFFLINE }).mockRejectedValueOnce(new Error("no network"));
    type("first");
    await flush();
    // The line's second try never reaches the server.
    tap(TALK_USE.wrap);
    await flush();
    expect(api.sendTalkLine).toHaveBeenCalledTimes(2);
    expect(api.wrapTalk).not.toHaveBeenCalled();
    expect(one("talk.fable.send-again")).not.toBeNull();
    expect(one<HTMLButtonElement>(TALK_USE.wrap)!.disabled).toBe(false);

    // The same when the server has it and the Mac is still away.
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: false, offline: TALK_OFFLINE });
    tap(TALK_USE.wrap);
    await flush();
    expect(api.sendTalkLine).toHaveBeenCalledTimes(3);
    expect(api.wrapTalk).not.toHaveBeenCalled();

    api.sendTalkLine.mockResolvedValueOnce({ line: { ...missed, unsent: undefined }, wrap: false });
    tap(TALK_USE.wrap);
    await flush();
    expect(api.wrapTalk.mock.calls).toEqual([[talk.id]]);
  });

  it("asks for the card once when the line the Mac missed was his words for the wrap", async () => {
    const talk = newTalk();
    await openOn(talk);
    const missed = mine(talk, "wrap up", { unsent: true });
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: true, offline: TALK_OFFLINE }).mockResolvedValueOnce({ line: { ...missed, unsent: undefined }, wrap: true });
    type("wrap up");
    await flush();
    tap(TALK_USE.wrap);
    await flush();
    // Sent again, the line asked the server for the card: the button's own wrap is not sent on top of it.
    expect(api.sendTalkLine).toHaveBeenCalledTimes(2);
    expect(api.wrapTalk).not.toHaveBeenCalled();
    expect(one<HTMLButtonElement>(TALK_USE.wrap)!.disabled).toBe(true);
    stream().card(CARD);
    await flush();
    expect(one(TALK_USE.card)).not.toBeNull();
  });

  it("holds his words for the wrap back while a line before them has not gone", async () => {
    const talk = newTalk();
    await openOn(talk);
    const missed = mine(talk, "first", { unsent: true });
    api.sendTalkLine.mockResolvedValueOnce({ line: missed, wrap: false, offline: TALK_OFFLINE }).mockRejectedValueOnce(new Error("no network"));
    type("first");
    await flush();
    type("wrap up");
    await flush();
    expect(api.sendTalkLine.mock.calls.map((call) => call[2])).toEqual(["first", "first"]);
    expect(one<HTMLTextAreaElement>(TALK_USE.input)!.value).toBe("wrap up");
    expect(one("talk.fable.send-again")).not.toBeNull();
  });

  it("asks for the new talk's card when a wrap of the talk before it was still waiting", async () => {
    const old = newTalk();
    await openOn(old);
    const sending = defer<Sent>();
    const next = newTalk();
    api.sendTalkLine.mockReturnValueOnce(sending.promise).mockImplementation(async (_talk: string, _id: string, text: string) => ({ line: mine(next, text), wrap: false }));
    api.startTalk.mockResolvedValue({ talk: next });
    type("one");
    await flush();
    tap(TALK_USE.wrap);
    tap("talk.fable.new");
    await flush();
    tap(TALK_USE.call);
    ears.at(-1)!.hear("two");
    await flush();
    tap(TALK_USE.callEnd);
    await flush();
    sending.resolve({ line: mine(old, "one"), wrap: false });
    await flush();
    expect(api.wrapTalk.mock.calls).toEqual([[next.id]]);
  });

  it("wraps a talk whose first spoken line was still making it when he ended the call", async () => {
    await openSheet();
    const talk = newTalk();
    const starting = defer<{ talk: Talk }>();
    api.startTalk.mockReturnValue(starting.promise);
    api.sendTalkLine.mockImplementation(async (_talk: string, _id: string, text: string) => ({ line: mine(talk, text), wrap: false }));
    tap(TALK_USE.call);
    ears.at(-1)!.hear("what would you cut first?");
    await flush();
    tap(TALK_USE.callEnd);
    await flush();
    expect(api.wrapTalk).not.toHaveBeenCalled();
    starting.resolve({ talk });
    await flush();
    expect(api.sendTalkLine).toHaveBeenCalledTimes(1);
    expect(api.wrapTalk.mock.calls).toEqual([[talk.id]]);
  });

  it("leaves a card answer that comes back after New talk out of the new talk", async () => {
    const old = newTalk({ card: CARD });
    await openOn(old, [mine(old, "what first?")]);
    const answering = defer<{ card: TalkCard; ask?: string }>();
    api.answerTalkCard.mockReturnValue(answering.promise);
    tap(TALK_USE.cardAsk);
    tap("talk.fable.new");
    await flush();
    const next = newTalk();
    api.startTalk.mockResolvedValue({ talk: next });
    api.sendTalkLine.mockImplementation(async (_talk: string, _id: string, text: string) => ({ line: mine(next, text), wrap: false }));
    type("something else");
    await flush();
    answering.resolve({ card: { ...CARD, state: "asked" }, ask: "a-1" });
    await flush();
    expect(one(TALK_USE.card)).toBeNull();
    expect(one<HTMLButtonElement>(TALK_USE.wrap)!.disabled).toBe(false);
  });

  it("reads the talk one page at a time, so an older page never lands on a newer one", async () => {
    const talk = newTalk();
    const his = mine(talk, "what first?");
    await openOn(talk, [his]);
    const answer = (text: string, state: TalkLine["state"]): TalkLine => ({ id: "r-1", talk: talk.id, who: "rivet", text, state, at: "2026-12-01T00:00:02.000Z", answers: his.id }) as TalkLine;
    const first = defer<{ talk: Talk; lines: TalkLine[] }>();
    const second = defer<{ talk: Talk; lines: TalkLine[] }>();
    api.getTalk.mockReset();
    api.getTalk.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    stream().open();
    stream().open();
    await flush();
    // The second read waits for the first.
    expect(api.getTalk).toHaveBeenCalledTimes(1);
    first.resolve({ talk, lines: [his, answer("The side", "streaming")] });
    await flush();
    expect(api.getTalk).toHaveBeenCalledTimes(2);
    second.resolve({ talk, lines: [his, answer("The side panel first.", "done")] });
    await flush();
    expect(document.querySelector('.ft-line[data-who="rivet"]')!.textContent).toBe("The side panel first.");
  });

  it("sends words put back in the box with the id they first went with, and edited words as a new line", async () => {
    const talk = newTalk();
    await openOn(talk);
    api.sendTalkLine.mockRejectedValueOnce(new Error("no reply"));
    type("cut the side panel");
    await flush();
    const input = one<HTMLTextAreaElement>(TALK_USE.input)!;
    expect(input.value).toBe("cut the side panel");
    api.sendTalkLine.mockRejectedValueOnce(new Error("no reply"));
    tap(TALK_USE.send);
    await flush();
    const [first, again] = api.sendTalkLine.mock.calls;
    expect(again![1]).toBe(first![1]);
    expect(again![2]).toBe("cut the side panel");
    api.sendTalkLine.mockResolvedValue({ line: mine(talk, "cut the header"), wrap: false });
    input.value = "cut the header";
    tap(TALK_USE.send);
    await flush();
    expect(api.sendTalkLine.mock.calls[2]![1]).not.toBe(first![1]);
  });

  it("offers every line the Mac never had again, each with its own id, and tries them when the sheet is opened again", async () => {
    const talk = newTalk();
    await openOn(talk);
    const rows: TalkLine[] = [];
    api.sendTalkLine.mockImplementation(async (_talk: string, _id: string, text: string) => {
      const row = rows.find((had) => had.text === text) ?? mine(talk, text, { unsent: true });
      if (!rows.includes(row)) rows.push(row);
      return { line: row, wrap: false, offline: TALK_OFFLINE };
    });
    type("first");
    await flush();
    type("second");
    await flush();
    // The second line tried the first again before it went: the Mac has the talk in order.
    expect(api.sendTalkLine.mock.calls.map((call) => call[2])).toEqual(["first", "first", "second"]);
    const ids = [api.sendTalkLine.mock.calls[0]![1] as string, api.sendTalkLine.mock.calls[2]![1] as string];
    expect(api.sendTalkLine.mock.calls[1]![1]).toBe(ids[0]);
    expect(one(TALK_USE.offline)!.textContent).toContain(TALK_OFFLINE);
    // With the Mac still away the first does not go, and the second is not sent past it.
    tap("talk.fable.send-again");
    await flush();
    expect(api.sendTalkLine.mock.calls.slice(3).map((call) => [call[1], call[2]])).toEqual([[ids[0], "first"]]);

    // Closed and opened again, with the Mac back: both go, and the bar with them.
    tap("talk.fable.close");
    api.getTalk.mockResolvedValue({ talk, lines: rows });
    api.sendTalkLine.mockImplementation(async (_talk: string, _id: string, text: string) => ({ line: { ...rows.find((had) => had.text === text)!, unsent: undefined }, wrap: false }));
    await openSheet();
    await flush();
    expect(api.sendTalkLine.mock.calls.slice(4).map((call) => [call[1], call[2]])).toEqual([
      [ids[0], "first"],
      [ids[1], "second"],
    ]);
    expect(one(TALK_USE.offline)).toBeNull();
    expect(document.querySelectorAll(".ft-unsent")).toHaveLength(0);
  });

  it("reads out a card that beat the reply to the line that asked for it, and never says none came", async () => {
    const talk = newTalk();
    await openOn(talk);
    const sending = defer<Sent>();
    api.sendTalkLine.mockReturnValue(sending.promise);
    tap(TALK_USE.call);
    ears.at(-1)!.hear("wrap up");
    await flush();
    stream().card(CARD);
    sending.resolve({ line: mine(talk, "wrap up"), wrap: true });
    await flush();
    expect(spoken).toEqual([CARD.title]);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(document.querySelector(".ft-note")!.textContent).not.toMatch(/No card came/);
    expect(one(TALK_USE.card)).not.toBeNull();
  });

  it("stays in typing when the phone's listening will not start", async () => {
    await openSheet();
    earStarts = false;
    tap(TALK_USE.call);
    await flush();
    expect(document.querySelector(".ft-pane")!.classList.contains("ft-calling")).toBe(false);
    expect(document.querySelector(".ft-note")!.textContent).toBe(CALL_STOPPED.deaf);
    // The next tap is a new try, not a dead call.
    earStarts = true;
    tap(TALK_USE.call);
    expect(document.querySelector(".ft-pane")!.classList.contains("ft-calling")).toBe(true);
  });

  it("offers no call on a phone with no Australian or British voice", async () => {
    voices = [{ name: "English United States", lang: "en_US", voiceURI: "us" }];
    await openSheet();
    expect(one(TALK_USE.call)!.hidden).toBe(true);
  });

  it("lets go of a screen lock the phone gives after the call is over", async () => {
    const asked = defer<{ release(): Promise<void> }>();
    const release = vi.fn(async () => {});
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request: () => asked.promise } });
    try {
      await openSheet();
      tap(TALK_USE.call);
      tap("talk.fable.typing");
      asked.resolve({ release });
      await flush();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as { wakeLock?: unknown }).wakeLock;
    }
  });

  it("ends above the phone's keyboard", async () => {
    const heard: string[] = [];
    vi.stubGlobal("visualViewport", { height: 420, offsetTop: 0, addEventListener: (event: string) => void heard.push(event), removeEventListener: (event: string) => void heard.push(`-${event}`) });
    await openSheet();
    const pane = document.querySelector<HTMLElement>(".ft-pane")!;
    expect(pane.style.height).toBe("420px");
    tap("talk.fable.close");
    expect(heard).toEqual(["resize", "scroll", "-resize", "-scroll"]);
  });
});
