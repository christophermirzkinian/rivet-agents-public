// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AnsweredCard, AnsweredResponse } from "../src/shared/answered.js";
import type { Reply, ServedNeed } from "../src/shared/board.js";
import { dayHeading } from "../src/shared/when.js";
import { answeredTab, askDone, CHAT_TOLD, NO_ANSWERED, noAnsweredIn, openTab, reopenedBand, SEND_AGAIN, youAnswered, youSaidCalledOff, youSaidUnderWay, type ChatTold } from "../src/shared/words.js";
import { app, changed, refresh, resetSession } from "../web/src/state.js";
import { resetAnsweredFilters, showAnswered } from "../web/src/views/answered.js";
import { resetFeed } from "../web/src/views/feed.js";
import { STALE_WORDS } from "../web/src/views/reading.js";
import { isDesk } from "../web/src/desk.js";
import { mountShell } from "../web/src/views/shell.js";
import { stubCanvas } from "./canvas-stub.js";

// Cards › Answered: the Open | Answered switch, its rows, Reopen, and the band on a reopened card,
// against a fake server serving GET /api/answered, the card's Answer again and Send again. On a phone the switch is the
// Decide sheet's over the home screen; on the computer, the Decide pane's
// in the middle column.

const DAY = 24 * 3600_000;
const HOUR = 3600_000;
let needs: ServedNeed[] = [];
let answered: AnsweredCard[] = [];
let reopened: AnsweredResponse["reopened"] = [];
/** How a Reopen made by the fake server's Answer again stands with its chat. */
let told: ChatTold = "telling";
let merged = false;
/** How many reads of GET /api/answered, and of Send again, fail before one goes through. */
let answeredFails = 0;
/** While set, a read of GET /api/answered waits here, answering as the server stood at its sending, until landed. */
let heldReads: (() => void)[] | null = null;
let sendFails = 0;
let againPosts: { id: string; rev: string }[] = [];
let sendPosts: string[] = [];
let root: HTMLElement;
let unmount: (() => void) | null = null;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function entry(id: string, at: number, extra: Partial<Reply> = {}, pr?: number): AnsweredCard {
  const card: ServedNeed = { id, kind: "decision", title: `Card ${id}`, ask: `Ask ${id}`, chat: `chat-${id}`, rev: `${id}-1`, ...(pr ? { pr } : {}) };
  const reply: Reply = {
    id: `r-${id}`,
    itemId: id,
    itemTitle: card.title,
    decision: "approve",
    rev: card.rev,
    at: new Date(at).toISOString(),
    handled: true,
    item: { id, title: card.title, kind: "decision", chat: card.chat },
    delivery: { target: "chat", chat: card.chat!, at: new Date(at).toISOString() },
    ...extra,
  };
  return { card, reply };
}

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  if (url === "/api/board") {
    const board = { updatedAt: "2026-10-26T00:00:00.000Z", needs, coming: [], chats: [], shipped: [] };
    return Promise.resolve(json({ version: 1, updatedAt: board.updatedAt, board }));
  }
  if (url === "/api/answered") {
    if (answeredFails > 0 && answeredFails--) return Promise.resolve(json({ error: "down" }, 503));
    if (heldReads) {
      const answer = json({ cards: answered, reopened } satisfies AnsweredResponse);
      return new Promise((resolve) => heldReads!.push(() => resolve(answer)));
    }
    return Promise.resolve(json({ cards: answered, reopened } satisfies AnsweredResponse));
  }
  const again = /^\/api\/board\/needs\/([^/]+)\/again$/.exec(url);
  if (again && init.method === "POST") {
    const id = again[1]!;
    const { rev } = JSON.parse(String(init.body)) as { rev: string };
    againPosts.push({ id, rev });
    const was = answered.find((one) => one.card.id === id);
    if (!was || was.card.rev !== rev) return Promise.resolve(json({ error: "this card changed; look again" }, 409));
    answered = answered.filter((one) => one !== was);
    const item = { ...was.card, rev: `${id}-2` };
    needs = [...needs, item];
    const at = new Date().toISOString();
    reopened = [
      ...reopened,
      {
        id: `reopen-${id}`,
        cardId: id,
        rev: item.rev,
        at,
        replyId: was.reply.id,
        title: item.title,
        repo: "example-org/example-repo",
        earlier: was.reply,
        ...(merged ? { merged: true as const } : {}),
        ...(told === "told" ? { delivery: { at } } : told === "unconfirmed" ? { delivery: { at, confirmed: false } } : told === "not-told" ? { expired: true as const } : {}),
      },
    ];
    return Promise.resolve(json({ version: 2, item }));
  }
  if (url === "/api/answered/reopen-send" && init.method === "POST") {
    const { id } = JSON.parse(String(init.body)) as { id: string };
    sendPosts.push(id);
    if (sendFails > 0 && sendFails--) return Promise.resolve(json({ error: "could not send it" }, 503));
    reopened = reopened.map((one) => (one.id === id ? (({ expired: _expired, ...rest }) => ({ ...rest, sentAt: new Date().toISOString() }))(one) : one));
    return Promise.resolve(json(reopened.find((one) => one.id === id)));
  }
  if (url === "/api/status") return Promise.resolve(json({ board: { version: 1, updatedAt: null }, bridge: { connected: true, lastSeenAt: null } }));
  if (url.startsWith("/api/replies")) return Promise.resolve(json({ replies: [] }));
  return Promise.resolve(json({}, 404));
}

async function settle(ms = 300): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** What main.ts does on sign-in, landing on Cards: on a phone, the Decide sheet over the home screen. */
async function signIn(): Promise<void> {
  unmount?.();
  resetFeed();
  resetSession();
  app.tab = "cards";
  unmount = mountShell(root);
  await refresh();
  await settle();
}

/**
 * The switch: the pane's Open N | Answered N. On a phone Open N is the Decide sheet's way back from Answered, and
 * Answered N a row in its ⋯ on Open and Answered's title once there.
 */
const seg = (name: "needs" | "done") => (name === "needs" ? document.querySelector<HTMLButtonElement>('.decide-seg[data-seg="open"]')! : answeredSeg());
function answeredSeg(): HTMLElement {
  const pane = document.querySelector<HTMLButtonElement>('.decide-segs .decide-seg[data-seg="answered"]');
  if (pane) return pane;
  if (side() === "done") return document.querySelector<HTMLElement>(".decide-sheet .decide-name")!;
  document.querySelector<HTMLButtonElement>(".decide-sheet .decide-more")!.click();
  return document.querySelector<HTMLButtonElement>('.decide-menu .decide-seg[data-seg="answered"]')!;
}
/** The switch's side on screen. */
const side = () => (document.querySelector('.decide-seg[data-seg="open"]')!.getAttribute("aria-pressed") === "true" ? "needs" : "done");
const rows = () => [...document.querySelectorAll<HTMLElement>(".ans-row")];
const row = (id: string) => document.querySelector<HTMLElement>(`.ans-row[data-card="${id}"]`)!;
const topCard = () => document.querySelector<HTMLElement>(".decide-card [data-need]");
const band = () => topCard()?.querySelector<HTMLElement>(".ans-reopened") ?? null;
const topId = () => topCard()?.dataset.need;

async function toAnswered(): Promise<void> {
  seg("done").click();
  await settle();
}

async function reopenRow(id: string): Promise<void> {
  row(id).querySelector<HTMLButtonElement>(".ans-reopen")!.click();
  await settle(1000);
}

beforeEach(() => {
  // Noon in: fixtures dated minutes or hours "ago" stay on the same local day, whenever CI runs (main run 40694019454 began 00:12).
  vi.useFakeTimers({ now: new Date("2026-10-28T01:00:00.000Z"), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  stubCanvas();
  localStorage.clear();
  localStorage.setItem("rivet.installHint", "dismissed");
  resetAnsweredFilters();
  const now = Date.now();
  needs = [{ id: "open-1", kind: "approval", title: "Card open-1", ask: "Ask open-1", rev: "open-1-1" }];
  answered = [
    entry("banner", now - 40 * 60_000, { decision: "choice", choice: "Yes, keep it" }, 3990),
    entry("pear", now - 62 * 60_000, { decision: "choice", choice: "Change it", text: "slower, 2 s", delivery: { target: "chat", chat: "chat-pear", at: new Date(now).toISOString(), confirmed: false } }),
    entry("billing", now - DAY - 60_000),
  ];
  reopened = [];
  told = "telling";
  merged = false;
  answeredFails = 0;
  heldReads = null;
  sendFails = 0;
  againPosts = [];
  sendPosts = [];
  app.front = null;
  root = document.createElement("main");
  document.body.replaceChildren(root);
});

afterEach(() => {
  unmount?.();
  unmount = null;
  resetFeed();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Cards › Answered", () => {
  it("the switch reads Open N | Answered N, and Answered lists the answers newest first under their days", async () => {
    await signIn();
    expect(seg("needs").textContent).toBe(openTab(1));
    expect(seg("done").textContent).toBe(answeredTab(3));
    await toAnswered();
    expect(side()).toBe("done");
    expect(rows().map((one) => one.dataset.card)).toEqual(["banner", "pear", "billing"]);
    expect([...document.querySelectorAll(".ans-day")].map((day) => day.textContent)).toEqual([answered[0]!.reply.at, answered[2]!.reply.at].map((at) => dayHeading(at)));
  });

  it("a row is its title, You: <answer> · <time>, where the answer got to, and Reopen", async () => {
    await signIn();
    await toAnswered();
    const pear = row("pear");
    expect(pear.querySelector(".ans-t")?.textContent).toBe("Card pear");
    expect(pear.querySelector(".ans-you")?.textContent).toBe(youAnswered("Change it “slower, 2 s”", answered[1]!.reply.at));
    expect(pear.querySelector(".ans-word")?.textContent).toBe("Change it “slower, 2 s”");
    expect(pear.querySelector(".ans-state")?.classList.contains("warn")).toBe(true);
    expect(pear.querySelector(".ans-reopen")?.textContent).toBe("Reopen");
    expect(row("billing").querySelector(".ans-you")?.textContent).toBe(youAnswered("Yes", answered[2]!.reply.at));
  });

  it("with nothing answered in 30 days it says so", async () => {
    answered = [];
    await signIn();
    expect(seg("done").textContent).toBe(answeredTab(0));
    await toAnswered();
    expect(document.querySelector(".ans-empty")?.textContent).toBe(NO_ANSWERED);
    expect(rows()).toHaveLength(0);
  });

  it("Reopen opens the card again as a new revision, on top of Open, with its band", async () => {
    await signIn();
    await toAnswered();
    const at = answered[0]!.reply.at;
    await reopenRow("banner");
    expect(againPosts).toEqual([{ id: "banner", rev: "banner-1" }]);
    expect(side()).toBe("needs");
    expect(topId()).toBe("banner");
    expect(seg("needs").textContent).toBe(openTab(2));
    expect(seg("done").textContent).toBe(answeredTab(2));
    const reopen = reopened[0]!;
    expect(band()?.querySelector(".ans-band-line")?.textContent).toBe(`${reopenedBand(reopen.at, "Yes, keep it")} ${CHAT_TOLD.telling}`);
    expect(band()?.dataset.told).toBe("telling");
    expect(at).toBe(reopen.earlier!.at);
  });

  it.each(["told", "unconfirmed", "not-told"] as const)("the band says %s with its chat's line", async (state) => {
    told = state;
    await signIn();
    await toAnswered();
    await reopenRow("banner");
    expect(band()?.dataset.told).toBe(state);
    expect(band()?.querySelector(".ans-told")?.textContent).toBe(CHAT_TOLD[state]);
    expect(band()?.querySelector(".ans-send") !== null).toBe(state === "not-told");
  });

  it("not told offers Send again, which sends the notice and the band turns", async () => {
    told = "not-told";
    await signIn();
    await toAnswered();
    await reopenRow("banner");
    const send = band()!.querySelector<HTMLButtonElement>(".ans-send")!;
    expect(send.textContent).toBe(SEND_AGAIN);
    send.click();
    await settle();
    expect(sendPosts).toEqual(["reopen-banner"]);
    expect(band()?.dataset.told).toBe("telling");
    expect(band()?.querySelector(".ans-send")).toBeNull();
  });

  it("a telling band turns to told by itself once its chat hears", async () => {
    await signIn();
    await toAnswered();
    await reopenRow("banner");
    expect(band()?.dataset.told).toBe("telling");
    reopened = reopened.map((one) => ({ ...one, delivery: { at: new Date().toISOString() } }));
    await settle(11_000);
    expect(band()?.dataset.told).toBe("told");
  });

  it("a first read that failed says so with Try again, and is tried again by itself too", async () => {
    answeredFails = 1;
    await signIn();
    await toAnswered();
    expect(rows()).toHaveLength(0);
    expect(document.querySelector(".ans")?.getAttribute("aria-busy")).toBeNull();
    expect(document.querySelector(".ans-empty")?.textContent).toBe("Couldn't load Answered.");
    await settle(11_000);
    expect(rows().map((one) => one.dataset.card)).toEqual(answered.map((one) => one.card.id));
    expect(document.querySelector(".ans-retry")).toBeNull();
  });

  it("Try again on a failed first read reads the list at once, and stays pressable when it fails again", async () => {
    answeredFails = 2;
    await signIn();
    await toAnswered();
    const retry = () => document.querySelector<HTMLButtonElement>(".ans-retry")!;
    expect(retry().disabled).toBe(false);
    retry().click();
    await settle();
    expect(document.querySelector(".ans-empty")?.textContent).toBe("Couldn't load Answered.");
    expect(retry().disabled).toBe(false);
    retry().click();
    await settle();
    expect(rows().map((one) => one.dataset.card)).toEqual(answered.map((one) => one.card.id));
  });

  it("a refresh that fails keeps the list under the stale line, which goes at the next read that lands", async () => {
    await signIn();
    await toAnswered();
    expect(document.querySelector(".ans .reading-stale")).toBeNull();
    answeredFails = 1;
    await settle(61_000);
    expect(rows().map((one) => one.dataset.card)).toEqual(answered.map((one) => one.card.id));
    expect(document.querySelector(".ans .reading-stale")?.textContent).toBe(STALE_WORDS);
    await settle(11_000);
    expect(document.querySelector(".ans .reading-stale")).toBeNull();
  });

  it("a list read before Send again's failed read, landing after it, keeps the stale line", async () => {
    told = "not-told";
    await signIn();
    await toAnswered();
    await reopenRow("banner");
    heldReads = [];
    await settle(61_000);
    expect(heldReads).toHaveLength(1);
    const older = heldReads[0]!;
    heldReads = null;
    answeredFails = 1;
    band()!.querySelector<HTMLButtonElement>(".ans-send")!.click();
    await settle();
    expect(sendPosts).toEqual(["reopen-banner"]);
    await toAnswered();
    expect(document.querySelector(".ans .reading-stale")?.textContent).toBe(STALE_WORDS);
    older();
    await settle();
    expect(document.querySelector(".ans .reading-stale")?.textContent).toBe(STALE_WORDS);
    await settle(11_000);
    expect(document.querySelector(".ans .reading-stale")).toBeNull();
  });

  it("a Send again that failed can be pressed again", async () => {
    told = "not-told";
    sendFails = 1;
    await signIn();
    await toAnswered();
    await reopenRow("banner");
    band()!.querySelector<HTMLButtonElement>(".ans-send")!.click();
    await settle();
    expect(sendPosts).toEqual(["reopen-banner"]);
    expect(band()?.querySelector<HTMLButtonElement>(".ans-send")?.disabled).toBe(false);
    band()!.querySelector<HTMLButtonElement>(".ans-send")!.click();
    await settle();
    expect(sendPosts).toEqual(["reopen-banner", "reopen-banner"]);
    expect(band()?.dataset.told).toBe("telling");
  });

  it("a search hit lights its answer's row; an answer the list does not hold shows as its own row, without Reopen", async () => {
    await signIn();
    showAnswered(answered[1]!.reply);
    await settle();
    expect(document.querySelector<HTMLElement>(".ans-row.found")?.dataset.card).toBe("pear");
    // An earlier answer to a card answered again since: the list holds only the newest.
    const earlier = entry("banner", Date.now() - 2 * DAY, { id: "r-banner-0", decision: "reject" }).reply;
    showAnswered(earlier);
    await settle();
    const found = document.querySelector<HTMLElement>(".ans-row.found")!;
    expect(found.dataset.reply).toBe("r-banner-0");
    expect(found.querySelector(".ans-you")?.textContent).toBe(youAnswered("No", earlier.at));
    expect(found.querySelector(".ans-reopen")).toBeNull();
    expect(rows().map((one) => one.dataset.reply)).toEqual(["r-banner", "r-pear", "r-billing", "r-banner-0"]);
  });

  it("a search hit for an answer after Open was tapped in the Decide sheet lands on Answered again, its row lit", async () => {
    await signIn();
    expect(isDesk()).toBe(false);
    showAnswered(answered[1]!.reply);
    await settle();
    expect(side()).toBe("done");
    seg("needs").click();
    await settle();
    expect(side()).toBe("needs");
    showAnswered(answered[0]!.reply);
    await settle();
    expect(side()).toBe("done");
    expect(document.querySelector<HTMLElement>(".ans-row.found")?.dataset.card).toBe("banner");
  });

  it("a card that changed meanwhile is not reopened, and stays on Answered", async () => {
    await signIn();
    await toAnswered();
    answered = answered.map((one) => (one.card.id === "banner" ? { ...one, card: { ...one.card, rev: "banner-9" } } : one));
    await reopenRow("banner");
    expect(againPosts).toHaveLength(1);
    expect(document.querySelector(".toast.flash")?.textContent).toBe("This card changed; look again.");
    expect(side()).toBe("done");
    expect(band()).toBeNull();
  });
});

describe("Cards › Answered: Show done", () => {
  const doneSwitch = () => document.querySelector<HTMLButtonElement>(".ans-done")!;
  const ids = () => rows().map((one) => one.dataset.card);

  beforeEach(() => {
    resetAnsweredFilters();
    const now = Date.now();
    answered = [
      { ...entry("banner", now - 40 * 60_000), done: true },
      entry("pear", now - 62 * 60_000),
      entry("cache", now - 15 * HOUR),
      { ...entry("banana", now - 40 * HOUR), done: true },
      entry("maple", now - 3 * DAY),
    ];
  });

  it("opens on the whole list with Show done off, and Answered N counts the rows it leaves", async () => {
    await signIn();
    await toAnswered();
    expect(doneSwitch().getAttribute("aria-checked")).toBe("false");
    expect(ids()).toEqual(["pear", "cache", "maple"]);
    expect(seg("done").textContent).toBe(answeredTab(3));
  });

  it("shows no time chips, and an old saved chip still shows the whole list", async () => {
    localStorage.setItem("rivet.answered.window", "6");
    resetAnsweredFilters();
    await signIn();
    await toAnswered();
    expect(document.querySelector(".ans-chip")).toBeNull();
    expect(document.querySelector(".ans-chips")).toBeNull();
    expect(ids()).toEqual(["pear", "cache", "maple"]);
    expect(seg("done").textContent).toBe(answeredTab(3));
  });

  it("Show done brings the finished ones back", async () => {
    await signIn();
    await toAnswered();
    doneSwitch().click();
    await settle();
    expect(doneSwitch().getAttribute("aria-checked")).toBe("true");
    expect(ids()).toEqual(["banner", "pear", "cache", "banana", "maple"]);
    expect(seg("done").textContent).toBe(answeredTab(5));
  });

  it("Show done is remembered on the device", async () => {
    await signIn();
    await toAnswered();
    doneSwitch().click();
    await settle();
    expect(localStorage.getItem("rivet.answered.done")).toBe("1");
    resetAnsweredFilters();
    await signIn();
    await toAnswered();
    expect(doneSwitch().getAttribute("aria-checked")).toBe("true");
    expect(ids()).toEqual(["banner", "pear", "cache", "banana", "maple"]);
  });

  it("toggling Show done lets go of a search hit it would not keep", async () => {
    await signIn();
    showAnswered(answered[0]!.reply);
    await settle();
    expect(ids()).toEqual(["banner", "pear", "cache", "maple"]);
    doneSwitch().click();
    doneSwitch().click();
    await settle();
    expect(ids()).toEqual(["pear", "cache", "maple"]);
  });

  it("a card whose work finished meanwhile leaves within a minute, though no poll changed", async () => {
    await signIn();
    await toAnswered();
    expect(ids()).toEqual(["pear", "cache", "maple"]);
    answered = answered.map((one) => (one.card.id === "pear" ? { ...one, done: true } : one));
    await settle(61_000);
    expect(ids()).toEqual(["cache", "maple"]);
    expect(seg("done").textContent).toBe(answeredTab(2));
  });

  it("says why no row is left: none in the last 30 days, or each one there done", async () => {
    answered = [{ ...entry("banner", Date.now() - 40 * 60_000), done: true }];
    await signIn();
    await toAnswered();
    expect(document.querySelector(".ans-empty")?.textContent).toBe(noAnsweredIn(1));
    expect(noAnsweredIn(1)).toBe("The one card answered in the last 30 days is done.");
    expect(seg("done").textContent).toBe(answeredTab(0));
    answered = [];
    await signIn();
    await toAnswered();
    expect(document.querySelector(".ans-empty")?.textContent).toBe(NO_ANSWERED);
    expect(NO_ANSWERED).toBe("No answered cards in the last 30 days.");
  });
});

// An answered card whose ask is open reads its stage in Answered only: Under way left the open card's sheet.
describe("Cards › an answered card whose ask is open", () => {
  const AT = "2026-10-28T00:30:00.000Z";
  const under = () => document.querySelector<HTMLElement>(".ans-under");
  const openRows = () => [...document.querySelectorAll<HTMLElement>(".decide-card .ans-row")];

  beforeEach(() => {
    answered = answered.map((one) =>
      one.card.id === "pear"
        ? { ...one, ask: { state: "underWay", id: "a-2", stage: "building", stageAt: AT } }
        : one.card.id === "banner"
          ? { ...one, ask: { state: "done", id: "a-3", stage: "shipped", stageAt: AT, note: "deployed with PR 3990" } }
          : { ...one, ask: { state: "calledOff", id: "a-4", stage: "parked", stageAt: AT, note: "The owner kept the old chime" } },
    );
  });

  it("is not listed under the open card: the open card has the sheet", async () => {
    await signIn();
    expect(topId()).toBe("open-1");
    expect(under()).toBeNull();
    expect(openRows()).toEqual([]);
  });

  it("Reopen on its Answered row opens its card again", async () => {
    await signIn();
    await toAnswered();
    await reopenRow("pear");
    expect(againPosts).toEqual([{ id: "pear", rev: "pear-1" }]);
    expect(topId()).toBe("pear");
    expect(band()).not.toBeNull();
  });

  it("answered days ago, it stays on Answered with Reopen while its ask is under way, and sets no redraw loop", async () => {
    const OLD = new Date(Date.now() - 72 * 3600_000).toISOString();
    answered = answered.map((one) => (one.card.id === "pear" ? { ...one, reply: { ...one.reply, at: OLD } } : one));
    await signIn();
    await toAnswered();
    expect(row("pear").querySelector(".ans-you")?.textContent).toBe(youSaidUnderWay("Change it “slower, 2 s”", "building"));
    // An expiry already past would redraw at once and again: fake timers abort after 10,000 of them.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row("pear")).not.toBeNull();
    await reopenRow("pear");
    expect(againPosts).toEqual([{ id: "pear", rev: "pear-1" }]);
  });

  it("on Answered, under way says its stage, done says Done: <note>, and called off keeps the answer", async () => {
    await signIn();
    await toAnswered();
    expect(row("pear").querySelector(".ans-you")?.textContent).toBe(youSaidUnderWay("Change it “slower, 2 s”", "building"));
    expect(row("banner").querySelector(".ans-state")?.textContent).toBe(askDone("deployed with PR 3990"));
    expect(row("banner").querySelector(".ans-you")?.textContent).toBe(youAnswered("Yes, keep it", answered[0]!.reply.at));
    expect(row("billing").querySelector(".ans-you")?.textContent).toBe(youSaidCalledOff("Yes", "The owner kept the old chime"));
    expect(askDone()).toBe("Done");
  });

  it("with nothing open, the computer's pane shows the line saying so and no list under it", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }) as unknown as MediaQueryList,
    );
    needs = [];
    await signIn();
    seg("needs").click();
    await settle();
    expect(root.querySelector(".view.decide-pane .decide-card > .decide-none")).not.toBeNull();
    expect(under()).toBeNull();
    expect(openRows()).toEqual([]);
  });

  it("a card with no ask reads You: <answer> on Answered, as before", async () => {
    answered = answered.map(({ ask: _ask, ...one }) => one);
    await signIn();
    await toAnswered();
    expect(row("pear").querySelector(".ans-you")?.textContent).toBe(youAnswered("Change it “slower, 2 s”", answered[1]!.reply.at));
  });
});

describe("Cards › Answered on the computer", () => {
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }) as unknown as MediaQueryList,
    );
  });

  it("the switch sits in the middle pane, and Answered keeps its Reopen and Show done there", async () => {
    await signIn();
    const pane = root.querySelector<HTMLElement>(".view.decide-pane");
    expect(pane?.querySelector(".decide-segs")).not.toBeNull();
    expect(document.querySelector(".decide-sheet")).toBeNull();
    expect(topId()).toBe("open-1");
    await toAnswered();
    expect(side()).toBe("done");
    expect(pane?.querySelectorAll(".ans-row").length).toBe(3);
    expect(pane?.querySelector(".ans-done")).not.toBeNull();
    await reopenRow("pear");
    expect(againPosts).toEqual([{ id: "pear", rev: "pear-1" }]);
    expect(side()).toBe("needs");
    expect(topId()).toBe("pear");
    expect(band()).not.toBeNull();
  });

  it("a search hit for an answer from the wide home screen opens the pane on Answered, its row lit", async () => {
    await signIn();
    app.tab = "progress";
    changed();
    await settle();
    expect(root.querySelector(".view.decide-pane")).toBeNull();
    showAnswered(answered[1]!.reply);
    await settle();
    expect(side()).toBe("done");
    expect(root.querySelector<HTMLElement>(".view.decide-pane .ans-row.found")?.dataset.card).toBe("pear");
  });

  it("a search hit for an answer the list does not hold shows in the pane's Answered list", async () => {
    await signIn();
    const old = entry("maple", Date.now() - 40 * DAY, { decision: "reject" }, 3971).reply;
    showAnswered(old);
    await settle();
    expect(side()).toBe("done");
    const hit = root.querySelector<HTMLElement>('.view.decide-pane .ans-row[data-reply="r-maple"]');
    expect(hit?.classList.contains("found")).toBe(true);
    expect(hit?.querySelector(".ans-reopen")).toBeNull();
  });
});
