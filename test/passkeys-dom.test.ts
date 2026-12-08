// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PasskeysResponse } from "../src/shared/passkeys.js";

// Settings › Passkeys: each saved passkey, when it was added and last used, and a Remove that asks first.

// The passkey check before a remove: faked, its answer made up.
const passkeyCheck = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@simplewebauthn/browser", async (original) => ({
  ...((await original()) as object),
  startAuthentication: passkeyCheck.start,
}));
const FAKE_ANSWER = { id: "fake-answer" };
const FLOW_ID = "f".repeat(24);

const DEFAULT_PUSH = { enabled: false, start: "22:00", end: "07:00", breakthrough: { appDown: true, deployFailed: true, capHit: true }, held: 0, quietNow: false };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

let me: Record<string, unknown>;
let list: () => Response;
let removal: () => Response;
let posts: { url: string; body: unknown }[];
/** Add a device's answers, in order. */
let codes: Response[];
const FAKE_CODE = "FAKE2345";
const aCode = () => json({ code: FAKE_CODE, expiresAt: "2026-12-08T05:10:00.000Z" });

const two = (): PasskeysResponse => ({
  passkeys: [
    { key: KEY_A, addedAt: "2026-11-02T01:00:00.000Z", lastUsedAt: null, current: false, addedFrom: null },
    { key: KEY_B, addedAt: "2026-12-01T01:00:00.000Z", lastUsedAt: "2026-12-07T03:30:00.000Z", current: true, addedFrom: null },
  ],
  lastRemovable: false,
  unlinked: 0,
});

async function mountSettings() {
  const state = await import("../web/src/state.js");
  state.app.status = { board: { version: 1, updatedAt: null }, bridge: { connected: true, lastSeenAt: null } };
  const signedOut: string[] = [];
  state.whenSignedOut((message) => signedOut.push(message));
  const settings = await import("../web/src/views/settings.js");
  const root = document.createElement("div");
  const toasts = document.createElement("div");
  document.body.replaceChildren(root, toasts);
  (await import("../web/src/views/toast.js")).mountToasts(toasts);
  settings.mount(root);
  await flush();
  await flush();
  const named = (words: string) => [...root.querySelectorAll("button")].find((button) => button.textContent === words) ?? null;
  const panel = () => root.querySelector(".passkeys");
  return { root, panel, signedOut, named, unmount: () => settings.unmount() };
}

beforeEach(() => {
  vi.resetModules();
  me = { signedIn: true };
  posts = [];
  list = () => json(two());
  removal = () => json({ ended: 1 });
  codes = [];
  passkeyCheck.start.mockReset().mockResolvedValue(FAKE_ANSWER);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (init.method === "POST") posts.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
      if (url === "/api/me") return Promise.resolve(json(me));
      if (url === "/api/settings/push") return Promise.resolve(json(DEFAULT_PUSH));
      if (url === "/api/passkeys") return Promise.resolve(list());
      if (url === "/api/auth/passkeys/remove/options") return Promise.resolve(json({ flowId: FLOW_ID, options: { challenge: "fake-challenge" } }));
      if (url === "/api/auth/passkeys/remove") return Promise.resolve(removal());
      if (url === "/api/auth/device-code") return Promise.resolve(codes.shift() ?? json({ error: "not found" }, 404));
      if (url === "/api/auth/device-code/options") return Promise.resolve(json({ flowId: FLOW_ID, options: { challenge: "fake-challenge" } }));
      return Promise.resolve(json({ error: "not found" }, 404));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Settings › Passkeys", () => {
  it("lists each passkey with when it was added and last used, and marks the one this window signed in with", async () => {
    const { panel, named, unmount } = await mountSettings();
    const rows = [...panel()!.querySelectorAll(".passkey")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Passkey 1");
    expect(rows[0]!.textContent).toContain("Added Mon 2 Nov");
    expect(rows[0]!.textContent).toContain("Not used to sign in since it was added");
    expect(rows[0]!.textContent).not.toContain("Signed in here");
    expect(rows[1]!.textContent).toContain("Passkey 2Signed in here");
    expect(rows[1]!.textContent).toContain("Added Tue 1 Dec");
    expect(rows[1]!.textContent).toMatch(/Last used \S+ .*2:30pm/);
    expect([...panel()!.querySelectorAll("button")].filter((button) => button.textContent === "Remove")).toHaveLength(2);
    expect(named("Remove it")).toBeNull();
    unmount();
  });

  it("asks before removing, and Cancel sends nothing", async () => {
    const { panel, named, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    expect(posts).toEqual([]);
    expect(panel()!.textContent).toContain("Remove this passkey? It can't sign in again, and every device it signed in is signed out.");
    named("Cancel")!.click();
    expect(posts).toEqual([]);
    expect(named("Remove it")).toBeNull();
    unmount();
  });

  it("removes on the second tap after the passkey check, says how many sign-ins ended, and reads the list again", async () => {
    const { panel, named, signedOut, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    list = () => json({ ...two(), passkeys: [two().passkeys[1]!] });
    named("Remove it")!.click();
    await flush();
    await flush();
    await flush();
    expect(posts).toEqual([
      { url: "/api/auth/passkeys/remove/options", body: { key: KEY_A } },
      { url: "/api/auth/passkeys/remove", body: { flowId: FLOW_ID, response: FAKE_ANSWER } },
    ]);
    expect(passkeyCheck.start).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Passkey removed. 1 sign-in ended.");
    expect(signedOut).toEqual([]);
    expect(panel()!.querySelectorAll(".passkey")).toHaveLength(1);
    unmount();
  });

  it("warns that this window goes too when its own passkey is removed, and signs it out", async () => {
    removal = () => json({ ended: 2, signedOut: true });
    const { panel, named, signedOut, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[1]!.querySelector("button") as HTMLButtonElement).click();
    expect(panel()!.textContent).toContain("this device and every other it signed in are signed out");
    named("Remove it")!.click();
    await flush();
    await flush();
    await flush();
    expect(signedOut).toEqual(["Signed out."]);
    unmount();
  });

  it("offers no Remove for the only passkey with no other way in, and says what to do", async () => {
    list = () => json({ ...two(), passkeys: [two().passkeys[1]!], lastRemovable: false });
    const { panel, named, unmount } = await mountSettings();
    expect(named("Remove")).toBeNull();
    expect(panel()!.textContent).toContain("Your only passkey. To remove it, make a passkey on another device first.");
    unmount();
  });

  it("offers Remove for the only passkey while another way in is open, and says only the set-up link is left after", async () => {
    list = () => json({ ...two(), passkeys: [two().passkeys[1]!], lastRemovable: true });
    const { panel, named, unmount } = await mountSettings();
    named("Remove")!.click();
    expect(panel()!.textContent).toContain("Remove your only passkey? After this, only your set-up link can sign in");
    unmount();
  });

  it("names a passkey another's sign-in added, and says in the confirm that it stays", async () => {
    list = () => json({ ...two(), passkeys: [two().passkeys[0]!, { ...two().passkeys[1]!, addedFrom: KEY_A }] });
    const { panel, unmount } = await mountSettings();
    const rows = [...panel()!.querySelectorAll(".passkey")];
    expect(rows[1]!.textContent).toContain("Added Tue 1 Dec from Passkey 1's sign-in");
    (rows[0]!.querySelector("button") as HTMLButtonElement).click();
    expect(panel()!.textContent).toContain("Passkey 2 was made from its sign-in and stays. Remove it too if it isn't yours.");
    unmount();
  });

  it("says in the confirm, not only the (i), how many older sign-ins no remove ends", async () => {
    list = () => json({ ...two(), unlinked: 2 });
    const { panel, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    expect(panel()!.querySelector(".device-desktop")!.textContent).toContain("2 older sign-ins aren't tied to any passkey. They stay signed in until they sign out or their 30 days end.");
    unmount();
  });

  it("says the server's refusal in plain words and keeps the list", async () => {
    removal = () => json({ error: "this is your only passkey: add another passkey first" }, 409);
    const { panel, named, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    named("Remove it")!.click();
    await flush();
    await flush();
    await flush();
    expect(document.body.textContent).toContain("Not removed: This is your only passkey. Make a passkey on another device first, then remove this one.");
    expect(panel()!.querySelectorAll(".passkey")).toHaveLength(2);
    unmount();
  });

  it("says a closed passkey check plainly and removes nothing", async () => {
    const { WebAuthnError } = await import("@simplewebauthn/browser");
    passkeyCheck.start.mockRejectedValue(new WebAuthnError({ message: "fake: closed", code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", cause: new Error("fake"), name: "NotAllowedError" }));
    const { panel, named, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    named("Remove it")!.click();
    await flush();
    await flush();
    await flush();
    expect(posts.map((post) => post.url)).toEqual(["/api/auth/passkeys/remove/options"]);
    expect(document.body.textContent).toContain("Not removed: the passkey check didn't finish.");
    unmount();
  });

  it("says the same when this browser has no passkeys at all", async () => {
    passkeyCheck.start.mockRejectedValue(new Error("fake: no WebAuthn here"));
    const { panel, named, unmount } = await mountSettings();
    (panel()!.querySelectorAll(".passkey")[0]!.querySelector("button") as HTMLButtonElement).click();
    named("Remove it")!.click();
    await flush();
    await flush();
    await flush();
    expect(posts.map((post) => post.url)).toEqual(["/api/auth/passkeys/remove/options"]);
    expect(document.body.textContent).toContain("Not removed: the passkey check didn't finish.");
    unmount();
  });

  it("still names a passkey whose maker was removed", async () => {
    list = () => json({ ...two(), passkeys: two().passkeys.map((passkey, index) => (index === 1 ? { ...passkey, addedFrom: "removed" } : passkey)) });
    const { panel, unmount } = await mountSettings();
    expect(panel()!.querySelectorAll(".passkey")[1]!.textContent).toContain("from a removed passkey's sign-in");
    unmount();
  });

  it("Add a device asks for a passkey, then makes the code with its answer", async () => {
    codes = [aCode()];
    const { named, unmount } = await mountSettings();
    named("Add a device")!.click();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(posts.map((post) => post.url)).toEqual(["/api/auth/device-code/options", "/api/auth/device-code"]);
    expect(posts[1]!.body).toEqual({ flowId: FLOW_ID, response: FAKE_ANSWER });
    expect(document.body.textContent).toContain(FAKE_CODE);
    unmount();
  });

  it("Add a device makes no code when the passkey check doesn't finish, and says so", async () => {
    passkeyCheck.start.mockRejectedValue(new Error("fake: closed"));
    const { named, unmount } = await mountSettings();
    named("Add a device")!.click();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(posts.map((post) => post.url)).toEqual(["/api/auth/device-code/options"]);
    expect(document.body.textContent).toContain("No code made: the passkey check didn't finish.");
    expect(document.body.textContent).not.toContain(FAKE_CODE);
    unmount();
  });

  it("is not shown in a window a code alone signed in", async () => {
    me = { signedIn: true, deviceSession: true, deviceSessions: 1, via: "device-code" };
    list = () => json({ error: "sign in with a passkey to see your passkeys" }, 403);
    const { panel, unmount } = await mountSettings();
    expect(panel()).toBeNull();
    expect(document.body.textContent).not.toMatch(/sign in with a passkey to see/i);
    unmount();
  });
});
