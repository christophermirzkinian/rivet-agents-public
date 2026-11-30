// The Fable build's voice: the phone's own free speech voices, Australian first and British after, and a speaker that
// says one sentence after another in the one he picked.
import { TALK_VOICE_KEY } from "../../../../src/shared/talk.js";

export interface PhoneVoice {
  voice: SpeechSynthesisVoice;
  uri: string;
  /** As the phone names it, numbered when the phone gives two voices one name. */
  name: string;
  accent: "Australian" | "British";
}

/** Android writes a voice's language as en_AU, the others as en-AU. */
const langOf = (voice: SpeechSynthesisVoice): string => voice.lang.replace("_", "-").toLowerCase();

const synth = (): SpeechSynthesis | null => (typeof speechSynthesis === "undefined" ? null : speechSynthesis);

/** The phone's Australian voices, then its British ones, each group in the phone's own order. */
export function phoneVoices(): PhoneVoice[] {
  const all = synth()?.getVoices() ?? [];
  const seen = new Map<string, number>();
  return (["en-au", "en-gb"] as const).flatMap((lang) =>
    all
      .filter((voice) => langOf(voice) === lang)
      .map((voice) => {
        const nth = (seen.get(voice.name) ?? 0) + 1;
        seen.set(voice.name, nth);
        return { voice, uri: voice.voiceURI, name: nth > 1 ? `${voice.name} ${nth}` : voice.name, accent: lang === "en-au" ? ("Australian" as const) : ("British" as const) };
      }),
  );
}

/** The pick of this page, on a phone whose storage refused it. */
let unkept: string | null = null;

function storedVoice(): string | null {
  try {
    return localStorage.getItem(TALK_VOICE_KEY) ?? unkept;
  } catch {
    return unkept;
  }
}

/** The voice he picked while the phone still has it, else the first Australian one, else the first British. */
export function pickedVoice(voices = phoneVoices()): PhoneVoice | null {
  const kept = storedVoice();
  return voices.find((voice) => voice.uri === kept) ?? voices[0] ?? null;
}

export function keepVoice(uri: string): void {
  try {
    localStorage.setItem(TALK_VOICE_KEY, uri);
    unkept = null;
  } catch {
    // A phone that keeps nothing still speaks in this voice until the page is closed.
    unkept = uri;
  }
}

/** Runs `changed` when the phone's list of voices arrives or changes (Android lists none at first). Returns its stop. */
export function onVoices(changed: () => void): () => void {
  const from = synth();
  if (!from?.addEventListener) return () => {};
  from.addEventListener("voiceschanged", changed);
  return () => from.removeEventListener("voiceschanged", changed);
}

/** What is said aloud of a line: its words without the marks a voice reads out or trips on. */
export const speakable = (text: string): string => text.replace(/[*_`#>|~]+/g, "").replace(/\s+/g, " ").trim();

/** Android's speech stops by itself part way through a long utterance, so a long line is said in clauses. */
const UTTERANCE_MAX = 220;

/** `text` in pieces a phone says whole: split after a sentence or clause mark, else between words. */
export function utterances(text: string): string[] {
  const out: string[] = [];
  let rest = speakable(text);
  while (rest.length > UTTERANCE_MAX) {
    const head = rest.slice(0, UTTERANCE_MAX);
    const mark = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "), head.lastIndexOf("; "), head.lastIndexOf(", "), head.lastIndexOf(": "));
    const space = head.lastIndexOf(" ");
    const cut = mark > 40 ? mark + 1 : space > 40 ? space : UTTERANCE_MAX;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export interface Speaker {
  /** Says `text` after what is already waiting. `started` runs as its first word is spoken, `ended` after its last. */
  say(text: string, on?: { started?(): void; ended?(): void }): void;
  /** Stops at once and forgets what was waiting: nothing of it is said, and no `ended` of it runs. */
  hush(): void;
}

/** Null on a phone that cannot speak. */
export function speaker(): Speaker | null {
  const found = synth();
  if (!found || typeof SpeechSynthesisUtterance === "undefined") return null;
  const out: SpeechSynthesis = found;
  const waiting: { text: string; started?: () => void; ended?: () => void }[] = [];
  let speaking = false;
  /** Raised by `hush`: an utterance of an older round that ends late moves nothing on. */
  let round = 0;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function next(): void {
    const item = waiting.shift();
    if (!item) {
      speaking = false;
      return;
    }
    speaking = true;
    if (!item.text) {
      item.started?.();
      item.ended?.();
      next();
      return;
    }
    const mine = round;
    const utterance = new SpeechSynthesisUtterance(item.text);
    let over = false;
    const end = (): void => {
      if (over) return;
      over = true;
      clearTimeout(watchdog);
      if (mine !== round) return;
      item.ended?.();
      next();
    };
    utterance.onend = end;
    utterance.onerror = end;
    // A phone with no Australian or British voice says nothing, never its own default voice (the owner's rule for
    // Chat's voice too): the words are on screen, and what waits moves on.
    const voice = pickedVoice();
    if (!voice) {
      item.started?.();
      end();
      return;
    }
    // A phone that never says an utterance has ended would hold the call here for good. It is cut off first, so it
    // cannot go on speaking over the listening, nor hold up what is said next.
    watchdog = setTimeout(() => {
      try {
        out.cancel();
      } catch {
        // Nothing to cancel.
      }
      end();
    }, 5000 + item.text.length * 110);
    item.started?.();
    try {
      utterance.lang = voice.voice.lang.replace("_", "-");
      utterance.voice = voice.voice;
      // Chrome on Android can be left paused by the tab going to the back, and then says nothing.
      out.resume();
      out.speak(utterance);
    } catch {
      end();
    }
  }

  return {
    say(text, on = {}) {
      const pieces = utterances(text);
      if (!pieces.length) {
        // Nothing to say is said at once, in its turn.
        waiting.push({ text: "", ...on });
      } else pieces.forEach((piece, at) => waiting.push({ text: piece, ...(at === 0 && on.started ? { started: on.started } : {}), ...(at === pieces.length - 1 && on.ended ? { ended: on.ended } : {}) }));
      if (!speaking) next();
    },
    hush() {
      round += 1;
      waiting.length = 0;
      speaking = false;
      clearTimeout(watchdog);
      try {
        out.cancel();
      } catch {
        // A phone with nothing to cancel.
      }
    },
  };
}

/**
 * A soft two-note tone, for "your turn" in a call on a phone that gives no sound of its own when it starts listening.
 * Chrome on Android plays its own, so none is added there.
 */
export function turnTone(): void {
  if (/Android/i.test(navigator.userAgent)) return;
  const Audio = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Audio) return;
  try {
    tone ??= new Audio();
    const at = tone.currentTime;
    for (const [hz, from] of [
      [660, 0],
      [880, 0.09],
    ] as const) {
      const wave = tone.createOscillator();
      const level = tone.createGain();
      wave.frequency.value = hz;
      level.gain.setValueAtTime(0.0001, at + from);
      level.gain.exponentialRampToValueAtTime(0.12, at + from + 0.02);
      level.gain.exponentialRampToValueAtTime(0.0001, at + from + 0.16);
      wave.connect(level).connect(tone.destination);
      wave.start(at + from);
      wave.stop(at + from + 0.18);
    }
  } catch {
    // No sound is no fault: the screen says whose turn it is as well.
  }
}
let tone: AudioContext | null = null;
