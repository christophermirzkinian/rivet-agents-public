import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { passkeyKey } from "../src/server/auth.js";
import { sha256 } from "../src/server/config.js";
import { Store } from "../src/server/store.js";
import type { PasskeysResponse } from "../src/shared/passkeys.js";
import { browser, ENROLL_TOKEN, ORIGIN, startServer, type TestServer } from "./helpers.js";

// Settings › Passkeys: the list, and a Remove that ends the sessions the passkey made. The authenticator is
// faked: only the two verify calls are replaced, and every credential here is made up.

const verify = vi.hoisted(() => ({
  authentication: vi.fn(),
  registration: vi.fn(),
}));

vi.mock("@simplewebauthn/server", async (original) => ({
  ...((await original()) as object),
  verifyAuthenticationResponse: verify.authentication,
  verifyRegistrationResponse: verify.registration,
}));

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const FAKE_A = "fake-passkey-a";
const FAKE_B = "fake-passkey-b";
const FAKE_C = "fake-passkey-c";

let server: TestServer;

beforeEach(async () => {
  server = await startServer({ RIVET_DEVICE_SESSION: "on" });
  verify.authentication.mockReset().mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 1 } });
  verify.registration.mockReset();
});

afterEach(async () => {
  await server.close();
});

const save = (id: string) => server.app.store.addCredential({ id, publicKey: new Uint8Array([1, 2, 3]), counter: 0 });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
const post = (path: string, cookie: string, body: unknown = {}) => fetch(`${server.base}${path}`, { method: "POST", headers: browser(cookie), body: JSON.stringify(body) });
const list = (cookie: string) => fetch(`${server.base}/api/passkeys`, { headers: { cookie } });

/** Removes `id` through both halves, the fresh check answered by saved passkey `by` (the authenticator faked). */
async function remove(cookie: string, id: string, by: string = id): Promise<Response> {
  const options = await post("/api/auth/passkeys/remove/options", cookie, { key: passkeyKey(id) });
  if (options.status !== 200) return options;
  const { flowId } = (await options.json()) as { flowId: string };
  return post("/api/auth/passkeys/remove", cookie, { flowId, response: { id: by } });
}
const signedIn = async (cookie: string) => ((await (await fetch(`${server.base}/api/me`, { headers: { cookie } })).json()) as { signedIn: boolean }).signedIn;

/** Signs in with a saved passkey through the real routes, the authenticator faked. */
async function signInWith(id: string): Promise<Response> {
  const { flowId } = (await (await post("/api/auth/login/options", "")).json()) as { flowId: string };
  return post("/api/auth/login/verify", "", { flowId, response: { id } });
}

async function passkeySession(id: string): Promise<string> {
  const response = await signInWith(id);
  expect(response.status).toBe(200);
  return cookieOf(response);
}

/** Makes a device code through both halves, the fresh check answered by saved passkey `by` (the authenticator faked). */
async function mint(cookie: string, by: string = FAKE_A): Promise<Response> {
  const options = await post("/api/auth/device-code/options", cookie);
  if (options.status !== 200) return options;
  const { flowId } = (await options.json()) as { flowId: string };
  return post("/api/auth/device-code", cookie, { flowId, response: { id: by } });
}

/** A desktop app signed in by a code that `cookie`'s session made. */
async function codeSession(cookie: string): Promise<string> {
  const { code } = (await (await mint(cookie)).json()) as { code: string };
  const response = await post("/api/auth/device-session", "", { code });
  expect(response.status).toBe(200);
  return cookieOf(response);
}

describe("the list", () => {
  it("shows each passkey's added and last used times, which one made this session, and never a credential id", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const mine = await passkeySession(FAKE_B);
    const response = await list(mine);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain(FAKE_A);
    expect(text).not.toContain(FAKE_B);
    const body = JSON.parse(text) as PasskeysResponse;
    expect(body.lastRemovable).toBe(true);
    expect(body.passkeys.map((passkey) => [passkey.key, passkey.current, passkey.lastUsedAt === null])).toEqual([
      [passkeyKey(FAKE_A), false, true],
      [passkeyKey(FAKE_B), true, false],
    ]);
    for (const passkey of body.passkeys) expect(Number.isFinite(Date.parse(passkey.addedAt))).toBe(true);
  });

  it("is a passkey session's only", async () => {
    save(FAKE_A);
    const mine = await passkeySession(FAKE_A);
    expect((await list("")).status).toBe(401);
    expect((await list(await codeSession(mine))).status).toBe(403);
    expect((await fetch(`${server.base}/api/passkeys`, { method: "POST", headers: browser(mine), body: "{}" })).status).toBe(405);
  });

  it("says the last may go only while the enrolment link is still unused", async () => {
    save(FAKE_A);
    const mine = await passkeySession(FAKE_A);
    expect(((await (await list(mine)).json()) as PasskeysResponse).lastRemovable).toBe(true);
    server.app.store.spendEnrollToken(sha256(ENROLL_TOKEN).toString("hex"));
    expect(((await (await list(mine)).json()) as PasskeysResponse).lastRemovable).toBe(false);
  });
});

describe("Remove", () => {
  it("ends every session the passkey made, the desktop apps its sessions let in, and voids its unused codes", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const keeper = await passkeySession(FAKE_B);
    const lostPhone = await passkeySession(FAKE_A);
    const lostLaptop = await passkeySession(FAKE_A);
    const desktop = await codeSession(lostPhone);
    const keeperDesktop = await codeSession(keeper);
    const { code: waiting } = (await (await mint(lostPhone)).json()) as { code: string };
    const old = server.cookie();

    const response = await remove(keeper, FAKE_A, FAKE_B);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ended: 3 });
    expect(response.headers.get("set-cookie")).toBeNull();
    for (const gone of [lostPhone, lostLaptop, desktop]) expect(await signedIn(gone)).toBe(false);
    for (const kept of [keeper, keeperDesktop, old]) expect(await signedIn(kept)).toBe(true);
    expect((await post("/api/auth/device-session", "", { code: waiting })).status).toBe(403);
    expect(server.app.store.getCredential(FAKE_A)).toBeNull();
    expect((await signInWith(FAKE_A)).status).toBe(401);
    expect(((await (await list(keeper)).json()) as PasskeysResponse).passkeys.map((passkey) => passkey.key)).toEqual([passkeyKey(FAKE_B)]);
    expect((await remove(keeper, FAKE_A, FAKE_B)).status).toBe(404);
  });

  it("needs a saved passkey's fresh answer: a session cookie alone removes nothing", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const stolen = await passkeySession(FAKE_A);
    verify.authentication.mockRejectedValueOnce(new Error("fake: no authenticator"));
    const refused = await remove(stolen, FAKE_B, FAKE_A);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("passkey could not be verified");
    expect((await remove(stolen, FAKE_B, FAKE_C)).status).toBe(403);
    // The old one-step body is no answer.
    expect((await post("/api/auth/passkeys/remove", stolen, { key: passkeyKey(FAKE_B) })).status).toBe(400);
    expect(server.app.store.getCredential(FAKE_B)).not.toBeNull();
    expect(await signedIn(stolen)).toBe(true);
  });

  it("is finished only by the session that asked, while it is still signed in", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const asker = await passkeySession(FAKE_A);
    const other = await passkeySession(FAKE_B);
    const { flowId } = (await (await post("/api/auth/passkeys/remove/options", asker, { key: passkeyKey(FAKE_B) })).json()) as { flowId: string };
    expect((await post("/api/auth/passkeys/remove", other, { flowId, response: { id: FAKE_B } })).status).toBe(400);
    const second = (await (await post("/api/auth/passkeys/remove/options", asker, { key: passkeyKey(FAKE_B) })).json()) as { flowId: string };
    verify.authentication.mockImplementationOnce(async () => {
      server.app.store.deleteSession(sha256(asker.split("=")[1]!).toString("hex"));
      return { verified: true, authenticationInfo: { newCounter: 1 } };
    });
    expect((await post("/api/auth/passkeys/remove", asker, { flowId: second.flowId, response: { id: FAKE_A } })).status).toBe(401);
    expect(server.app.store.getCredential(FAKE_B)).not.toBeNull();
  });

  it("signs the caller out when its own session was one the passkey made", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const mine = await passkeySession(FAKE_A);
    const response = await remove(mine, FAKE_A);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ended: 1, signedOut: true });
    expect(response.headers.get("set-cookie")).toMatch(/^__Host-rivet=; .*Max-Age=0/);
    expect(await signedIn(mine)).toBe(false);
  });

  it("leaves a session from before sessions named their passkey signed in", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const old = server.cookie();
    const response = await remove(old, FAKE_A);
    expect(await response.json()).toEqual({ ended: 0 });
    expect(await signedIn(old)).toBe(true);
  });

  it("never removes the last passkey while no enrolment link is open, and does once one is", async () => {
    save(FAKE_A);
    const mine = await passkeySession(FAKE_A);
    server.app.store.spendEnrollToken(sha256(ENROLL_TOKEN).toString("hex"));
    const refused = await remove(mine, FAKE_A);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("this is your only passkey: add another passkey first");
    expect(server.app.store.getCredential(FAKE_A)).not.toBeNull();
    expect(await signedIn(mine)).toBe(true);
  });

  it("removes the last passkey when the enrolment link is still unused, as that is a way back in", async () => {
    save(FAKE_A);
    const mine = await passkeySession(FAKE_A);
    expect((await remove(mine, FAKE_A)).status).toBe(200);
    expect(server.app.store.listPasskeys()).toEqual([]);
  });

  it("is refused to anyone but a passkey session, from this origin, by POST", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const mine = await passkeySession(FAKE_B);
    const body = JSON.stringify({ key: passkeyKey(FAKE_A) });
    expect((await remove("", FAKE_A)).status).toBe(401);
    const desktop = await codeSession(mine);
    expect((await remove(desktop, FAKE_A)).status).toBe(403);
    for (const path of ["/api/auth/passkeys/remove/options", "/api/auth/passkeys/remove"]) {
      expect((await fetch(`${server.base}${path}`, { method: "POST", headers: { ...browser(mine), origin: "https://evil.example" }, body })).status).toBe(403);
      expect((await fetch(`${server.base}${path}`, { method: "POST", headers: { cookie: mine, origin: ORIGIN, "content-type": "application/json" }, body })).status).toBe(403);
      expect((await fetch(`${server.base}${path}`, { headers: browser(mine) })).status).toBe(405);
    }
    expect((await post("/api/auth/passkeys/remove/options", mine, { key: FAKE_A })).status).toBe(400);
    expect((await post("/api/auth/passkeys/remove/options", mine, { key: "0".repeat(64) })).status).toBe(404);
    expect(server.app.store.getCredential(FAKE_A)).not.toBeNull();
  });

  it("a passkey removed while its sign-in was being checked signs nothing in", async () => {
    save(FAKE_A);
    save(FAKE_B);
    verify.authentication.mockImplementationOnce(async () => {
      server.app.store.removeCredential(FAKE_A, false);
      return { verified: true, authenticationInfo: { newCounter: 1 } };
    });
    const response = await signInWith(FAKE_A);
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("a session records its passkey", () => {
  it("when an enrolment link makes the passkey, its session goes with it", async () => {
    save(FAKE_A);
    verify.registration.mockResolvedValue({ verified: true, registrationInfo: { credential: { id: FAKE_C, publicKey: new Uint8Array([4, 5, 6]), counter: 0 } } });
    const { flowId } = (await (await post("/api/auth/register/options", "", { code: ENROLL_TOKEN })).json()) as { flowId: string };
    const made = await post("/api/auth/register/verify", "", { flowId, response: { id: FAKE_C } });
    expect(made.status).toBe(200);
    const enrolled = cookieOf(made);
    expect(((await (await list(enrolled)).json()) as PasskeysResponse).passkeys.find((passkey) => passkey.current)?.key).toBe(passkeyKey(FAKE_C));
    const keeper = await passkeySession(FAKE_A);
    expect(await (await remove(keeper, FAKE_C)).json()).toEqual({ ended: 1 });
    expect(await signedIn(enrolled)).toBe(false);
  });

  it("names the passkey whose sign-in made the device code that added another, and none for the enrolment link", async () => {
    save(FAKE_A);
    const phone = await passkeySession(FAKE_A);
    const made = (id: string) => ({ verified: true, registrationInfo: { credential: { id, publicKey: new Uint8Array([4, 5, 6]), counter: 0 } } });
    const { code } = (await (await mint(phone)).json()) as { code: string };
    verify.registration.mockResolvedValueOnce(made(FAKE_B));
    const byCode = (await (await post("/api/auth/register/options", "", { code })).json()) as { flowId: string };
    expect((await post("/api/auth/register/verify", "", { flowId: byCode.flowId, response: { id: FAKE_B } })).status).toBe(200);
    verify.registration.mockResolvedValueOnce(made(FAKE_C));
    const byLink = (await (await post("/api/auth/register/options", "", { code: ENROLL_TOKEN })).json()) as { flowId: string };
    expect((await post("/api/auth/register/verify", "", { flowId: byLink.flowId, response: { id: FAKE_C } })).status).toBe(200);
    const body = (await (await list(phone)).json()) as PasskeysResponse;
    expect(body.passkeys.map((passkey) => passkey.addedFrom)).toEqual([null, passkeyKey(FAKE_A), null]);
    // Once its maker is gone, the one it added says it came from a removed passkey's sign-in.
    await remove(phone, FAKE_A, FAKE_B);
    const keeper = await passkeySession(FAKE_B);
    expect(((await (await list(keeper)).json()) as PasskeysResponse).passkeys.map((passkey) => passkey.addedFrom)).toEqual(["removed", null]);
  });

  it("counts the live sign-ins that name no passkey, which no remove ends", async () => {
    save(FAKE_A);
    const mine = await passkeySession(FAKE_A);
    expect(((await (await list(mine)).json()) as PasskeysResponse).unlinked).toBe(0);
    const old = server.cookie();
    // The older session names none; the desktop app it lets in names the passkey that answered its code's check.
    await codeSession(old);
    expect(((await (await list(mine)).json()) as PasskeysResponse).unlinked).toBe(1);
  });
});

describe("adding a way in needs a passkey's answer, not a session alone", () => {
  const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error;

  it("a copied cookie, however fresh, adds no passkey and makes no code, so it cannot answer a remove with one of its own", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const copied = await passkeySession(FAKE_A);
    const register = await post("/api/auth/register/options", copied);
    expect(register.status).toBe(401);
    expect(await errorOf(register)).toBe("an enrolment code is required");
    // The code's check is answered by a passkey of its own, which is not saved here.
    expect((await mint(copied, FAKE_C)).status).toBe(403);
    const madeUp = await post("/api/auth/device-code", copied, { flowId: "made-up-flow-id-0000", response: { id: FAKE_A } });
    expect([madeUp.status, await errorOf(madeUp)]).toEqual([400, "sign-in attempt expired, start again"]);
    expect((await remove(copied, FAKE_B, FAKE_C)).status).toBe(403);
    expect(server.app.store.getCredential(FAKE_B)).not.toBeNull();
    expect(server.app.store.getCredential(FAKE_C)).toBeNull();
  });

  it("a device code needs a saved passkey's answer, with user verification, to this session's own challenge", async () => {
    save(FAKE_A);
    const phone = await passkeySession(FAKE_A);
    const other = await passkeySession(FAKE_A);
    const { flowId } = (await (await post("/api/auth/device-code/options", phone)).json()) as { flowId: string };
    // Another session, even one the owner's own check just let through, cannot finish this one's.
    expect((await post("/api/auth/device-code", other, { flowId, response: { id: FAKE_A } })).status).toBe(400);
    verify.authentication.mockRejectedValueOnce(new Error("fake: no authenticator"));
    expect((await mint(phone)).status).toBe(403);
    const made = await mint(phone);
    expect(made.status).toBe(200);
    expect((await made.json()) as { code: string }).toHaveProperty("code");
  });

  it("only a passkey session asks, and a code's check, like a remove's, is not a sign-in", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const phone = await passkeySession(FAKE_A);
    const desktop = await codeSession(phone);
    expect((await post("/api/auth/device-code/options", desktop)).status).toBe(403);
    expect((await post("/api/auth/device-code/options", "")).status).toBe(401);
    expect((await mint(phone, FAKE_B)).status).toBe(200);
    expect((await remove(phone, FAKE_A, FAKE_B)).status).toBe(200);
    // Passkey B answered two checks and never signed in.
    expect(server.app.store.listPasskeys().map((passkey) => passkey.lastUsedAt)).toEqual([null]);
  });

  it("a code's and a remove's checks ask for user verification against the challenge their own first half gave", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const phone = await passkeySession(FAKE_A);
    const halves = [
      ["/api/auth/device-code/options", {}, "/api/auth/device-code"],
      ["/api/auth/passkeys/remove/options", { key: passkeyKey(FAKE_B) }, "/api/auth/passkeys/remove"],
    ] as const;
    for (const [first, body, second] of halves) {
      const { flowId, options } = (await (await post(first, phone, body)).json()) as { flowId: string; options: { challenge: string; userVerification: string } };
      expect(options.userVerification).toBe("required");
      expect((await post(second, phone, { flowId, response: { id: FAKE_A } })).status).toBe(200);
      expect(verify.authentication).toHaveBeenLastCalledWith(expect.objectContaining({ expectedChallenge: options.challenge, requireUserVerification: true }));
    }
  });

  it("the second half asks the session again: none, or a desktop app's, is refused with this session's own challenge", async () => {
    save(FAKE_A);
    const phone = await passkeySession(FAKE_A);
    const desktop = await codeSession(phone);
    const half = async (cookie: string) => {
      const { flowId } = (await (await post("/api/auth/device-code/options", phone)).json()) as { flowId: string };
      const response = await post("/api/auth/device-code", cookie, { flowId, response: { id: FAKE_A } });
      return [response.status, await errorOf(response)];
    };
    expect(await half("")).toEqual([401, "sign in first"]);
    expect(await half(desktop)).toEqual([403, "sign in with a passkey to add a device"]);
  });

  it("a session a remove ends while its passkey answers makes no code", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const phone = await passkeySession(FAKE_A);
    const { flowId } = (await (await post("/api/auth/device-code/options", phone)).json()) as { flowId: string };
    verify.authentication.mockImplementationOnce(async () => {
      server.app.store.deleteSession(sha256(phone.slice(phone.indexOf("=") + 1)).toString("hex"));
      return { verified: true, authenticationInfo: { newCounter: 1 } };
    });
    const response = await post("/api/auth/device-code", phone, { flowId, response: { id: FAKE_B } });
    expect([response.status, await errorOf(response)]).toEqual([401, "sign in first"]);
  });

  it("a session that names no passkey ties its code to the passkey that answered, so removing that one voids it", async () => {
    save(FAKE_A);
    save(FAKE_B);
    const older = server.cookie();
    const keeper = await passkeySession(FAKE_B);
    const made = await mint(older, FAKE_A);
    expect(made.status).toBe(200);
    const { code } = (await made.json()) as { code: string };
    expect((await post("/api/auth/register/options", "", { code })).status).toBe(200);
    expect((await remove(keeper, FAKE_A, FAKE_B)).status).toBe(200);
    expect((await post("/api/auth/register/options", "", { code })).status).toBe(403);
  });

  it("a signed-in browser that sets up a passkey by a link gives up its old session", async () => {
    save(FAKE_A);
    const before = await passkeySession(FAKE_A);
    verify.registration.mockResolvedValue({ verified: true, registrationInfo: { credential: { id: FAKE_C, publicKey: new Uint8Array([4, 5, 6]), counter: 0 } } });
    const { flowId } = (await (await post("/api/auth/register/options", before, { code: ENROLL_TOKEN })).json()) as { flowId: string };
    const made = await post("/api/auth/register/verify", before, { flowId, response: { id: FAKE_C } });
    expect(made.status).toBe(200);
    expect(await signedIn(before)).toBe(false);
    expect(await signedIn(cookieOf(made))).toBe(true);
  });
});

describe("an older database", () => {
  it("gains the passkey columns, its sessions and codes naming none", () => {
    const dir = mkdtempSync(join(tmpdir(), "rivet-passkeys-"));
    try {
      const db = new DatabaseSync(join(dir, "rivet.sqlite"));
      db.exec(`
        CREATE TABLE sessions (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, via TEXT);
        CREATE TABLE device_codes (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0);
      `);
      db.prepare("INSERT INTO sessions (hash, created_at, expires_at, via) VALUES (?, ?, ?, NULL)").run("h".repeat(64), Date.now(), Date.now() + 60_000);
      db.close();
      const store = new Store(dir);
      expect(store.sessionKind("h".repeat(64))).toBe("passkey");
      expect(store.sessionCredential("h".repeat(64))).toBeNull();
      store.addDeviceCode("d".repeat(64), 60_000, FAKE_A);
      expect(store.takeDeviceCode("d".repeat(64))).toEqual({ credentialId: FAKE_A });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
