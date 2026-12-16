// Read-aloud in the phone's own voice (the browser's speechSynthesis), free and on the device. The messages are
// English, so it reads only in an English voice: the phone's own English, then US English, then any English.
// A phone with no English voice stays silent.

import { rivetWords } from "../../src/shared/names.js";

/** The English read-aloud uses when the phone's own language is not English or it has no voice for it. */
export const FALLBACK_LANG = "en-US";
/** Longest piece given to the phone at once: Chrome can stop a long utterance part-way. */
const PIECE_MAX = 250;
/** Lines asked for before the phone has listed its voices wait this long for the list, then are dropped. */
export const VOICES_WAIT_MS = 5_000;
/** iOS speaks only after a first utterance inside a tap. */
const TAP_EVENTS = ["pointerup", "touchend", "click"] as const;
const TEST_LINE = "Hi. This is how I sound reading your messages.";

/**
 * Chat reads new Rivet messages aloud only while this is on, and it starts off (read-aloud on
 * tap). A new key, so a phone that had the old one on starts off too.
 */
const AUTO_SPEAK_KEY = "rivet.speak.auto";

export function autoSpeak(): boolean {
  try {
    return localStorage.getItem(AUTO_SPEAK_KEY) === "1";
  } catch {
    return false;
  }
}

/** Fired on window when the read-aloud switch moves, so a mounted Chat follows Settings. */
export const AUTO_SPEAK_EVENT = "rivet:auto-speak";

export function setAutoSpeak(on: boolean): void {
  try {
    localStorage.setItem(AUTO_SPEAK_KEY, on ? "1" : "0");
  } catch {}
  window.dispatchEvent(new Event(AUTO_SPEAK_EVENT));
}

function synth(): SpeechSynthesis | null {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance === "function"
    ? window.speechSynthesis
    : null;
}

/** The browser can speak at all; whether it has an accent we use is voiceAvailable(). */
export function canSpeak(): boolean {
  return synth() !== null;
}

/** A language tag's language and region, lower case: "en_GB" and "en-gb" both give ["en", "gb"]; "en" gives ["en", ""]. */
function langParts(lang: string): [string, string] {
  const [language = "", region = ""] = lang.replace(/_/g, "-").toLowerCase().split("-");
  return [language, region];
}

/** `voice` is in `lang`: the same language, and the same region unless `lang` names none. */
function speaks(voice: SpeechSynthesisVoice, lang: string): boolean {
  const [language, region] = langParts(lang);
  const [voiceLanguage, voiceRegion] = langParts(voice.lang);
  return voiceLanguage === language && (!region || voiceRegion === region);
}

/**
 * The languages read-aloud may use, best first. The messages are English, so: the phone's own (navigator.language)
 * when that is English, then FALLBACK_LANG, then any English.
 */
export function voiceLangs(): string[] {
  const own = typeof navigator === "undefined" ? "" : navigator.language || "";
  return [...(langParts(own)[0] === "en" ? [own] : []), FALLBACK_LANG, "en"];
}

/** The voice read-aloud uses: the first language in voiceLangs() the phone has, its on-device voice before a network one. */
export function pickVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  for (const lang of voiceLangs()) {
    const matches = voices.filter((voice) => speaks(voice, lang));
    const pick = matches.find((voice) => voice.localService) ?? matches[0];
    if (pick) return pick;
  }
  return null;
}

/** The phone has an English voice. Until its list arrives this says no, and VOICES_EVENT follows. */
export function voiceAvailable(): boolean {
  const s = synth();
  if (!s) return false;
  watchVoices(s);
  return pickVoice(s.getVoices()) !== null;
}

/** Fired on window when the phone's list of voices changes, so Settings can say whether there is one. */
export const VOICES_EVENT = "rivet:voices";

/**
 * Why read-aloud said nothing: `tap`, the browser refused a line made before any tap on the page (Android Chrome's
 * `not-allowed`); `no-voice`, the phone lists no English voice.
 */
export type Silence = "tap" | "no-voice";
/** Fired on window, its detail a Silence, each time a line goes unsaid for one of those reasons. */
export const SILENT_EVENT = "rivet:voice-silent";
/** A line refused for want of a tap is said on the next tap within this long; after that it is stale and dropped. */
export const HELD_MS = 2 * 60_000;

function silent(reason: Silence): void {
  window.dispatchEvent(new CustomEvent<Silence>(SILENT_EVENT, { detail: reason }));
}

/** A line as say() took it: `at` when it was asked for, `seq` its place in the order lines were asked for. */
type Line = { text: string; at: number; seq: number };
let watching = false;
let waiting: Line[] = [];
/** Runs from the first line that finds no voice list; later lines wait on the same clock. 0 when none is set. */
let waitTimer = 0;
let asked = 0;
/** Moved by stopVoice, so a refusal that lands after it holds nothing. */
let era = 0;
/** The newest line the browser refused before a tap; an older one never replaces it, and none is queued. */
let held: Line | null = null;
/** The newest line ever held: an older one refused later, even after that one was said, is never held. */
let newest = 0;
let disarmHeld: (() => void) | null = null;

/** Keeps `line` for the next tap, which unlocks the voice and says it if it is still fresh. */
function hold(line: Line): void {
  if (line.seq < newest) return;
  newest = line.seq;
  held = line;
  unlocked = false;
  disarmHeld ??= unlockOnTap(() => {
    disarmHeld = null;
    const kept = held;
    held = null;
    if (kept && Date.now() - kept.at <= HELD_MS) speak(kept);
  });
  silent("tap");
}

/** Chrome lists its voices a moment after the page loads: lines asked for before then speak once it has. */
function watchVoices(s: SpeechSynthesis): void {
  if (watching) return;
  watching = true;
  s.addEventListener("voiceschanged", () => {
    window.dispatchEvent(new Event(VOICES_EVENT));
    if (!waiting.length || s.getVoices().length === 0) return;
    const lines = waiting;
    waiting = [];
    window.clearTimeout(waitTimer);
    waitTimer = 0;
    for (const line of lines) speak(line);
  });
}

/** Keeps `line` until the phone lists its voices, up to VOICES_WAIT_MS from the first line kept; then all are dropped. */
function wait(line: Line): void {
  waiting.push(line);
  if (waitTimer) return;
  waitTimer = window.setTimeout(() => {
    waitTimer = 0;
    waiting = [];
    silent("no-voice");
  }, VOICES_WAIT_MS);
}

/** Phone-sized pieces, cut at a sentence end or a space where there is one. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > PIECE_MAX) {
    const head = rest.slice(0, PIECE_MAX);
    const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
    const cut = sentence > 0 ? sentence + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : PIECE_MAX;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Queues `text` in the phone's voice. With no English voice it is skipped, and SILENT_EVENT says so; a line the
 * browser refuses before any tap is held for the next tap (hold).
 */
export function say(said: string): void {
  const text = rivetWords(said);
  const s = synth();
  if (!s || !text.trim()) return;
  watchVoices(s);
  speak({ text, at: Date.now(), seq: (asked += 1) });
}

function speak(line: Line): void {
  const s = synth();
  if (!s) return;
  const voices = s.getVoices();
  if (voices.length === 0) return wait(line);
  const voice = pickVoice(voices);
  if (!voice) return silent("no-voice");
  const since = era;
  let refused = false;
  for (const piece of pieces(line.text)) {
    const utterance = new SpeechSynthesisUtterance(piece);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    // Refused before any tap: the whole line waits for the next one, keeping when it was asked for. Any other failure,
    // or a refusal after stopVoice, is skipped; nothing is shown.
    utterance.onerror = (event) => {
      if (refused || event?.error !== "not-allowed" || era !== since) return;
      refused = true;
      hold(line);
    };
    try {
      s.speak(utterance);
    } catch {
      return;
    }
  }
}

export function stopVoice(): void {
  waiting = [];
  era += 1;
  held = null;
  disarmHeld?.();
  disarmHeld = null;
  window.clearTimeout(waitTimer);
  waitTimer = 0;
  synth()?.cancel();
}

let unlocked = false;

/** iOS speaks only after an utterance made inside a tap: call from a tap handler. Elsewhere it does no harm. */
export function unlockVoice(): void {
  const s = synth();
  if (!s || unlocked) return;
  unlocked = true;
  watchVoices(s);
  try {
    s.speak(new SpeechSynthesisUtterance(""));
  } catch {}
}

/** Unlocks on the next tap, then runs `then` inside it. Returns the remover. */
export function unlockOnTap(then?: () => void): () => void {
  const remove = () => {
    for (const type of TAP_EVENTS) document.removeEventListener(type, tap, true);
  };
  const tap = () => {
    remove();
    unlockVoice();
    then?.();
  };
  for (const type of TAP_EVENTS) document.addEventListener(type, tap, true);
  return remove;
}

export function testVoice(): void {
  stopVoice();
  unlockVoice();
  say(TEST_LINE);
}
