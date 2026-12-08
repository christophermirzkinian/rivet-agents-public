import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";

import { sha256, type Config } from "./config.js";
import { clientIp, HttpError, json, readCookie, readJson, requireSameOrigin } from "./httputil.js";
import type { Store } from "./store.js";
import { appName } from "../shared/names.js";
import type { PasskeysResponse } from "../shared/passkeys.js";

export const SESSION_COOKIE = "__Host-rivet";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FLOW_TTL_MS = 5 * 60 * 1000;
const MAX_FLOWS = 500;
const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
const DEVICE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
/** What a device code can be, upper-cased: a guess with any other character (I L O U 0 1) could never have been right. */
const DEVICE_CODE_SHAPE = new RegExp(`^[${DEVICE_CODE_ALPHABET}]{8}$`);
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const AUTH_BODY_MAX = 64 * 1024;

export function sessionCookie(value: string): string {
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

/**
 * What lets a passkey be added: a set-up link or a device code, never a session alone. A session cookie copied off a
 * lost phone must not add a passkey of its own, which could then answer a remove's check.
 */
type Grant = { kind: "enroll"; hash: string } | { kind: "device"; hash: string };

interface Flow {
  type: "register" | "login" | "remove" | "device";
  challenge: string;
  expiresAt: number;
  grant?: Grant;
  /** A remove's: the passkey to go, and the session that asked, which must be the one that finishes it. */
  remove?: { key: string; session: string };
  /** A device code's: the session that asked, which must be the one that finishes it. */
  session?: string;
}

const codeBody = z.object({ code: z.string().min(1).max(200).optional() });
const deviceSessionBody = z.object({ code: z.string().min(1).max(200) });
const removePasskeyBody = z.object({ key: z.string().regex(/^[0-9a-f]{64}$/) });

/** What the browser names a passkey by: a hash of its credential id, never the id. */
export function passkeyKey(credentialId: string): string {
  return sha256(`passkey:${credentialId}`).toString("hex");
}
const verifyBody = z.object({
  flowId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  response: z.object({ id: z.string().min(1).max(1024) }).passthrough(),
});

export interface Auth {
  handle(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean>;
  hasSession(request: IncomingMessage): boolean;
  /** A live session that a passkey made: false for one a device code alone made (hasPasskeySession below). */
  hasPasskeySession(request: IncomingMessage): boolean;
  /** What made the caller's live session, or null without one. */
  sessionKind(request: IncomingMessage): "passkey" | "device-code" | null;
  /** Issues a passkey's session directly, tied to `credentialId` when given; tests use it to skip the authenticator. */
  createSession(credentialId?: string | null): string;
}

/** The hash the store keeps for the request's session cookie, or null without one; it says nothing of whether it is live. */
export function sessionHash(request: IncomingMessage): string | null {
  const value = readCookie(request, SESSION_COOKIE);
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return sha256(value).toString("hex");
}

export function createAuth(config: Config, store: Store): Auth {
  const flows = new Map<string, Flow>();

  function hasSession(request: IncomingMessage): boolean {
    const hash = sessionHash(request);
    return hash !== null && store.hasSession(hash);
  }

  /**
   * A session a device code alone made is the weaker one: it runs the app, and changes nothing about who can sign in.
   * Could it add a passkey or a device code, a lost laptop would outlive "Sign out desktop apps" and renew its own 30 days.
   */
  function hasPasskeySession(request: IncomingMessage): boolean {
    return sessionKind(request) === "passkey";
  }

  /** What made the caller's live session, or null without one: one store read (store.sessionKind), never two. */
  function sessionKind(request: IncomingMessage): "passkey" | "device-code" | null {
    const hash = sessionHash(request);
    return hash === null ? null : store.sessionKind(hash);
  }

  /** `credentialId` is the passkey behind the session (store.addSession): removing that passkey ends it. */
  function newSession(via: "device-code" | null, credentialId: string | null): string {
    const value = randomBytes(32).toString("base64url");
    store.addSession(sha256(value).toString("hex"), SESSION_TTL_MS, via, credentialId);
    return value;
  }

  function createSession(credentialId: string | null = null): string {
    return newSession(null, credentialId);
  }

  /** An unspent enrolment link is the one way back in with no passkey left: device codes need a passkey's session. */
  function enrolLinkOpen(): boolean {
    return config.enrollTokenDigest !== null && !store.isEnrollTokenSpent(config.enrollTokenDigest.toString("hex"));
  }

  function rateLimit(request: IncomingMessage): void {
    if (store.countHit("auth", clientIp(request), RATE_WINDOW_MS) > RATE_LIMIT) {
      throw new HttpError(429, "too many attempts, wait a minute");
    }
  }

  function startFlow(flow: Flow): string {
    const now = Date.now();
    for (const [id, existing] of flows) if (existing.expiresAt <= now) flows.delete(id);
    while (flows.size >= MAX_FLOWS) flows.delete(flows.keys().next().value!);
    const id = randomBytes(18).toString("base64url");
    flows.set(id, flow);
    return id;
  }

  function takeFlow(id: string, type: Flow["type"]): Flow {
    const flow = flows.get(id);
    flows.delete(id);
    if (!flow || flow.type !== type || flow.expiresAt <= Date.now()) {
      throw new HttpError(400, "sign-in attempt expired, start again");
    }
    return flow;
  }

  function isEnrollToken(code: string): boolean {
    return config.enrollTokenDigest !== null && timingSafeEqual(sha256(code), config.enrollTokenDigest);
  }

  function grantFor(code: string | undefined): Grant {
    if (!code) throw new HttpError(401, "an enrolment code is required");
    const trimmed = code.trim();
    const deviceHash = sha256(trimmed.toUpperCase()).toString("hex");
    if (/^[A-Za-z0-9]{8}$/.test(trimmed) && store.isDeviceCodeValid(deviceHash)) {
      return { kind: "device", hash: deviceHash };
    }
    if (isEnrollToken(trimmed)) {
      const hash = sha256(trimmed).toString("hex");
      if (store.isEnrollTokenSpent(hash)) throw new HttpError(403, "this enrolment link has been used");
      return { kind: "enroll", hash };
    }
    if (!config.enrollTokenDigest && !/^[A-Za-z0-9]{8}$/.test(trimmed)) {
      throw new HttpError(503, "enrolment is not configured");
    }
    // With a code alone able to sign in, this route must not be a free place to test guesses for that one: a wrong
    // guess shaped like a device code is a miss here too (store.missDeviceCodes).
    if (config.deviceSession && DEVICE_CODE_SHAPE.test(trimmed.toUpperCase())) store.missDeviceCodes();
    throw new HttpError(403, "that code is not valid or has expired");
  }

  /** Spends the grant; returns the passkey whose sign-in made the device code, null for the enrolment link. */
  function spendGrant(grant: Grant): string | null {
    const spent: { addedBy: string | null } | null =
      grant.kind === "enroll"
        ? store.spendEnrollToken(grant.hash)
          ? { addedBy: null }
          : null
        : (() => {
            const taken = store.takeDeviceCode(grant.hash);
            return taken === null ? null : { addedBy: taken.credentialId };
          })();
    if (spent === null) throw new HttpError(403, "that code is not valid or has expired");
    return spent.addedBy;
  }

  async function registerOptions(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = codeBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const grant = grantFor(body.data.code);
    const options = await generateRegistrationOptions({
      rpName: appName(),
      rpID: config.rpId,
      userName: "owner",
      userDisplayName: "you",
      userID: store.userId() as Uint8Array<ArrayBuffer>,
      attestationType: "none",
      excludeCredentials: store.listCredentials().map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      timeout: FLOW_TTL_MS,
    });
    const flowId = startFlow({ type: "register", challenge: options.challenge, expiresAt: Date.now() + FLOW_TTL_MS, grant });
    json(response, 200, { flowId, options });
  }

  async function registerVerify(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = verifyBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const flow = takeFlow(body.data.flowId, "register");
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: body.data.response as unknown as RegistrationResponseJSON,
        expectedChallenge: flow.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
      });
    } catch {
      throw new HttpError(400, "passkey could not be verified");
    }
    if (!result.verified) throw new HttpError(400, "passkey could not be verified");
    const { credential } = result.registrationInfo;
    if (store.getCredential(credential.id)) throw new HttpError(409, "this passkey is already registered");
    const addedBy = spendGrant(flow.grant!);
    store.addCredential(
      {
        id: credential.id,
        publicKey: credential.publicKey,
        counter: credential.counter,
        transports: credential.transports,
      },
      addedBy,
    );
    // The new session's cookie replaces any this browser held, so that session ends rather than live on unheld.
    const replaced = sessionHash(request);
    if (replaced) store.deleteSession(replaced);
    json(response, 200, { ok: true }, { "set-cookie": sessionCookie(createSession(credential.id)) });
  }

  /** A fresh passkey check's challenge, user verification required: sign-in's, a remove's (remove.key/session), a device code's (session). */
  async function assertionOptions(type: "login" | "remove" | "device", bound: Pick<Flow, "remove" | "session"> = {}): Promise<{ flowId: string; options: unknown }> {
    const options = await generateAuthenticationOptions({
      rpID: config.rpId,
      userVerification: "required",
      timeout: FLOW_TTL_MS,
    });
    const flowId = startFlow({ type, challenge: options.challenge, expiresAt: Date.now() + FLOW_TTL_MS, ...bound });
    return { flowId, options };
  }

  /**
   * Checks a passkey's answer to the flow's challenge, with user verification: the passkey's id, or why not. A passkey
   * removed while it was being checked counts as not registered. The caller refuses (sign-in with 401; a remove with
   * 403, which must not read as signed out).
   */
  async function checkAssertion(flow: Flow, answer: z.infer<typeof verifyBody>["response"]): Promise<{ id: string } | "unregistered" | "unverified"> {
    const credential = store.getCredential(answer.id);
    if (!credential) return "unregistered";
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: answer as unknown as AuthenticationResponseJSON,
        expectedChallenge: flow.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        credential: {
          id: credential.id,
          publicKey: credential.publicKey as Uint8Array<ArrayBuffer>,
          counter: credential.counter,
          transports: credential.transports,
        },
        requireUserVerification: true,
      });
    } catch {
      return "unverified";
    }
    if (!result.verified) return "unverified";
    return store.touchCredential(credential.id, result.authenticationInfo.newCounter, flow.type === "login") ? { id: credential.id } : "unregistered";
  }

  async function loginOptions(response: ServerResponse): Promise<void> {
    json(response, 200, await assertionOptions("login"));
  }

  async function loginVerify(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = verifyBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const flow = takeFlow(body.data.flowId, "login");
    const checked = await checkAssertion(flow, body.data.response);
    if (checked === "unregistered") throw new HttpError(401, "this passkey is not registered here");
    if (checked === "unverified") throw new HttpError(401, "passkey could not be verified");
    json(response, 200, { ok: true }, { "set-cookie": sessionCookie(createSession(checked.id)) });
  }

  function logout(request: IncomingMessage, response: ServerResponse): void {
    const hash = sessionHash(request);
    if (hash) store.deleteSession(hash);
    json(response, 200, { ok: true }, { "set-cookie": clearedSessionCookie() });
  }

  /** Only a passkey's session makes a device code. */
  function deviceCodeSession(request: IncomingMessage): string {
    const hash = sessionHash(request);
    const kind = hash === null ? null : store.sessionKind(hash);
    if (kind === null) throw new HttpError(401, "sign in first");
    if (kind !== "passkey") throw new HttpError(403, "sign in with a passkey to add a device");
    return hash!;
  }

  /**
   * A device code's first half: a fresh passkey check's challenge, bound to this session. A session cookie alone,
   * copied off a lost phone, cannot finish it, so it cannot make a code that would add a passkey of its own.
   */
  async function deviceCodeOptions(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = deviceCodeSession(request);
    json(response, 200, await assertionOptions("device", { session }));
  }

  /** A device code's second half: a saved passkey's answer, with user verification, to the challenge this session asked for. */
  async function deviceCode(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = verifyBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const flow = takeFlow(body.data.flowId, "device");
    const hash = deviceCodeSession(request);
    if (flow.session !== hash) throw new HttpError(400, "sign-in attempt expired, start again");
    const checked = await checkAssertion(flow, body.data.response);
    if (checked === "unregistered") throw new HttpError(403, "this passkey is not registered here");
    if (checked === "unverified") throw new HttpError(403, "passkey could not be verified");
    // Read after the check, as Remove does: a session a remove ended while its passkey answered makes no code.
    if (store.sessionKind(hash) === null) throw new HttpError(401, "sign in first");
    let code = "";
    for (let i = 0; i < 8; i += 1) code += DEVICE_CODE_ALPHABET[randomInt(DEVICE_CODE_ALPHABET.length)];
    // The code carries this session's passkey, or the one that just answered when the session (made before sessions
    // recorded theirs) names none, so removing that passkey voids it and ends the session it makes.
    const expiresAt = store.addDeviceCode(sha256(code).toString("hex"), DEVICE_CODE_TTL_MS, store.sessionCredential(hash) ?? checked.id);
    json(response, 200, { code, expiresAt: new Date(expiresAt).toISOString() });
  }

  /**
   * A device code alone, no passkey: only ever the device_codes table, so the enrolment token is refused like any
   * other wrong code. The one UPDATE that spends the code is the check, so two posts of one code make one session.
   * A wrong guess shaped like a code is a miss against every live code (store.missDeviceCodes); one of another shape
   * (DEVICE_CODE_SHAPE) could never have been right, and costs none.
   */
  async function deviceSession(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = deviceSessionBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const code = body.data.code.trim().toUpperCase();
    const shaped = DEVICE_CODE_SHAPE.test(code);
    const taken = shaped ? store.takeDeviceCode(sha256(code).toString("hex")) : null;
    if (taken === null) {
      if (shaped) store.missDeviceCodes();
      throw new HttpError(403, "that code is not valid or has expired");
    }
    json(response, 200, { ok: true }, { "set-cookie": sessionCookie(newSession("device-code", taken.credentialId)) });
  }

  /**
   * Ends every session a device code alone made, the caller's too when it is one, and voids every device code still
   * waiting, so one made before this cannot bring a session back: a lost laptop's way out.
   */
  function revokeDeviceSessions(request: IncomingMessage, response: ServerResponse): void {
    const kind = sessionKind(request);
    if (kind === null) throw new HttpError(401, "sign in first");
    const own = kind === "device-code";
    const ended = store.revokeDeviceCodeSessions();
    json(response, 200, { ended, ...(own ? { signedOut: true } : {}) }, own ? { "set-cookie": clearedSessionCookie() } : {});
  }

  /** Only a passkey's session sees or changes the passkeys: one a device code alone made changes nothing about who can sign in. */
  function requirePasskeySession(request: IncomingMessage): string {
    const hash = sessionHash(request);
    const kind = hash === null ? null : store.sessionKind(hash);
    if (kind === null) throw new HttpError(401, "sign in first");
    if (kind !== "passkey") throw new HttpError(403, "sign in with a passkey to see your passkeys");
    return hash!;
  }

  function listPasskeys(request: IncomingMessage, response: ServerResponse): void {
    const own = store.sessionCredential(requirePasskeySession(request));
    const saved = store.listPasskeys();
    const listed = new Set(saved.map((passkey) => passkey.id));
    const body: PasskeysResponse = {
      passkeys: saved.map((passkey) => ({
        key: passkeyKey(passkey.id),
        addedAt: new Date(passkey.createdAt).toISOString(),
        lastUsedAt: passkey.lastUsedAt === null ? null : new Date(passkey.lastUsedAt).toISOString(),
        current: passkey.id === own,
        addedFrom: passkey.addedBy === null ? null : listed.has(passkey.addedBy) ? passkeyKey(passkey.addedBy) : "removed",
      })),
      lastRemovable: enrolLinkOpen(),
      unlinked: store.countUnlinkedSessions(),
    };
    json(response, 200, body);
  }

  /**
   * A remove's first half: a fresh passkey check's challenge, bound to this session and this passkey. A session cookie
   * alone, copied off a lost phone, cannot finish it: the second half needs a passkey's answer with user verification.
   */
  async function removePasskeyOptions(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = removePasskeyBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const session = requirePasskeySession(request);
    if (!store.listPasskeys().some((passkey) => passkeyKey(passkey.id) === body.data.key)) throw new HttpError(404, "that passkey is already gone");
    json(response, 200, await assertionOptions("remove", { remove: { key: body.data.key, session } }));
  }

  /**
   * Removes one passkey, once a saved passkey has answered the remove's challenge, and ends the sessions it made, the
   * caller's too when it is one of them. Never the last passkey while no enrolment link is open: with none left and no
   * link, nobody could sign in again.
   */
  async function removePasskey(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = verifyBody.safeParse(await readJson(request, AUTH_BODY_MAX));
    if (!body.success) throw new HttpError(400, "invalid request");
    const flow = takeFlow(body.data.flowId, "remove");
    // The session that asked must be the one finishing, and still live.
    const hash = requirePasskeySession(request);
    if (flow.remove?.session !== hash) throw new HttpError(400, "sign-in attempt expired, start again");
    const checked = await checkAssertion(flow, body.data.response);
    if (checked === "unregistered") throw new HttpError(403, "this passkey is not registered here");
    if (checked === "unverified") throw new HttpError(403, "passkey could not be verified");
    // Read after the check: the session and the passkey are looked at and the passkey removed with no wait between them.
    const kind = store.sessionKind(hash);
    if (kind === null) throw new HttpError(401, "sign in first");
    const id = store.listPasskeys().find((passkey) => passkeyKey(passkey.id) === flow.remove!.key)?.id;
    if (id === undefined) throw new HttpError(404, "that passkey is already gone");
    const own = store.sessionCredential(hash) === id;
    const outcome = store.removeCredential(id, enrolLinkOpen());
    if (outcome === "gone") throw new HttpError(404, "that passkey is already gone");
    if (outcome === "last") throw new HttpError(409, "this is your only passkey: add another passkey first");
    json(response, 200, { ended: outcome.ended, ...(own ? { signedOut: true } : {}) }, own ? { "set-cookie": clearedSessionCookie() } : {});
  }

  async function handle(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> {
    if (path === "/api/passkeys") {
      if (request.method !== "GET") throw new HttpError(405, "method not allowed");
      listPasskeys(request, response);
      return true;
    }
    if (path === "/api/me" && request.method === "GET") {
      const kind = sessionKind(request);
      const signedIn = kind !== null;
      const deviceSessions = signedIn ? store.countDeviceCodeSessions() : 0;
      // `via` only to a caller whose own session a code made: Settings then does not offer it Add a device.
      const via = kind === "device-code" ? { via: "device-code" } : {};
      json(response, 200, { signedIn, ...(config.deviceSession ? { deviceSession: true } : {}), ...(deviceSessions ? { deviceSessions } : {}), ...via });
      return true;
    }
    if (!path.startsWith("/api/auth/")) return false;
    rateLimit(request);
    if (request.method !== "POST") throw new HttpError(405, "method not allowed");
    requireSameOrigin(request, config.origin);
    switch (path) {
      case "/api/auth/register/options":
        await registerOptions(request, response);
        return true;
      case "/api/auth/register/verify":
        await registerVerify(request, response);
        return true;
      case "/api/auth/login/options":
        await loginOptions(response);
        return true;
      case "/api/auth/login/verify":
        await loginVerify(request, response);
        return true;
      case "/api/auth/logout":
        logout(request, response);
        return true;
      case "/api/auth/device-code/options":
        await deviceCodeOptions(request, response);
        return true;
      case "/api/auth/device-code":
        await deviceCode(request, response);
        return true;
      case "/api/auth/device-session":
        if (!config.deviceSession) throw new HttpError(404, "not found");
        await deviceSession(request, response);
        return true;
      // Whatever the switch says: one turned off can still end the sessions it made.
      case "/api/auth/device-sessions/revoke":
        revokeDeviceSessions(request, response);
        return true;
      case "/api/auth/passkeys/remove/options":
        await removePasskeyOptions(request, response);
        return true;
      case "/api/auth/passkeys/remove":
        await removePasskey(request, response);
        return true;
      default:
        throw new HttpError(404, "not found");
    }
  }

  return { handle, hasSession, hasPasskeySession, sessionKind, createSession };
}
