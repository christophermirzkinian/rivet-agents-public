// The Opus build of Talk (../index.ts; test/talk-contract.ts is what it must do). A Talk pill sits over the foot of
// Chat; it opens a sheet over Chat (which it never touches) with the talk, a box to type in, the phone's own voices and
// Call, a hands-free loop: the phone listens, sends what it heard, says each line of Rivet's answer as it comes in the
// voice he picked, then listens again. End asks for the wrap, and the card shows when the server has one.
import "./talk.css";

import { TALK_ASK, TALK_NOT_NOW, TALK_OFFLINE, TALK_USE, TALK_VOICE_KEY, type Talk, type TalkAnswer, type TalkCard, type TalkLine } from "../../../../src/shared/talk.js";
import { answerTalkCard, getTalk, sendTalkLine, startTalk, talkState, talkStream, wrapTalk } from "../api.js";
import type { TalkDeps, TalkUnmount } from "../index.js";

/** The accents Talk speaks in, best first (DECISIONS 2026-10-16: Australian, then British, never any other). */
const VOICE_LANGS = ["en-AU", "en-GB"] as const;
/**
 * A call that heard nothing new of the answer for this long listens again, and that answer is no longer said. A little
 * longer than the Mac's own turn limit (bridge/lib/talk/opus.mjs TURN_MS, 120 s): a turn that also waited on a cold
 * start can still land after it, and is then shown, not said.
 */
const ANSWER_WAIT_MS = 130_000;
/** How long a first word waits for the phone to list its voices. */
const VOICES_WAIT_MS = 1_500;
/** Recognition errors from the microphone itself; any other but a silence or an abort ends the call too. */
const EAR_FATAL = new Set(["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"]);
/** How long a stream the browser gave up on waits before it is opened again, doubling to the most, for so many tries. */
const STREAM_REOPEN_MS = 3_000;
const STREAM_REOPEN_MAX_MS = 60_000;
const STREAM_REOPEN_TRIES = 6;
/** Chrome can stop a long utterance part-way with no end event (as web/src/voice.ts PIECE_MAX): pieces stay short. */
const PIECE_MAX = 250;
/** A piece not done this long after it began speaking is taken as done, so a call never sits on "Speaking…". */
const pieceWaitMs = (text: string) => 5_000 + text.length * 150;

/** `text` in pieces of at most PIECE_MAX, cut at a sentence or a word (as web/src/voice.ts pieces). */
function speechPieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > PIECE_MAX) {
    const head = rest.slice(0, PIECE_MAX);
    const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
    const space = head.lastIndexOf(" ");
    const cut = sentence > 0 ? sentence + 1 : space > 0 ? space : PIECE_MAX;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * The lines of a row the call can say: each finished line (a done row's last one too), blank ones left out. Speech
 * counts lines, not characters, because the server's mask rewrites the whole answer (a secret, indents) but keeps its
 * lines: what is new after a mask is the lines past the count already said, never a repeat of ones said before.
 */
export function speechLines(text: string, done: boolean): string[] {
  const parts = text.split("\n");
  if (!done) parts.pop();
  return parts.filter((part) => part.trim());
}

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
  start(): void;
  abort(): void;
}

type CallState = "off" | "listening" | "sending" | "speaking";

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string, use?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  if (use) node.dataset.use = use;
  if (node instanceof HTMLButtonElement) node.type = "button";
  return node;
};

/** The phone's Australian voices, then its British ones, each in the phone's own order. */
export function talkVoices(): SpeechSynthesisVoice[] {
  const all = typeof speechSynthesis === "undefined" ? [] : speechSynthesis.getVoices();
  const accent = (voice: SpeechSynthesisVoice) => VOICE_LANGS.findIndex((lang) => voice.lang.replace("_", "-").toLowerCase() === lang.toLowerCase());
  return VOICE_LANGS.flatMap((_, i) => all.filter((voice) => accent(voice) === i));
}

const pickedVoice = (): string | null => {
  try {
    return localStorage.getItem(TALK_VOICE_KEY);
  } catch {
    return null;
  }
};

/** The voice to speak in: his pick while the phone has it, else its first Australian or British one. */
const voiceToUse = (): SpeechSynthesisVoice | null => {
  const voices = talkVoices();
  return voices.find((voice) => voice.voiceURI === pickedVoice()) ?? voices[0] ?? null;
};

const newId = () => crypto.randomUUID();

/** iPhone and iPad, the iPad's desktop-mode Safari included (it says Macintosh, with a touch screen). */
const onIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export function mount(host: HTMLElement, _deps: TalkDeps): TalkUnmount {
  let talk: Talk | null = null;
  let starting: Promise<Talk> | null = null;
  let closeStream: (() => void) | null = null;
  let reopen: ReturnType<typeof setTimeout> | undefined;
  let reopenTries = 0;
  /** The talk whose stream was given up on, opened again when the app comes back to the front. */
  let streamDead: string | null = null;
  /** Counts each change to the talk row or its card (from the stream or an answer), so an older snapshot never undoes it. */
  let streamSeq = 0;
  /** The talk the stream's tries count for. */
  let streamFor: string | null = null;
  /** The pieces of the call's speech, said one after another, so each one's watchdog counts from when it is spoken. */
  let speechChain: Promise<void> = Promise.resolve();
  let gone = false;
  const lines = new Map<string, TalkLine>();
  /** How many of each Rivet row's speech lines (`speechLines`) the call has said or queued; it only goes up. */
  const said = new Map<string, number>();
  /** When the stream last sent each line (a tick of `lineTick`), so a snapshot asked for before then never replaces it. */
  const lineHeard = new Map<string, number>();
  let lineTick = 0;
  let call: CallState = "off";
  let ear: Recognition | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  /** Rivet's line the call is waiting on, by the id of his line it answers. */
  let awaiting: string | null = null;
  /** His lines whose answer the call stopped waiting on: what comes of them later is shown, not said. */
  const givenUp = new Set<string>();
  let speaking = 0;
  /** Bumped when a call stops: speech queued before then finishes without touching the call. */
  let speechRun = 0;
  const utterances = new Set<SpeechSynthesisUtterance>();
  let resuming: Promise<void> | null = null;

  const open = el("button", "talk-open", "Talk", TALK_USE.open);
  open.setAttribute("aria-label", "Talk it through");
  const pane = el("section", "talk-pane", undefined, TALK_USE.pane);
  pane.hidden = true;
  pane.setAttribute("aria-label", "Talk");

  const head = el("div", "talk-head");
  const title = el("h2", "talk-title", "Talk");
  const voiceButton = el("button", "talk-chip", "Voice", TALK_USE.voice);
  const close = el("button", "talk-chip", "Close");
  head.append(title, voiceButton, close);

  const voiceList = el("div", "talk-voices");
  voiceList.hidden = true;
  voiceList.setAttribute("role", "group");
  voiceList.setAttribute("aria-label", "Voice");

  const list = el("div", "talk-lines");
  list.setAttribute("aria-live", "polite");
  /** Holds the offline words only while there are some: the notice is not on the page otherwise. */
  const offlineSlot = el("div", "talk-offline-slot");
  const cardSlot = el("div", "talk-card-slot");

  const callBar = el("div", "talk-callbar");
  const callStatus = el("p", "talk-call-status");
  const callEnd = el("button", "talk-end", "End and wrap up", TALK_USE.callEnd);
  callBar.append(callStatus, callEnd);
  callBar.hidden = true;

  const foot = el("div", "talk-foot");
  const input = el("textarea", "talk-input", undefined, TALK_USE.input);
  input.rows = 1;
  input.placeholder = "Say it here";
  input.setAttribute("aria-label", "Your line");
  const send = el("button", "talk-send", "Send", TALK_USE.send);
  const actions = el("div", "talk-actions");
  const callButton = el("button", "talk-call", "Call", TALK_USE.call);
  const wrap = el("button", "talk-wrap", "Wrap up", TALK_USE.wrap);
  actions.append(callButton, wrap);
  foot.append(input, send);

  pane.append(head, voiceList, list, offlineSlot, cardSlot, callBar, actions, foot);
  host.append(open, pane);

  const showOffline = (words: string | null) => {
    offlineSlot.replaceChildren(...(words ? [el("p", "talk-offline", words, TALK_USE.offline)] : []));
  };

  // ---- the talk on screen ----

  const lineRow = (line: TalkLine) => {
    let row = [...list.children].find((child) => (child as HTMLElement).dataset.line === line.id) as HTMLElement | undefined;
    if (!row) {
      row = el("p", `talk-line talk-${line.who}`, undefined, TALK_USE.line);
      row.dataset.line = line.id;
      row.dataset.who = line.who;
      list.append(row);
    }
    row.textContent = line.text;
    row.classList.toggle("talk-streaming", line.state === "streaming");
    row.classList.toggle("talk-unsent", line.unsent === true);
    list.scrollTop = list.scrollHeight;
  };

  /**
   * One row as it now stands. The stream sends rows in order, and each replaces the held one: a shorter row that is not
   * its start is the server masking a secret. Only a row from a snapshot (`askedAt`, the tick it was asked for at) can
   * be older: it never replaces a row the stream sent since, nor a done row with a streaming one.
   */
  const heardLine = (line: TalkLine, askedAt?: number) => {
    if (talk && line.talk !== talk.id) return;
    const known = lines.get(line.id);
    if (known && known.state === "done" && line.state === "streaming") return;
    if (askedAt === undefined) lineHeard.set(line.id, ++lineTick);
    else if ((lineHeard.get(line.id) ?? 0) > askedAt) return;
    lines.set(line.id, line);
    lineRow(line);
    if (line.who === "rivet") speakNew(line);
  };

  const renderCard = (card: TalkCard | null) => {
    cardSlot.replaceChildren();
    wrap.hidden = false;
    if (!card || !talk) return;
    const box = el("div", "talk-card", undefined, TALK_USE.card);
    box.append(el("p", "talk-card-title", card.title));
    if (card.points.length) {
      const points = el("ul", "talk-card-points");
      for (const point of card.points) points.append(el("li", "", point));
      box.append(points);
    }
    if (card.state === "offered") {
      const row = el("div", "talk-card-buttons");
      const answer = (choice: TalkAnswer) => () => void answerCard(card, choice);
      const ask = el("button", "talk-card-ask", TALK_ASK, TALK_USE.cardAsk);
      const notNow = el("button", "talk-card-not-now", TALK_NOT_NOW, TALK_USE.cardNotNow);
      ask.addEventListener("click", answer("ask"));
      notNow.addEventListener("click", answer("not-now"));
      row.append(ask, notNow);
      box.append(row);
    } else box.append(el("p", "talk-card-state", card.state === "asked" ? "Made it an ask" : "Not now"));
    cardSlot.append(box);
    // A card offered is the wrap: Wrap up again is no choice while it waits on his answer.
    wrap.hidden = card.state === "offered";
  };

  const answerCard = async (card: TalkCard, choice: TalkAnswer) => {
    if (!talk) return;
    for (const button of cardSlot.querySelectorAll("button")) button.disabled = true;
    try {
      const { card: answered } = await answerTalkCard(talk.id, newId(), card.id, choice);
      streamSeq += 1;
      renderCard(answered);
    } catch {
      for (const button of cardSlot.querySelectorAll("button")) button.disabled = false;
    }
  };

  const listen = (id: string) => {
    clearTimeout(reopen);
    reopen = undefined;
    closeStream?.();
    streamDead = null;
    // A new talk's stream starts with all its tries, whatever the last talk's used.
    if (id !== streamFor) reopenTries = 0;
    streamFor = id;
    closeStream = talkStream(id, {
      // A reconnect sends no snapshot: what was said while it was down comes from the talk itself.
      open: () => {
        reopenTries = 0;
        void catchUp();
      },
      // A stream the browser gave up on (a deploy's 502) is opened again, or no answer would arrive: backing off, and
      // never for an ended talk. One refused that long (a lapsed sign-in, Talk switched off) waits for the app to come
      // back to the front.
      closed: () => {
        clearTimeout(reopen);
        if (gone || talk?.id !== id || talk.endedAt) return;
        if (reopenTries >= STREAM_REOPEN_TRIES) {
          streamDead = id;
          return;
        }
        reopen = setTimeout(() => !gone && talk?.id === id && listen(id), Math.min(STREAM_REOPEN_MAX_MS, STREAM_REOPEN_MS * 2 ** reopenTries++));
      },
      line: heardLine,
      card: (card) => {
        streamSeq += 1;
        renderCard(card);
      },
      talk: (next) => {
        if (next.id !== talk?.id) return;
        streamSeq += 1;
        talk = next;
        if (next.card) renderCard(next.card);
      },
    });
  };

  /** A stream given up on is opened again (with all its tries) whenever he uses the talk. True when it was. */
  const revive = (): boolean => {
    // A stream still backing off (up to a minute) opens now too, so his answer is not late.
    if (!talk || (streamDead !== talk.id && !(reopen !== undefined && streamFor === talk.id))) return false;
    reopenTries = 0;
    listen(talk.id);
    return true;
  };

  /** The open talk of this build, or a new one, once. */
  const ensureTalk = async (): Promise<Talk> => {
    // An open talk still loading is the one to send to, not a new one.
    if (resuming) await resuming;
    if (talk && !talk.endedAt) return talk;
    starting ??= (async () => {
      const made = (await startTalk(newId())).talk;
      if (gone) return made;
      talk = made;
      lines.clear();
      list.replaceChildren();
      renderCard(null);
      listen(made.id);
      return made;
    })().finally(() => (starting = null));
    return starting;
  };

  /** On open: the newest open talk, its lines and its stream, if there is one. */
  const resume = () => {
    if (talk || resuming || starting) return;
    resuming = loadOpen().finally(() => (resuming = null));
  };

  /** What the stream sent while the phone was away (locked, or another app): the talk as the server has it now. */
  // One at a time (unlock fires visibility, online and the stream's open together), so an older snapshot never lands
  // after a newer one; one asked for meanwhile runs once more after it.
  let catching: Promise<void> | null = null;
  let catchAgain = false;
  const catchUp = async (): Promise<void> => {
    if (catching) {
      catchAgain = true;
      return catching;
    }
    catching = (async () => {
      do {
        catchAgain = false;
        await catchUpOnce();
      } while (catchAgain && !gone);
    })();
    try {
      await catching;
    } finally {
      catching = null;
    }
  };
  const catchUpOnce = async () => {
    if (!talk || gone) return;
    const seq = streamSeq;
    const askedAt = lineTick;
    try {
      const page = await getTalk(talk.id);
      if (gone || page.talk.id !== talk.id) return;
      // Each line, the talk and its card only where the stream sent nothing newer while this was asked for.
      for (const line of page.lines) heardLine(line, askedAt);
      if (seq !== streamSeq) return;
      talk = page.talk;
      renderCard(page.talk.card);
    } catch {}
  };

  const loadOpen = async () => {
    try {
      const state = await talkState();
      const open = state.talks.find((one) => !one.endedAt && one.build === _deps.build);
      if (!open || gone || talk) return;
      talk = open;
      const page = await getTalk(open.id);
      if (gone) return;
      for (const line of page.lines) {
        lines.set(line.id, line);
        lineRow(line);
        if (line.who === "rivet") said.set(line.id, speechLines(line.text, true).length);
      }
      renderCard(page.talk.card);
      listen(open.id);
    } catch {}
  };

  const sendLine = async (text: string) => {
    const words = text.trim();
    if (!words) return;
    showOffline(null);
    try {
      const current = await ensureTalk();
      revive();
      const sent = await sendTalkLine(current.id, newId(), words);
      if (gone) return;
      heardLine(sent.line);
      showOffline(sent.offline ?? null);
      if (call !== "off") {
        if (sent.offline || sent.wrap) hearAgain();
        else awaitAnswer(sent.line.id);
      }
    } catch (err) {
      showOffline(err instanceof Error && err.message ? err.message : TALK_OFFLINE);
      if (call !== "off") hearAgain();
    }
  };

  const askWrap = async () => {
    try {
      const current = await ensureTalk();
      // The card comes over the stream.
      revive();
      await wrapTalk(current.id);
      showOffline(null);
    } catch (err) {
      showOffline(err instanceof Error && err.message ? err.message : TALK_OFFLINE);
    }
  };

  // ---- voices ----

  /** The Voice chip names the voice in use ("Voice: Lee"), so the pick shows with the list closed. */
  const showVoice = () => {
    const name = voiceToUse()?.name.split(/[\s(]/)[0];
    voiceButton.textContent = name ? `Voice: ${name}` : "Voice";
    voiceButton.setAttribute("aria-expanded", String(!voiceList.hidden));
  };

  const renderVoices = () => {
    showVoice();
    voiceList.replaceChildren();
    const voices = talkVoices();
    if (!voices.length) {
      voiceList.append(el("p", "talk-muted", "This phone has no Australian or British voice."));
      return;
    }
    const current = voiceToUse()?.voiceURI ?? null;
    for (const voice of voices) {
      const choice = el("button", "talk-voice", `${voice.name} · ${voice.lang.endsWith("AU") ? "Australian" : "British"}`, TALK_USE.voicePick);
      choice.dataset.voice = voice.voiceURI;
      choice.setAttribute("aria-pressed", String(voice.voiceURI === current));
      choice.addEventListener("click", () => {
        try {
          localStorage.setItem(TALK_VOICE_KEY, voice.voiceURI);
        } catch {}
        for (const other of voiceList.querySelectorAll<HTMLElement>("[data-voice]")) other.setAttribute("aria-pressed", String(other === choice));
        showVoice();
        speechSynthesis.cancel();
        say("This is how I sound.");
      });
      voiceList.append(choice);
    }
  };

  /** Resolves once the phone has listed its voices, or after VOICES_WAIT_MS (Chrome lists them late, after load). */
  const voicesReady = (): Promise<void> => {
    if (typeof speechSynthesis === "undefined" || speechSynthesis.getVoices().length) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        speechSynthesis.removeEventListener?.("voiceschanged", done);
        resolve();
      };
      const timer = setTimeout(done, VOICES_WAIT_MS);
      speechSynthesis.addEventListener?.("voiceschanged", done);
    });
  };

  /**
   * Says `text` in his Australian or British voice, never the phone's default one: with no such voice it says nothing
   * and the words stay on screen. `onDone` runs once, when it is said or could not be.
   */
  const say = (text: string, onDone?: () => void) => {
    let finished = false;
    // Held until it ends: Chrome can drop an utterance nothing refers to, and its onend never fires.
    let utterance: SpeechSynthesisUtterance | null = null;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      if (utterance) utterances.delete(utterance);
      onDone?.();
    };
    if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return finish();
    const run = speechRun;
    void voicesReady().then(() => {
      // A call ended (or ended and began again) while this waited on the voices: it is not said.
      if (run !== speechRun) return finish();
      const voice = voiceToUse();
      if (!voice || gone) {
        if (!voice && call !== "off") showOffline("This phone has no Australian or British voice, so the answer is on screen only.");
        return finish();
      }
      utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.onend = finish;
      utterance.onerror = finish;
      utterances.add(utterance);
      // Its end can still be lost (iOS pausing speech on a lock, a stop part-way): the call goes on all the same.
      watchdog = setTimeout(finish, pieceWaitMs(text));
      try {
        speechSynthesis.speak(utterance);
      } catch {
        finish();
      }
      // A phone that throws making the utterance (an odd WebView) still ends the piece, so the call goes on.
    }).catch(finish);
  };

  // ---- the call ----

  const RecognitionClass = (): (new () => Recognition) | null => {
    const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
    return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
  };

  const setCall = (state: CallState, words: string) => {
    call = state;
    callStatus.textContent = words;
    pane.dataset.call = state;
  };

  const stopEar = () => {
    const was = ear;
    ear = null;
    if (was) {
      was.onend = null;
      was.onresult = null;
      was.onerror = null;
      try {
        was.abort();
      } catch {}
    }
  };

  const hear = () => {
    if (call === "off" || gone) return;
    const Kind = RecognitionClass();
    if (!Kind) {
      stopCall();
      showOffline("This phone cannot listen. Type instead.");
      return;
    }
    stopEar();
    const next = new Kind();
    next.lang = voiceToUse()?.lang ?? "en-AU";
    next.continuous = false;
    next.interimResults = false;
    let heard = false;
    next.onresult = (event) => {
      let text = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result?.isFinal) text += result[0]?.transcript ?? "";
      }
      if (!text.trim()) return;
      heard = true;
      stopEar();
      setCall("sending", "Thinking…");
      void sendLine(text);
    };
    // The phone stops listening after a silence: listen again while the call is on.
    next.onend = () => {
      if (ear !== next) return;
      ear = null;
      if (!heard && call === "listening") setTimeout(hear, 250);
    };
    // As dictation does: only a silence or an abort listens again. Anything else (a denied microphone, no connection
    // for the phone's recogniser) would only fail again, so the call ends and he can type.
    next.onerror = (event) => {
      const code = (event as { error?: string } | null)?.error ?? "";
      if (ear !== next || code === "no-speech" || code === "aborted") return;
      stopCall();
      showOffline(
        EAR_FATAL.has(code)
          ? "Talk cannot use the microphone. Allow it for this site, or type instead."
          : "Talk stopped listening. Check the connection and tap Call again, or type instead.",
      );
    };
    ear = next;
    setCall("listening", "Listening…");
    try {
      next.start();
    } catch {
      setTimeout(hear, 500);
    }
  };

  const hearAgain = () => {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
    awaiting = null;
    if (call !== "off") hear();
  };

  /** (Re)starts the wait on the answer to `lineId`: with nothing new for ANSWER_WAIT_MS, it is given up and he is heard again. */
  const armWait = (lineId: string) => {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = setTimeout(() => {
      // Still saying what came: the wait is for a stalled answer, so it starts again rather than open the mic over it.
      if (speaking > 0) return armWait(lineId);
      givenUp.add(lineId);
      hearAgain();
    }, ANSWER_WAIT_MS);
  };

  const awaitAnswer = (lineId: string) => {
    awaiting = lineId;
    armWait(lineId);
    // An answer already in (a fast stream) is said now.
    for (const line of lines.values()) if (line.who === "rivet" && line.answers === lineId) speakNew(line);
  };

  /** Says the part of Rivet's line not yet said, one line at a time, then listens again once the answer is done. */
  const speakNew = (line: TalkLine) => {
    if (call === "off") return;
    // Only the answer the call waits on is said, never one it gave up on. An answer that streams in before its wait
    // starts is left unsaid here: awaitAnswer says it.
    const all = speechLines(line.text, line.state === "done");
    const from = said.get(line.id) ?? 0;
    if (line.answers && givenUp.has(line.answers)) {
      said.set(line.id, Math.max(from, all.length));
      return;
    }
    if (!line.answers || line.answers !== awaiting) return;
    // An older row than one already said (fewer lines) adds nothing; past the count is new.
    said.set(line.id, Math.max(from, all.length));
    const pieces = all.slice(from).flatMap(speechPieces);
    if (pieces.length) setCall("speaking", "Speaking…");
    // Each new piece of a streaming answer restarts the wait; a done answer needs none.
    if (line.state === "done") {
      if (waitTimer) clearTimeout(waitTimer);
      waitTimer = null;
    } else if (pieces.length) armWait(line.answers);
    const run = speechRun;
    for (const piece of pieces) {
      speaking += 1;
      speechChain = speechChain
        .then(
          () =>
            new Promise<void>((next) => {
              if (run !== speechRun) return next();
              let ended = false;
              const done = () => {
                if (ended) return;
                ended = true;
                next();
                if (run !== speechRun) return;
                speaking -= 1;
                afterSpeech(line.id);
              };
              // A piece the server has masked since it was queued is never said.
              if (!(lines.get(line.id)?.text ?? "").includes(piece)) return done();
              try {
                say(piece, done);
              } catch {
                done();
              }
            }),
        )
        .catch(() => {});
    }
    if (!pieces.length) afterSpeech(line.id);
  };

  const afterSpeech = (id: string) => {
    if (call === "off" || speaking > 0) return;
    if (lines.get(id)?.state === "done") hearAgain();
  };

  const startCall = () => {
    if (call !== "off") return;
    callBar.hidden = false;
    callButton.hidden = true;
    foot.hidden = true;
    pane.classList.add("talk-in-call");
    // iOS speaks only after a first utterance inside a tap: a silent one, here in the tap, opens speech for the call.
    if (onIOS() && typeof speechSynthesis !== "undefined" && typeof SpeechSynthesisUtterance !== "undefined") {
      speechSynthesis.resume?.();
      const unlock = new SpeechSynthesisUtterance(" ");
      unlock.volume = 0;
      try {
        speechSynthesis.speak(unlock);
      } catch {}
    }
    setCall("listening", "Listening…");
    for (const line of lines.values()) if (line.who === "rivet") said.set(line.id, speechLines(line.text, true).length);
    hear();
  };

  const stopCall = () => {
    setCall("off", "");
    stopEar();
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
    awaiting = null;
    speaking = 0;
    speechRun += 1;
    speechChain = Promise.resolve();
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
    callBar.hidden = true;
    callButton.hidden = !RecognitionClass();
    foot.hidden = false;
    pane.classList.remove("talk-in-call");
  };

  // ---- controls ----

  open.addEventListener("click", () => {
    pane.hidden = false;
    open.hidden = true;
    revive();
    void resume();
  });
  close.addEventListener("click", () => {
    stopCall();
    pane.hidden = true;
    open.hidden = false;
  });
  voiceButton.addEventListener("click", () => {
    voiceList.hidden = !voiceList.hidden;
    if (!voiceList.hidden) renderVoices();
    else showVoice();
  });
  const voicesChanged = () => (voiceList.hidden ? showVoice() : renderVoices());
  showVoice();
  if (typeof speechSynthesis !== "undefined") speechSynthesis.addEventListener?.("voiceschanged", voicesChanged);
  // A locked phone or another app drops the stream: what it missed is read back on return.
  const onVisible = () => {
    if (document.visibilityState !== "visible" || pane.hidden) return;
    if (!revive()) void catchUp();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onVisible);
  // A phone that cannot listen gets no Call button.
  if (!RecognitionClass()) callButton.hidden = true;
  const submit = () => {
    const text = input.value;
    input.value = "";
    void sendLine(text);
  };
  send.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  });
  wrap.addEventListener("click", () => void askWrap());
  callButton.addEventListener("click", startCall);
  callEnd.addEventListener("click", () => {
    stopCall();
    void askWrap();
  });

  return () => {
    gone = true;
    stopCall();
    clearTimeout(reopen);
    closeStream?.();
    if (typeof speechSynthesis !== "undefined") speechSynthesis.removeEventListener?.("voiceschanged", voicesChanged);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onVisible);
    host.replaceChildren();
  };
}
