// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endSession } from "../web/src/session.js";
import { chatWatcher } from "../web/src/views/shell.js";

// The collapsed chat strip's unread dot never comes from an older check landing last.
const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const page = (id: string) => ({ messages: [{ id, from: "rivet", text: "Hi", at: `2026-12-09T00:00:0${id.slice(-1)}.000Z` }], more: false });

let out: ((body: unknown) => void)[];
let unread: ReturnType<typeof chatWatcher>;

beforeEach(() => {
  endSession();
  out = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) =>
    String(input).startsWith("/api/chat?") ? new Promise<Response>((resolve) => out.push((body) => resolve(json(body)))) : Promise.resolve(json({})),
  ));
});
afterEach(() => {
  unread.watch(false);
  endSession();
  vi.unstubAllGlobals();
});

describe("the chat strip's unread dot", () => {
  it("ignores a check from before collapsing again that lands after the new one", async () => {
    unread = chatWatcher();
    unread.watch(true);
    unread.watch(false);
    unread.watch(true);
    await flush();
    expect(out).toHaveLength(2);
    // The new collapse's check sees m2; the old one, still out, answers with the older m1 after it.
    out[1]!(page("m2"));
    await flush();
    out[0]!(page("m1"));
    await flush();
    expect(unread.fresh()).toBe(false);
  });

  it("still shows the dot for a newer message", async () => {
    unread = chatWatcher();
    unread.watch(true);
    await flush();
    out[0]!(page("m1"));
    await flush();
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    out[1]!(page("m2"));
    await flush();
    expect(unread.fresh()).toBe(true);
  });
});
