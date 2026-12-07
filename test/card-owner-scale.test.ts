import { describe, expect, it } from "vitest";
import type { Reply } from "../src/shared/board.js";
import { NO_REPO } from "../src/shared/repos.js";
import { idLike, namesPr } from "../src/shared/threads.js";
import { cardOwner, cardThreads, type CardItem, type LinkedThread, type ThreadLinks } from "../src/server/threads.js";

// GET /api/card-threads scanned every thread for every card and every answer, per card, and pinned
// the server's CPU once the board and the threads grew. The keyed owner must give the same owner as the full scan.

type Answer = Pick<Reply, "itemId" | "rev" | "item">;

/** The rule as it was before the keyed lookup: every thread, every time. */
function scanMatch(links: ThreadLinks): (item: CardItem) => number {
  const prKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;
  const chatKey = (repo: string, chat: string) => `${repo}\n${chat}`.toLowerCase();
  const keys = new Set(links.prs.map((pr) => prKey(pr.repo, pr.number)));
  const chatKeys = new Set(links.chats.map((chat) => chatKey(chat.repo, chat.chat)));
  const refs = links.said?.refs ?? [];
  const words = links.said?.words ?? new Set<string>();
  return (item) => {
    if (item.id !== undefined && links.ids.includes(item.id)) return 5;
    if (item.askId !== undefined && links.asks?.includes(item.askId) && !(item.id !== undefined && links.filedElsewhere?.(item.id))) return 5;
    if (item.pr !== undefined && keys.has(prKey(item.repo ?? NO_REPO, item.pr))) return 4;
    if (item.chat !== undefined && chatKeys.has(chatKey(item.repo ?? NO_REPO, item.chat))) return 3;
    if (item.pr !== undefined && refs.some((ref) => namesPr(ref, { repo: item.repo ?? NO_REPO, number: item.pr! }))) return 2;
    if (item.chat !== undefined && idLike(item.chat) && words.has(item.chat.toLowerCase())) return 1;
    return 0;
  };
}

function scanOwner(threads: readonly LinkedThread[]) {
  const linked = threads.map((thread) => ({ thread, match: scanMatch(thread.links) }));
  return (item: CardItem) => {
    let owner: LinkedThread | undefined;
    let best = 0;
    for (const { thread, match } of linked) {
      const strength = match(item);
      if (strength > best || (strength > 0 && strength === best && thread.lastAt > owner!.lastAt)) [owner, best] = [thread, strength];
    }
    return owner ? { thread: owner.id, strength: best } : null;
  };
}

/** A small deterministic generator, so a failure replays. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const REPOS = [NO_REPO, `${NO_REPO.split("/")[0]!.toUpperCase()}/Other-Repo`, "someone/else"];

function world(seed: number, sizes: { threads: number; cards: number; replies: number; ids: number }) {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const maybe = (p: number) => r() < p;
  const chatName = () => `chat-${int(sizes.ids)}-x`;
  const repo = () => REPOS[int(REPOS.length)]!;
  const filedHome = new Map<string, number>();
  const threads = Array.from({ length: sizes.threads }, (_, at) => {
    const id = `t${at}`;
    const links: ThreadLinks = {
      ids: Array.from({ length: int(3) }, () => `card-${int(sizes.ids)}`),
      asks: Array.from({ length: int(3) }, () => `ask-${int(sizes.ids)}`),
      prs: Array.from({ length: int(3) }, () => ({ repo: repo(), number: 1000 + int(sizes.ids) })),
      chats: Array.from({ length: int(2) }, () => ({ repo: repo(), chat: chatName() })),
      ...(maybe(0.6)
        ? {
            said: {
              refs: Array.from({ length: int(4) }, () => ({ repo: maybe(0.5) ? null : repo().toLowerCase(), number: 1000 + int(sizes.ids) })),
              words: new Set(Array.from({ length: int(6) }, () => (maybe(0.5) ? chatName().toUpperCase() : `word${int(50)}`).toLowerCase())),
            },
          }
        : {}),
      ...(maybe(0.3) ? { filedElsewhere: (card: string) => (filedHome.get(card) ?? at) !== at } : {}),
    };
    // Equal lastAt values on purpose: a tie keeps the earlier thread.
    return { id, lastAt: new Date(Date.UTC(2026, 11, 1) + int(sizes.threads / 2) * 60_000).toISOString(), links };
  });
  for (let n = 0; n < sizes.ids / 4; n++) filedHome.set(`card-${int(sizes.ids)}`, int(sizes.threads));
  const item = (): CardItem => ({
    ...(maybe(0.8) ? { id: `card-${int(sizes.ids)}` } : {}),
    ...(maybe(0.3) ? { askId: `ask-${int(sizes.ids)}` } : {}),
    ...(maybe(0.7) ? { repo: maybe(0.2) ? repo().toUpperCase() : repo() } : {}),
    ...(maybe(0.6) ? { pr: 1000 + int(sizes.ids) } : {}),
    ...(maybe(0.5) ? { chat: maybe(0.2) ? chatName().toUpperCase() : chatName() } : {}),
  });
  const cards = Array.from({ length: sizes.cards }, (_, at) => ({ ...item(), id: `card-${int(sizes.ids)}`, rev: `r${at % 3}` }));
  const answers: Answer[] = Array.from({ length: sizes.replies }, (_, at) => {
    const one = item();
    const itemId = one.id ?? `card-${int(sizes.ids)}`;
    return { itemId, rev: `r${at % 4}`, item: { ...one, id: itemId, title: itemId, kind: "approval" } } as Answer;
  });
  return { threads, cards, answers };
}

/** cardThreads as it was: the full scan, and every card reading its thread's answers again. */
function scanCardThreads(threads: LinkedThread[], cards: (CardItem & { id: string; rev: string })[], repliesFor: () => readonly Answer[]) {
  const ownerOf = scanOwner(threads);
  return cards.flatMap((card) => {
    const owner = threads.find((thread) => thread.id === ownerOf(card)?.thread);
    if (!owner) return [];
    const answered = new Set(
      repliesFor()
        .filter((reply) => !(reply.itemId === card.id && reply.rev === card.rev) && ownerOf({ ...reply.item, id: reply.itemId })?.thread === owner.id)
        .map((reply) => `${reply.itemId}\n${reply.rev}`),
    );
    return [{ card: card.id, thread: owner.id, title: owner.id, round: answered.size + 1 }];
  });
}

const summaries = (threads: LinkedThread[]) => threads.map((thread) => ({ summary: { id: thread.id, title: thread.id, lastAt: thread.lastAt }, links: thread.links }));

describe("card ownership at board scale", () => {
  it("gives every card and answer the owner the full scan gives", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { threads, cards, answers } = world(seed, { threads: 60, cards: 40, replies: 80, ids: 30 });
      const keyed = cardOwner(threads);
      const scan = scanOwner(threads);
      for (const item of [...cards, ...answers.map((answer) => answer.item as CardItem)]) {
        // Asked twice: the remembered answer is the first one.
        expect([keyed(item), keyed(item)], `seed ${seed} ${JSON.stringify(item)}`).toEqual([scan(item), scan(item)]);
      }
      expect(cardThreads(summaries(threads), cards, () => answers), `seed ${seed}`).toEqual(scanCardThreads(threads, cards, () => answers));
    }
  });

  it("still finds a newer thread that names the card's chat when a keyed thread only names it too", () => {
    const words = new Set(["chat-7-x"]);
    // Keyed by its PR number, but in another repo: it names the chat and no more, as the newer unkeyed thread does.
    const keyed = { id: "keyed", lastAt: "2026-12-01T00:00:00.000Z", links: { ids: [], prs: [], chats: [], said: { refs: [{ repo: "someone/else", number: 1001 }], words } } };
    const newer = { id: "newer", lastAt: "2026-12-02T00:00:00.000Z", links: { ids: [], prs: [], chats: [], said: { refs: [], words } } };
    const item = { id: "card-1", pr: 1001, chat: "chat-7-x" };
    expect(scanOwner([keyed, newer])(item)).toEqual({ thread: "newer", strength: 1 });
    expect(cardOwner([keyed, newer])(item)).toEqual({ thread: "newer", strength: 1 });
  });

  it("reads a thread's answers once however many of its cards are open", () => {
    const { threads, cards, answers } = world(7, { threads: 20, cards: 60, replies: 40, ids: 10 });
    const asked: string[] = [];
    const repliesFor = (links: ThreadLinks) => {
      asked.push(threads.find((thread) => thread.links === links)!.id);
      return answers;
    };
    const links = cardThreads(summaries(threads), cards, repliesFor);
    expect(new Set(asked).size).toBe(asked.length);
    expect(new Set(links.map((link) => link.thread))).toEqual(new Set(asked));
  });

  it("links 300 cards against 3000 threads with 500 answers each in well under a second", () => {
    const { threads, cards, answers } = world(11, { threads: 3000, cards: 300, replies: 500, ids: 4000 });
    const started = performance.now();
    const links = cardThreads(summaries(threads), cards, () => answers);
    const took = performance.now() - started;
    expect(links.length).toBeGreaterThan(100);
    // About 50 ms on a Mac; the old scan took minutes here. The bound leaves room for a busy CI runner.
    expect(took).toBeLessThan(1000);
  });
});
