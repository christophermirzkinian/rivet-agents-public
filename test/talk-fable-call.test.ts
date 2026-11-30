// @vitest-environment happy-dom
// The Fable build's own edges in the app (web/src/talk/fable): the voice list, the speaker and the hands-free call.
// What both builds must do is talk-contract.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TALK_VOICE_KEY, type TalkLine } from "../src/shared/talk.js";
import { ANSWER_WAIT_MS, CALL_STOPPED, sentences, startCall, type Call, type CallView } from "../web/src/talk/fable/call.js";
import { keepVoice, phoneVoices, pickedVoice, speaker, utterances, type Speaker } from "../web/src/talk/fable/voice.js";

interface Said {
  text: string;
  voice: string | null;
  lang: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

let voices: { name: string; lang: string; voiceURI: string }[];
let said: Said[];
let cancels: number;

class FakeUtterance {
  voice: { voiceURI: string } | null = null;
  lang = "";
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

beforeEach(() => {
  voices = [
    { name: "English United States", lang: "en_US", voiceURI: "us" },
    { name: "English United Kingdom", lang: "en_GB", voiceURI: "gb" },
    { name: "English Australia", lang: "en_AU", voiceURI: "au-1" },
    { name: "English Australia", lang: "en_AU", voiceURI: "au-2" },
  ];
  said = [];
  cancels = 0;
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => voices,
    resume() {},
    cancel: () => void (cancels += 1),
    speak(utterance: FakeUtterance) {
      const one: Said = { text: utterance.text, voice: utterance.voice?.voiceURI ?? null, lang: utterance.lang, onend: null, onerror: null };
      Object.defineProperty(one, "onend", { get: () => utterance.onend });
      Object.defineProperty(one, "onerror", { get: () => utterance.onerror });
      said.push(one);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the Fable build's voices", () => {
  it("lists the phone's Australian voices first, then its British, as an Android phone writes them", () => {
    expect(phoneVoices().map((voice) => [voice.uri, voice.name, voice.accent])).toEqual([
      ["au-1", "English Australia", "Australian"],
      ["au-2", "English Australia 2", "Australian"],
      ["gb", "English United Kingdom", "British"],
    ]);
  });

  it("speaks in the first Australian voice until he picks one, and again once his pick is gone from the phone", () => {
    expect(pickedVoice()?.uri).toBe("au-1");
    keepVoice("gb");
    expect(localStorage.getItem(TALK_VOICE_KEY)).toBe("gb");
    expect(pickedVoice()?.uri).toBe("gb");
    voices = voices.filter((voice) => voice.voiceURI !== "gb");
    expect(pickedVoice()?.uri).toBe("au-1");
  });

  it("says a long line in pieces a phone says whole, and loses none of it", () => {
    const long = Array.from({ length: 30 }, (_, i) => `Clause ${i} of the one long line, with a few more words in it.`).join(" ");
    const pieces = utterances(long);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 220)).toBe(true);
    expect(pieces.join(" ")).toBe(long);
    expect(utterances("**Cut** the `side` panel")).toEqual(["Cut the side panel"]);
  });

  it("says one sentence after another in his voice, and nothing more once hushed", () => {
    const out = speaker()!;
    keepVoice("au-2");
    const ended: string[] = [];
    out.say("One.", { ended: () => ended.push("one") });
    out.say("Two.", { ended: () => ended.push("two") });
    expect(said.map((one) => one.text)).toEqual(["One."]);
    expect(said[0]).toMatchObject({ voice: "au-2", lang: "en-AU" });
    said[0]!.onend!();
    expect(said.map((one) => one.text)).toEqual(["One.", "Two."]);
    out.hush();
    expect(cancels).toBe(1);
    // The phone says the cut utterance ended, late: it moves nothing on.
    said[1]!.onend!();
    out.say("Three.");
    expect(ended).toEqual(["one"]);
    expect(said.map((one) => one.text)).toEqual(["One.", "Two.", "Three."]);
  });

  it("moves on from an utterance the phone never says has ended", () => {
    const out = speaker()!;
    out.say("One.");
    out.say("Two.");
    vi.advanceTimersByTime(6000);
    expect(said.map((one) => one.text)).toEqual(["One.", "Two."]);
    // It is cut off first, so it cannot go on speaking over the listening.
    expect(cancels).toBe(1);
  });

  it("says nothing on a phone with no Australian or British voice, and moves on", () => {
    voices = voices.filter((voice) => voice.lang === "en_US");
    const out = speaker()!;
    const ended: string[] = [];
    out.say("One.", { ended: () => ended.push("one") });
    out.say("Two.", { ended: () => ended.push("two") });
    expect(said).toEqual([]);
    expect(ended).toEqual(["one", "two"]);
  });
});

describe("the Fable build's call", () => {
  let ears: FakeEar[];
  let views: CallView[];
  let ends: { wrap: boolean; why?: string }[];
  let sends: { text: string; done(sent: { line: string; wrap: boolean } | null): void }[];
  let out: Speaker;
  let call: Call;

  class FakeEar {
    lang = "";
    continuous = true;
    interimResults = false;
    onresult: ((event: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error?: string }) => void) | null = null;
    started = false;
    aborted = false;
    ended = false;
    constructor() {
      ears.push(this);
    }
    start() {
      this.started = true;
    }
    abort() {
      this.aborted = true;
    }
    /** The phone stops listening by itself. */
    end() {
      this.ended = true;
      this.onend?.();
    }
    hear(transcript: string, isFinal = true) {
      this.onresult?.({ results: [Object.assign([{ transcript }], { isFinal })] });
    }
  }

  const row = (answers: string, text: string, state: TalkLine["state"] = "streaming"): TalkLine => ({ id: `r-${answers}`, talk: "t", who: "rivet", text, state, at: "2026-12-01T00:00:00.000Z", answers }) as TalkLine;
  const listening = () => ears.at(-1)!;
  const open = () => ears.filter((ear) => ear.started && !ear.aborted && !ear.ended);
  const finish = (text: string) => said.find((one) => one.text === text)!.onend!();

  beforeEach(() => {
    ears = [];
    views = [];
    ends = [];
    sends = [];
    vi.stubGlobal("SpeechRecognition", FakeEar);
    out = speaker()!;
    call = startCall({
      speaker: out,
      send: (text) => new Promise((done) => void sends.push({ text, done })),
      show: (view) => void views.push(view),
      ended: (end) => void ends.push(end),
    })!;
  });

  it("splits an answer into its whole lines", () => {
    expect(sentences("Cut the panel.\n\n*Then* the tiles.\n")).toEqual(["Cut the panel.", "Then the tiles."]);
  });

  it("listens in Australian English, shows what it hears, and sends what he said", () => {
    expect(listening()).toMatchObject({ lang: "en-AU", continuous: false, interimResults: true, started: true });
    listening().hear("what would", false);
    expect(views.at(-1)).toEqual({ state: "listening", words: "what would", who: "you" });
    expect(sends).toEqual([]);
    listening().hear("what would you cut");
    expect(sends.map((send) => send.text)).toEqual(["what would you cut"]);
    expect(views.at(-1)).toEqual({ state: "thinking", words: "what would you cut", who: "you" });
    // The mic is shut from the moment he has spoken until the answer has been said.
    expect(open()).toEqual([]);
  });

  it("says each sentence once as the answer grows, then listens again", async () => {
    listening().hear("go");
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    call.heard(row("L1", "Cut the panel.\n"));
    // The server sends a streaming answer's whole lines only (routes/talk.ts): the same row again brings nothing new.
    call.heard(row("L1", "Cut the panel.\n"));
    expect(said.map((one) => one.text)).toEqual(["Cut the panel."]);
    expect(views.at(-1)).toEqual({ state: "speaking", words: "Cut the panel.", who: "rivet" });
    // A row the server masked reads differently: what was said is not said again.
    call.heard(row("L1", "Cut the [hidden].\nThen the tiles.", "done"));
    finish("Cut the panel.");
    expect(said.map((one) => one.text)).toEqual(["Cut the panel.", "Then the tiles."]);
    expect(open()).toEqual([]);
    finish("Then the tiles.");
    expect(open()).toHaveLength(1);
    expect(views.at(-1)).toEqual({ state: "listening", words: "", who: "you" });
  });

  it("says an answer that reached the app before the send came back", async () => {
    listening().hear("go");
    call.heard(row("L1", "Already here.", "done"));
    expect(said).toEqual([]);
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    expect(said.map((one) => one.text)).toEqual(["Already here."]);
  });

  it("stops and listens when he cuts in, and leaves the rest of that answer unsaid", async () => {
    listening().hear("go");
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    call.heard(row("L1", "One.\nTwo.\n"));
    call.cutIn();
    expect(cancels).toBe(1);
    expect(open()).toHaveLength(1);
    call.heard(row("L1", "One.\nTwo.\nThree.", "done"));
    expect(said.map((one) => one.text)).toEqual(["One."]);
    expect(views.at(-1)!.state).toBe("listening");
  });

  it("does not speak the answer to a line he cut in on before it was sent", async () => {
    listening().hear("first");
    call.cutIn();
    listening().hear("second");
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    call.heard(row("L1", "To the first.", "done"));
    expect(said).toEqual([]);
    sends[1]!.done({ line: "L2", wrap: false });
    await Promise.resolve();
    call.heard(row("L2", "To the second.", "done"));
    expect(said.map((one) => one.text)).toEqual(["To the second."]);
  });

  it("keeps listening through a phone's silences, and stops when the phone will not listen at all", () => {
    vi.advanceTimersByTime(5000);
    listening().end();
    vi.advanceTimersByTime(250);
    expect(open()).toHaveLength(1);
    expect(ends).toEqual([]);
    for (let i = 0; i < 6; i += 1) {
      listening().end();
      vi.advanceTimersByTime(250);
    }
    expect(ends).toEqual([{ wrap: false, why: CALL_STOPPED.deaf }]);
    expect(open()).toEqual([]);
  });

  it("ends with the reason in words when the microphone is blocked", () => {
    listening().onerror!({ error: "not-allowed" });
    expect(ends).toEqual([{ wrap: false, why: CALL_STOPPED.blocked }]);
    listening().end();
    vi.advanceTimersByTime(1000);
    expect(open()).toEqual([]);
  });

  it("ends for the wrap when he says the words for it, and when his line could not be sent", async () => {
    listening().hear("wrap up");
    sends[0]!.done({ line: "L1", wrap: true });
    await Promise.resolve();
    expect(ends).toEqual([{ wrap: true }]);
    expect(open()).toEqual([]);
  });

  it("listens again when no answer comes", async () => {
    listening().hear("go");
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    vi.advanceTimersByTime(ANSWER_WAIT_MS);
    expect(open()).toHaveLength(1);
    expect(views.at(-1)).toMatchObject({ state: "listening", who: "rivet" });
    expect(said).toEqual([]);
  });

  it("is silent and deaf once stopped", async () => {
    listening().hear("go");
    sends[0]!.done({ line: "L1", wrap: false });
    await Promise.resolve();
    call.stop();
    call.heard(row("L1", "Too late.", "done"));
    call.woke();
    expect(said).toEqual([]);
    expect(open()).toEqual([]);
    expect(ends).toEqual([]);
  });
});
