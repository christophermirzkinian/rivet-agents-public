// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DEFAULT_PUSH = {
  enabled: false,
  start: "22:00",
  end: "07:00",
  breakthrough: { appDown: true, deployFailed: true, capHit: true },
  held: 0,
  quietNow: false,
};

let calls: { url: string; body?: unknown }[] = [];
/** Every utterance handed to the device's speech voice, empty ones included. */
let uttered: FakeUtterance[] = [];
let cancels = 0;
let voices: FakeVoice[] = [];
/** The phone's language, as navigator.language gives it. */
let phoneLanguage = "en-US";
let synth: FakeSynth;

interface FakeVoice {
  name: string;
  lang: string;
  localService: boolean;
}

const voice = (name: string, lang: string, localService = true): FakeVoice => ({ name, lang, localService });

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

class FakeUtterance {
  voice: FakeVoice | null = null;
  lang = "";
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

class FakeSynth extends EventTarget {
  getVoices = () => voices;
  cancel = () => {
    cancels += 1;
  };
  speak = (utterance: FakeUtterance) => {
    uttered.push(utterance);
  };
  /** The phone has listed its voices (Chrome does, a moment after the page loads). */
  list(next: FakeVoice[]) {
    voices = next;
    this.dispatchEvent(new Event("voiceschanged"));
  }
}

/** The voice module the running test loaded; afterEach stops it, so no line of one test plays into the next. */
let loadedVoice: typeof import("../web/src/voice.js") | null = null;

async function load() {
  vi.resetModules();
  const state = await import("../web/src/state.js");
  state.app.status = { board: { version: 1, updatedAt: null }, bridge: { connected: true, lastSeenAt: null } };
  loadedVoice = await import("../web/src/voice.js");
  return { state, voice: loadedVoice, settings: await import("../web/src/views/settings.js") };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** What the phone was asked to say, the empty iOS unlock utterance left out. */
const said = () => uttered.filter((utterance) => utterance.text !== "");

beforeEach(() => {
  calls = [];
  uttered = [];
  cancels = 0;
  phoneLanguage = "en-US";
  vi.spyOn(navigator, "language", "get").mockImplementation(() => phoneLanguage);
  voices = [voice("Samantha", "en-US")];
  localStorage.clear();
  document.body.replaceChildren();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/settings/push") return Promise.resolve(json(DEFAULT_PUSH));
    return Promise.resolve(json({ error: "not found" }, 404));
  });
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  synth = new FakeSynth();
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth });
});

afterEach(() => {
  loadedVoice?.stopVoice();
  loadedVoice = null;
  Reflect.deleteProperty(window, "speechSynthesis");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Voice panel", () => {
  const panel = async () => {
    const { settings } = await load();
    const root = document.createElement("div");
    document.body.append(root);
    settings.mount(root);
    await settle();
    const test = () => [...root.querySelectorAll("button")].find((b) => b.textContent === "Test voice")!;
    return { root, test, unmount: () => settings.unmount() };
  };

  it("says the phone's own voice reads aloud, with no voice choice", async () => {
    voices = [voice("Oliver", "en-GB")];
    const { root, test, unmount } = await panel();
    expect(root.querySelector('input[name="voice"]')).toBeNull();
    // A voice there is needs no words on the page: what it reads in is in Voice's (i) (a-17).
    expect(root.textContent).not.toContain("in an English voice");
    const tip = root.querySelector<HTMLButtonElement>(".voice-settings .panel-title .info-tip")!;
    tip.click();
    expect(document.querySelector(".info-pop")!.textContent).toContain("in an English voice when the phone has one: your phone's own English first, then any other English it has");
    tip.click();
    expect(test().disabled).toBe(false);
    unmount();
  });

  it("says Chat stays silent, quietly, when the phone has no English voice", async () => {
    voices = [voice("Anna", "de-DE"), voice("Luca", "it-IT")];
    const { root, test, unmount } = await panel();
    expect(root.textContent).toContain("Your phone has no English voice, so Chat stays silent.");
    expect(test().disabled).toBe(true);
    unmount();
  });

  it("says the browser can't read aloud when it has no speech synthesis", async () => {
    Reflect.deleteProperty(window, "speechSynthesis");
    const { root, test, unmount } = await panel();
    expect(root.textContent).toContain("This browser can't read aloud, so Chat stays silent.");
    expect(test().disabled).toBe(true);
    unmount();
  });

  it("follows the phone's voice list when it arrives after the page", async () => {
    voices = [];
    const { root, test, unmount } = await panel();
    expect(root.textContent).toContain("no English voice");
    expect(test().disabled).toBe(true);
    synth.list([voice("Samantha", "en-US")]);
    expect(root.textContent).not.toContain("no English voice");
    expect(test().disabled).toBe(false);
    unmount();
  });

  it("keeps following when the first list has only other accents and a later one adds US English", async () => {
    voices = [];
    const { root, test, unmount } = await panel();
    synth.list([voice("Anna", "de-DE")]);
    expect(test().disabled).toBe(true);
    synth.list([voice("Anna", "de-DE"), voice("Samantha", "en-US")]);
    expect(root.textContent).not.toContain("no English voice");
    expect(test().disabled).toBe(false);
    unmount();
  });

  it("Test voice speaks the sample line in the phone's voice", async () => {
    const { root, test, unmount } = await panel();
    test().click();
    expect(said().map((utterance) => utterance.text)).toEqual(["Hi. This is how I sound reading your messages."]);
    expect(root.textContent).not.toContain("/api/tts");
    unmount();
  });
});

describe("Read-aloud", () => {
  it("speaks in the phone's own English, navigator.language, over US English and other English", async () => {
    voices = [voice("Samantha", "en-US"), voice("Amelie", "fr-FR"), voice("Oliver", "en-GB")];
    phoneLanguage = "en-GB";
    const { voice: v } = await load();
    v.say("Morning.");
    expect(said()).toHaveLength(1);
    expect(said()[0]!.voice).toBe(voices[2]);
    expect(said()[0]!.lang).toBe("en-GB");
    expect(said()[0]!.text).toBe("Morning.");

    phoneLanguage = "en-US";
    v.say("Again.");
    expect(said()[1]!.voice).toBe(voices[0]);
  });

  it("reads English text in US English, never in the phone's own voice, when the phone is not English", async () => {
    voices = [voice("Amelie", "fr-FR"), voice("Anna", "de-DE"), voice("Oliver", "en-GB"), voice("Samantha", "en-US")];
    const { voice: v } = await load();
    for (const [i, language] of ["fr-FR", "de-DE", "fr", "de"].entries()) {
      phoneLanguage = language;
      v.say("Morning.");
      expect(said()[i]!.voice, language).toBe(voices[3]);
      expect(said()[i]!.lang, language).toBe("en-US");
    }
  });

  it("falls back to US English, then any English, when the phone has no voice in its own English", async () => {
    phoneLanguage = "en-IE";
    voices = [voice("Oliver", "en-GB"), voice("Samantha", "en-US")];
    const { voice: v } = await load();
    v.say("Morning.");
    expect(said()[0]!.voice).toBe(voices[1]);
    expect(said()[0]!.lang).toBe("en-US");

    phoneLanguage = "fr-FR";
    voices = [voice("Amelie", "fr-FR"), voice("Oliver", "en-GB")];
    v.say("Again.");
    expect(said()[1]!.voice).toBe(voices[1]);
  });

  it("takes any English voice for a phone set to English with no region", async () => {
    phoneLanguage = "en";
    voices = [voice("Anna", "de-DE"), voice("Oliver", "en-GB")];
    const { voice: v } = await load();
    v.say("Morning.");
    expect(said()[0]!.voice).toBe(voices[1]);
  });

  it("accepts a language written with an underscore or in other case", async () => {
    phoneLanguage = "en_gb";
    voices = [voice("Samantha", "en-US"), voice("Oliver", "en_GB")];
    const { voice: v } = await load();
    v.say("Morning.");
    expect(said()[0]!.voice).toBe(voices[1]);
    expect(said()[0]!.lang).toBe("en_GB");

    voices = [voice("Anna", "de-DE"), voice("Samantha", "EN_us")];
    v.say("Again.");
    expect(said()[1]!.voice).toBe(voices[1]);
  });

  it("prefers the on-device voice within an accent", async () => {
    phoneLanguage = "en-GB";
    voices = [voice("Online", "en-GB", false), voice("Offline", "en-GB", true), voice("Samantha", "en-US", true)];
    const { voice: v } = await load();
    v.say("Hello.");
    expect(said()[0]!.voice).toBe(voices[1]);

    voices = [voice("Online", "en-GB", false), voice("Samantha", "en-US", true)];
    v.say("Hello again.");
    expect(said()[1]!.voice).toBe(voices[0]);
  });

  it("stays silent, without an error, when the phone has no English voice", async () => {
    phoneLanguage = "de-DE";
    voices = [voice("Anna", "de-DE"), voice("Luca", "it-IT"), voice("Yuna", "ko-KR")];
    const { voice: v } = await load();
    expect(() => v.say("Anyone there?")).not.toThrow();
    expect(uttered).toEqual([]);
    expect(v.voiceAvailable()).toBe(false);
    expect(v.canSpeak()).toBe(true);
  });

  it("does nothing, and throws nothing, in a browser with no speech synthesis", async () => {
    Reflect.deleteProperty(window, "speechSynthesis");
    const { voice: v } = await load();
    expect(v.canSpeak()).toBe(false);
    expect(v.voiceAvailable()).toBe(false);
    expect(() => v.say("Anyone there?")).not.toThrow();
    expect(() => v.stopVoice()).not.toThrow();
    expect(() => v.testVoice()).not.toThrow();
    expect(() => v.unlockVoice()).not.toThrow();
    expect(uttered).toEqual([]);
  });

  it("skips an empty line", async () => {
    const { voice: v } = await load();
    v.say("   ");
    expect(uttered).toEqual([]);
  });

  it("holds lines until the phone lists its voices, then speaks them in order", async () => {
    voices = [];
    const { voice: v } = await load();
    v.say("First line.");
    v.say("Second line.");
    expect(uttered).toEqual([]);
    synth.list([voice("Samantha", "en-US")]);
    expect(said().map((utterance) => utterance.text)).toEqual(["First line.", "Second line."]);
    expect(said()[0]!.voice).toBe(voices[0]);
  });

  it("drops a held line once the wait for the voice list is over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    voices = [];
    const { voice: v } = await load();
    v.say("Too late.");
    await vi.advanceTimersByTimeAsync(v.VOICES_WAIT_MS - 1);
    synth.list([]);
    expect(uttered).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    synth.list([voice("Samantha", "en-US")]);
    expect(uttered).toEqual([]);

    v.say("On time.");
    expect(said().map((utterance) => utterance.text)).toEqual(["On time."]);
  });

  it("speaks a held line that the list reaches within the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    voices = [];
    const { voice: v } = await load();
    v.say("Just in time.");
    await vi.advanceTimersByTimeAsync(v.VOICES_WAIT_MS - 1);
    synth.list([voice("Oliver", "en-GB")]);
    expect(said().map((utterance) => utterance.text)).toEqual(["Just in time."]);
  });

  it("keeps a held line quiet when the list arrives with no English voice", async () => {
    voices = [];
    const { voice: v } = await load();
    v.say("Silent line.");
    synth.list([voice("Anna", "de-DE")]);
    expect(uttered).toEqual([]);
  });

  it("cuts a long reply into pieces of at most 250 characters, at sentence ends", async () => {
    const { voice: v } = await load();
    const text = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} has news about the Floor and the Feed today.`).join(" ");
    v.say(text);
    const pieces = said().map((utterance) => utterance.text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 250 && piece.endsWith("."))).toBe(true);
    expect(pieces.join(" ")).toBe(text);
    expect(said().every((utterance) => utterance.voice === voices[0] && utterance.lang === "en-US")).toBe(true);
  });

  it("cuts a long run with no sentence end at a space, and never above 250", async () => {
    const { voice: v } = await load();
    const text = Array.from({ length: 120 }, () => "word").join(" ");
    v.say(text);
    const pieces = said().map((utterance) => utterance.text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 250)).toBe(true);
    expect(pieces.join(" ")).toBe(text);
  });

  it("stop cancels what is speaking and drops the lines still waiting", async () => {
    voices = [];
    const { voice: v } = await load();
    v.say("Waiting line.");
    v.stopVoice();
    expect(cancels).toBe(1);
    synth.list([voice("Samantha", "en-US")]);
    expect(uttered).toEqual([]);
  });

  it("a failing utterance is skipped without a word on screen", async () => {
    const { voice: v } = await load();
    synth.speak = () => {
      throw new Error("synthesis-failed");
    };
    expect(() => v.say("One.")).not.toThrow();
    expect(document.body.textContent).toBe("");
  });

  describe("a line refused before any tap (Android Chrome's not-allowed)", () => {
    /** Every utterance the phone was handed since `from` fails as Chrome fails one made before a tap. */
    const refuse = (from = 0) => {
      for (const utterance of uttered.slice(from)) utterance.onerror?.({ error: "not-allowed" });
    };
    const reasons: string[] = [];
    const listen = (event: Event) => reasons.push((event as CustomEvent<string>).detail);
    beforeEach(() => {
      reasons.length = 0;
    });
    afterEach(() => {
      window.removeEventListener("rivet:voice-silent", listen);
    });
    const tap = () => document.dispatchEvent(new Event("pointerup"));

    it("is said on the next tap, after the voice is unlocked inside it, and says why once", async () => {
      const { voice: v } = await load();
      window.addEventListener(v.SILENT_EVENT, listen);
      v.say("Merged and on the site.");
      refuse();
      expect(reasons).toEqual(["tap"]);
      uttered = [];
      tap();
      expect(uttered.map((utterance) => utterance.text)).toEqual(["", "Merged and on the site."]);
      tap();
      expect(uttered).toHaveLength(2);
    });

    it("keeps only the newest refused line", async () => {
      const { voice: v } = await load();
      v.say("First.");
      refuse();
      v.say("Second.");
      refuse(1);
      uttered = [];
      tap();
      expect(said().map((utterance) => utterance.text)).toEqual(["Second."]);
    });

    it("holds a long line whole, once, however many of its pieces fail", async () => {
      const { voice: v } = await load();
      window.addEventListener(v.SILENT_EVENT, listen);
      const long = `${"A sentence of words. ".repeat(20)}End.`;
      v.say(long);
      expect(uttered.length).toBeGreaterThan(1);
      refuse();
      expect(reasons).toEqual(["tap"]);
      uttered = [];
      tap();
      expect(said().map((utterance) => utterance.text).join(" ")).toBe(long.trim());
    });

    it("drops a refused line still unsaid after two minutes", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const { voice: v } = await load();
      v.say("Stale by then.");
      refuse();
      now.mockReturnValue(1_000_000 + v.HELD_MS + 1);
      uttered = [];
      tap();
      expect(said()).toEqual([]);
    });

    it("says a refused line tapped for at exactly two minutes", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const { voice: v } = await load();
      v.say("Just in time.");
      refuse();
      now.mockReturnValue(1_000_000 + v.HELD_MS);
      uttered = [];
      tap();
      expect(said().map((utterance) => utterance.text)).toEqual(["Just in time."]);
    });

    it("stop drops a refused line, so a tap after read-aloud goes off says nothing", async () => {
      const { voice: v } = await load();
      v.say("Not after Off.");
      refuse();
      v.stopVoice();
      uttered = [];
      tap();
      expect(said()).toEqual([]);
    });

    it("a refusal that lands after stop holds nothing", async () => {
      const { voice: v } = await load();
      window.addEventListener(v.SILENT_EVENT, listen);
      v.say("Private reply.");
      v.stopVoice();
      refuse();
      uttered = [];
      tap();
      expect(said()).toEqual([]);
      expect(reasons).toEqual([]);
    });

    it("a line refused again on its replay keeps its first two minutes", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const { voice: v } = await load();
      v.say("Asked at the start.");
      refuse();
      now.mockReturnValue(1_000_000 + v.HELD_MS - 1_000);
      const from = uttered.length;
      tap();
      refuse(from);
      now.mockReturnValue(1_000_000 + v.HELD_MS + 1);
      uttered = [];
      tap();
      expect(said()).toEqual([]);
    });

    it("keeps the newest line asked for, whichever refusal lands last", async () => {
      const { voice: v } = await load();
      v.say("First.");
      v.say("Second.");
      uttered[1]!.onerror?.({ error: "not-allowed" });
      uttered[0]!.onerror?.({ error: "not-allowed" });
      uttered = [];
      tap();
      expect(said().map((utterance) => utterance.text)).toEqual(["Second."]);
    });

    it("a line that waited for the voice list keeps the time it was asked for", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      voices = [];
      const { voice: v } = await load();
      v.say("Asked before the list.");
      now.mockReturnValue(1_004_000);
      synth.list([voice("Lee", "en-AU")]);
      refuse();
      now.mockReturnValue(1_000_000 + v.HELD_MS + 1);
      uttered = [];
      tap();
      expect(said()).toEqual([]);
    });

    it("never holds an older line refused after a newer one was said", async () => {
      const { voice: v } = await load();
      v.say("Older.");
      v.say("Newer.");
      const [older, newer] = uttered;
      newer!.onerror?.({ error: "not-allowed" });
      uttered = [];
      tap();
      expect(said().map((utterance) => utterance.text)).toEqual(["Newer."]);
      older!.onerror?.({ error: "not-allowed" });
      uttered = [];
      tap();
      expect(said()).toEqual([]);
    });

    it("a tap while the voice list is briefly empty says the line once the list is back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { voice: v } = await load();
      v.say("Wait for the list.");
      refuse();
      voices = [];
      uttered = [];
      tap();
      expect(said()).toEqual([]);
      synth.list([voice("Lee", "en-AU")]);
      expect(said().map((utterance) => utterance.text)).toEqual(["Wait for the list."]);
    });

    it("any other failure is skipped, never held, and says nothing", async () => {
      const { voice: v } = await load();
      window.addEventListener(v.SILENT_EVENT, listen);
      v.say("Interrupted.");
      for (const utterance of uttered) utterance.onerror?.({ error: "interrupted" });
      uttered = [];
      tap();
      expect(said()).toEqual([]);
      expect(reasons).toEqual([]);
    });
  });

  it("says why it stayed silent when the phone lists no English voice", async () => {
    phoneLanguage = "de-DE";
    voices = [voice("Anna", "de-DE")];
    const { voice: v } = await load();
    const reasons: string[] = [];
    const listen = (event: Event) => reasons.push((event as CustomEvent<string>).detail);
    window.addEventListener(v.SILENT_EVENT, listen);
    v.say("Anyone there?");
    window.removeEventListener(v.SILENT_EVENT, listen);
    expect(reasons).toEqual(["no-voice"]);
    expect(uttered).toEqual([]);
  });

  it("says why it stayed silent when the phone lists no voice at all by the end of the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    voices = [];
    const { voice: v } = await load();
    const reasons: string[] = [];
    const listen = (event: Event) => reasons.push((event as CustomEvent<string>).detail);
    window.addEventListener(v.SILENT_EVENT, listen);
    v.say("Is anyone listening?");
    await vi.advanceTimersByTimeAsync(v.VOICES_WAIT_MS - 1);
    expect(reasons).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    window.removeEventListener(v.SILENT_EVENT, listen);
    expect(reasons).toEqual(["no-voice"]);
    expect(uttered).toEqual([]);
  });

  it("a later line does not restart the wait for the voice list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    voices = [];
    const { voice: v } = await load();
    const reasons: string[] = [];
    const listen = (event: Event) => reasons.push((event as CustomEvent<string>).detail);
    window.addEventListener(v.SILENT_EVENT, listen);
    v.say("First while empty.");
    await vi.advanceTimersByTimeAsync(v.VOICES_WAIT_MS - 1_000);
    v.say("Second while empty.");
    await vi.advanceTimersByTimeAsync(1_001);
    window.removeEventListener(v.SILENT_EVENT, listen);
    expect(reasons).toEqual(["no-voice"]);
  });

  it("unlocks iOS with one empty utterance, once", async () => {
    const { voice: v } = await load();
    v.unlockVoice();
    v.unlockVoice();
    expect(uttered.map((utterance) => utterance.text)).toEqual([""]);
  });

  it("unlocks on the end of a tap, once", async () => {
    const { voice: v } = await load();
    const remove = v.unlockOnTap();
    document.dispatchEvent(new Event("pointerup"));
    document.dispatchEvent(new Event("click"));
    expect(uttered.map((utterance) => utterance.text)).toEqual([""]);
    remove();
  });

  it("Test voice stops what is speaking and says the sample", async () => {
    const { voice: v } = await load();
    v.testVoice();
    expect(cancels).toBe(1);
    expect(said().map((utterance) => utterance.text)).toEqual(["Hi. This is how I sound reading your messages."]);
  });
});
