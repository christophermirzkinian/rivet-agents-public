import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BATCH_QUIET_MS, CommandStore } from "../src/server/commandstore.js";
import { BridgeChannel } from "../src/server/events.js";
import { needRev } from "../src/server/http.js";
import { GOT_IT } from "../src/shared/answers.js";
import { PushService } from "../src/server/push.js";
import { WRITE_RETRIES, WRITE_RETRY_MS } from "../src/server/routes/conversations.js";
import { Store } from "../src/server/store.js";
import { boardSchema, needSchema } from "../src/shared/board.js";
import type { ChatMessage, ChatPage } from "../src/shared/command.js";
import { TEAM_ROOM_ID, UPDATES_ID, type ConversationDetail, type ConversationsResponse } from "../src/shared/conversations.js";
import type { ThreadPatch } from "../src/shared/threads.js";
import { bearer, BOARD_TOKEN, browser, fakeClock, REPLY_BOARD, revOf, startServer, type TestServer } from "./helpers.js";

// The server's writes after a request was answered, and the ones after an earlier committed step, survive a restart
// or go in with that step.

const T0 = Date.parse("2026-12-13T00:00:00.000Z");
const SHARED = "example-org/example-repo";

describe("writes held for the next start", () => {
  let dataDir: string;
  let server: TestServer;
  let cookie: string;
  let commands: CommandStore;
  let clock: ReturnType<typeof fakeClock>;
  let logs: string[];
  let seq = 0;

  const boot = async () => {
    server = await startServer({ RIVET_DATA_DIR: dataDir }, { now: clock.now, logs });
    cookie = server.cookie();
  };
  /** Stops the server and starts another over the same data, its mocks gone; `setup` mocks the new one's start. */
  const restart = async (setup?: () => void) => {
    await server.close();
    vi.restoreAllMocks();
    setup?.();
    await boot();
  };

  beforeEach(async () => {
    // Only intervals are faked: the retry runs on one.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    dataDir = mkdtempSync(join(tmpdir(), "held-writes-"));
    clock = fakeClock(T0);
    logs = [];
    await boot();
    commands = new CommandStore(dataDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    commands.close();
    await server.close();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const locked = () => {
    throw new Error("database is locked");
  };
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer(BOARD_TOKEN)) =>
    fetch(`${server.base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const owner = async (text: string): Promise<string> => {
    const response = await send("POST", "/api/chat", { clientId: `client-${(seq += 1)}`, text, conversation: null }, browser(cookie));
    expect(response.status).toBe(202);
    return ((await response.json()) as { id: string }).id;
  };
  /** Lists the conversations, as the app does before you write in them, and says whether this one is app-only. */
  const appOnly = async (id: string) => {
    const listed = (await (await send("GET", "/api/conversations", undefined, { cookie })).json()) as ConversationsResponse;
    return listed.conversations.find((row) => row.id === id)?.appOnly;
  };
  const open = async (id: string) => (await (await send("GET", `/api/conversations/${id}`, undefined, { cookie })).json()) as ConversationDetail;
  const chat = async () => ((await (await send("GET", "/api/chat?limit=50", undefined, browser(cookie))).json()) as ChatPage).messages.filter((one) => one.id !== UPDATES_ID && one.threadId !== TEAM_ROOM_ID);
  const held = () => commands.heldWrites().map((row) => row.kind);
  /** CommandStore's private patch write, which every thread patch, titled line and merge filing goes through. */
  const threadPatches = () => vi.spyOn(CommandStore.prototype as unknown as { writeThreadPatch: (id: string, patch: ThreadPatch, ...rest: unknown[]) => boolean }, "writeThreadPatch");

  it("lands a card answer whose line threw at the next start, once", async () => {
    const card = { id: "banner-copy", kind: "approval", title: "Lobby copy", repo: SHARED };
    const board = boardSchema.parse({ ...REPLY_BOARD, needs: [card] });
    server.app.store.putBoard(board, null);
    const need = board.needs[0]!;
    vi.spyOn(CommandStore.prototype, "addChatMessage").mockImplementation(locked);
    const reply = server.app.store.addReply({ clientId: "reply-once", itemId: need.id, itemTitle: need.title, decision: "reject", text: "Not yet", rev: needRev(need), item: need as never });
    const cardLines = () => commands.threadRows().flatMap((row) => commands.threadMessages(row.id, 100).messages).filter((message) => message.card === card.id);
    expect(cardLines()).toEqual([]);
    expect(commands.heldWrites().map((row) => row.key)).toEqual([`answer:${reply.id}`]);

    await restart();
    expect(cardLines().map((line) => line.id)).toEqual([reply.id]);
    expect(held()).toEqual([]);
    await restart();
    expect(cardLines().map((line) => line.id)).toEqual([reply.id]);
  });

  it("adds a card note once and marks the answer at the next start, though the mark threw after the line went in", async () => {
    const stored = server.app.store.getBoard();
    const u1 = needSchema.parse({ id: "u1", kind: "update", title: "Update u1", tag: "Merged", thread: "main", chat: "fixer", since: clock.now().toISOString() });
    expect(server.app.store.putBoard({ ...(stored?.board ?? boardSchema.parse({ ...REPLY_BOARD, needs: [] })), needs: [...(stored?.board.needs ?? []), u1] }, stored?.version ?? null)).toBeTruthy();
    const rev = await revOf(server.base, cookie, "u1");
    expect((await send("POST", "/api/replies", { clientId: "comment-u1", itemId: "u1", decision: "comment", text: "what broke it?", rev }, browser(cookie))).status).toBe(201);
    vi.spyOn(CommandStore.prototype, "setAck").mockImplementation(locked);
    const pushed = vi.spyOn(PushService.prototype, "notify");
    expect((await send("POST", "/api/board/needs/u1/comments", { text: "the cache, fixed" })).status).toBe(201);
    expect(pushed).toHaveBeenCalledTimes(1);
    expect((await chat()).map((message) => [message.from, message.text, message.ack?.text])).toEqual([
      ["owner", "Comment: what broke it?", undefined],
      ["rivet", "the cache, fixed", undefined],
    ]);
    expect(held()).toEqual(["card-note"]);

    // The line was pushed as it went in; the replay finds it there and pushes nothing again.
    let notify: { mock: { calls: unknown[] } } | undefined;
    await restart(() => {
      notify = vi.spyOn(PushService.prototype, "notify");
      vi.spyOn(CommandStore.prototype, "setAck").mockImplementationOnce(locked);
    });
    expect(held()).toEqual(["card-note"]);
    vi.advanceTimersByTime(WRITE_RETRY_MS);
    expect((await chat()).map((message) => [message.from, message.text, message.ack?.text])).toEqual([
      ["owner", "Comment: what broke it?", "replied below"],
      ["rivet", "the cache, fixed", undefined],
    ]);
    expect(held()).toEqual([]);
    expect(notify?.mock.calls).toEqual([]);
  });

  /** An update card u-<n> you commented on; the comment's line goes in unless `answerThrows`. */
  const commented = async (id: string, answerThrows = false) => {
    const stored = server.app.store.getBoard();
    const need = needSchema.parse({ id, kind: "update", title: `Update ${id}`, tag: "Merged", thread: "main", chat: "fixer", since: clock.now().toISOString() });
    expect(server.app.store.putBoard({ ...(stored?.board ?? boardSchema.parse({ ...REPLY_BOARD, needs: [] })), needs: [...(stored?.board.needs ?? []), need] }, stored?.version ?? null)).toBeTruthy();
    const rev = await revOf(server.base, cookie, id);
    const lines = answerThrows ? vi.spyOn(CommandStore.prototype, "addChatMessage").mockImplementation(locked) : null;
    expect((await send("POST", "/api/replies", { clientId: `comment-${id}`, itemId: id, decision: "comment", text: "what broke it?", rev }, browser(cookie))).status).toBe(201);
    lines?.mockRestore();
  };

  it("holds a card note while the card's answer is still to go in, then puts it under that answer", async () => {
    await commented("u2", true);
    expect(held()).toEqual(["answer"]);
    expect((await send("POST", "/api/board/needs/u2/comments", { text: "the cache, fixed" })).status).toBe(201);
    expect(await chat()).toEqual([]);
    expect(held().sort()).toEqual(["answer", "card-note"]);

    vi.advanceTimersByTime(WRITE_RETRY_MS);
    vi.advanceTimersByTime(WRITE_RETRY_MS);
    expect((await chat()).map((message) => [message.from, message.text, message.ack?.text])).toEqual([
      ["owner", "Comment: what broke it?", "replied below"],
      ["rivet", "the cache, fixed", undefined],
    ]);
    expect(held()).toEqual([]);
  });

  it("puts a card note in at once when its answer's line is in, though that answer stays held", async () => {
    const drops = vi.spyOn(CommandStore.prototype, "dropWrite").mockImplementation(locked);
    await commented("u4");
    drops.mockRestore();
    expect(held()).toEqual(["answer"]);
    expect((await send("POST", "/api/board/needs/u4/comments", { text: "the cache, fixed" })).status).toBe(201);
    expect((await chat()).map((message) => [message.from, message.text, message.ack?.text])).toEqual([
      ["owner", "Comment: what broke it?", "replied below"],
      ["rivet", "the cache, fixed", undefined],
    ]);
  });

  it("gives a card note an id no line has, though an earlier start's note took its time and count", async () => {
    await commented("u5");
    const [answer] = await chat();
    commands.addChatMessage({ id: `note-${clock.now().getTime()}-1`, from: "rivet", text: "an earlier start's note", at: clock.now().toISOString(), replyTo: answer!.id });
    expect((await send("POST", "/api/board/needs/u5/comments", { text: "the cache, fixed" })).status).toBe(201);
    expect((await chat()).map((message) => message.text)).toEqual(["Comment: what broke it?", "an earlier start's note", "the cache, fixed"]);
  });

  it("handles a Seen on its resend whose first try threw before it was handled, and relays it nowhere", async () => {
    const stored = server.app.store.getBoard();
    const need = needSchema.parse({ id: "u6", kind: "update", title: "Update u6", tag: "Merged", thread: "main", chat: "fixer", since: clock.now().toISOString() });
    expect(server.app.store.putBoard({ ...(stored?.board ?? boardSchema.parse({ ...REPLY_BOARD, needs: [] })), needs: [...(stored?.board.needs ?? []), need] }, stored?.version ?? null)).toBeTruthy();
    const rev = await revOf(server.base, cookie, "u6");
    const seen = () => send("POST", "/api/replies", { clientId: "client-seen-u6", itemId: "u6", decision: "seen", rev }, browser(cookie));
    vi.spyOn(Store.prototype, "markHandled").mockImplementation(locked);
    expect((await seen()).status).toBe(500);
    vi.restoreAllMocks();
    const relay = vi.spyOn(BridgeChannel.prototype, "send");
    const resent = await seen();
    expect(resent.status).toBe(200);
    expect(((await resent.json()) as { handled?: boolean }).handled).toBe(true);
    expect(server.app.store.hasSeenUpdate("u6", rev)).toBe(true);
    expect(relay).not.toHaveBeenCalled();
  });

  it("gives a card note an id of this start's when the check for one unused throws", async () => {
    await commented("u8");
    const [answer] = await chat();
    commands.addChatMessage({ id: `note-${clock.now().getTime()}-1`, from: "rivet", text: "an earlier start's note", at: clock.now().toISOString(), replyTo: answer!.id });
    vi.spyOn(CommandStore.prototype, "heldWrites").mockImplementationOnce(locked);
    expect((await send("POST", "/api/board/needs/u8/comments", { text: "the cache, fixed" })).status).toBe(201);
    expect(logs.some((line) => line.includes("not checked as unused: database is locked"))).toBe(true);
    expect((await chat()).map((message) => message.text)).toEqual(["Comment: what broke it?", "an earlier start's note", "the cache, fixed"]);
  });

  it("puts a comment's line under its update card on the resend when the first try's line threw, and only once", async () => {
    const stored = server.app.store.getBoard();
    const need = needSchema.parse({ id: "u7", kind: "update", title: "Update u7", tag: "Merged", thread: "main", chat: "fixer", since: clock.now().toISOString() });
    expect(server.app.store.putBoard({ ...(stored?.board ?? boardSchema.parse({ ...REPLY_BOARD, needs: [] })), needs: [...(stored?.board.needs ?? []), need] }, stored?.version ?? null)).toBeTruthy();
    const rev = await revOf(server.base, cookie, "u7");
    const comment = () => send("POST", "/api/replies", { clientId: "comment-u7", itemId: "u7", decision: "comment", text: "what broke it?", rev }, browser(cookie));
    vi.spyOn(Store.prototype, "putBoard").mockImplementationOnce(locked);
    expect((await comment()).status).toBe(500);
    vi.restoreAllMocks();
    const comments = () => server.app.store.getBoard()?.board.needs.find((one) => one.id === "u7")?.comments?.map((one) => one.from) ?? [];
    expect(comments()).toEqual([]);
    expect((await comment()).status).toBe(200);
    expect(comments()).toEqual(["owner"]);
    expect((await comment()).status).toBe(200);
    expect(comments()).toEqual(["owner"]);
  });

  it("relays on its resend a bare Got it on a card with other options, though the card changed since", async () => {
    const stored = server.app.store.getBoard();
    const mail = { id: "mail-1", kind: "decision", title: "Mail", ask: "Send it?", options: [{ label: GOT_IT }, { label: "Fix it now" }] };
    const board = boardSchema.parse({ ...(stored?.board ?? REPLY_BOARD), needs: [mail] });
    expect(server.app.store.putBoard(board, stored?.version ?? null)).toBeTruthy();
    const rev = await revOf(server.base, cookie, "mail-1");
    const tap = () => send("POST", "/api/replies", { clientId: "client-mail-1", itemId: "mail-1", decision: "choice", choice: GOT_IT, rev }, browser(cookie));
    vi.spyOn(BridgeChannel.prototype, "send").mockImplementation(locked);
    expect((await tap()).status).toBe(500);
    vi.restoreAllMocks();
    const now = server.app.store.getBoard()!;
    expect(server.app.store.putBoard({ ...now.board, needs: [] }, now.version)).toBeTruthy();

    const relay = vi.spyOn(BridgeChannel.prototype, "send");
    const resent = await tap();
    expect(resent.status).toBe(200);
    const reply = (await resent.json()) as { id: string; handled?: boolean };
    expect(relay.mock.calls.map(([one]) => one.id)).toEqual([reply.id]);
    expect(reply.handled).toBeFalsy();
  });

  it("never replaces a newer mark on the answer when a card note is done again", async () => {
    await commented("u3");
    const marks = vi.spyOn(CommandStore.prototype, "setAck").mockImplementation(locked);
    expect((await send("POST", "/api/board/needs/u3/comments", { text: "the cache, fixed" })).status).toBe(201);
    marks.mockRestore();
    const [answer] = await chat();
    commands.setAck(answer!.id, "on it", "2026-12-13T01:00:00.000Z");
    await restart();
    expect((await chat()).map((message) => [message.from, message.ack?.text])).toEqual([
      ["owner", "on it"],
      ["rivet", undefined],
    ]);
    expect(held()).toEqual([]);
  });

  it("writes say --new's line and its title together, or neither", async () => {
    const real = (CommandStore.prototype as unknown as { writeThreadPatch: (...args: unknown[]) => boolean }).writeThreadPatch;
    const patches = threadPatches().mockImplementation(function (this: CommandStore, id, patch, ...rest) {
      if (patch.title === "Nightly report") locked();
      return real.call(this, id, patch, ...rest);
    });
    expect((await send("POST", "/api/bridge/say", { text: "Six PRs merged overnight.", new: true, title: "Nightly report" })).status).toBe(500);
    expect((await chat()).map((message) => message.text)).not.toContain("Six PRs merged overnight.");
    patches.mockRestore();
    const response = await send("POST", "/api/bridge/say", { text: "Six PRs merged overnight.", new: true, title: "Nightly report" });
    expect(response.status).toBe(201);
    const started = (await response.json()) as { id: string };
    expect((await open(started.id)).conversation).toMatchObject({ title: "Nightly report" });
    expect((await chat()).filter((message) => message.text === "Six PRs merged overnight.")).toHaveLength(1);
  });

  // A say's line, its title and your lines it answers go in as one write, and a card replying to you is taken back when
  // that write throws, so the writer's resend after the 500 adds the line, and the card, once.
  describe("a say resent after a 500", () => {
    const rivet = async (text: string) => (await chat()).filter((message) => message.from === "rivet" && message.text === text);
    const cards = () => (server.app.store.getBoard()?.board.needs ?? []).filter((need) => need.id.startsWith("out-") || need.id.startsWith("ask-"));

    it("adds a reply's line once when marking your line replied threw", async () => {
      const asked = await owner("Is the banner copy in?");
      const marks = vi.spyOn(CommandStore.prototype, "markReplied").mockImplementationOnce(locked);
      const pushed = vi.spyOn(PushService.prototype, "notify");
      expect((await send("POST", "/api/bridge/say", { text: "Yes, merged at 10:40.", replyTo: asked })).status).toBe(500);
      expect(await rivet("Yes, merged at 10:40.")).toEqual([]);
      expect(pushed).not.toHaveBeenCalled();
      marks.mockRestore();
      expect((await send("POST", "/api/bridge/say", { text: "Yes, merged at 10:40.", replyTo: asked })).status).toBe(201);
      expect(await rivet("Yes, merged at 10:40.")).toHaveLength(1);
      expect((await chat()).find((message) => message.id === asked)?.status).toBe("replied");
      expect(pushed).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a decision card (say --card)", { text: "Lobby copy is live on staging\nKeep it?", card: true }],
      ["a question card (a reply ending in ?)", { text: "Gold or silver for the podium?" }],
    ])("makes %s once when its line threw", async (_name, body) => {
      const asked = await owner("Lobby copy, ready?");
      const lines = vi.spyOn(CommandStore.prototype, "addChatMessage").mockImplementationOnce(locked);
      const pushed = vi.spyOn(server.app.push, "notifyNewNeeds");
      const filed = vi.spyOn(CommandStore.prototype, "fileCard");
      expect((await send("POST", "/api/bridge/say", { ...body, replyTo: asked })).status).toBe(500);
      // Taken back before it was ever pushed, and its filing with it.
      expect(cards()).toEqual([]);
      expect(pushed.mock.calls.flatMap(([added]) => added)).toEqual([]);
      const first = filed.mock.calls.map(([one]) => one.card);
      expect(first).toHaveLength(1);
      expect(commands.cardConversation(first[0]!)).toBeNull();
      lines.mockRestore();
      const response = await send("POST", "/api/bridge/say", { ...body, replyTo: asked });
      expect(response.status).toBe(201);
      const { card } = (await response.json()) as { card: string };
      expect(cards().map((need) => need.id)).toEqual([card]);
      expect(pushed.mock.calls.flatMap(([added]) => added.map((need) => need.id))).toEqual([card]);
      expect((await chat()).filter((message) => message.from === "rivet" && message.card === card)).toHaveLength(1);
      expect((await chat()).find((message) => message.id === asked)?.status).toBe("replied");
    });

    it("makes a card answering a Team room line once when marking that line threw", async () => {
      // The room opens with an agent's line, as team.test.ts starts it.
      expect((await send("POST", "/api/team/message", { id: "toolu_1", from: "notes-app-build", to: "monitor-one", text: "Forms reworked." })).status).toBeLessThan(300);
      const room = await send("POST", "/api/chat", { clientId: `client-${(seq += 1)}`, text: "Ship the banner?", conversation: TEAM_ROOM_ID }, browser(cookie));
      expect(room.status).toBe(202);
      const asked = ((await room.json()) as { id: string }).id;
      const marks = vi.spyOn(CommandStore.prototype, "markReplied").mockImplementationOnce(locked);
      const pushed = vi.spyOn(server.app.push, "notifyNewNeeds");
      const body = { text: "Lobby is ready\nShip it?", card: true, replyTo: asked };
      expect((await send("POST", "/api/bridge/say", body)).status).toBe(500);
      expect(cards()).toEqual([]);
      marks.mockRestore();
      const response = await send("POST", "/api/bridge/say", body);
      expect(response.status).toBe(201);
      const { card } = (await response.json()) as { card: string };
      expect(cards().map((need) => need.id)).toEqual([card]);
      expect(pushed.mock.calls.flatMap(([added]) => added.map((need) => need.id))).toEqual([card]);
      expect((await send("GET", `/api/conversations/${TEAM_ROOM_ID}`, undefined, { cookie }).then((one) => one.json()) as ConversationDetail).messages.find((message) => message.id === asked)?.status).toBe("replied");
    });

    it("leaves no card line behind for a room card its ask placed, when it is taken back", async () => {
      const banner = await owner("Lobby copy");
      expect((await send("POST", "/api/asks", { id: "a-77", words: "Lobby copy", replyId: banner, stage: "building" })).status).toBe(201);
      expect((await send("POST", "/api/team/message", { id: "toolu_1", from: "notes-app-build", to: "monitor-one", text: "Forms reworked." })).status).toBeLessThan(300);
      const room = await send("POST", "/api/chat", { clientId: `client-${(seq += 1)}`, text: "Ship the banner?", conversation: TEAM_ROOM_ID }, browser(cookie));
      const asked = ((await room.json()) as { id: string }).id;
      // The board write posts the card's line in the ask's conversation, as the say did not file it first.
      const posted = async () => (await open(banner)).messages.filter((message) => message.from === "rivet" && message.posted);
      // An open app hears the line posted, then hears it go.
      const controller = new AbortController();
      const stream = await fetch(`${server.base}/api/chat/stream`, { headers: { cookie }, signal: controller.signal });
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let heard = "";
      void (async () => {
        for (;;) {
          const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (done) return;
          heard += decoder.decode(value, { stream: true });
        }
      })();
      const frames = () =>
        heard
          .split("\n\n")
          .slice(0, -1)
          .filter((frame) => frame.startsWith("event: message"))
          .map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as ChatMessage);
      const marks = vi.spyOn(CommandStore.prototype, "markReplied").mockImplementationOnce(locked);
      const body = { text: "Lobby is ready\nShip it?", card: true, replyTo: asked, ask: "a-77" };
      expect((await send("POST", "/api/bridge/say", body)).status).toBe(500);
      for (let i = 0; i < 100 && !frames().some((message) => message.status === "cancelled"); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      const line = frames().filter((message) => message.from === "rivet" && message.posted);
      expect(line).toHaveLength(1);
      expect(frames().filter((message) => message.status === "cancelled").map((message) => message.id)).toEqual([line[0]!.id]);
      expect(cards()).toEqual([]);
      expect(await posted()).toEqual([]);
      expect(server.app.store.getBoard()?.board.needs.some((need) => need.askId === "a-77")).toBe(false);
      marks.mockRestore();
      const response = await send("POST", "/api/bridge/say", body);
      expect(response.status).toBe(201);
      const { card } = (await response.json()) as { card: string };
      expect((await posted()).map((message) => message.posted?.id)).toEqual([card]);
    });

    it("answers 201 for a card once the board is written, though recording its media after it throws", async () => {
      const asked = await owner("Lobby copy, ready?");
      vi.spyOn(CommandStore.prototype, "recordCards").mockImplementationOnce(locked);
      const pushed = vi.spyOn(server.app.push, "notifyNewNeeds");
      const response = await send("POST", "/api/bridge/say", { text: "Lobby copy is live\nKeep it?", card: true, replyTo: asked });
      expect(response.status).toBe(201);
      const { card } = (await response.json()) as { card: string };
      expect(cards().map((need) => need.id)).toEqual([card]);
      expect(pushed.mock.calls.flatMap(([added]) => added.map((need) => need.id))).toEqual([card]);
      expect(logs.some((line) => line.includes("media not recorded after a board write"))).toBe(true);
    });

    it("leaves no filing for a card whose board write threw before it kept the card", async () => {
      const asked = await owner("Lobby copy, ready?");
      const filed = vi.spyOn(CommandStore.prototype, "fileCard");
      const boards = vi.spyOn(Store.prototype, "putBoard").mockImplementationOnce(locked);
      expect((await send("POST", "/api/bridge/say", { text: "Lobby copy is live\nKeep it?", card: true, replyTo: asked })).status).toBe(500);
      boards.mockRestore();
      expect(cards()).toEqual([]);
      const first = filed.mock.calls.map(([one]) => one.card);
      expect(first).toHaveLength(1);
      expect(commands.cardConversation(first[0]!)).toBeNull();
    });

    it("answers 201 when a step after the write throws, so nothing is resent", async () => {
      const asked = await owner("Deploy done?");
      vi.spyOn(PushService.prototype, "notify").mockImplementation(locked);
      expect((await send("POST", "/api/bridge/say", { text: "Deployed, marker verified.", replyTo: asked })).status).toBe(201);
      expect(await rivet("Deployed, marker verified.")).toHaveLength(1);
      expect(logs.some((line) => line.includes("say push failed after its write"))).toBe(true);
    });
  });

  it("files a merged app-only conversation's project in the merge's own transaction", async () => {
    await appOnly("");
    const private1 = await owner("Reading list");
    expect((await send("PATCH", `/api/threads/${private1}`, { project: "personal" })).status).toBe(200);
    clock.advance(BATCH_QUIET_MS);
    const private2 = await owner("Pitch deck");
    expect((await send("PATCH", `/api/threads/${private2}`, { project: "personal" })).status).toBe(200);
    clock.advance(BATCH_QUIET_MS);
    expect([await appOnly(private1), await appOnly(private2)]).toEqual([true, true]);
    const real = (CommandStore.prototype as unknown as { writeThreadPatch: (...args: unknown[]) => boolean }).writeThreadPatch;
    const patches = threadPatches().mockImplementation(function (this: CommandStore, id, patch, ...rest) {
      if (id === private1 && patch.project !== undefined) locked();
      return real.call(this, id, patch, ...rest);
    });
    const merge = () => send("POST", `/api/conversations/${private2}/merge`, { into: private1 }, browser(cookie));
    expect((await merge()).status).toBe(500);
    // Nothing moved: the project and the move go in together.
    expect((await open(private2)).messages.map((message) => message.threadId ?? message.id)).toEqual([private2]);
    patches.mockRestore();
    expect((await merge()).status).toBe(200);
    expect((await open(private1)).messages.map((message) => message.id)).toContain(private2);
    expect(await appOnly(private1)).toBe(true);
  });

  describe("a card answer kept as answered, and its ask", () => {
    const card = (id: string, askId: string) => ({ id, kind: "decision", title: `Layout ${id}`, ask: "A or B?", options: [{ label: "A" }, { label: "B" }], askId });
    const ask = async (id: string) => expect((await send("POST", "/api/asks", { id, words: `Layout ${id}`, stage: "building" })).status).toBe(201);
    const pick = async (clientId: string, itemId: string) =>
      send("POST", "/api/replies", { clientId, itemId, decision: "choice", choice: "A", rev: await revOf(server.base, cookie, itemId) }, browser(cookie));

    beforeEach(async () => {
      await ask("a-1");
      await ask("a-2");
      server.app.store.putBoard(boardSchema.parse({ ...REPLY_BOARD, needs: [card("pick-1", "a-1"), card("pick-2", "a-2")] }), null);
    });

    it("keeps one whose keeping threw on its resend, and at the next start for one never sent again", async () => {
      vi.spyOn(Store.prototype, "keepAnswered").mockImplementation(locked);
      const first = await pick("client-pick-1", "pick-1");
      expect(first.status).toBe(500);
      expect((await pick("client-pick-2", "pick-2")).status).toBe(500);
      expect(server.app.store.keptAnsweredCard("pick-1")).toBeNull();
      expect(server.app.store.getAsk("a-1")?.cardId).toBeUndefined();
      vi.restoreAllMocks();

      const resent = await pick("client-pick-1", "pick-1");
      expect(resent.status).toBe(200);
      const reply = (await resent.json()) as { id: string };
      expect(server.app.store.keptAnsweredCard("pick-1")).toMatchObject({ replyId: reply.id });
      expect(server.app.store.getAsk("a-1")?.cardId).toBe("pick-1");
      // The other app never sends it again: the next start keeps it.
      expect(server.app.store.keptAnsweredCard("pick-2")).toBeNull();
      await restart();
      expect(server.app.store.keptAnsweredCard("pick-2")).toMatchObject({ replyId: server.app.store.getReplyByClientId("client-pick-2")!.id });
      expect(server.app.store.getAsk("a-2")?.cardId).toBe("pick-2");
    });

    it("relays on its resend one whose first try threw before the relay, and never links again an ask unlinked since", async () => {
      vi.spyOn(BridgeChannel.prototype, "send").mockImplementation(locked);
      expect((await pick("client-pick-1", "pick-1")).status).toBe(500);
      expect(server.app.store.getAsk("a-1")?.cardId).toBe("pick-1");
      vi.restoreAllMocks();
      // The store stamps a reply by the wall clock: the unlink is put a year past it.
      clock.advance(Date.now() - T0 + 365 * 86_400_000);
      expect((await send("PATCH", "/api/asks/a-1", { cardId: null })).status).toBe(200);
      expect(server.app.store.getAsk("a-1")?.cardId).toBeUndefined();

      const relay = vi.spyOn(BridgeChannel.prototype, "send");
      const resent = await pick("client-pick-1", "pick-1");
      expect(resent.status).toBe(200);
      expect(relay.mock.calls.map(([reply]) => reply.id)).toEqual([((await resent.json()) as { id: string }).id]);
      expect(server.app.store.getAsk("a-1")?.cardId).toBeUndefined();
      await restart();
      expect(server.app.store.getAsk("a-1")?.cardId).toBeUndefined();
    });

    it("answers a resend 200 for an answer already in, though its keeping throws again", async () => {
      vi.spyOn(Store.prototype, "keepAnswered").mockImplementation(locked);
      expect((await pick("client-pick-1", "pick-1")).status).toBe(500);
      expect((await pick("client-pick-1", "pick-1")).status).toBe(200);
      expect(logs.some((line) => line.includes("to pick-1 not finished on a resend: database is locked"))).toBe(true);
    });

    it("never relays on a resend an answer the bridge has taken already", async () => {
      const first = await pick("client-pick-1", "pick-1");
      expect(first.status).toBe(201);
      const { id } = (await first.json()) as { id: string };
      server.app.store.applyAck({ id, delivery: { at: clock.now().toISOString(), target: "rivet" } });
      const relay = vi.spyOn(BridgeChannel.prototype, "send");
      expect((await pick("client-pick-1", "pick-1")).status).toBe(200);
      expect(relay).not.toHaveBeenCalled();
    });

    it("makes a card already kept its ask's card at the next start, when linking threw after the keeping", async () => {
      vi.spyOn(Store.prototype, "replaceAsk").mockImplementation(locked);
      expect((await pick("client-pick-1", "pick-1")).status).toBe(500);
      expect(server.app.store.keptAnsweredCard("pick-1")).not.toBeNull();
      expect(server.app.store.getAsk("a-1")?.cardId).toBeUndefined();
      await restart();
      expect(server.app.store.getAsk("a-1")?.cardId).toBe("pick-1");
    });
  });
});
