// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatMessage } from "../src/shared/command.js";
import { fakeServer, type FakeServer } from "./conversations-fake.js";

vi.mock("../web/src/voice.js", async (original) => ({
  ...((await original()) as object),
  say: () => {},
  canSpeak: () => true,
  unlockVoice: () => Promise.resolve(true),
  unlockOnTap: () => () => {},
  stopVoice: () => {},
}));

const chat = await import("../web/src/views/chat.js");
const { app, refresh, resetSession } = await import("../web/src/state.js");
const { fellAsleep, resetSleep } = await import("../web/src/rivet-sleep.js");

// The Chat badge's count in the order it was read: Chat's list read and the board's read, held
// and landed in either order through Chat itself, and Chat's own changes (a line read, a reply in) on top of them.

const at = (minute: number) => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();
const line = (id: string, conversation: string, minute: number, from: "rivet" | "owner" = "rivet"): ChatMessage => ({
  id,
  from,
  text: `Line ${id}`,
  at: at(minute),
  threadId: conversation,
  ...(from === "owner" ? { status: "replied" as const } : {}),
});
// g1 is Chat's; k1 and k9 are things. Nothing unread.
const MESSAGES = (): ChatMessage[] => [line("g1", "g1", 1, "owner"), line("g2", "g1", 2), line("k1", "k1", 3, "owner"), line("k2", "k1", 4), line("k9", "k9", 5, "owner")];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const BOARD = { updatedAt: at(0), needs: [], coming: [], chats: [], shipped: [] };

let server: FakeServer;
let root: HTMLElement;
let listeners: Record<string, ((event?: { data: string }) => void)[]> = {};
class FakeSource {
  static CLOSED = 2;
  readyState = 1;
  addEventListener(type: string, fn: (event?: { data: string }) => void) {
    (listeners[type] ??= []).push(fn);
  }
  close() {}
}
const fire = (type: string, data?: unknown) => {
  for (const fn of listeners[type] ?? []) fn(data === undefined ? undefined : { data: JSON.stringify(data) });
};

/** Conversation list reads held while `holding`: each answers as the server stood at its sending, once landed or failed. */
let holding = false;
let held: { land: () => void; fail: () => void }[] = [];
/** Chat's page leaves out these lines while set. */
let unloaded = new Set<string>();

async function route(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://x");
  const method = init?.method ?? "GET";
  if (url.pathname === "/api/board") return json({ version: 1, updatedAt: at(0), board: BOARD, minimised: [] });
  if (url.pathname === "/api/status") return json({ board: { version: 1, updatedAt: at(0) }, bridge: { connected: true, lastSeenAt: null } });
  if (url.pathname === "/api/replies") return json({ replies: [] });
  if (url.pathname === "/api/conversations" && method === "GET" && holding) {
    const answer = await server.fetch(input, init);
    return new Promise((resolve) => held.push({ land: () => resolve(answer), fail: () => resolve(json({ error: "down" }, 503)) }));
  }
  const response = await server.fetch(input, init);
  if (!unloaded.size || url.pathname !== "/api/chat" || method !== "GET") return response;
  const page = (await response.json()) as { messages: ChatMessage[] };
  return json({ ...page, messages: page.messages.filter((one) => !unloaded.has(one.id)) });
}

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const badge = () => [app.chatUnread, app.chatUnreadStale];
const readPosts = () => server.posted.filter((body) => body.action === "read").map((body) => body.ids);

async function onChat(): Promise<void> {
  chat.mount(root);
  await settle();
}

/** A reply in `conversation` the server holds, unread; `streamed` also sends it down Chat's stream. */
function reply(message: ChatMessage, streamed: boolean): void {
  server.messages.push(message);
  const id = message.threadId!;
  server.conversations.set(id, { ...server.conversations.get(id), unread: (server.conversations.get(id)?.unread ?? 0) + 1 });
  if (streamed) fire("message", message);
}

beforeEach(() => {
  server = fakeServer(MESSAGES(), { g1: { title: "Chat line" }, k1: { title: "One", thing: true }, k9: { title: "Nine", thing: true } });
  listeners = {};
  holding = false;
  held = [];
  unloaded = new Set();
  vi.stubGlobal("fetch", vi.fn(route));
  vi.stubGlobal("EventSource", FakeSource);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  app.chatFocus = null;
  root = document.createElement("main");
  document.body.replaceChildren(root);
});

afterEach(() => {
  chat.unmount();
  resetSleep();
  resetSession();
  app.board = null;
  app.status = null;
  vi.unstubAllGlobals();
});

describe("the Chat badge's count, in the order it was read", () => {
  for (const first of ["Chat's list", "the board's"] as const)
    it(`a count read failing after Chat's list read was sent leaves the badge not refreshed, ${first} landing first`, async () => {
      holding = true;
      await onChat();
      expect(held).toHaveLength(1);
      const board = refresh();
      await settle();
      expect(held).toHaveLength(2);
      const [list, boardCount] = held;
      if (first === "Chat's list") {
        list!.land();
        await settle();
        boardCount!.fail();
        await board;
      } else {
        boardCount!.fail();
        await board;
        list!.land();
      }
      await settle();
      expect(badge()).toEqual([0, true]);
    });

  for (const first of ["Chat's list", "the board's"] as const)
    it(`a board count read after Chat's list read wins and is current, ${first} landing first`, async () => {
      holding = true;
      await onChat();
      // A reply in k9, a thing whose lines Chat never shows read, comes after Chat's list read was sent.
      server.conversations.set("k9", { ...server.conversations.get("k9"), markedUnread: true });
      const board = refresh();
      await settle();
      const [list, boardCount] = held;
      if (first === "Chat's list") {
        list!.land();
        await settle();
        boardCount!.land();
        await board;
      } else {
        boardCount!.land();
        await board;
        list!.land();
      }
      await settle();
      expect(badge()).toEqual([1, false]);
    });

  it("a board read that fails as a whole, sent after Chat's list read, leaves the badge not refreshed", async () => {
    await onChat();
    expect(badge()).toEqual([0, false]);
    const routed = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      new URL(String(input), "http://x").pathname === "/api/replies" ? json({ error: "down" }, 500) : routed(input, init),
    );
    await refresh();
    expect(badge()).toEqual([0, true]);
  });

  it("a reply Chat reads moves the board's newer count, never Chat's older list counted again", async () => {
    await onChat();
    expect(badge()).toEqual([0, false]);
    // A thing Chat's list read had as read is unread on the server by the board's next read, with Chat's stream down.
    server.conversations.set("k9", { ...server.conversations.get("k9"), markedUnread: true });
    await refresh();
    expect(badge()).toEqual([1, false]);
    // A reply in Chat comes and Chat, at its newest, reads it at once.
    reply(line("g7", "g1", 60), true);
    await settle();
    expect(readPosts()).toContainEqual(["g1"]);
    expect(badge()).toEqual([1, false]);
    // Chat's list read after it agrees.
    await wait(450);
    await settle();
    expect(badge()).toEqual([1, false]);
  });

  it("a board count read after a failed one clears the not-refreshed mark, though it lands after a reply Chat read", async () => {
    await onChat();
    holding = true;
    const failing = refresh();
    await settle();
    held[0]!.fail();
    await failing;
    expect(badge()).toEqual([0, true]);
    const board = refresh();
    await settle();
    expect(held).toHaveLength(2);
    // The reply comes after the board's read was sent, and Chat reads it at once.
    // Chat counts a line once a session, whatever test it came in: a new id.
    reply(line("g8", "g1", 60), true);
    await settle();
    expect(readPosts()).toContainEqual(["g1"]);
    held[1]!.land();
    await board;
    await settle();
    expect(badge()).toEqual([0, false]);
  });

  it("a list read sent before Chat read a reply, landing after it, never takes the reply off the badge twice", async () => {
    // k9 is marked unread by hand: Chat never reads it. The thing k1's reply is unread, its line not on Chat's page yet.
    server.conversations.set("k9", { ...server.conversations.get("k9"), markedUnread: true });
    reply(line("k7", "k1", 60), false);
    unloaded = new Set(["k7"]);
    await onChat();
    expect(badge()).toEqual([2, false]);
    expect(readPosts()).toEqual([]);
    // Chat reads its list again (a conversation changed); the read is held.
    holding = true;
    fire("conversation", { id: "k1" });
    await wait(450);
    await settle();
    expect(held).toHaveLength(1);
    // The stream comes back: Chat's page now has the reply, and Chat reads it.
    unloaded = new Set();
    holding = false;
    fire("open");
    await settle();
    expect(readPosts()).toEqual([["k1"]]);
    expect(badge()).toEqual([1, false]);
    held[0]!.land();
    await settle();
    expect(badge()).toEqual([1, false]);
    expect(readPosts()).toEqual([["k1"]]);
  });

  it("a reply in after Chat read a thing keeps the thing unread when an older list read lands", async () => {
    // k9 is marked unread by hand: Chat never reads it. The thing k1's reply is unread, its line not on Chat's page yet.
    server.conversations.set("k9", { ...server.conversations.get("k9"), markedUnread: true });
    reply(line("k7", "k1", 60), false);
    unloaded = new Set(["k7"]);
    await onChat();
    expect(badge()).toEqual([2, false]);
    holding = true;
    fire("conversation", { id: "k1" });
    await wait(450);
    await settle();
    expect(held).toHaveLength(1);
    unloaded = new Set();
    holding = false;
    fire("open");
    await settle();
    expect(readPosts()).toEqual([["k1"]]);
    expect(badge()).toEqual([1, false]);
    // A reply comes into k1 after Chat read it, under a sheet so Chat does not read it, while the older list read is out.
    const sheet = document.createElement("div");
    sheet.className = "sheet-backdrop";
    document.body.append(sheet);
    reply(line("k8", "k1", 61), true);
    await settle();
    expect(readPosts()).toEqual([["k1"]]);
    expect(badge()).toEqual([2, false]);
    held[0]!.land();
    await settle();
    expect(badge()).toEqual([2, false]);
    // k1's row still counts the reply: Chat reads it once the sheet closes, and the badge takes k1 off, leaving k9.
    sheet.remove();
    await settle();
    expect(readPosts()).toEqual([["k1"], ["k1"]]);
    expect(badge()).toEqual([1, false]);
  });

  it("a list read failing while Rivet Cloud is asleep leaves the badge as it was, as the board's read does", async () => {
    holding = true;
    await onChat();
    expect(held).toHaveLength(1);
    fellAsleep();
    held[0]!.fail();
    await settle();
    expect(badge()).toEqual([0, false]);
  });
});
