// The Opus build of Talk (../index.ts; test/talk-contract.ts is what it must do). A Talk pill sits over the foot of
// Chat; it opens a sheet over Chat (which it never touches) with the talk, a box to type in, the phone's own voices and
// Call, a hands-free loop: the phone listens, sends what it heard, says each line of Rivet's answer as it comes in the
// voice he picked, then listens again. End asks for the wrap, and the card shows when the server has one.
import "./talk.css";

import { MAX_TALK_LINES, MAX_TALK_TEXT, TALK_ASK, TALK_NOT_NOW, TALK_OFFLINE, TALK_USE, TALK_VOICE_KEY, type Talk, type TalkAnswer, type TalkCard, type TalkLine } from "../../../../src/shared/talk.js";
import { ApiError } from "../../api.js";
import { describe } from "../../dom.js";
import { holdsWrites } from "../../held-writes.js";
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
/** A piece not done this long after it began speaking is cancelled and taken as done, so a call never sits on "Speaking…". */
const pieceWaitMs = (text: string) => 5_000 + text.length * 150;
/** A listener that throws on start this many times in a row ends the call, so he can type. */
const EAR_START_TRIES = 3;
/**
 * A card answer the server has not taken is tried again under the same tap, waiting longer each time up to the most,
 * until it is taken or refused: his tap is never lost. Kept on the phone (by card id) until then, so a reload, or a new
 * talk, still sends it.
 */
const CARD_ANSWER_WAIT_MS = 1_000;
const CARD_ANSWER_WAIT_MAX_MS = 30_000;
/** An id as the server makes them (a UUID): anything else read back from the phone's storage is dropped, never put in a path. */
const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === "string" && ID_SHAPE.test(value);
/**
 * A record kept on the phone under `key`, by id. Each entry is read back only if `valid` (so a changed one can't reach
 * a request), and while the phone will not store it (full or blocked) the last write is held in memory instead, so
 * nothing kept is lost before a reload. At most `cap` entries, newest last.
 */
const keptStore = <T>(key: string, valid: (id: string, entry: unknown) => entry is T, cap = Infinity) => {
  let held: Record<string, T> | null = null;
  // The page's own reload for a new build waits while anything is held (../../held-writes.ts).
  holdsWrites(() => !!held && Object.keys(held).length > 0);
  const read = (): Record<string, T> => {
    if (held) return { ...held };
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "{}") as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter(([id, entry]) => valid(id, entry))) as Record<string, T>;
    } catch {
      return {};
    }
  };
  const write = (all: Record<string, T>) => {
    const kept = Object.fromEntries(Object.entries(all).slice(-cap));
    try {
      if (Object.keys(kept).length) localStorage.setItem(key, JSON.stringify(kept));
      else localStorage.removeItem(key);
      held = null;
    } catch {
      held = kept;
    }
  };
  return { read, write };
};
const ANSWERS_KEY = "talk.opus.answers";
type PendingAnswer = { talk: string; clientId: string; choice: TalkAnswer };
const answers = keptStore(ANSWERS_KEY, (id, entry): entry is PendingAnswer => {
  const kept = entry as Partial<PendingAnswer> | null;
  return isId(id) && !!kept && isId(kept.talk) && isId(kept.clientId) && (kept.choice === "ask" || kept.choice === "not-now");
});
const readPending = answers.read;
const writePending = answers.write;
/**
 * His lines the server stored unsent (the Mac never had them), by line id: the clientId and the words as the server
 * stored them (redacted, so no secret he typed is kept on the phone), which "Send again" posts once more (the server
 * reads the words redacted, takes the same clientId and words, and sends it on). Kept on the phone, so a reload can
 * still send them; as many as a talk can hold.
 */
/**
 * His sends that failed (the server never had them), by clientId: each stays in the talk as a row of its own with
 * "Send again", and the same words typed again go under the same clientId, so the server keeps one line. Held only in
 * memory (the words as typed, so never stored on the phone), past the sheet closing: reopened, the rows are there.
 */
const failedSends = new Map<string, { talk: string | null; text: string }>();
/**
 * The clientId each send went under, talk by talk. The server keeps a clientId to the talk it first reached, and a
 * send whose answer was lost may be there, so one moved to another talk goes there under an id of its own: a copy left
 * in an ended talk loses nothing, where his words refused as "already used" would. Each talk's id is kept for good, so
 * the line sent there again, from any sheet or after it sent, is the one line the server already has.
 */
const wireIds = new Map<string, Map<string, string>>();
const wireId = (clientId: string, at: string) => {
  let byTalk = wireIds.get(clientId);
  if (!byTalk) wireIds.set(clientId, (byTalk = new Map()));
  let id = byTalk.get(at);
  if (!id) byTalk.set(at, (id = byTalk.size ? crypto.randomUUID() : clientId));
  return id;
};
/**
 * The open sheet's rows of failed sends: one that fails after its own sheet closed is drawn in the one open now, and
 * one a closed sheet's queued line sends after all leaves it.
 */
let liveSheet: { show: (clientId: string) => void; drop: (clientId: string) => void } | null = null;
const UNSENT_KEY = "talk.opus.unsent";
const UNSENT_KEPT = MAX_TALK_LINES;
type UnsentLine = { clientId: string; text: string };
const unsentStore = keptStore(
  UNSENT_KEY,
  (id, entry): entry is UnsentLine => {
    const kept = entry as Partial<UnsentLine> | null;
    // Keyed by line id, which only finds the row on screen; the clientId goes in a body.
    return id.length > 0 && id.length <= 200 && !!kept && isId(kept.clientId) && typeof kept.text === "string" && kept.text.length > 0 && kept.text.length <= MAX_TALK_TEXT;
  },
  UNSENT_KEPT,
);
const readUnsent = unsentStore.read;
const writeUnsent = unsentStore.write;
/**
 * The server's refusals of a card answer (src/server/routes/talk.ts answer): a bad answer, no such talk, the card gone or
 * answered otherwise, no room for another ask. Any other failure (no answer, which api.ts reads as 0; the server's own
 * trouble; a lapsed sign-in; Talk switched off, a 404 "not found" from the route's gate) keeps the answer to try again.
 */
const CARD_REFUSED = new Set([400, 409, 507]);
const NO_TALK = "no such talk";
/** A Talk failure's words: the server's own sentence, the Mac offline for a bare 503, else `fallback`. */
const talkFailure = (err: unknown, fallback: string): string => describe(err, err instanceof ApiError && err.status === 503 ? `${TALK_OFFLINE}.` : fallback);
const cardRefused = (err: unknown) => err instanceof ApiError && (CARD_REFUSED.has(err.status) || (err.status === 404 && err.message === NO_TALK));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** How much shorter than the window the visible part is before a keyboard counts as open (as views/sheet.ts's). */
const KEYBOARD_MIN_PX = 120;
/**
 * Fits the fixed pane to the part of the screen above the keyboard. Inside Rivet's sheet (which has its own layer, so
 * a fixed pane is placed within it, not the window) the pane starts at the sheet's top: the fit is measured from where
 * the pane's box really starts, so its bottom still ends at the keyboard. Returns its undo.
 */
const fitPane = (pane: HTMLElement): (() => void) => {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  const fit = () => {
    pane.style.bottom = "auto";
    pane.style.top = "0px";
    const box = pane.getBoundingClientRect().top;
    const top = Math.max(0, viewport.offsetTop - box);
    pane.style.top = `${top}px`;
    pane.style.height = `${Math.max(0, viewport.offsetTop + viewport.height - box - top)}px`;
    pane.classList.toggle("is-keyboard", viewport.height < window.innerHeight - KEYBOARD_MIN_PX);
  };
  fit();
  viewport.addEventListener("resize", fit);
  viewport.addEventListener("scroll", fit);
  return () => {
    viewport.removeEventListener("resize", fit);
    viewport.removeEventListener("scroll", fit);
  };
};

/** How far above Chat's box the Talk pill sits. */
const PILL_GAP_PX = 8;
/**
 * Keeps the Talk pill clear of Chat's box (a-16: at a fixed 84px up it covered the top of Send on a 412-wide phone):
 * its bottom sits PILL_GAP_PX above the box's top at any width, keyboard up or down, as the box grows. The move is
 * measured from where the pill really is, as fitPane's, so it holds inside Rivet's sheet too. While Chat's "Back to
 * newest" button shows under it, the pill sits above that too. With no box laid out the pill keeps talk.css's place.
 * Every part of Chat is watched, so a hint line that lifts the box moves the pill with it. Returns the refit (for when
 * the pill shows again) and the undo.
 */
const keepPillClear = (pill: HTMLElement, chat: HTMLElement): { refit: () => void; undo: () => void } => {
  let frame = 0;
  const fit = () => {
    frame = 0;
    if (pill.hidden) return;
    const box = chat.querySelector<HTMLElement>(".chat-compose-box")?.getBoundingClientRect();
    if (!box || !box.height) {
      pill.style.removeProperty("bottom");
      return;
    }
    const at = pill.getBoundingClientRect();
    const newest = chat.querySelector<HTMLElement>(".chat-newest")?.getBoundingClientRect();
    const under = newest && newest.height && newest.left < at.right && at.left < newest.right && newest.top < box.top;
    const low = at.bottom - ((under ? newest.top : box.top) - PILL_GAP_PX);
    // Too little of the thread left above (a small phone, keyboard up): the pill would cover Chat's head, so it waits
    // out of sight until there is room.
    const thread = chat.querySelector<HTMLElement>(".chat-scroll")?.getBoundingClientRect();
    pill.style.visibility = thread && at.top - low < thread.top + PILL_GAP_PX ? "hidden" : "";
    if (Math.abs(low) < 0.5) return;
    pill.style.bottom = `${(parseFloat(getComputedStyle(pill).bottom) || 0) + low}px`;
  };
  const refit = () => {
    if (!frame) frame = requestAnimationFrame(fit);
  };
  const watch = new ResizeObserver(refit);
  watch.observe(chat);
  for (const part of chat.children) watch.observe(part);
  const newest = chat.querySelector(".chat-newest");
  if (newest) watch.observe(newest);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", refit);
  viewport?.addEventListener("scroll", refit);
  window.addEventListener("resize", refit);
  fit();
  return {
    refit,
    undo: () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      viewport?.removeEventListener("resize", refit);
      viewport?.removeEventListener("scroll", refit);
      window.removeEventListener("resize", refit);
    },
  };
};

/** iPhone and iPad, the iPad's desktop-mode Safari included (it says Macintosh, with a touch screen). */
const onIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export function mount(host: HTMLElement, deps: TalkDeps): TalkUnmount {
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
  /** His lines still on their way to the server: Wrap up waits for them, so the wrap never comes before his last line. */
  const sending = new Set<Promise<void>>();
  /** The rows on screen of the failed sends (`failedSends`), by clientId. */
  const failedRows = new Map<string, { row: HTMLElement; again: HTMLElement }>();
  /** His lines one after another: each goes once the one before it is done, so the server has them in the order sent. */
  let lastSend: Promise<void> = Promise.resolve();
  /** The id of the card on screen, so a late answer to an older card never replaces a newer one. */
  let shownCard: string | null = null;
  /** Card answers on their way, by card id: one post loop each. */
  const answering = new Set<string>();
  /** Listener starts that threw in a row. */
  let earStartFails = 0;
  /** Undoes the sheet's fit above the keyboard, while it is open. */
  let unfit: (() => void) | null = null;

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
  input.maxLength = MAX_TALK_TEXT;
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
  const pill = keepPillClear(open, deps.chat);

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
      // His words as he says them stay the last row: a line that comes in meanwhile goes above them.
      if (heardRow.parentNode === list) list.insertBefore(row, heardRow);
      else list.append(row);
    }
    row.textContent = line.text;
    row.classList.toggle("talk-streaming", line.state === "streaming");
    row.classList.toggle("talk-unsent", line.unsent === true);
    // His line the Mac never had: "Send again", under the row, while the phone still has what it was posted with.
    const next = row.nextElementSibling as HTMLElement | null;
    const shown = next?.dataset.resend === line.id ? next : null;
    const kept = line.who === "you" && line.unsent === true ? readUnsent()[line.id] : undefined;
    if (line.who === "you" && !line.unsent) forgetUnsent(line.id);
    if (kept && !shown) {
      const again = el("button", "talk-resend", "Send again");
      again.dataset.resend = line.id;
      again.addEventListener("click", () => void sendAgain(line.id, again));
      row.after(again);
    } else if (!kept && shown) shown.remove();
    list.scrollTop = list.scrollHeight;
  };

  /** His words in a call while he is still saying them: one dimmed row of his at the end of the talk, gone when the
   * line goes or the listener stops. Screen readers skip it; his sent line is read once it is in the talk. */
  const heardRow = el("p", "talk-line talk-you talk-heard");
  heardRow.setAttribute("aria-hidden", "true");
  const clearHeard = () => heardRow.remove();
  const showHeard = (words: string) => {
    if (!words.trim()) return clearHeard();
    heardRow.textContent = words;
    if (list.lastElementChild !== heardRow) list.append(heardRow);
    list.scrollTop = list.scrollHeight;
  };

  const forgetUnsent = (id: string) => {
    const unsent = readUnsent();
    if (!(id in unsent)) return;
    delete unsent[id];
    writeUnsent(unsent);
  };

  /** Posts an unsent line again under its own clientId, so the server sends it on to the Mac rather than add another. */
  // Through sendLine, as any line: Wrap up waits for it, and in a call its answer is waited on and said.
  const sendAgain = async (id: string, button: HTMLButtonElement) => {
    const kept = readUnsent()[id];
    const at = lines.get(id)?.talk ?? talk?.id;
    if (!at || !kept || button.disabled) return;
    // In a call, as for a failed send's Send again: only while the call listens, which it stops at once.
    if (call !== "off" && call !== "listening") return;
    if (call !== "off") {
      stopEar();
      setCall("sending", "Thinking…");
    }
    button.disabled = true;
    await sendLine(kept.text, { talk: at, clientId: kept.clientId });
    button.disabled = false;
  };

  /** A failed send's row: dimmed, with "Send again" under it, at the end of the talk (drawn once, then moved there). */
  const showFailed = (clientId: string) => {
    let shown = failedRows.get(clientId);
    if (!shown) {
      const kept = failedSends.get(clientId);
      if (!kept) return;
      const row = el("p", "talk-line talk-you talk-unsent", kept.text, TALK_USE.line);
      row.dataset.failed = clientId;
      const again = el("button", "talk-resend", "Send again");
      again.addEventListener("click", async () => {
        const now = failedSends.get(clientId);
        if (!now || again.disabled) return;
        // In a call, one line at a time: a tap goes only while the call listens, and the call stops listening at
        // once, so a second tap meanwhile never sends over the answer it waits on.
        if (call !== "off" && call !== "listening") return;
        if (call !== "off") {
          stopEar();
          setCall("sending", "Thinking…");
        }
        again.disabled = true;
        await sendLine(now.text, { talk: now.talk, clientId });
        again.disabled = false;
      });
      shown = { row, again };
      failedRows.set(clientId, shown);
    }
    list.append(shown.row, shown.again);
  };
  /** The failed sends that belong in the talk on screen (`forTalk`), or that were sent before any talk began. */
  const showFailedFor = (forTalk: string | null) => {
    for (const [clientId, kept] of failedSends) if (kept.talk === null || kept.talk === forTalk) showFailed(clientId);
  };
  /** A send that failed: a row of its own in the talk, kept past the sheet closing, until it sends. */
  const keepFailed = (at: string | null, clientId: string, words: string) => {
    failedSends.set(clientId, { talk: at, text: words });
    if (gone) return liveSheet?.show(clientId);
    showFailed(clientId);
    list.scrollTop = list.scrollHeight;
  };
  const dropRow = (clientId: string) => {
    const shown = failedRows.get(clientId);
    shown?.again.remove();
    shown?.row.remove();
    failedRows.delete(clientId);
  };
  const dropFailed = (clientId: string) => {
    dropRow(clientId);
    failedSends.delete(clientId);
    if (gone) liveSheet?.drop(clientId);
  };
  /** A failed send still waiting on Send again, in the talk on screen (or from before any talk began). */
  // With no talk known yet, any failed send is this talk's: whichever talk comes up takes it over.
  const failedHere = () => [...failedSends.values()].some((kept) => !talk || kept.talk === null || kept.talk === talk.id);
  /** The first failed send of the talk on screen sent before `clientId` (any, when `clientId` is a new line's). */
  const earlierFailed = (clientId: string) => {
    for (const [id, kept] of failedSends) {
      if (id === clientId) return null;
      // With no talk known yet, any failed send counts: whichever talk comes up takes it over.
      if (!talk || kept.talk === null || kept.talk === talk.id) return { clientId: id, ...kept };
    }
    return null;
  };
  /**
   * Once the talk on screen is known: a failed send of another talk (ended, or replaced) goes to this one, as one from
   * before any talk began does, so his words are never left in a talk he can no longer reach.
   */
  const adoptFailed = (forTalk: string) => {
    for (const kept of failedSends.values()) if (kept.talk !== forTalk) kept.talk = null;
    showFailedFor(forTalk);
  };
  // Reopened: every failed send is on screen at once, even with the server out of reach; the talk's load sorts them.
  for (const clientId of failedSends.keys()) showFailed(clientId);
  // A closed sheet's failed send, drawn here, is this talk's, as adoptFailed makes the ones here at opening.
  const drawFailed = (clientId: string) => {
    const kept = failedSends.get(clientId);
    if (kept && talk && kept.talk !== talk.id) kept.talk = null;
    showFailed(clientId);
    list.scrollTop = list.scrollHeight;
  };
  const sheet = { show: drawFailed, drop: dropRow };
  liveSheet = sheet;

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
    shownCard = card && talk ? card.id : null;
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
      // An answer kept from before (a reload while it was on its way) is still going: no second choice meanwhile.
      if (readPending()[card.id]) ask.disabled = notNow.disabled = true;
      box.append(row);
    } else box.append(el("p", "talk-card-state", card.state === "asked" ? "Made it an ask" : "Not now"));
    cardSlot.append(box);
    // A card offered is the wrap: Wrap up again is no choice while it waits on his answer.
    wrap.hidden = card.state === "offered";
  };

  /**
   * His tap on the card, recorded against the talk the card is in, even when a new talk has started by the time the
   * server answers: only drawing the answer is left out then, since the card on screen is the new talk's. A post that
   * got no answer is tried again as the same tap (the server answers a repeat of the same choice as it did the first).
   */
  const answerCard = (card: TalkCard, choice: TalkAnswer) => {
    if (!talk) return;
    const pending = readPending();
    if (!pending[card.id]) {
      pending[card.id] = { talk: talk.id, clientId: newId(), choice };
      writePending(pending);
    }
    for (const button of cardSlot.querySelectorAll("button")) button.disabled = true;
    void postAnswer(card.id);
  };

  const forgetPending = (cardId: string) => {
    const pending = readPending();
    if (!(cardId in pending)) return;
    delete pending[cardId];
    writePending(pending);
  };

  /**
   * Posts a kept card answer until the server takes it or refuses it (a bad answer, a card gone or answered otherwise,
   * no room for another ask): anything else (no answer, the server's trouble, a lapsed sign-in) is tried again later.
   * The answer is drawn only while its card is still the one on screen.
   */
  const postAnswer = async (cardId: string) => {
    if (answering.has(cardId)) return;
    answering.add(cardId);
    try {
      for (let tries = 0; !gone; tries++) {
        const kept = readPending()[cardId];
        if (!kept) return;
        const here = () => !gone && talk?.id === kept.talk && shownCard === cardId;
        try {
          const { card: answered } = await answerTalkCard(kept.talk, kept.clientId, cardId, kept.choice);
          forgetPending(cardId);
          if (!here()) return;
          streamSeq += 1;
          showOffline(null);
          renderCard(answered);
          return;
        } catch (err) {
          if (gone) return;
          const message = talkFailure(err, "That didn't go through.");
          if (cardRefused(err)) {
            forgetPending(cardId);
            if (here()) {
              showOffline(message);
              for (const button of cardSlot.querySelectorAll("button")) button.disabled = false;
            }
            return;
          }
          if (here()) showOffline(`${message} Your answer is kept and goes once the server takes it.`);
          await sleep(Math.min(CARD_ANSWER_WAIT_MAX_MS, CARD_ANSWER_WAIT_MS * 2 ** tries));
        }
      }
    } finally {
      answering.delete(cardId);
    }
  };
  /** Answers kept from before (a reload, or a talk that has since ended) go now. */
  const flushAnswers = () => {
    for (const cardId of Object.keys(readPending())) void postAnswer(cardId);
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

  /** The open talk the server listed whose page has not loaded yet: it, not a new one, is the talk to send to. */
  let unloaded: string | null = null;
  /** The open talk of this build, or a new one, once. */
  const ensureTalk = async (): Promise<Talk> => {
    // An open talk still loading is the one to send to, not a new one; one that would not load (offline when the
    // sheet opened) is looked for again first.
    resume();
    if (resuming) await resuming;
    if (talk && !talk.endedAt) return talk;
    // An open talk whose lines would not load is still his talk: the line waits as a failed send, never starting another.
    if (unloaded) throw new Error(TALK_OFFLINE);
    starting ??= (async () => {
      const made = (await startTalk(newId())).talk;
      if (gone) return made;
      talk = made;
      lines.clear();
      list.replaceChildren();
      // A send that failed before any talk began stays on screen in the talk it will go to.
      adoptFailed(made.id);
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
      const open = state.talks.find((one) => !one.endedAt && one.build === deps.build);
      unloaded = open && !talk ? open.id : null;
      if (!open || gone || talk) return;
      // The talk is the sheet's only once its lines are in: one whose page would not load is looked for again later,
      // and its stream opened then, rather than kept half-loaded with no stream for his answers.
      const page = await getTalk(open.id);
      if (gone || talk) return;
      talk = open;
      unloaded = null;
      for (const line of page.lines) {
        lines.set(line.id, line);
        lineRow(line);
        if (line.who === "rivet") said.set(line.id, speechLines(line.text, true).length);
      }
      // His failed sends from before the sheet last closed are still here, after the talk's lines.
      adoptFailed(open.id);
      renderCard(page.talk.card);
      listen(open.id);
    } catch {}
  };

  /** `again`: a line already on screen (unsent, or a failed send), posted once more under its own clientId. */
  type Again = { talk: string | null; clientId: string };
  const sendLine = (text: string, again?: Again): Promise<void> => {
    const words = text.trim();
    if (!words) return Promise.resolve();
    const job = lastSend.then(() => postLine(words, again)).finally(() => sending.delete(job));
    lastSend = job.catch(() => {});
    sending.add(job);
    return job;
  };

  /** `quiet`: an earlier failed line sent ahead of this one; in a call its answer is shown, and only the last is said. */
  const postLine = async (words: string, again?: Again, quiet = false) => {
    showOffline(null);
    // The talk on screen is known first (looked for again if it would not load), so the failed sends it took over are
    // the ones sent ahead of this line, to it.
    resume();
    if (resuming) await resuming;
    // The same words as a failed send go under the clientId they failed with, so the server keeps one line, and that
    // send's row is the one this sends.
    // With no talk on screen, any failed send is the one these words are, as earlierFailed counts it, so it is not
    // sent ahead of them and then sent again as a new line.
    const before = again ?? [...failedSends].map(([clientId, kept]) => ({ clientId, ...kept })).find((kept) => kept.text === words && (!talk || kept.talk === null || kept.talk === talk.id));
    const clientId = before?.clientId ?? newId();
    // A failed send goes to the talk it is kept for now: the talk on screen took it over if its own is out of reach.
    // One sent ahead, or typed again, with no talk known goes to the talk this line goes to, never back to its own.
    const kept = failedSends.get(clientId);
    let at = !again && !talk ? null : before?.talk != null && kept ? kept.talk : (before?.talk ?? null);
    // A line goes only after the talk's earlier ones: one that failed before it is sent first, and while that still
    // fails this one waits behind it as a row of its own, so typed wrap-up words never sum up a talk without it.
    // With no talk known, the earlier one goes to the talk this one is sent to, which takes it over.
    for (let first = earlierFailed(clientId); first; first = earlierFailed(clientId)) {
      await postLine(first.text, { talk: talk ? first.talk : null, clientId: first.clientId }, true);
      if (failedSends.has(first.clientId)) {
        if (!before) keepFailed(at ?? talk?.id ?? null, clientId, words);
        return;
      }
    }
    // In a call the phone stops listening while this one goes, as for a line it heard: nothing it hears meanwhile is sent.
    if (call !== "off") {
      stopEar();
      setCall("sending", "Thinking…");
    }
    try {
      at ??= (await ensureTalk()).id;
      revive();
      const wire = wireId(clientId, at);
      const sent = await sendTalkLine(at, wire, words);
      dropFailed(clientId);
      // Kept as the server stored it (redacted): the server reads it the same, so Send again still matches.
      if (sent.line.unsent) writeUnsent({ ...readUnsent(), [sent.line.id]: { clientId: wire, text: sent.line.text } });
      if (gone) return;
      heardLine(sent.line);
      // A line that went to a talk not on screen has no answer here to say: a call listens again rather than wait.
      if (talk?.id !== at) {
        if (call !== "off" && !quiet) hearAgain();
        return;
      }
      showOffline(sent.offline ?? null);
      if (call !== "off" && !quiet) {
        if (sent.offline || sent.wrap) hearAgain();
        else awaitAnswer(sent.line.id);
      }
    } catch (err) {
      // Words the server can never take as they are (a 400: too long, say; a 409: the talk is full or has ended) go
      // back in the box to change, not to a row that could only fail again and hold up Wrap up. With the sheet closed
      // meanwhile there is no box: they are kept as a failed send, like any other, and are there when it opens.
      if (!gone && err instanceof ApiError && (err.status === 400 || err.status === 409)) {
        dropFailed(clientId);
        input.value = input.value.trim() ? `${words}\n${input.value}` : words;
      }
      // His words are not lost: a failed send stays in the talk as its own row, ready to send again.
      else if (!before) keepFailed(at, clientId, words);
      else if (at && failedSends.has(clientId)) {
        failedSends.get(clientId)!.talk = at;
        // A closed sheet's retry, sent to its own talk, leaves the row the open sheet's, as the open sheet drew it.
        if (gone) liveSheet?.show(clientId);
      }
      if (gone) return;
      showOffline(talkFailure(err, "That didn't go through. Try again."));
      if (call !== "off") hearAgain();
    }
  };

  const askWrap = async () => {
    try {
      // A line still on its way goes first: the wrap sums up the talk with it.
      while (sending.size) await Promise.allSettled([...sending]);
      resume();
      if (resuming) await resuming;
      // One that failed is sent again first, or the card would leave it out.
      if (failedHere()) {
        showOffline("A line did not send. Tap Send again on it, then Wrap up.");
        return;
      }
      const current = await ensureTalk();
      // The card comes over the stream.
      revive();
      await wrapTalk(current.id);
      showOffline(null);
    } catch (err) {
      showOffline(talkFailure(err, "That didn't go through. Try again."));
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
      // Its end can still be lost (iOS pausing speech on a lock, a stop part-way): the call goes on all the same, and
      // the piece is cancelled first, so it never speaks over the next one or the open microphone.
      // Only within its own call: a stopped call has cancelled its speech already, and the next call's must go on.
      watchdog = setTimeout(() => {
        if (finished) return;
        if (run === speechRun) {
          try {
            speechSynthesis.cancel();
          } catch {}
        }
        finish();
      }, pieceWaitMs(text));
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

  /** Call needs a phone that listens and has an Australian or British voice to speak in: without one it would be silent. */
  const canCall = () => RecognitionClass() !== null && talkVoices().length > 0;

  const setCall = (state: CallState, words: string) => {
    call = state;
    callStatus.textContent = words;
    pane.dataset.call = state;
  };

  let hearTimer: ReturnType<typeof setTimeout> | null = null;
  const stopEar = () => {
    if (hearTimer) clearTimeout(hearTimer);
    hearTimer = null;
    clearHeard();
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
    // The phone's guesses as he speaks are shown as they come; only the final words are sent.
    next.interimResults = true;
    let heard = false;
    next.onresult = (event) => {
      if (ear !== next) return;
      let text = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result?.isFinal) text += result[0]?.transcript ?? "";
      }
      if (!text.trim()) {
        showHeard(Array.from(event.results, (result) => result[0]?.transcript ?? "").join(""));
        return;
      }
      heard = true;
      stopEar();
      setCall("sending", "Thinking…");
      void sendLine(text);
    };
    // The phone stops listening after a silence: listen again while the call is on.
    next.onend = () => {
      if (ear !== next) return;
      ear = null;
      clearHeard();
      if (!heard && call === "listening") hearLater(250);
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
      earStartFails = 0;
    } catch {
      if (ear === next) ear = null;
      // A listener that will not start (the mic held by another app) is tried a few times, then he can type.
      if (++earStartFails >= EAR_START_TRIES) {
        stopCall();
        showOffline("Talk could not start listening. Tap Call again, or type instead.");
        return;
      }
      hearLater(500);
    }
  };
  /** Listens again after `ms`, unless the ear is stopped first (a line goes meanwhile): a stop cancels it. */
  const hearLater = (ms: number) => {
    if (hearTimer) clearTimeout(hearTimer);
    hearTimer = setTimeout(() => {
      hearTimer = null;
      hear();
    }, ms);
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
    if (call !== "off" || !canCall()) return;
    earStartFails = 0;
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
    callButton.hidden = !canCall();
    foot.hidden = false;
    pane.classList.remove("talk-in-call");
  };

  // ---- controls ----

  open.addEventListener("click", () => {
    pane.hidden = false;
    open.hidden = true;
    // The sheet ends above a phone's keyboard, so the box and Send stay in sight while he types.
    unfit ??= fitPane(pane);
    revive();
    void resume();
  });
  const unfitPane = () => {
    unfit?.();
    unfit = null;
    pane.removeAttribute("style");
    pane.classList.remove("is-keyboard");
  };
  close.addEventListener("click", () => {
    stopCall();
    unfitPane();
    pane.hidden = true;
    open.hidden = false;
    pill.refit();
  });
  voiceButton.addEventListener("click", () => {
    voiceList.hidden = !voiceList.hidden;
    if (!voiceList.hidden) renderVoices();
    else showVoice();
  });
  const voicesChanged = () => {
    if (voiceList.hidden) showVoice();
    else renderVoices();
    // Chrome lists its voices late: Call shows once an Australian or British one is there.
    if (call === "off") callButton.hidden = !canCall();
  };
  showVoice();
  if (typeof speechSynthesis !== "undefined") speechSynthesis.addEventListener?.("voiceschanged", voicesChanged);
  // A locked phone or another app drops the stream: what it missed is read back on return.
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    flushAnswers();
    if (pane.hidden) return;
    if (!revive()) void catchUp();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onVisible);
  // A phone that cannot listen, or has no Australian or British voice, gets no Call button.
  callButton.hidden = !canCall();
  // A card answer kept from before this page (a reload while it was on its way) goes now.
  flushAnswers();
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
    if (liveSheet === sheet) liveSheet = null;
    stopCall();
    unfit?.();
    unfit = null;
    pill.undo();
    clearTimeout(reopen);
    closeStream?.();
    if (typeof speechSynthesis !== "undefined") speechSynthesis.removeEventListener?.("voiceschanged", voicesChanged);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onVisible);
    host.replaceChildren();
  };
}
