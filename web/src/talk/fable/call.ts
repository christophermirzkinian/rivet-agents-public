// The Fable build's hands-free call: it listens, sends what it heard, says each sentence of the answer as it lands, then
// listens again. The mic is never open while the phone speaks, so the call cannot hear itself; he cuts in with a tap.
import type { TalkLine } from "../../../../src/shared/talk.js";
import { speakable, turnTone, type Speaker } from "./voice.js";

export type CallState = "listening" | "thinking" | "speaking";

export interface CallView {
  state: CallState;
  /** The words on screen: his, as the phone hears them, or the sentence being spoken. */
  words: string;
  /** Whose words they are. */
  who: "you" | "rivet";
}

/** What the phone's listening gives: Chrome's SpeechRecognition, under either of its names. */
interface Ear {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  start(): void;
  abort(): void;
}

export function earOf(): (new () => Ear) | null {
  const scope = globalThis as { SpeechRecognition?: new () => Ear; webkitSpeechRecognition?: new () => Ear };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** The sentences of an answer that are whole: the server shows a streaming answer one whole line at a time. */
export const sentences = (text: string): string[] =>
  text
    .split("\n")
    .map(speakable)
    .filter(Boolean);

/** Longer than the Mac gives a turn (TURN_MS in bridge/lib/talk/fable.mjs), so its own answer always gets here first. */
export const ANSWER_WAIT_MS = 135_000;
const NO_ANSWER = "No answer came. Say it again.";
/** A phone whose listening ends this soon after it starts, this many times running, is not listening at all. */
const DEAD_EAR_MS = 1200;
const DEAD_EAR_TRIES = 6;

export const CALL_STOPPED = {
  blocked: "The microphone is blocked for this site",
  offline: "Listening needs a connection",
  deaf: "This phone stopped listening",
} as const;

export interface CallDeps {
  speaker: Speaker;
  /** Sends what he said. Resolves to his line's id, `wrap` when the words asked for the wrap, or null when it was not sent. */
  send(text: string): Promise<{ line: string; wrap: boolean } | null>;
  show(view: CallView): void;
  /** The call ended by itself: `wrap` when he said the words for it, else `why`, words to show. */
  ended(end: { wrap: boolean; why?: string }): void;
}

export interface Call {
  /** A row of Rivet's from the stream. */
  heard(line: TalkLine): void;
  /** He tapped while Rivet was thinking or speaking: stop and listen. */
  cutIn(): void;
  /** The page came back to the front. */
  woke(): void;
  stop(): void;
}

export function startCall(deps: CallDeps): Call | null {
  const EarClass = earOf();
  if (!EarClass) return null;
  let on = true;
  let state: CallState = "listening";
  let ear: Ear | null = null;
  let deadTries = 0;
  /** The line of his being answered, and how many sentences of its answer are said or waiting to be. */
  let awaiting: string | null = null;
  /** Counts what he has said, so a send that comes back after a cut-in is not taken for the newest. */
  let turn = 0;
  let taken = 0;
  let unsaid = 0;
  let answerDone = false;
  let wait: ReturnType<typeof setTimeout> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  /** Rivet's newest row for each line of his, kept so an answer that beats the send's own reply is not missed. */
  const rows = new Map<string, TalkLine>();

  function deafen(): void {
    const old = ear;
    ear = null;
    if (!old) return;
    old.onresult = old.onend = old.onerror = null;
    try {
      old.abort();
    } catch {
      // Already stopped.
    }
  }

  function quit(end: { wrap: boolean; why?: string }): void {
    if (!on) return;
    stop();
    deps.ended(end);
  }

  function listen(): void {
    if (!on) return;
    clearTimeout(wait);
    clearTimeout(again);
    deafen();
    awaiting = null;
    turn += 1;
    state = "listening";
    deps.show({ state, words: "", who: "you" });
    const mine = new EarClass!();
    ear = mine;
    mine.lang = "en-AU";
    mine.continuous = false;
    mine.interimResults = true;
    const startedAt = Date.now();
    mine.onresult = (event) => {
      if (ear !== mine) return;
      let sure = "";
      let all = "";
      for (let i = 0; i < event.results.length; i += 1) {
        const said = event.results[i]?.[0]?.transcript ?? "";
        all += said;
        if (event.results[i]?.isFinal) sure += said;
      }
      deadTries = 0;
      if (sure.trim()) said(sure.trim());
      else deps.show({ state, words: all.trim(), who: "you" });
    };
    mine.onerror = (event) => {
      if (ear !== mine) return;
      if (event.error === "not-allowed" || event.error === "service-not-allowed" || event.error === "audio-capture") quit({ wrap: false, why: CALL_STOPPED.blocked });
      else if (event.error === "network") quit({ wrap: false, why: CALL_STOPPED.offline });
      // Silence and an abort end the listening too: `onend` starts it again.
    };
    mine.onend = () => {
      if (ear !== mine) return;
      ear = null;
      // Android ends its listening after a few seconds of silence: start again, and keep the call.
      deadTries = Date.now() - startedAt < DEAD_EAR_MS ? deadTries + 1 : 0;
      if (deadTries >= DEAD_EAR_TRIES) quit({ wrap: false, why: CALL_STOPPED.deaf });
      else again = setTimeout(listen, 250);
    };
    try {
      mine.start();
      turnTone();
    } catch {
      ear = null;
      quit({ wrap: false, why: CALL_STOPPED.deaf });
    }
  }

  function said(text: string): void {
    deafen();
    state = "thinking";
    deps.show({ state, words: text, who: "you" });
    taken = 0;
    unsaid = 0;
    answerDone = false;
    const mine = (turn += 1);
    void deps.send(text).then((sent) => {
      // A cut-in since then made this line one the call no longer waits on: its answer is shown, not spoken.
      if (!on || mine !== turn || state !== "thinking") return;
      if (!sent) return quit({ wrap: false });
      if (sent.wrap) return quit({ wrap: true });
      awaiting = sent.line;
      expect();
      const row = rows.get(sent.line);
      if (row) speak(row);
    });
  }

  /** Waits for more of the answer, and goes back to listening when none comes: the call never ends up deaf and silent. */
  function expect(): void {
    clearTimeout(wait);
    const line = awaiting;
    wait = setTimeout(() => {
      if (!on || awaiting !== line || answerDone) return;
      if (unsaid > 0) return expect();
      const none = taken === 0;
      listen();
      // Shown, never spoken over an open mic.
      if (none) deps.show({ state: "listening", words: NO_ANSWER, who: "rivet" });
    }, ANSWER_WAIT_MS);
  }

  function speak(row: TalkLine): void {
    const whole = sentences(row.text);
    // Counted, never compared: a row the server masked reads differently, and what was said is not said again.
    const fresh = whole.slice(taken);
    taken = Math.max(taken, whole.length);
    if (row.state === "done") answerDone = true;
    if (answerDone) clearTimeout(wait);
    else if (fresh.length) expect();
    for (const sentence of fresh) {
      unsaid += 1;
      const line = awaiting;
      deps.speaker.say(sentence, {
        started: () => {
          if (!on || awaiting !== line) return;
          state = "speaking";
          deps.show({ state, words: sentence, who: "rivet" });
        },
        ended: () => {
          if (!on || awaiting !== line) return;
          unsaid -= 1;
          if (unsaid === 0 && answerDone) listen();
        },
      });
    }
    if (answerDone && unsaid === 0) listen();
  }

  function stop(): void {
    on = false;
    clearTimeout(wait);
    clearTimeout(again);
    deafen();
    deps.speaker.hush();
  }

  listen();
  return {
    heard(line) {
      if (!on || line.who !== "rivet" || !line.answers) return;
      rows.set(line.answers, line);
      if (line.answers === awaiting) speak(line);
    },
    cutIn() {
      if (!on || state === "listening") return;
      deps.speaker.hush();
      listen();
    },
    woke() {
      // A phone that was locked or in another app stops listening without a word.
      if (on && state === "listening" && !ear) listen();
    },
    stop,
  };
}
