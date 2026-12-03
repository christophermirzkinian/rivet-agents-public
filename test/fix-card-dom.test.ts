// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServedNeed } from "../src/shared/board.js";
import type { OpsStatus } from "../src/shared/ops-status.js";
import { PICKUP_WHY } from "../src/shared/command.js";
import { PICKUP_NOTE } from "../src/shared/pickup-lines.js";
import { fixCard } from "../src/server/ops/fixes.js";

// A Fixed card as it reads on a phone, which once said nothing of what was done: the card the server makes, opened in the Decide sheet, says what broke, the cause, what was done and
// what stops it, and never the pick-up's "is opening a chat on it".

const NOW = Date.now();
const at = new Date(NOW - 60_000).toISOString();
const readings = { view: { apps: [], github: null } as never, schedules: null };
const record = (extra: Partial<OpsStatus>): OpsStatus => ({ kind: "pr", key: "962", state: "fixed", note: PICKUP_NOTE, why: PICKUP_WHY, by: "rivet", since: at, updatedAt: at, version: 1, ...extra });
const served = (status: OpsStatus): ServedNeed => ({ ...fixCard(status, readings), kind: "update", rev: "rev-1", since: at }) as unknown as ServedNeed;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

describe("a Fixed card on the phone", async () => {
  const { app, changed } = await import("../web/src/state.js");
  const feed = await import("../web/src/views/feed.js");

  // The card as the phone's sheet draws it (feed.ts topCard with `sheet`), and as the Feed does.
  const open = (need: ServedNeed) => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "not found" }, 404)));
    app.board = { version: 1, updatedAt: new Date(NOW).toISOString(), board: { updatedAt: new Date(NOW).toISOString(), needs: [need], coming: [], chats: [], shipped: [] } } as never;
    changed();
    document.body.replaceChildren(feed.answerCard(need, true), feed.answerCard(need, false));
    const cards = [...document.querySelectorAll<HTMLElement>(`article[data-need="${need.id}"]`)];
    expect(cards).toHaveLength(2);
    // The sheet adds its own − and spacing; the card's body is the same in both.
    expect(cards[0]!.querySelector(".card-ask")!.textContent).toBe(cards[1]!.querySelector(".card-ask")!.textContent);
    expect(cards[1]!.textContent).not.toMatch(/opening a chat|looking into it|_[0-9a-z]{7}\b/);
    return cards[0]!;
  };

  afterEach(() => {
    feed.resetFeed();
    app.board = null;
    changed();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("shows what broke, the cause, what was done and what stops it, under a plain title", () => {
    const card = open(served(record({ note: "Granted the backup role BYPASSRLS and re-ran the restore", cause: "the backup role could not read rows under RLS", prevent: "the restore test now runs as the backup role" })));
    expect(card.getAttribute("aria-label")).toBe("PR #962's checks pass");
    expect(card.querySelector(".card-ask")!.textContent).toBe(
      [
        "What broke: The checks on PR #962 were failing.",
        "What was done: Granted the backup role BYPASSRLS and re-ran the restore.",
        "Cause: The backup role could not read rows under RLS.",
        "So it stops: The restore test now runs as the backup role.",
      ].join("\n"),
    );
    expect(card.textContent).not.toMatch(/opening a chat|looking into it/);
  });

  it("says plainly when nothing was recorded, never the pick-up's line or a raw key", () => {
    const card = open(served(record({ kind: "ci", key: "security-scan_1vqg1f0" })));
    expect(card.getAttribute("aria-label")).toBe("Security scan is green on main again");
    expect(card.querySelector(".card-ask")!.textContent).toBe("What broke: Security scan failed on main.\nFixed. No details were recorded.");
    expect(card.textContent).not.toMatch(/opening a chat|looking into it|_1vqg1f0/);
  });
});
