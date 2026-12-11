// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetSession } from "../web/src/state.js";
import { opsData } from "../web/src/ops-data.js";
import { mount, unmount, unreadSources, unreadWords } from "../web/src/views/search.js";

// Search names a source whose read failed with nothing read, so its missing hits are never "No matches."

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  unmount();
  resetSession();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("search's unread sources", () => {
  it("words the sources left unread as one line, nothing for none", () => {
    expect(unreadWords([])).toBe("");
    expect(unreadWords(["workers"])).toBe("Couldn't load workers.");
    expect(unreadWords(["workers", "Ops"])).toBe("Couldn't load workers and Ops.");
    expect(unreadWords(["workers", "Ops", "the timeline"])).toBe("Couldn't load workers, Ops and the timeline.");
  });

  it("names Ops and the timeline only when their read failed with nothing read", () => {
    expect(unreadSources()).toEqual([]);
    opsData.error = "Ops is down";
    expect(unreadSources()).toContain("Ops");
    opsData.ops = {} as never;
    expect(unreadSources()).not.toContain("Ops");
    opsData.timelineError = true;
    expect(unreadSources()).toContain("the timeline");
    opsData.timeline = {} as never;
    expect(unreadSources()).not.toContain("the timeline");
  });

  it("says the workers couldn't load under a search, with Try again that reads them", async () => {
    // Ops read already, so only the workers are read on mount.
    opsData.at = Date.now();
    let workersDown = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "/api/workers") return workersDown ? json({ error: "down" }, 503) : json({ at: new Date().toISOString(), workers: [], pushQueue: [] });
        if (url.startsWith("/api/ops/search") || url.startsWith("/api/chat/search")) return json({ results: [] });
        return json({ error: "x" }, 404);
      }),
    );
    const el = document.createElement("div");
    document.body.append(el);
    mount(el);
    await vi.waitFor(() => expect(unreadSources()).toEqual(["workers"]));
    const status = el.querySelector(".srch-status")!;
    const retry = el.querySelector<HTMLButtonElement>('[data-use="search.retry"]')!;
    // Under the shortest query nothing is named yet.
    expect(retry.hidden).toBe(true);
    const input = el.querySelector<HTMLInputElement>(".srch-input")!;
    input.value = "pear";
    input.dispatchEvent(new Event("input"));
    await vi.waitFor(() => expect(status.textContent).toBe("No matches. Couldn't load workers."));
    expect(retry.hidden).toBe(false);

    workersDown = false;
    retry.click();
    await vi.waitFor(() => expect(status.textContent).toBe("No matches."));
    expect(unreadSources()).toEqual([]);
    expect(retry.hidden).toBe(true);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === "/api/workers")).toHaveLength(2);
  });

  it("runs a search typed under a failed read again when the next open's read lands", async () => {
    opsData.at = Date.now();
    let workers: "down" | "held" = "down";
    let landWorkers: (() => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "/api/workers") {
          if (workers === "down") return json({ error: "down" }, 503);
          await new Promise<void>((resolve) => (landWorkers = resolve));
          return json({ at: new Date().toISOString(), workers: [], pushQueue: [] });
        }
        if (url.startsWith("/api/ops/search") || url.startsWith("/api/chat/search")) return json({ results: [] });
        return json({ error: "x" }, 404);
      }),
    );
    const first = document.createElement("div");
    document.body.append(first);
    mount(first);
    await vi.waitFor(() => expect(unreadSources()).toEqual(["workers"]));
    first.remove();

    workers = "held";
    const el = document.createElement("div");
    document.body.append(el);
    mount(el);
    const input = el.querySelector<HTMLInputElement>(".srch-input")!;
    input.value = "pear";
    input.dispatchEvent(new Event("input"));
    const status = el.querySelector(".srch-status")!;
    await vi.waitFor(() => expect(status.textContent).toBe("No matches. Couldn't load workers."));
    await vi.waitFor(() => expect(landWorkers).toBeDefined());
    landWorkers!();
    await vi.waitFor(() => expect(status.textContent).toBe("No matches."));
    expect(el.querySelector<HTMLButtonElement>('[data-use="search.retry"]')!.hidden).toBe(true);
  });
});
