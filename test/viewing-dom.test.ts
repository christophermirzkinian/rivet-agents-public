// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeAnswered, HELD_WAIT_MS, heldWaiting, ringHeldNow, syncHeld, watchViewing, workerRefresh, type Viewing } from "../web/src/push.js";
import { closeSheet, openSheet } from "../web/src/views/sheet.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("what the app tells the service worker it shows", () => {
  let posted: Record<string, unknown>[];
  let view: Viewing | null;
  let stop: () => void;

  beforeEach(() => {
    posted = [];
    view = { tab: "feed", card: "c1", chat: "k1" };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: { postMessage: (message: Record<string, unknown>) => posted.push(message) }, addEventListener: () => {}, removeEventListener: () => {} },
    });
    stop = watchViewing(() => view);
  });
  afterEach(() => {
    stop();
    closeSheet();
    document.body.replaceChildren();
  });

  it("reports the card and chat on screen, and nothing while a sheet covers them", async () => {
    expect(posted.at(-1)).toMatchObject({ type: "viewing", tab: "feed", card: "c1", chat: "k1", visible: true });

    openSheet("Settings", { mount: (el) => el.append("settings"), unmount: () => {} });
    await tick();
    expect(posted.at(-1)).toEqual({ type: "viewing", tab: "feed", visible: true });

    closeSheet();
    await tick();
    expect(posted.at(-1)).toMatchObject({ card: "c1", chat: "k1" });
  });

  it("reports nothing while the feed's own comment sheet covers the view", async () => {
    const backdrop = document.createElement("div");
    backdrop.className = "sheet-backdrop";
    document.body.append(backdrop);
    await tick();
    expect(posted.at(-1)).toEqual({ type: "viewing", tab: "feed", visible: true });
    backdrop.remove();
    await tick();
    expect(posted.at(-1)).toMatchObject({ card: "c1", chat: "k1" });
  });

  it("re-reports when an iPhone clip enters native full screen", async () => {
    const video = document.createElement("video");
    document.body.append(video);
    await tick();
    const before = posted.length;
    view = { tab: "feed", card: "c3", chat: null };
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    await tick();
    expect(posted.slice(before)).toEqual([{ type: "viewing", tab: "feed", card: "c3", visible: true }]);
  });

  it("re-reports after a redraw moves to another card, once per change", async () => {
    const before = posted.length;
    view = { tab: "feed", card: "c2", chat: null };
    document.body.append(document.createElement("div"));
    await tick();
    expect(posted.slice(before)).toEqual([{ type: "viewing", tab: "feed", card: "c2", visible: true }]);
    document.body.append(document.createElement("div"));
    await tick();
    expect(posted).toHaveLength(before + 1);
  });

  it("reports nothing shown once signed out", async () => {
    view = null;
    document.body.append(document.createElement("div"));
    await tick();
    expect(posted.at(-1)).toEqual({ type: "viewing", tab: "signed-out", visible: true });
  });
});

describe("a refresh from the service worker", () => {
  let posted: Record<string, unknown>[];
  beforeEach(() => {
    posted = [];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: { postMessage: (message: Record<string, unknown>) => posted.push(message) } },
    });
  });

  it("reloads the chat thread for a chat push and the board for a card push, and acknowledges each redraw", async () => {
    const chat = vi.fn(async () => true);
    const board = vi.fn(async () => true);
    await workerRefresh({ type: "refresh", id: "1", chat: "k1" } as { chat?: unknown }, chat, board, () => "k1");
    expect([chat.mock.calls.length, board.mock.calls.length]).toEqual([1, 0]);
    await workerRefresh({ type: "refresh", id: "2", card: "c1" } as { chat?: unknown }, chat, board, () => null);
    expect([chat.mock.calls.length, board.mock.calls.length]).toEqual([1, 1]);
    expect(posted).toEqual([
      { type: "refresh-ack", id: "1" },
      { type: "refresh-ack", id: "2" },
    ]);
  });

  it("does not acknowledge a refresh that did not redraw", async () => {
    await workerRefresh({ type: "refresh", id: "1", chat: "k1" } as { chat?: unknown }, async () => false, async () => true, () => "k1");
    await workerRefresh({ type: "refresh", id: "2", card: "c1" } as { chat?: unknown }, async () => true, async () => false, () => null);
    expect(posted).toEqual([]);
  });

  it("does not acknowledge a chat push once its conversation is no longer open", async () => {
    // Back on the list, or in another conversation, when the refresh lands: the notification stands.
    await workerRefresh({ type: "refresh", id: "1", chat: "k1" } as { chat?: unknown }, async () => true, async () => true, () => null);
    await workerRefresh({ type: "refresh", id: "2", chat: "k1" } as { chat?: unknown }, async () => true, async () => true, () => "w1");
    expect(posted).toEqual([]);
  });

  it("does not acknowledge a redraw behind a sheet", async () => {
    openSheet("Settings", { mount: (el) => el.append("settings"), unmount: () => {} });
    await workerRefresh({ type: "refresh", id: "1", chat: "k1" } as { chat?: unknown }, async () => true, async () => true, () => "k1");
    closeSheet();
    const backdrop = document.createElement("div");
    backdrop.className = "sheet-backdrop";
    document.body.append(backdrop);
    await workerRefresh({ type: "refresh", id: "2", card: "c1" } as { chat?: unknown }, async () => true, async () => true, () => "k1");
    backdrop.remove();
    expect(posted).toEqual([]);
  });
});

describe("a card push held back to ring later (sweep 29 Nov)", () => {
  let posted: Record<string, unknown>[];
  const held = () => posted.filter((message) => message.type === "held");
  let deck: { id: string; rev: string; title: string }[];
  /** The server's board as the next read finds it; null: the read fails. */
  let server: { id: string; rev: string; title: string }[] | null;
  let reads: number;
  /** While set, the board read waits on it. */
  let slow: Promise<void> | null;
  const board = async () => {
    reads++;
    if (slow) await slow;
    if (!server) return false;
    deck = server;
    return true;
  };
  const refreshCard = (id: string, card = "c1") => workerRefresh({ type: "refresh", id, card } as { card?: unknown }, async () => true, async () => true, () => null);
  let shown: DocumentVisibilityState;
  const hide = () => {
    shown = "hidden";
    ringHeldNow();
  };
  /** A board read that waits until `release()`. */
  const slowRead = () => {
    let release!: () => void;
    slow = new Promise<void>((resolve) => { release = resolve; });
    return () => { slow = null; release(); };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    posted = [];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: { postMessage: (message: Record<string, unknown>) => posted.push(message) }, addEventListener: () => {}, removeEventListener: () => {} },
    });
    vi.stubGlobal("Notification", { permission: "granted" });
    localStorage.clear();
    deck = [{ id: "c1", rev: "r1", title: "Card c1" }];
    server = deck;
    reads = 0;
    slow = null;
    shown = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => shown);
    heldWaiting(() => deck, board);
  });
  afterEach(() => {
    syncHeld("all");
    heldWaiting(() => []);
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("acks a card push, then after five minutes asks the worker to ring it if the deck still holds it", async () => {
    await refreshCard("1");
    expect(posted).toEqual([{ type: "refresh-ack", id: "1" }]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS - 1);
    expect(held()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: ["c1"], muted: false }]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toHaveLength(1);
  });

  it("a second push for the card restarts its timer", async () => {
    await refreshCard("1");
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS - 1000);
    await refreshCard("2");
    await vi.advanceTimersByTimeAsync(1000);
    expect(held()).toEqual([]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toHaveLength(1);
  });

  it("going hidden reads the board, rings every held card still waiting at once, and clears the timers", async () => {
    await refreshCard("1");
    hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: "all", muted: false }]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toHaveLength(1);
  });

  it("a card answered on another device since the last poll never rings: the timer reads the board first", async () => {
    await refreshCard("1");
    server = [];
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toEqual([{ type: "held", waiting: [], ring: ["c1"], muted: false }]);
  });

  it("going hidden after an answer on another device tells the worker it no longer waits", async () => {
    await refreshCard("1");
    server = [];
    hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(held()).toEqual([{ type: "held", waiting: [], ring: "all", muted: false }]);
  });

  it("with the board unreadable rings nothing, and tries again a round later", async () => {
    await refreshCard("1");
    server = null;
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toEqual([]);
    server = deck;
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: ["c1"], muted: false }]);
  });

  it("an unreadable board as the page goes hidden starts the card's 5 minutes again", async () => {
    await refreshCard("1");
    server = null;
    hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(held()).toEqual([]);
    shown = "visible";
    server = deck;
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS - 1);
    expect(held()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: ["c1"], muted: false }]);
  });

  it("a hidden read landing back on screen rings only the cards held before the hide", async () => {
    await refreshCard("1");
    const release = slowRead();
    hide();
    shown = "visible";
    await refreshCard("2", "c2");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: ["c1"], muted: false }]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held().at(-1)).toMatchObject({ ring: ["c2"] });
    expect(held()).toHaveLength(2);
  });

  it("a page with no timers of its own (loaded since the hold) still rings every held card when the hidden read lands back on screen", async () => {
    const release = slowRead();
    hide();
    shown = "visible";
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: "all", muted: false }]);
  });

  it("a card pushed again after the page came back keeps its new 5 minutes when the hidden read lands", async () => {
    await refreshCard("1");
    const release = slowRead();
    hide();
    shown = "visible";
    await refreshCard("2");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: [], muted: false }]);
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held().at(-1)).toMatchObject({ ring: ["c1"] });
  });

  it("closeAnswered tells the worker what still waits, ringing nothing", async () => {
    await closeAnswered(new Set(["c1"]), { getNotifications: async () => [] });
    expect(held()).toEqual([{ type: "held", waiting: [{ id: "c1", rev: "r1" }], ring: [], muted: false }]);
  });

  it("is muted with pushes turned off on the device, or notifications not allowed", () => {
    localStorage.setItem("rivet.push.off", "1");
    syncHeld("all");
    expect(held().at(-1)).toMatchObject({ muted: true });
    localStorage.clear();
    vi.stubGlobal("Notification", { permission: "denied" });
    syncHeld("all");
    expect(held().at(-1)).toMatchObject({ muted: true });
  });

  it("a chat push sets no timer", async () => {
    await workerRefresh({ type: "refresh", id: "1", chat: "k1" } as { chat?: unknown }, async () => true, async () => true, () => "k1");
    await vi.advanceTimersByTimeAsync(HELD_WAIT_MS);
    expect(held()).toEqual([]);
  });
});
