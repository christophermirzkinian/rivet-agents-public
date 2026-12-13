// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpsResponse } from "../src/shared/ops.js";
import { opsData, resetOps } from "../web/src/ops-data.js";
import { endSession } from "../web/src/session.js";
import { app, subscribe } from "../web/src/state.js";
import { planBody } from "../web/src/views/ops-plan.js";
import { STALE_WORDS } from "../web/src/views/reading.js";
import { holdStatusLine, refreshSchedules, releaseStatusLine, schedulesRead, statusParts } from "../web/src/views/status-line.js";

// The schedules Plan reads while the status line is held: no screen draws that line, so a failed read shows on Plan,
// never as a healthy plan, with no list read or over the last one.

const NOW = Date.parse("2026-11-02T09:30:00.000Z");
const settleReads = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let up = false;
let held = false;
/** While set, a schedules read waits here until the test lands it. */
let waiting: ((response: Response) => void)[] | null = null;

/** Plan as Progress draws it, in a page of its own. */
function planPage(): HTMLElement {
  const page = document.createElement("section");
  page.append(planBody(null, () => {}, NOW));
  document.body.replaceChildren(page);
  return page;
}

function hold(): void {
  holdStatusLine();
  held = true;
}

beforeEach(() => {
  endSession();
  resetOps();
  up = false;
  waiting = null;
  app.tab = "progress";
  app.board = null;
  app.workers = { at: new Date(NOW).toISOString(), workers: [], pushQueue: [] };
  opsData.ops = {} as OpsResponse;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "/api/schedules" && waiting
      ? new Promise<Response>((resolve) => waiting!.push(resolve))
      : String(input) === "/api/schedules" ? (up ? json({ at: null, stale: false, items: [] }) : json({ error: "down" }, 503)) : new Promise<Response>(() => {}),
  ));
});
afterEach(() => {
  if (held) releaseStatusLine();
  held = false;
  opsData.ops = null;
  resetOps();
  endSession();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("the schedules on Plan when their read fails", () => {
  it("says Plan couldn't load them with none read, and Try again reads them", async () => {
    hold();
    await settleReads();
    expect(schedulesRead()).toBe("failed");
    const page = planPage();
    expect(page.querySelector(".plan-unread")?.textContent).toBe("Couldn't load the schedules.");
    expect(page.querySelector(".reading-stale")).toBeNull();

    up = true;
    const before = vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/schedules").length;
    page.querySelector<HTMLButtonElement>('[data-use="plan.retry"]')!.click();
    await settleReads();
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/schedules").length).toBe(before + 1);
    expect(schedulesRead()).toBeNull();
    expect(planPage().querySelector(".plan-unread")).toBeNull();
  });

  it("says the plan is old over the last list read, beside a records failure", async () => {
    up = true;
    hold();
    await settleReads();
    expect(schedulesRead()).toBeNull();

    up = false;
    releaseStatusLine();
    hold();
    await settleReads();
    expect(schedulesRead()).toBe("stale");
    expect(planPage().querySelector(".reading-stale")?.textContent).toBe(STALE_WORDS);

    opsData.statusesFailed = true;
    const page = planPage();
    expect(page.querySelector(".plan-unread")?.textContent).toBe("Couldn't load who is on what.");
    expect(page.querySelector(".reading-stale")?.textContent).toBe(STALE_WORDS);
  });

  it("still says the plan is old when a read sent before the failed one lands after it", async () => {
    waiting = [];
    hold();
    await settleReads();
    expect(waiting).toHaveLength(1);
    const older = waiting[0]!;
    waiting = null;
    refreshSchedules();
    await settleReads();
    expect(schedulesRead()).toBe("failed");

    // Plan redraws on a change, not a paint of the line: it goes from "couldn't load" to the old list.
    let redraws = 0;
    const unsubscribe = subscribe(() => (redraws += 1));
    older(json({ at: null, stale: false, items: [] }));
    await settleReads();
    unsubscribe();
    expect(schedulesRead()).toBe("stale");
    expect(redraws).toBeGreaterThan(0);

    up = true;
    refreshSchedules();
    await settleReads();
    expect(schedulesRead()).toBeNull();
  });

  it("names both reads in one line when the records fail beside the schedules", async () => {
    hold();
    await settleReads();
    opsData.statusesFailed = true;
    const page = planPage();
    expect(page.querySelector(".plan-unread")?.textContent).toBe("Couldn't load who is on what and the schedules.");
    expect(page.querySelectorAll('[data-use="plan.retry"]')).toHaveLength(1);
  });

  it("keeps the schedules off the status line, and its chats count plain", async () => {
    hold();
    await settleReads();
    const parts = statusParts();
    expect(parts.some((part) => /schedule/i.test(part.text))).toBe(false);
    expect(parts.some((part) => part.text.includes("(not refreshed)"))).toBe(false);
  });
});
