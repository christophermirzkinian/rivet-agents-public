// The Fable build of Talk (../index.ts; test/talk-contract.ts is what it must do): a Talk button beside Chat that opens
// one full-screen sheet in big type. He types, or taps Call: the sheet then shows a call screen (./call.ts) with one
// word for whose turn it is and the words being said, and the transcript is there when the call is over.
// Everything it sends goes through ../api.ts, so nothing said here reaches Chat.
import "./talk.css";

import { TALK_ASK, TALK_NOT_NOW, TALK_USE, wrapAsked, type Talk, type TalkAnswer, type TalkCard, type TalkLine } from "../../../../src/shared/talk.js";
import { describe, h, inertBehind, svg } from "../../dom.js";
import { backOffEntry, entryId, pushOverlayEntry } from "../../overlay-history.js";
import { fitAboveKeyboard } from "../../views/sheet.js";
import { answerTalkCard, endTalk, getTalk, sendTalkLine, startTalk, talkState, talkStream, wrapTalk } from "../api.js";
import type { TalkDeps, TalkUnmount } from "../index.js";
import { earOf, startCall, type Call, type CallState, type CallView } from "./call.js";
import { keepVoice, onVoices, phoneVoices, pickedVoice, speaker, type PhoneVoice } from "./voice.js";

const WAVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/></svg>';
const PHONE =
  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z"/></svg>';
const CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
const SEND ='<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.4 20.4 21 12 3.4 3.6 3.4 10.1 15 12 3.4 13.9z"/></svg>';

const STATE_WORD: Record<CallState, string> = { listening: "Listening", thinking: "Thinking", speaking: "Speaking" };
/** A wrap is given up on after this long: longer than the Mac gives the card's turn. */
const CARD_WAIT_MS = 150_000;
const NO_CARD = "No card came. Tap Wrap up to ask again.";
const VOICE_SAMPLE = "This is how I will sound.";
const NO_VOICES = "This phone has no Australian or British voice";


const uuid = (): string => crypto.randomUUID();

/**
 * His lines the Mac has not had, by line id, in the order he sent them. The server finds a line again only by the id
 * it was first sent with, and gives that id back with no line, so it is kept here: for as long as the page, and so
 * across the sheet closing.
 */
const unsent = new Map<string, { talk: string; text: string; clientId: string; words: string }>();

export function mount(host: HTMLElement, _deps: TalkDeps): TalkUnmount {
  let sheet: { close(soon?: boolean): void } | null = null;
  const opener = h(
    "button",
    {
      class: "ft-open",
      attrs: { type: "button", "data-use": TALK_USE.open, "aria-haspopup": "dialog" },
      on: {
        click: () => {
          sheet ??= openSheet(() => {
            sheet = null;
            opener.focus();
          });
        },
      },
    },
    svg(WAVE, "ft-icon"),
    "Talk",
  );
  host.append(opener);
  return () => {
    sheet?.close(false);
    opener.remove();
  };
}

function openSheet(closed: () => void): { close(soon?: boolean): void } {
  let talk: Talk | null = null;
  let card: TalkCard | null = null;
  let call: Call | null = null;
  let closeStream: (() => void) | null = null;
  let wrapping = false;
  let cardWait: ReturnType<typeof setTimeout> | undefined;
  /** The card that comes is read out: he ended a call to get it. */
  let readOut = false;
  let gone = false;
  /** Counts what the stream and his own sends put on screen, so a page read before one of them never undoes it. */
  let tick = 0;
  const stamps = new Map<string, number>();
  let talkTick = 0;
  let cardTick = 0;
  const rows = new Map<string, TalkLine>();
  const lineEls = new Map<string, HTMLElement>();
  /** His lines still waiting for the first words of their answer. */
  const pending = new Set<string>();
  const answerIds = new Map<string, string>();
  const voice = speaker();
  let sending: Promise<unknown> = Promise.resolve();
  let lock: { release(): Promise<void> } | null = null;
  /** Raised by New talk: a wrap asked for before it is not asked of the talk after it. */
  let era = 0;
  /** The `era` of a wrap that is waiting for a line of his to go first; New talk leaves it behind. */
  let wrapQueued: number | null = null;
  /** Counts the cards shown, so a wrap line's late reply can tell its card has already come. */
  let cards = 0;
  /** Words put back in the box after a send that got no reply, with the id they were sent with. */
  let held: { text: string; clientId: string } | null = null;

  // The sheet.

  const voiceName = h("span", { class: "ft-voice-name" }, "Voice");
  const voiceBtn = h("button", { class: "ft-chip", attrs: { type: "button", "data-use": TALK_USE.voice, "aria-expanded": "false", "aria-label": "Voice" }, on: { click: () => showVoices(voicesEl.hidden) } }, svg(WAVE, "ft-icon"), voiceName);
  const newBtn = h("button", { class: "ft-x", attrs: { type: "button", "data-use": "talk.fable.new", "aria-label": "New talk", title: "New talk" }, on: { click: () => void startOver() } }, svg(PLUS, "ft-icon"));
  const closeBtn = h("button", { class: "ft-x", attrs: { type: "button", "data-use": "talk.fable.close", "aria-label": "Close" }, on: { click: () => close() } }, svg(CLOSE, "ft-icon"));
  const voicesEl = h("div", { class: "ft-voices", attrs: { role: "group", "aria-label": "Voice" } });
  voicesEl.hidden = true;

  const linesEl = h("div", { class: "ft-lines", attrs: { "aria-live": "polite" } });
  const waitEl = h("div", { class: "ft-wait", attrs: { role: "status" } }, h("i"), h("i"), h("i"));
  const cardHost = h("div", { class: "ft-cardhost" });
  const emptyEl = h("div", { class: "ft-empty", attrs: { "aria-hidden": "true" } }, svg(WAVE, "ft-icon"));
  const body = h("div", { class: "ft-body" }, emptyEl, linesEl, waitEl, cardHost);

  const stateEl = h("div", { class: "ft-state" });
  const wordsEl = h("div", { class: "ft-words", attrs: { "aria-live": "polite" } });
  const orb = h("button", { class: "ft-orb", attrs: { type: "button", "data-use": "talk.fable.cut-in", "aria-label": "Cut in" }, on: { click: () => call?.cutIn() } }, h("i"), h("i"), h("i"), h("i"), h("i"));
  const stage = h("div", { class: "ft-stage" }, orb, stateEl, wordsEl);
  stage.hidden = true;

  const notes = h("div", { class: "ft-notes" });
  const noteEl = h("p", { class: "ft-note", attrs: { role: "status" } });
  noteEl.hidden = true;
  notes.append(noteEl);

  const callBtn = h("button", { class: "ft-btn ft-call", attrs: { type: "button", "data-use": TALK_USE.call }, on: { click: () => beginCall() } }, svg(PHONE, "ft-icon"), "Call");
  const wrapBtn = h("button", { class: "ft-btn", attrs: { type: "button", "data-use": TALK_USE.wrap }, on: { click: () => void wrap(false) } }, "Wrap up");
  const input = h("textarea", { class: "ft-input", attrs: { "data-use": TALK_USE.input, rows: "1", "aria-label": "Type it", placeholder: "Type it", enterkeyhint: "send" } });
  const sendBtn = h("button", { class: "ft-send", attrs: { type: "button", "data-use": TALK_USE.send, "aria-label": "Send" }, on: { click: () => typed() } }, svg(SEND, "ft-icon"));
  const typing = h("div", { class: "ft-typing" }, h("div", { class: "ft-row" }, callBtn, wrapBtn), h("div", { class: "ft-compose" }, input, sendBtn));
  const endBtn = h("button", { class: "ft-btn ft-end", attrs: { type: "button", "data-use": TALK_USE.callEnd }, on: { click: () => endCall(true) } }, "End and wrap up");
  const backBtn = h("button", { class: "ft-btn", attrs: { type: "button", "data-use": "talk.fable.typing" }, on: { click: () => endCall(false) } }, "Back to typing");
  const calling = h("div", { class: "ft-incall" }, endBtn, backBtn);
  calling.hidden = true;

  const pane = h(
    "div",
    { class: "ft-pane", attrs: { "data-use": TALK_USE.pane, role: "dialog", "aria-modal": "true", "aria-label": "Talk", tabindex: "-1" } },
    h("header", { class: "ft-top" }, h("h2", { class: "ft-title" }, "Talk"), voiceBtn, newBtn, closeBtn),
    voicesEl,
    body,
    stage,
    notes,
    h("footer", { class: "ft-foot" }, typing, calling),
  );
  document.body.append(pane);
  // The sheet ends where the phone's keyboard begins, so the box he types in is never under it.
  const unfit = fitAboveKeyboard(pane);
  const restore = inertBehind(pane);
  pane.focus({ preventScroll: true });

  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      typed();
    }
  });
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  const onShown = (): void => {
    if (document.visibilityState !== "visible" || gone) return;
    // A phone that was locked or in another app drops the stream, the listening and the screen lock without a word.
    listenTo();
    void catchUp();
    if (call) {
      void stayAwake();
      call.woke();
    }
  };
  document.addEventListener("visibilitychange", onShown);
  const stopVoices = onVoices(() => drawVoices());

  // Back closes the sheet, as it does the app's other sheets (views/sheet.ts).
  const under: unknown = history.state;
  const entry = { talk: entryId() };
  let untrack: ((fromHistory: boolean) => void) | null = null;
  try {
    untrack = pushOverlayEntry(entry);
  } catch {
    // Without its entry Back leaves the screen under it; Close and Escape still close it.
  }
  const onPop = (event: PopStateEvent): void => {
    if ((event.state as { talk?: string } | null)?.talk === entry.talk) return;
    untrack?.(true);
    untrack = null;
    close();
  };
  if (untrack) window.addEventListener("popstate", onPop);

  function close(soon = true): void {
    if (gone) return;
    gone = true;
    call?.stop();
    call = null;
    voice?.hush();
    void lock?.release().catch(() => {});
    clearTimeout(cardWait);
    closeStream?.();
    stopVoices();
    unfit();
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("visibilitychange", onShown);
    window.removeEventListener("popstate", onPop);
    restore();
    pane.remove();
    if (untrack) backOffEntry(entry, under, untrack, soon);
    untrack = null;
    closed();
  }

  // What is on screen.

  function refresh(): void {
    const inCall = call !== null;
    pane.classList.toggle("ft-calling", inCall);
    stage.hidden = !inCall;
    body.hidden = inCall;
    typing.hidden = inCall;
    calling.hidden = !inCall;
    newBtn.hidden = inCall || lineEls.size === 0;
    const toWrap = wrapping || wrapQueued === era;
    wrapBtn.disabled = !talk || toWrap || card?.state === "asked";
    waitEl.hidden = pending.size === 0 && !toWrap;
    waitEl.setAttribute("aria-label", toWrap ? "Writing the card" : "Thinking");
    emptyEl.hidden = lineEls.size > 0 || card !== null;
  }

  function note(words: string): void {
    noteEl.textContent = words;
    noteEl.hidden = !words;
  }

  let offlineEl: HTMLElement | null = null;
  function offline(words: string, again?: () => void): void {
    offlineEl?.remove();
    offlineEl = null;
    if (!words) return;
    offlineEl = h("div", { class: "ft-offline", attrs: { "data-use": TALK_USE.offline, role: "status" } }, h("span", {}, words));
    if (again)
      offlineEl.append(
        h(
          "button",
          {
            class: "ft-btn",
            attrs: { type: "button", "data-use": "talk.fable.send-again" },
            on: {
              click: () => {
                offline("");
                again();
              },
            },
          },
          "Send again",
        ),
      );
    notes.append(offlineEl);
  }

  /** Whether a line of his in this talk is still one the Mac has not had. */
  const unsentLeft = (): boolean => [...unsent].some(([id, one]) => one.talk === talk?.id && rows.get(id)?.unsent === true);

  /**
   * Sends every such line again, oldest first, each with the id it was first sent with, and stops at the first that
   * does not go, so the Mac has them in order. For a step of the send chain. `all` is whether the Mac now has every
   * line, `wrap` whether one of them was his words for the wrap, which asks for the card.
   */
  async function resendNow(): Promise<{ all: boolean; wrap: boolean }> {
    let wrap = false;
    for (const [id, one] of [...unsent]) {
      if (gone) return { all: false, wrap };
      if (one.talk !== talk?.id || rows.get(id)?.unsent !== true) continue;
      const sent = await post(one.text, one.clientId, true);
      if (!sent) return { all: false, wrap };
      wrap ||= sent.wrap;
    }
    return { all: !unsentLeft(), wrap };
  }

  /** The same, after whatever is already on its way. */
  function resend(): void {
    sending = sending.then(resendNow);
  }

  /** The bar that offers them again, in the words the server last had for them. */
  function offerAgain(): void {
    const left = [...unsent].find(([id, one]) => one.talk === talk?.id && rows.get(id)?.unsent === true);
    if (left) offline(left[1].words, resend);
  }

  function toEnd(): void {
    body.scrollTop = body.scrollHeight;
  }

  function putLine(row: TalkLine): void {
    rows.set(row.id, row);
    let el = lineEls.get(row.id);
    if (!el) {
      el = h("div", { class: "ft-line", attrs: { "data-use": TALK_USE.line, "data-who": row.who } });
      lineEls.set(row.id, el);
      linesEl.append(el);
    }
    if (el.textContent !== row.text) el.textContent = row.text;
    el.hidden = row.text === "";
    el.classList.toggle("ft-unsent", row.unsent === true);
    // The Mac has it now, by this sheet's doing or another's.
    if (row.unsent !== true && unsent.delete(row.id) && !unsentLeft()) offline("");
    if (row.who === "rivet" && row.answers && (row.text || row.state === "done")) pending.delete(row.answers);
    call?.heard(row);
    refresh();
    toEnd();
  }

  function sayCard(one: TalkCard): void {
    for (const words of [one.title, ...one.points]) voice?.say(words);
  }

  function setCard(next: TalkCard | null): void {
    card = next;
    if (next) cards += 1;
    cardHost.replaceChildren();
    if (next && next.state !== "not-now") {
      wrapping = false;
      clearTimeout(cardWait);
      const offered = next.state === "offered";
      const answer = (which: TalkAnswer) =>
        h("button", { class: `ft-btn${which === "ask" ? " ft-yes" : ""}`, attrs: { type: "button", "data-use": which === "ask" ? TALK_USE.cardAsk : TALK_USE.cardNotNow }, on: { click: () => void answerCard(next, which) } }, which === "ask" ? TALK_ASK : TALK_NOT_NOW);
      cardHost.append(
        h(
          "section",
          { class: "ft-card box", attrs: { "data-use": TALK_USE.card, "aria-label": "Wrap-up" } },
          h("h3", { class: "ft-card-title" }, next.title),
          next.points.length ? h("ul", { class: "ft-card-points" }, ...next.points.map((point) => h("li", {}, point))) : null,
          offered ? h("div", { class: "ft-card-answers" }, answer("ask"), answer("not-now")) : h("p", { class: "ft-card-done" }, next.askId ? `Made an ask: ${next.askId}` : "Made an ask"),
        ),
      );
      if (offered && readOut) {
        readOut = false;
        sayCard(next);
      }
    }
    if (next) readOut = false;
    refresh();
    toEnd();
  }

  async function answerCard(mine: TalkCard, which: TalkAnswer): Promise<void> {
    if (!talk) return;
    const id = talk.id;
    // An answer that comes back to another talk, or to another card, is not this screen's.
    const still = (): boolean => !gone && talk?.id === id && card?.id === mine.id;
    voice?.hush();
    const buttons = [...cardHost.querySelectorAll("button")];
    for (const one of buttons) one.disabled = true;
    // One id for each answer to each card, so a tap sent twice is one answer.
    const key = `${mine.id}:${which}`;
    const clientId = answerIds.get(key) ?? uuid();
    answerIds.set(key, clientId);
    try {
      const done = await answerTalkCard(id, clientId, mine.id, which);
      if (!still()) return;
      cardTick = tick += 1;
      setCard({ ...done.card, ...(done.ask ? { askId: done.ask } : {}) });
      note("");
    } catch (error) {
      if (!still()) return;
      for (const one of buttons) one.disabled = false;
      note(describe(error));
    }
  }

  // The talk and its stream.

  function listenTo(): void {
    if (closeStream || !talk || gone) return;
    const id = talk.id;
    const stop = talkStream(id, {
      line: (row) => {
        if (talk?.id !== id || row.talk !== id) return;
        stamps.set(row.id, (tick += 1));
        putLine(row);
      },
      card: (next) => {
        if (talk?.id !== id) return;
        cardTick = tick += 1;
        setCard(next);
      },
      talk: (next) => {
        if (talk?.id !== id || next.id !== id) return;
        talkTick = tick += 1;
        talk = next;
        refresh();
      },
      // A stream that connects, the first time or again, sends nothing of what came before it.
      open: () => void catchUp(),
      // The browser gave up on it: his next line, a wrap or a return to the app opens it again.
      closed: () => {
        if (closeStream === stop) closeStream = null;
      },
    });
    closeStream = stop;
  }

  let catching: Promise<void> | null = null;
  let catchAgain = false;
  /**
   * One read of the talk at a time: a read asked for while one is under way runs after it, so an older page never
   * lands on top of a newer one.
   */
  function catchUp(): Promise<void> {
    if (catching) {
      catchAgain = true;
      return catching;
    }
    const run = (async () => {
      do {
        catchAgain = false;
        await readTalk();
      } while (catchAgain && !gone);
    })().finally(() => {
      if (catching === run) catching = null;
    });
    catching = run;
    return run;
  }

  /** The talk as the server holds it, for whatever the stream did not bring. A row newer than the read is left alone. */
  async function readTalk(): Promise<void> {
    if (!talk) return;
    const id = talk.id;
    const from = tick;
    let page;
    try {
      page = await getTalk(id);
    } catch {
      return;
    }
    if (gone || talk?.id !== id) return;
    for (const row of page.lines) if ((stamps.get(row.id) ?? 0) <= from) putLine(row);
    if (talkTick <= from) talk = page.talk;
    if (cardTick <= from && (page.talk.card?.id !== card?.id || page.talk.card?.state !== card?.state)) setCard(page.talk.card);
    refresh();
  }

  function adopt(next: Talk, lines: TalkLine[]): void {
    closeStream?.();
    closeStream = null;
    talk = next;
    rows.clear();
    lineEls.clear();
    pending.clear();
    stamps.clear();
    linesEl.replaceChildren();
    wrapping = false;
    clearTimeout(cardWait);
    for (const row of lines) putLine(row);
    setCard(next.card);
    if (next.wrapAt) awaitCard();
    // Lines of his from before the sheet was closed that the Mac never had are tried again: they go, or the bar says why not.
    resend();
    listenTo();
    refresh();
  }

  /** The talk he left open, if this build started one: the sheet carries on where it was. */
  const ready = (async () => {
    try {
      const open = (await talkState()).talks.find((one) => one.build === "fable" && !one.endedAt);
      if (!open || gone) return;
      const page = await getTalk(open.id);
      if (!gone && !talk) adopt(page.talk, page.lines);
    } catch {
      // Nothing to carry on from: his first line starts a talk, and says so if it cannot.
    }
  })();

  async function openTalk(): Promise<Talk> {
    await ready;
    if (talk && !talk.endedAt) {
      listenTo();
      return talk;
    }
    const { talk: made } = await startTalk(uuid());
    adopt(made, []);
    return made;
  }

  async function startOver(): Promise<void> {
    const old = talk;
    era += 1;
    held = null;
    // The talk is ended: its unsent lines are never sent.
    for (const [id, one] of [...unsent]) if (one.talk === old?.id) unsent.delete(id);
    voice?.hush();
    closeStream?.();
    closeStream = null;
    talk = null;
    card = null;
    rows.clear();
    lineEls.clear();
    pending.clear();
    stamps.clear();
    linesEl.replaceChildren();
    cardHost.replaceChildren();
    wrapping = false;
    clearTimeout(cardWait);
    note("");
    offline("");
    refresh();
    if (old && !old.endedAt) await endTalk(old.id).catch(() => {});
  }

  // What he says.

  /** One line of his, sent after the one before it. Resolves to null when Rivet has not had it. */
  function deliver(text: string, clientId: string): Promise<{ line: string; wrap: boolean } | null> {
    const run = sending.then(() => post(text, clientId, false));
    sending = run;
    return run;
  }

  /** One step of the send chain: the line goes to the server, and with it any the Mac missed before it. */
  async function post(text: string, clientId: string, retry: boolean): Promise<{ line: string; wrap: boolean } | null> {
    if (gone) return null;
    note("");
    let ghost: HTMLElement | null = null;
    try {
      const mine = await openTalk();
      if (!retry && unsentLeft()) {
        // The lines the Mac missed go first: it has the talk in order, and a wrap this line asks for, or one waiting behind it, has them.
        const again = await resendNow();
        if (gone || talk?.id !== mine.id) return null;
        if (!again.all && wrapAsked(text)) {
          // His words for the wrap do not pass a line the Mac missed: the card would be without it.
          offerAgain();
          if (!call && !input.value) {
            input.value = text;
            held = { text, clientId };
          }
          return null;
        }
      }
      if (!retry) {
        // His words are on screen while they are on their way.
        ghost = h("div", { class: "ft-line ft-going", attrs: { "data-use": TALK_USE.line, "data-who": "you" } }, text);
        linesEl.append(ghost);
        toEnd();
      }
      const had = cards;
      const sent = await sendTalkLine(mine.id, clientId, text);
      ghost?.remove();
      if (sent.offline) unsent.set(sent.line.id, { talk: mine.id, text, clientId, words: sent.offline });
      if (gone || talk?.id !== mine.id) return null;
      stamps.set(sent.line.id, (tick += 1));
      putLine(sent.line);
      if (sent.offline) {
        offline(sent.offline, resend);
        return null;
      }
      if (!unsentLeft()) offline("");
      if (sent.wrap) {
        // The card can beat this reply: it is waited for only when it has not come.
        if (cards === had) awaitCard();
        return { line: sent.line.id, wrap: true };
      }
      const answered = [...rows.values()].some((row) => row.answers === sent.line.id && (row.text !== "" || row.state === "done"));
      if (!answered) pending.add(sent.line.id);
      refresh();
      return { line: sent.line.id, wrap: false };
    } catch (error) {
      ghost?.remove();
      note(describe(error));
      if (retry) offerAgain();
      else if (!call && !input.value) {
        // The server may have it all the same: sent again as it is, it goes with the same id and is one line.
        input.value = text;
        held = { text, clientId };
      }
      return null;
    }
  }

  function typed(): void {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    input.style.height = "auto";
    const clientId = held?.text === text ? held.clientId : uuid();
    held = null;
    void deliver(text, clientId);
  }

  function awaitCard(): void {
    wrapping = true;
    clearTimeout(cardWait);
    cardWait = setTimeout(() => {
      if (!wrapping) return;
      wrapping = false;
      readOut = false;
      note(NO_CARD);
      refresh();
    }, CARD_WAIT_MS);
    refresh();
    toEnd();
  }

  /**
   * Asks for the card after any line of his still on its way, so the card is of the whole talk and a first line has
   * made the talk by then.
   */
  function wrap(aloud: boolean): Promise<void> {
    if (wrapping || wrapQueued === era) return Promise.resolve();
    const from = era;
    wrapQueued = from;
    note("");
    refresh();
    const run = sending.then(async () => {
      const mine = talk;
      let again = { all: true, wrap: false };
      // A line the Mac never had goes first, so the card is of the whole talk.
      if (!gone && from === era && mine && !mine.endedAt && unsentLeft()) again = await resendNow();
      if (wrapQueued === from) wrapQueued = null;
      if (gone || from !== era || !mine || mine.endedAt || talk?.id !== mine.id) {
        refresh();
        return;
      }
      if (!again.all) {
        // The card would miss that line: the wrap is his to ask for again once the line has gone.
        offerAgain();
        refresh();
        return;
      }
      listenTo();
      if (again.wrap) {
        // A line sent again was his words for the wrap, and has asked for the card: it is not asked for twice.
        if (aloud && wrapping) readOut = true;
        else if (aloud && card?.state === "offered") sayCard(card);
        refresh();
        return;
      }
      readOut = aloud;
      awaitCard();
      try {
        await wrapTalk(mine.id);
        if (talk?.id === mine.id && !unsentLeft()) offline("");
      } catch (error) {
        if (gone || talk?.id !== mine.id) return;
        wrapping = false;
        readOut = false;
        clearTimeout(cardWait);
        // A 503 here carries the words for a Mac that is offline.
        if ((error as { status?: number }).status === 503) offline(describe(error), unsentLeft() ? resend : undefined);
        else note(describe(error));
        refresh();
      }
    });
    sending = run;
    return run;
  }

  // The voice.

  function drawVoices(): void {
    const voices = phoneVoices();
    const mine = pickedVoice(voices);
    // Android names every voice by its language, "English Australia 2": the button has room for the part that differs.
    voiceName.textContent = mine ? mine.name.replace(/^English\s+(?=\S)/, "") : "Voice";
    // A phone that cannot listen, or has no Australian or British voice to speak in, has no call to offer: he types.
    callBtn.hidden = !voice || !earOf() || !mine;
    voicesEl.replaceChildren(
      ...voices.map((one) =>
        h(
          "button",
          { class: "ft-voice", attrs: { type: "button", "data-use": TALK_USE.voicePick, "data-voice": one.uri, "aria-pressed": String(one.uri === mine?.uri) }, on: { click: () => pickVoice(one) } },
          h("span", { class: "ft-voice-name" }, one.name),
          h("span", { class: "ft-voice-accent" }, one.accent),
        ),
      ),
    );
    if (!voices.length) voicesEl.append(h("p", { class: "ft-note" }, NO_VOICES));
  }

  function showVoices(show: boolean): void {
    if (show) drawVoices();
    voicesEl.hidden = !show;
    voiceBtn.setAttribute("aria-expanded", String(show));
  }

  function pickVoice(one: PhoneVoice): void {
    keepVoice(one.uri);
    drawVoices();
    // In a call the next sentence is in the new voice; nothing being said is cut for a sample.
    if (call) return;
    voice?.hush();
    voice?.say(VOICE_SAMPLE);
  }

  // The call.

  async function stayAwake(): Promise<void> {
    try {
      const got = (await (navigator as { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock?.request("screen")) ?? null;
      if (!got) return;
      // The call, or the sheet, may be over by the time the phone answers: the screen is then let go again.
      const old = gone || !call ? got : lock;
      if (old !== got) lock = got;
      void old?.release().catch(() => {});
    } catch {
      // A phone that will not keep its screen on still takes the call.
    }
  }

  function showCall(view: CallView): void {
    pane.dataset.call = view.state;
    stateEl.textContent = STATE_WORD[view.state];
    wordsEl.textContent = view.words;
    wordsEl.dataset.who = view.who;
  }

  function beginCall(): void {
    if (call || !voice || !pickedVoice()) return;
    note("");
    showVoices(false);
    voice.hush();
    // An iPhone speaks only after a tap has made it speak once.
    if (/iPhone|iPad|iPod/.test(navigator.userAgent)) speechSynthesis.speak(new SpeechSynthesisUtterance(""));
    let over = false;
    const made = startCall({
      speaker: voice,
      send: (text) => deliver(text, uuid()),
      show: showCall,
      ended: ({ wrap: asked, why }) => {
        over = true;
        leaveCall();
        if (why) note(why);
        if (!asked) return;
        // He said the words for the wrap, and the line that carried them asked the server for it. The card is read
        // out when it comes, or now if it beat the line's own reply.
        if (wrapping) readOut = true;
        else if (card?.state === "offered") sayCard(card);
      },
    });
    // A phone whose listening would not start has ended the call before it began.
    if (!made || over) return;
    call = made;
    void stayAwake();
    refresh();
  }

  function leaveCall(): void {
    call?.stop();
    call = null;
    void lock?.release().catch(() => {});
    lock = null;
    delete pane.dataset.call;
    refresh();
    toEnd();
  }

  function endCall(andWrap: boolean): void {
    leaveCall();
    if (andWrap) void wrap(true);
  }

  drawVoices();
  refresh();
  return { close };
}
