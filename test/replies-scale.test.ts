import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { Store } from "../src/server/store.js";
import type { Reply } from "../src/shared/board.js";
import { NO_REPO } from "../src/shared/repos.js";

// GET /api/card-threads read each owning thread's answers with a query no index served, so one read was one full scan
// of every answer the owner ever gave, once per owner; the board's waits and the answers lists scanned them too. The real
// store, at scale: the same answers as the old match, and no read here that scans the replies table.

type Db = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

const REPOS = [NO_REPO, "example-org/other-repo", "someone/else"];

/** A small deterministic generator, so a failure replays. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

type Links = { ids: string[]; asks: string[]; prs: { repo: string; number: number }[]; chats: { repo: string; chat: string }[] };

/** The match as the old full scan applied it, row by row. */
function matches(reply: Reply, links: Links): boolean {
  const repo = (reply.item.repo ?? NO_REPO).toLowerCase();
  const chat = reply.item.chat?.toLowerCase();
  return (
    links.ids.includes(reply.itemId) ||
    (reply.item.askId !== undefined && links.asks.includes(reply.item.askId)) ||
    links.prs.some((pr) => pr.number === reply.item.pr && pr.repo.toLowerCase() === repo) ||
    links.chats.some((link) => chat !== undefined && link.chat.toLowerCase() === chat && link.repo.toLowerCase() === repo)
  );
}

describe("reading a thread's card answers at scale", () => {
  it("gives the full scan's answers without scanning every answer", () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "rivet-replies-scale-")));
    const db = (store as unknown as { db: Db & { exec(sql: string): void } }).db;
    const r = rng(9850);
    const int = (n: number) => Math.floor(r() * n);
    const all: Reply[] = [];
    db.exec("BEGIN");
    for (let n = 0; n < 20_000; n++) {
      const extra: Record<string, unknown> = {};
      if (r() < 0.5) extra.pr = 1 + int(400);
      if (r() < 0.3) extra.chat = `${r() < 0.5 ? "Chat" : "chat"}-${int(300)}`;
      if (r() < 0.2) extra.askId = `a-${int(300)}`;
      if (r() < 0.6) extra.repo = REPOS[int(REPOS.length)];
      all.push(
        store.addReply({
          clientId: `client-${n}`,
          itemId: `card-${int(5_000)}`,
          itemTitle: "Card",
          decision: "approve",
          rev: "0123456789abcdef",
          item: { id: `card-${n}`, title: "Card", kind: "approval", ...extra },
        }),
      );
    }
    db.exec("COMMIT");
    const newestFirst = [...all].reverse();

    // Every statement the two reads prepare, to ask SQLite how it runs them.
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      seen.push(sql);
      return prepare(sql);
    };

    for (let owner = 0; owner < 40; owner++) {
      const links: Links = {
        ids: Array.from({ length: int(4) }, () => `card-${int(5_000)}`),
        asks: Array.from({ length: int(3) }, () => `a-${int(300)}`),
        prs: Array.from({ length: int(6) }, () => ({ repo: REPOS[int(REPOS.length)]!.toUpperCase(), number: 1 + int(400) })),
        chats: Array.from({ length: int(4) }, () => ({ repo: REPOS[int(REPOS.length)]!, chat: `CHAT-${int(300)}` })),
      };
      const want = newestFirst.filter((reply) => matches(reply, links)).map((reply) => reply.id);
      expect(store.repliesLinked(links, 500).map((reply) => reply.id)).toEqual(want.slice(0, 500));
      const forPrs = newestFirst.filter((reply) => matches(reply, { ids: [], asks: [], prs: links.prs, chats: [] })).map((reply) => reply.id);
      expect(store.repliesForPrs(links.prs, 500).map((reply) => reply.id)).toEqual(forPrs.slice(0, 500));
    }

    const linked = [...new Set(seen)].filter((sql) => /FROM replies/.test(sql));
    expect(linked).toHaveLength(2);
    const planOf = (sql: string) =>
      (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.match(/\?/g) ?? []).map(() => "[]")) as { detail: string }[]).map((row) => row.detail);
    for (const sql of linked) expect(planOf(sql).some((detail) => /USING (COVERING )?INDEX replies_pr\b/.test(detail))).toBe(true);

    // The board's waits and the answers lists, read on every board write and poll, scan no more than the card reads.
    store.waitYeses();
    for (const options of [{ limit: 200 }, { handled: true, limit: 200 }, { handled: false, limit: 200 }, { acted: false as const, limit: 200 }]) store.listReplies(options);
    store.countUnactedReplies();
    store.undeliveredReplies();
    const reads = [...new Set(seen)].filter((sql) => /FROM replies/.test(sql));
    expect(reads.length).toBeGreaterThanOrEqual(linked.length + 7);
    // The one walk allowed: the newest answers, read down replies_at in order, stopping at the limit (no sort).
    const newest = "SELECT * FROM replies ORDER BY at DESC, rowid DESC LIMIT ?";
    expect(reads).toContain(newest);
    expect(planOf(newest)).toEqual(["SCAN replies USING INDEX replies_at"]);
    // replies_unacted holds only the answers nobody has acted on yet, so walking it is no walk of them all.
    const unacted = /^SCAN replies USING (COVERING )?INDEX replies_unacted$/;
    expect(reads.filter((sql) => planOf(sql).some((detail) => unacted.test(detail)))).toHaveLength(2);
    for (const sql of reads.filter((read) => read !== newest)) {
      expect({ sql, scans: planOf(sql).filter((detail) => /^SCAN replies\b/.test(detail) && !unacted.test(detail)) }).toEqual({ sql, scans: [] });
    }
    // Nor does any of them sort what it reads: a SEARCH on a column nearly every answer shares (handled = 1), sorted for
    // its top N, reads them all as surely as a SCAN does. (The card reads above sort only the rows their keys give.)
    for (const sql of reads.filter((read) => !linked.includes(read))) expect({ sql, sorts: planOf(sql).filter((detail) => /TEMP B-TREE FOR ORDER BY/.test(detail)) }).toEqual({ sql, sorts: [] });

    // A card's own answers, handled or not, come by its id, never by walking every handled answer newest-first.
    const before = new Set(seen);
    store.handledCards(["card-1", "card-2"], "9999");
    store.listReplies({ items: ["card-1"], handled: true, limit: 500 });
    store.listReplies({ items: ["card-1"], handled: false, limit: 500 });
    const byCard = [...new Set(seen)].filter((sql) => !before.has(sql) && /FROM replies/.test(sql));
    expect(byCard).toHaveLength(3);
    for (const sql of byCard) {
      expect({ sql, plan: planOf(sql).some((detail) => /^SEARCH replies USING INDEX replies_item\b/.test(detail)) }).toEqual({ sql, plan: true });
    }
    store.close();
  });
});
