import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandStore } from "../src/server/commandstore.js";
import { Store } from "../src/server/store.js";
import type { ThreadDetail } from "../src/shared/threads.js";
import { bearer, BOARD_TOKEN, browser, revOf, startServer, type TestServer } from "./helpers.js";

// The thread routes worked out every thread's status (summaries()) for reads that need only card ownership or
// the folders, and more than once in one request: once per card a board write files, twice per thread change, once per
// thread a chat move moved. On the real stores at scale, a request now works every status out at most once, and card
// placing, card threads and answers never do.

const THREADS = 1500;
const CARDS = 60;

let server: TestServer;
let cookie: string;

beforeEach(async () => {
  server = await startServer();
  cookie = server.cookie();
  const commands = new CommandStore(server.dataDir);
  const db = (commands as unknown as { db: { exec(sql: string): void } }).db;
  const at = Date.now() - 3 * 86_400_000;
  db.exec("BEGIN");
  for (let n = 0; n < THREADS; n++) {
    commands.addChatMessage({ id: `thread-${n}`, from: "rivet", text: `Note ${n}: #${1000 + (n % 400)} with chat-${n % 90}-x`, at: new Date(at + n * 1_000).toISOString() });
  }
  db.exec("COMMIT");
  commands.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
});

const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer(BOARD_TOKEN)) =>
  fetch(`${server.base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const board = {
  updatedAt: new Date().toISOString(),
  needs: Array.from({ length: CARDS }, (_, n) => ({ id: `scale-card-${n}`, kind: "approval", title: `Scale card ${n}`, chat: `chat-${n}-x`, pr: 1000 + n })),
};

/** How often one request works out every thread's status, every thread's links, what messages say, and the live state. */
async function reads(request: () => Promise<Response>, status: number): Promise<{ full: number; linked: number; mentions: number; live: number; ms: number }> {
  const full = vi.spyOn(CommandStore.prototype, "conversationsOfCards");
  const linked = vi.spyOn(CommandStore.prototype, "allThreadSteps");
  const mentions = vi.spyOn(CommandStore.prototype, "threadMentions");
  const live = vi.spyOn(Store.prototype, "getWorkers");
  const started = performance.now();
  const response = await request();
  const ms = performance.now() - started;
  expect(response.status).toBe(status);
  await response.arrayBuffer();
  const counts = { full: full.mock.calls.length, linked: linked.mock.calls.length, mentions: mentions.mock.calls.length, live: live.mock.calls.length, ms };
  for (const spy of [full, linked, mentions, live]) spy.mockRestore();
  return counts;
}

describe("thread reads at scale", () => {
  it("works every thread's status out at most once a request, and never to place, link or answer a card", async () => {
    // Every new card is placed against the threads as the cards before it left them, so each reads the links afresh;
    // none reads a status. Placing never reads what messages name, nor the live state that picks what they are read for:
    // a thread that only mentions a card's PR or chat is too weak to file it in.
    const put = await reads(() => send("PUT", "/api/board", board), 200);
    expect(put).toMatchObject({ full: 0, linked: CARDS, mentions: 0, live: 0 });
    for (const n of [0, 7, 59]) {
      const filed = (await (await send("GET", `/api/card-conversations/scale-card-${n}`)).json()) as { conversation: unknown };
      expect(filed.conversation, `scale-card-${n}`).toBeNull();
    }

    const cardThreads = await reads(() => send("GET", "/api/card-threads", undefined, { cookie }), 200);
    expect(cardThreads).toMatchObject({ full: 0, linked: 1 });

    expect(await reads(() => send("GET", "/api/threads", undefined, { cookie }), 200)).toMatchObject({ full: 1 });
    expect(await reads(() => send("GET", "/api/conversations", undefined, { cookie }), 200)).toMatchObject({ full: 1 });
    // An opened conversation's thread and its row in the list come from one read.
    expect(await reads(() => send("GET", "/api/conversations/thread-7", undefined, { cookie }), 200)).toMatchObject({ full: 1 });

    // A move answers with the thread and tells open apps whether it is app-only from that one read.
    const moved = await reads(() => send("PATCH", "/api/threads/thread-7", { project: "personal" }, browser(cookie)), 200);
    expect(moved).toMatchObject({ full: 1 });
    const detail = (await (await send("GET", "/api/threads/thread-7", undefined, { cookie })).json()) as ThreadDetail;
    expect(detail.project).toBe("personal");

    const rev = await revOf(server.base, cookie, "scale-card-3");
    const answer = await reads(() => send("POST", "/api/replies", { clientId: "scale-answer-1", itemId: "scale-card-3", decision: "approve", rev }, browser(cookie)), 201);
    expect(answer.full).toBe(0);

    // Whole-request times at this size, for the PR's evidence; the counts above are the test.
    console.log(`[thread reads] ${THREADS} threads, ${CARDS} cards: board ${put.ms.toFixed(0)} ms, card threads ${cardThreads.ms.toFixed(0)} ms, move ${moved.ms.toFixed(0)} ms, answer ${answer.ms.toFixed(0)} ms`);
  }, 120_000);

  it("places a card in the conversation its ask links the PR to, and its card line, which weighs newer mentions, agrees", async () => {
    // thread-299, -699, -1099 and -1499 all mention this PR in a message (the seed's 1000 + n % 400); only thread-5's ask
    // links it. Placing reads no mentions at all, so only the card line puts them up against the ask's link.
    const pr = 1000 + 299;
    expect((await send("POST", "/api/asks", { id: "a-scale", words: "Speed the board up", replyId: "thread-5", stage: "building", prs: [pr] })).status).toBe(201);
    const put = await reads(() => send("PUT", "/api/board/needs/scale-pr-card", { kind: "decision", title: "CI red", ask: "Fix it?", pr }), 200);
    expect(put).toMatchObject({ full: 0, mentions: 0, live: 0 });
    const filed = (await (await send("GET", "/api/card-conversations/scale-pr-card")).json()) as { conversation: unknown };
    expect(filed.conversation).toMatchObject({ id: "thread-5", via: "pr" });
    // Its card line, which does read what messages name, agrees.
    const lines = (await (await send("GET", "/api/card-threads", undefined, { cookie })).json()) as { cards: { card: string; thread: string }[] };
    expect(lines.cards.find((line) => line.card === "scale-pr-card")).toMatchObject({ thread: "thread-5" });
  }, 120_000);
});
