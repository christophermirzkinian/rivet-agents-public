// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type MindNode, type MindPut, type MindResponse } from "../src/shared/mind.js";
import { app } from "../web/src/state.js";
import { endSession } from "../web/src/session.js";
import { mountShell } from "../web/src/views/shell.js";
import { stubCanvas } from "./canvas-stub.js";

// Rivet's mind when the server's search or a dot's words fail to read: the list never says nothing matches, and the
// sheet never reads for ever. Nothing here looks at the drawing, so the graph is a stand-in that answers every call with
// itself.

vi.mock("force-graph", () => {
  const standIn: object = new Proxy({}, { get: (_none, key) => (key === "then" ? undefined : () => standIn) });
  return { default: function GraphStandIn() { return standIn; } };
});

const NOW = Date.parse("2026-11-03T01:00:00.000Z");
const node = (id: string, extra: Partial<MindNode> = {}): MindNode => ({ id, kind: "memory", type: "feedback", label: id, desc: "", body: "", written: null, ...extra });
const GRAPH: MindPut = {
  built: NOW,
  loaded: [],
  nodes: [node("ctx:context", { kind: "context", type: "context", label: "MEMORY" }), node("unread-one", { label: "A memory with words", desc: "Its words" })],
  links: [{ source: "ctx:context", target: "unread-one", kind: "loaded" }],
};
const dots = (g: MindPut): MindResponse => ({ graph: { ...g, nodes: g.nodes.map(({ desc: _d, body: _b, ...dot }) => dot) }, receivedAt: new Date(g.built).toISOString() });
const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

/** Whether the server's search and a dot's words answer, or fail. */
const up = { search: false, node: false };

let unmount: (() => void) | null = null;
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const open = async () => {
  app.tab = "more";
  app.morePage = "mind";
  unmount = mountShell(document.body.firstElementChild as HTMLElement);
  await settle();
  await settle();
};
const list = () => document.querySelector<HTMLElement>(".mind-list")!;
const type = (q: string) => {
  const input = document.querySelector<HTMLInputElement>(".mind-q")!;
  input.value = q;
  input.dispatchEvent(new Event("input"));
};
const searched = async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
  stubCanvas();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  document.body.replaceChildren(document.createElement("div"));
  localStorage.setItem("rivet.mind.view", "list");
  up.search = false;
  up.node = false;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const u = new URL(String(url), "http://x");
      if (u.pathname === "/cloud/mind") return reply({ error: "not-here" }, 404);
      if (u.pathname === "/api/mind") return reply(dots(GRAPH));
      if (u.pathname === "/api/mind/search") return up.search ? reply({ ids: ["unread-one"] }) : reply({ error: "down" }, 503);
      const n = GRAPH.nodes.find((one) => one.id === u.searchParams.get("id"));
      if (u.pathname === "/api/mind/node" && n) return up.node ? reply({ id: n.id, desc: n.desc, body: n.body }) : reply({ error: "down" }, 503);
      return new Promise(() => {});
    }),
  );
});

afterEach(() => {
  unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  endSession();
  app.tab = "cards";
  app.morePage = null;
  localStorage.removeItem("rivet.mind.view");
  vi.useRealTimers();
});

describe("Rivet's mind when a read fails", () => {
  it("says the search couldn't load, never that nothing matches, and Try again searches again", async () => {
    await open();
    type("words only the server holds");
    expect(list().textContent).toBe("Searching…");
    await searched();
    expect(list().textContent).toContain("Couldn't load the search.");
    expect(list().textContent).not.toContain("Nothing here matches.");
    const retry = list().querySelector<HTMLButtonElement>('[data-use="mind.search.retry"]');
    expect(retry?.textContent).toBe("Try again");

    up.search = true;
    retry!.click();
    await searched();
    expect(list().textContent).not.toContain("Couldn't load");
    expect([...list().querySelectorAll(".mind-row")].map((row) => row.textContent)).toContain("A memory with words");
  });

  it("keeps the names that matched under a note that the words search couldn't load", async () => {
    await open();
    type("A memory");
    await searched();
    const note = list().querySelector<HTMLElement>(".mind-note");
    expect(note?.textContent).toBe("Couldn't load the words search.");
    expect(note?.getAttribute("role")).toBe("status");
    expect(list().querySelector('[data-use="mind.search.retry"]')).not.toBeNull();
    expect([...list().querySelectorAll(".mind-row")].map((row) => row.textContent)).toContain("A memory with words");
  });

  it("says so beside the count on the map, which has no list to say it, with Try again", async () => {
    localStorage.setItem("rivet.mind.view", "map");
    await open();
    const hits = () => document.querySelector<HTMLElement>(".mind-hits")!;
    type("words only the server holds");
    expect(hits().textContent).toBe("Searching…");
    await searched();
    expect(hits().textContent).toContain("Couldn't load the search.");
    expect(hits().textContent).not.toContain("0 found");

    type("A memory");
    await searched();
    expect(hits().textContent).toContain("1 found. Couldn't load the words search.");

    up.search = true;
    hits().querySelector<HTMLButtonElement>('[data-use="mind.search.retry"]')!.click();
    await searched();
    expect(hits().textContent).toBe("1 found");
  });

  it("says a dot's words couldn't load, never Reading… for ever, and Try again reads them", async () => {
    await open();
    type("A memory");
    list().querySelector<HTMLElement>(".mind-row")!.click();
    const sheet = document.querySelector<HTMLElement>(".mind-sheet")!;
    expect(sheet.querySelector(".mind-desc")?.textContent).toBe("Reading…");
    await settle();
    expect(sheet.textContent).not.toContain("Reading…");
    expect(sheet.querySelector(".mind-unread")?.textContent).toContain("Couldn't load what this says.");
    const retry = sheet.querySelector<HTMLButtonElement>('[data-use="mind.node.retry"]');
    expect(retry?.textContent).toBe("Try again");

    up.node = true;
    retry!.click();
    expect(sheet.querySelector(".mind-desc")?.textContent).toBe("Reading…");
    await settle();
    expect(sheet.querySelector(".mind-desc")?.textContent).toBe("Its words");
    expect(sheet.querySelector(".mind-unread")).toBeNull();
  });

  it("counts a search answer with no list as a failed search, never as nothing found", async () => {
    const served = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url) => (new URL(String(url), "http://x").pathname === "/api/mind/search" ? reply({}) : served(url as never)));
    await open();
    type("words only the server holds");
    await searched();
    expect(list().textContent).toContain("Couldn't load the search.");
    expect(list().textContent).not.toContain("Nothing here matches.");
  });
});
