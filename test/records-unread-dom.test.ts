// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ask } from "../src/shared/asks.js";
import { opsData, recordsRead, refreshRecords, resetOps } from "../web/src/ops-data.js";
import { endSession } from "../web/src/session.js";
import { app } from "../web/src/state.js";
import { planBody } from "../web/src/views/ops-plan.js";
import { STALE_WORDS } from "../web/src/views/reading.js";
import * as asks from "../web/src/views/your-asks.js";

// The records Plan and Your asks read beside Ops (who is on each failed item, the dismissals and his holds): a failed
// read never leaves Rivet's own and Done today looking current. A file of its own, since the asks read stays between
// tests.

const NOW = Date.parse("2026-10-20T05:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const ask = (id: string): Ask => ({ id, chat: "on-it", words: `Ask ${id}`, who: "owner", stage: "building", prs: [], dueHistory: [], timeline: [], createdAt: at(-60), stageAt: at(-60), updatedAt: at(-60), version: 1, dueAt: at(60) }) as Ask;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let el: HTMLElement;
let recordsUp = false;
let asksUp = true;

const unread = (root: ParentNode = el) => root.querySelector<HTMLElement>(".plan-unread");
const retry = (root: ParentNode = el) => root.querySelector<HTMLButtonElement>('[data-use="plan.retry"]');
const staleLine = (root: ParentNode = el) => root.querySelector<HTMLElement>(".reading-stale");
const plan = () => planBody(null, () => {}, NOW);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  el = document.createElement("div");
  document.body.replaceChildren(el);
  app.tab = "progress";
  app.board = null;
  app.workers = { at: new Date(NOW).toISOString(), workers: [], pushQueue: [] };
  resetOps();
  recordsUp = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = String(input);
      if (url === "/api/asks") return asksUp ? json({ asks: [ask("one")] }) : json({ error: "down" }, 503);
      if (url === "/api/ops/status") return recordsUp ? json({ statuses: [] }) : json({ error: "down" }, 503);
      if (url === "/api/ops/dismissals") return recordsUp ? json({ dismissals: [] }) : json({ error: "down" }, 503);
      if (url === "/api/ops/holds") return recordsUp ? json({ holds: [] }) : json({ error: "down" }, 503);
      return new Promise<Response>(() => {});
    }),
  );
});

afterEach(() => {
  asks.unmount();
  resetOps();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("the records' reads when they fail", () => {
  it("says Your asks and Plan couldn't load who is on what with none read, and Try again reads them", async () => {
    asks.mount(el);
    await vi.waitFor(() => expect(unread()?.textContent).toBe("Couldn't load who is on what."));
    expect(unread()!.getAttribute("role")).toBe("status");
    expect(retry()?.textContent).toBe("Try again");
    expect(staleLine()).toBeNull();
    const shown = plan();
    expect(unread(shown)?.textContent).toBe("Couldn't load who is on what.");
    expect(retry(shown)).not.toBeNull();

    recordsUp = true;
    retry()!.click();
    await vi.waitFor(() => expect(unread()).toBeNull());
    expect(retry()).toBeNull();
    expect(staleLine()).toBeNull();
    expect(recordsRead()).toBeNull();
    expect(unread(plan())).toBeNull();
  });

  it("keeps what was read under the stale line when a later read fails, and clears it when the next one lands", async () => {
    recordsUp = true;
    asks.mount(el);
    await vi.waitFor(() => expect(opsData.statusesLoaded && opsData.dismissalsLoaded && opsData.ownerHolds !== null).toBe(true));
    expect(staleLine()).toBeNull();

    recordsUp = false;
    refreshRecords();
    await vi.waitFor(() => expect(staleLine()?.textContent).toBe(STALE_WORDS));
    expect(staleLine()!.getAttribute("role")).toBe("status");
    expect(unread()).toBeNull();
    expect(staleLine(plan())?.textContent).toBe(STALE_WORDS);

    recordsUp = true;
    refreshRecords();
    await vi.waitFor(() => expect(staleLine()).toBeNull());
    expect(staleLine(plan())).toBeNull();
  });

  it("counts an answer with no list as a failed read, never an empty one", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => (String(input).startsWith("/api/ops/") ? json({}) : new Promise<Response>(() => {})));
    refreshRecords();
    await vi.waitFor(() => expect(recordsRead()).toBe("failed"));
    expect([opsData.statusesFailed, opsData.dismissalsFailed, opsData.ownerHoldsFailed]).toEqual([true, true, true]);
  });

  it("leaves his holds out: their read failing alone puts no note on Plan or Your asks", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ops/holds") return json({ error: "down" }, 503);
      if (url === "/api/ops/status") return json({ statuses: [] });
      if (url === "/api/ops/dismissals") return json({ dismissals: [] });
      if (url === "/api/asks") return json({ asks: [ask("one")] });
      return new Promise<Response>(() => {});
    });
    refreshRecords();
    await vi.waitFor(() => expect(opsData.statusesLoaded && opsData.dismissalsLoaded && opsData.ownerHoldsFailed).toBe(true));
    expect(recordsRead()).toBeNull();
    asks.mount(el);
    await vi.waitFor(() => expect(asks.openAsks()).toHaveLength(1));
    await asks.refresh();
    expect(unread()).toBeNull();
    expect(staleLine()).toBeNull();
    expect(unread(plan())).toBeNull();
    expect(staleLine(plan())).toBeNull();
  });
});

describe("Your asks with its own read and the records both failing", () => {
  afterEach(() => {
    asksUp = true;
  });

  it("names both in one note with one Try again that reads both", async () => {
    endSession();
    asksUp = false;
    asks.mount(el);
    await vi.waitFor(() => expect(el.querySelector('.asks-empty[role="status"]')?.textContent).toBe("Couldn't load your asks and who is on what."));
    expect(el.querySelectorAll('[data-use="asks.retry"]')).toHaveLength(1);
    expect(retry()).toBeNull();
    expect(unread()).toBeNull();
    expect(staleLine()).toBeNull();

    vi.mocked(fetch).mockClear();
    el.querySelector<HTMLButtonElement>('[data-use="asks.retry"]')!.click();
    const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    await vi.waitFor(() => expect(urls()).toEqual(expect.arrayContaining(["/api/asks", "/api/ops/status"])));
  });

  it("shows one stale line over both when each fails after a read", async () => {
    endSession();
    recordsUp = true;
    asks.mount(el);
    await vi.waitFor(() => expect(asks.openAsks()).toHaveLength(1));
    await vi.waitFor(() => expect(recordsRead()).toBeNull());

    asksUp = recordsUp = false;
    refreshRecords();
    await vi.waitFor(() => expect(recordsRead()).toBe("stale"));
    await asks.refresh();
    expect(el.querySelectorAll(".reading-stale")).toHaveLength(1);
    expect(unread()).toBeNull();
  });
});
