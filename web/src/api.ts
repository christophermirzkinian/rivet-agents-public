import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

import type { AnsweredResponse, Reopen } from "../../src/shared/answered.js";
import type { Ask, AsksResponse } from "../../src/shared/asks.js";
import type { BacklogIssueResponse, BacklogResponse, BacklogStart, IssueWriteState } from "../../src/shared/backlog.js";
import { CHAT_SEND_DELAY_PATH, type BehaviourRow, type BehavioursResponse, type BehaviourValue } from "../../src/shared/behaviours.js";
import type { ChatsLineResponse } from "../../src/shared/chats.js";
import type { ConnectorsResponse, SigninStart, SigninStatus } from "../../src/shared/connectors.js";
import type { BoardResponse, Decision, FileRef, FileType, PushConfigResponse, Reply, ServedNeed, StatusResponse } from "../../src/shared/board.js";
import type { OpsDismissal, OpsDismissalsResponse } from "../../src/shared/ops-dismiss.js";
import type { OpsStatusKind, OpsStatusResponse } from "../../src/shared/ops-status.js";
import type { PasskeysResponse } from "../../src/shared/passkeys.js";
import type { OwnerHoldsResponse } from "../../src/shared/owner-holds.js";
import type { TicketsResponse } from "../../src/shared/ticket.js";
import type { OpsResponse, TimelineResponse } from "../../src/shared/ops.js";
import type { MindNodeResponse, MindResponse, MindSearchResponse } from "../../src/shared/mind.js";
import type { SearchItem } from "../../src/shared/search.js";
import type { Summary } from "../../src/shared/summary.js";
import type { CardThreadsResponse } from "../../src/shared/threads.js";
import type { AuditEntry, ChatMessage, ChatSendDelayPut } from "../../src/shared/command.js";
import type { ModelPicks, ModelSettingsResponse } from "../../src/shared/models.js";
import type { UsageAsk, UsageDevice, UsageReport } from "../../src/shared/usage-ids.js";
import type { WorkersResponse } from "../../src/shared/workers.js";
import type { Workshop } from "../../src/shared/workshops.js";
import { LOCKED_LINE, noPlan } from "./cloud-agent.js";
import { heardAnswer, isAsleep, isBackground } from "./rivet-sleep.js";
import { sameSession, StaleSession } from "./session.js";
import { replyStyleField } from "./views/chat-reply-style.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server never handed the action on (its bridge was offline): nothing happened, so a retry is a new try. */
    readonly undelivered = false,
    /** The card's revision already had this answer, the one of record, so this one was refused. */
    readonly answered: Reply | null = null,
  ) {
    super(message);
  }
}

/** The server's word that a device code alone made this session (http.ts requirePasskeySession): its other 403s are not. */
export const needsPasskey = (error: unknown): boolean => error instanceof ApiError && error.status === 403 && error.message.startsWith("sign in with a passkey");

/**
 * A hosted machine refused the write because no AI plan is connected (cloud-agent.ts noPlan): nothing was sent and
 * nothing is to be tried again; the message boxes are locked by the time this is thrown.
 */
export class NoPlan extends ApiError {
  constructor() {
    super(409, LOCKED_LINE);
  }
}

/**
 * A read not finished by then, its body included, is given up: one answer that stalls must not hold a refresh that
 * waits for it (Ops, the crew) forever.
 */
export const GET_TIMEOUT_MS = 20_000;

/**
 * A send (POST, PUT) not answered by then is given up too, so a stalled answer never leaves a control busy for good.
 * Whether it landed is then unknown: the error says to try again to check, and the sends that matter carry a
 * clientId that makes the retry safe (`once` in command-api.ts, the card outbox).
 */
export const WRITE_TIMEOUT_MS = 30_000;

/** An upload's deadline: half a minute plus a second per 64 KB, so a slow line still gets a file up. */
export const uploadTimeoutMs = (bytes: number) => 30_000 + Math.ceil(bytes / 65_536) * 1000;

/** A signal that aborts at `ms`, or when `outer` does; `timedOut()` tells the two apart, `done()` stops the clock. */
export function deadline(ms: number, outer?: AbortSignal) {
  const controller = new AbortController();
  let late = false;
  const giveUp = () => controller.abort();
  const timer = setTimeout(() => {
    late = true;
    giveUp();
  }, ms);
  if (outer) {
    if (outer.aborted) giveUp();
    else outer.addEventListener("abort", giveUp, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => late,
    done() {
      clearTimeout(timer);
      outer?.removeEventListener("abort", giveUp);
    },
  };
}

const lateError = (read: boolean) =>
  new ApiError(0, read ? "The server took too long to answer. Try again." : "The server took too long to answer. It may have gone through; try again to check.");

/**
 * Sends a request and reads its JSON answer, both inside `ms` (see GET_TIMEOUT_MS, WRITE_TIMEOUT_MS). One that answers
 * after its session ended rejects StaleSession, whatever it answered, so a late 401 never signs a newer session out.
 */
async function request<T>(path: string, init: RequestInit, ms: number, signal?: AbortSignal, seen?: (response: Response) => void, visit = false, send: Send = fetch): Promise<T> {
  const current = sameSession();
  const settled = await exchange<T>(path, init, ms, signal, seen, visit, send).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if (!current()) throw new StaleSession();
  if ("error" in settled) throw settled.error;
  return settled.value;
}

/** The server's clock less this phone's, by the last answer's Date header (whole seconds, so taken from its middle). */
let dateSkew: number | null = null;
export const serverClockSkew = (): number | null => dateSkew;

type Send = (path: string, init: RequestInit) => Promise<Response>;

/** How many bytes of a request's body have gone up so far. */
export type Sending = (sent: number) => void;

/**
 * fetch's shape over XMLHttpRequest, the one way a page can count an upload's bytes as they go (a-18). It fails as
 * fetch does: a dropped connection or an abort rejects, and any status the server gives answers.
 */
const viaXhr =
  (sending?: Sending): Send =>
  (path, init) =>
    new Promise((resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
      const xhr = new XMLHttpRequest();
      const stop = () => xhr.abort();
      signal?.addEventListener("abort", stop, { once: true });
      const settle = () => signal?.removeEventListener("abort", stop);
      xhr.open(init.method ?? "GET", path);
      for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) xhr.setRequestHeader(name, value);
      if (sending) xhr.upload.onprogress = (event) => sending(event.loaded);
      xhr.onload = () => {
        settle();
        const headers = new Headers();
        for (const line of xhr.getAllResponseHeaders().split(/\r?\n/)) {
          const colon = line.indexOf(":");
          if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
        }
        const empty = xhr.status === 204 || xhr.status === 304;
        resolve(new Response(empty ? null : xhr.responseText, { status: xhr.status, headers }));
      };
      xhr.onerror = xhr.onabort = xhr.ontimeout = () => {
        settle();
        reject(new TypeError("The upload stopped."));
      };
      xhr.send((init.body ?? null) as XMLHttpRequestBodyInit | null);
    });

async function exchange<T>(path: string, init: RequestInit, ms: number, signal?: AbortSignal, seen?: (response: Response) => void, visit = false, send: Send = fetch): Promise<T> {
  const clock = deadline(ms, signal);
  const askedAt = Date.now();
  const read = (init.method ?? "GET") === "GET";
  const background = !visit && isBackground();
  try {
    if (background && isAsleep()) throw new ApiError(0, "Can't reach the server. Check your connection.");
    let response: Response;
    try {
      const headers = background ? { ...(init.headers as Record<string, string> | undefined), "x-rivet-background": "1" } : init.headers;
      response = await send(path, { ...init, headers, credentials: "same-origin", signal: clock.signal });
    } catch {
      if (clock.timedOut()) throw lateError(read);
      throw new ApiError(0, "Can't reach the server. Check your connection.");
    }
    heardAnswer(response);
    seen?.(response);
    const date = Date.parse(response.headers?.get?.("date") ?? "");
    if (Number.isFinite(date)) dateSkew = date + 500 - (askedAt + Date.now()) / 2;
    try {
      return await answer<T>(response);
    } catch (error) {
      // A refusal is known whatever its body did: a 401 still signs out, a 409 still says the card changed.
      if (clock.timedOut() && response.ok) throw lateError(read);
      throw error;
    }
  } finally {
    clock.done();
  }
}

/**
 * `visit`: sent for a tap even if later (a card answer held for its Undo window), so never background. `ms`: a deadline
 * other than GET_TIMEOUT_MS / WRITE_TIMEOUT_MS.
 */
export function call<T>(method: string, path: string, body?: unknown, keepalive = false, signal?: AbortSignal, visit = false, ms?: number): Promise<T> {
  return request<T>(
    path,
    {
      method,
      keepalive,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(method === "GET" ? {} : { "x-rivet": "1" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    ms ?? (method === "GET" ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    signal,
    undefined,
    visit,
  );
}

/**
 * A GET that names the copy it has by its ETag: null when the server answers 304 (it has not changed), else the answer
 * and its ETag.
 */
export async function getIfChanged<T>(path: string, etag: string | null): Promise<{ value: T; etag: string | null } | null> {
  let status = 0;
  let next: string | null = null;
  const value = await request<T>(path, { method: "GET", headers: etag ? { "if-none-match": etag } : {} }, GET_TIMEOUT_MS, undefined, (response) => {
    status = response.status;
    next = response.headers.get("etag");
  });
  return status === 304 ? null : { value, etag: next };
}

async function answer<T>(response: Response): Promise<T> {
  if (response.status === 204 || response.status === 304) return undefined as T;
  let data: { error?: string; undelivered?: boolean; answered?: Reply };
  try {
    data = (await response.json()) as { error?: string; undelivered?: boolean; answered?: Reply };
  } catch {
    // An answer cut off after a success is not known to have worked or failed.
    if (response.ok) throw new ApiError(0, "The server's answer was cut off. Try again to check.");
    data = {};
  }
  if (response.status === 409 && data.error === "no-plan" && noPlan()) throw new NoPlan();
  if (!response.ok) throw new ApiError(response.status, data.error ?? `Request failed (${response.status})`, data.undelivered === true, data.answered ?? null);
  return data as T;
}

/**
 * `deviceSession` only from a server that signs a device in with a device code alone (RIVET_DEVICE_SESSION=on);
 * `deviceSessions` is how many such sessions are live, told only to a signed-in caller; `via` only when the caller's
 * own session is one of them, which can add no device.
 */
export const me = () => call<{ signedIn: boolean; deviceSession?: true; deviceSessions?: number; via?: "device-code" }>("GET", "/api/me");
export const getBoard = () => call<BoardResponse>("GET", "/api/board");
export const getStatus = () => call<StatusResponse>("GET", "/api/status");
export const getReplies = () => call<{ replies: Reply[] }>("GET", "/api/replies?limit=200");
export const getReply = (id: string) => call<Reply>("GET", `/api/replies/${encodeURIComponent(id)}`);
export const logout = () => call<{ ok: true }>("POST", "/api/auth/logout", {});
/**
 * Settings › Add a device: a saved passkey answers a fresh check, then the server makes the code. A check that
 * does not finish throws PasskeyCheckError.
 */
export async function deviceCode(): Promise<{ code: string; expiresAt: string }> {
  const { flowId, options } = await call<Options<Parameters<typeof startAuthentication>[0]["optionsJSON"]>>("POST", "/api/auth/device-code/options", {});
  return call<{ code: string; expiresAt: string }>("POST", "/api/auth/device-code", { flowId, response: await passkeyCheck(options) });
}
/** Signs this device in with a code from Settings › Add a device, where it cannot make a passkey. */
export const deviceSession = (code: string) => call<{ ok: true }>("POST", "/api/auth/device-session", { code });
/** Ends every session a device code alone made; `signedOut` when this device's was one of them. */
export const revokeDeviceSessions = () => call<{ ended: number; signedOut?: true }>("POST", "/api/auth/device-sessions/revoke", {});
/** Settings › Passkeys: a passkey's session only. */
export const passkeys = () => call<PasskeysResponse>("GET", "/api/passkeys");
/**
 * Removes one passkey and ends the sessions it made, once a saved passkey answers a fresh check;
 * `signedOut` when this window's own session was one. A check that does not finish throws PasskeyCheckError.
 */
export async function removePasskey(key: string): Promise<{ ended: number; signedOut?: true }> {
  const { flowId, options } = await call<Options<Parameters<typeof startAuthentication>[0]["optionsJSON"]>>(
    "POST",
    "/api/auth/passkeys/remove/options",
    { key },
  );
  const response = await passkeyCheck(options);
  return call<{ ended: number; signedOut?: true }>("POST", "/api/auth/passkeys/remove", { flowId, response });
}

/**
 * The browser's passkey check did not finish: closed, timed out, refused, no passkey here, or no passkeys in this
 * browser. The browser does not say which, so nor does this; nothing was sent.
 */
export class PasskeyCheckError extends Error {}

async function passkeyCheck(options: Parameters<typeof startAuthentication>[0]["optionsJSON"]) {
  try {
    return await startAuthentication({ optionsJSON: options });
  } catch {
    throw new PasskeyCheckError("the passkey check did not finish");
  }
}

export interface ReplyInput {
  clientId: string;
  itemId: string;
  decision: Decision;
  rev: string;
  choice?: string;
  text?: string;
  image?: string;
  images?: string[];
  files?: FileRef[];
  confirm?: boolean;
}

/** Minimises `key` at `rev`, or opens it again with `rev` null, on the server: every phone counts the same deck. */
export const setMinimised = (key: string, rev: string | null) =>
  call<{ minimised: [string, string][] }>("PUT", `/api/minimised/${encodeURIComponent(key)}`, rev === null ? { small: false } : { small: true, rev });

/** Pins a chat to a box on the desks, or with null lets its box be worked out again (a-12). Display only. */
export const setBoxPin = (repo: string, chat: string, place: Workshop | null) => call<{ place: Workshop | null }>("PUT", "/api/workers/pin", { repo, chat, place });

/** Answer again: the answered card at `rev` becomes a new revision, for a new answer. */
export const answerAgain = (id: string, rev: string) => call<{ version: number; item: ServedNeed }>("POST", `/api/board/needs/${encodeURIComponent(id)}/again`, { rev });

/** Always `keepalive`: a send still in flight when the page closes outlives the page. Chat's Reply style goes with it. */
export const sendReply = (input: ReplyInput) => call<Reply>("POST", "/api/replies", { ...input, ...replyStyleField() }, true, undefined, true);

/** Uploads an attached image as raw bytes; the answer names it by its sha256. */
export const uploadImage = (image: Blob, signal?: AbortSignal): Promise<{ image: string; type: string; size: number }> =>
  request(
    "/api/images",
    { method: "POST", headers: { "content-type": image.type || "application/octet-stream", "x-rivet": "1" }, body: image },
    uploadTimeoutMs(image.size),
    signal,
  );

/** Raw bytes sent so their progress shows, answering and failing as `call` does; `seen` gets the answer before it is read. */
export const sendBytes = <T>(method: string, path: string, headers: Record<string, string>, body: Blob, signal?: AbortSignal, sending?: Sending, seen?: (response: Response) => void): Promise<T> =>
  request(path, { method, headers: { ...headers, "x-rivet": "1" }, body }, uploadTimeoutMs(body.size), signal, seen, false, viaXhr(sending));

/** Uploads an attached document as raw bytes; the server decides its type and name, and names it by its sha256. */
export const uploadFile = (file: File, signal?: AbortSignal, onProgress?: (sent: number, total: number) => void): Promise<FileRef & { type: FileType; size: number }> =>
  sendBytes(
    "POST",
    "/api/files",
    { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
    file,
    signal,
    onProgress && ((sent) => onProgress(sent, file.size)),
  );

export const pushConfig = () => call<PushConfigResponse>("GET", "/api/push/config");
export const pushSubscribe = (subscription: PushSubscriptionJSON) => call<{ ok: true }>("POST", "/api/push/subscribe", subscription);
export const pushUnsubscribe = (endpoint: string) => call<{ removed: boolean }>("POST", "/api/push/unsubscribe", { endpoint });
export const pushTest = () => call<{ sent: number; removed: number; skipped?: string }>("POST", "/api/push/test", {});

export const getWorkers = () => call<WorkersResponse>("GET", "/api/workers");
export const getSummary = () => call<Summary>("GET", "/api/summary");
export const getChats = () => call<ChatsLineResponse>("GET", "/api/chats");
/** More › What you used, counted for one device. */
export const getUsageReport = (device: UsageDevice) => call<UsageReport>("GET", `/api/usage/report?device=${device}`);
/** Retire? or Rework? tapped: the server makes the card. */
export const askUsage = (id: string, ask: UsageAsk, device: UsageDevice) => call<{ card: string }>("POST", "/api/usage/ask", { id, ask, device });
/** Your asks still moving, and those finished in the last few days (Your asks). */
export const getAsks = () => call<AsksResponse>("GET", "/api/asks");
/** One ask whole: the list's rows carry only their newest timeline event, this has all of it. */
export const getAsk = (id: string) => call<Ask>("GET", `/api/asks/${encodeURIComponent(id)}`);
/** A project's backlog: the repos' open issues as the bridge last read them, and the asks not started or parked. */
export const getBacklog = () => call<BacklogResponse>("GET", "/api/backlog");
/** An issue opened from a backlog: pending while the Mac reads it from GitHub. */
export const getBacklogIssue = (repo: string, issue: number) =>
  call<BacklogIssueResponse>("GET", `/api/backlog/issue?repo=${encodeURIComponent(repo)}&issue=${issue}`);
/** Start work: one ask per issue, a line to Rivet and the agent:working label. A retry with the same clientId is safe. */
export const startBacklogIssue = (repo: string, issue: number, clientId: string) =>
  call<{ ask: string; already: boolean; start: BacklogStart | null }>("POST", "/api/backlog/start", { repo, issue, clientId });
/** Close as not needed, with a comment; a second Close gets the first. */
export const closeBacklogIssue = (repo: string, issue: number, clientId: string) =>
  call<{ close: IssueWriteState }>("POST", "/api/backlog/close", { repo, issue, clientId });
export const getCardThreads = () => call<CardThreadsResponse>("GET", "/api/card-threads");
export const getOps = () => call<OpsResponse>("GET", "/api/ops");
export const getOpsStatuses = (signal: AbortSignal) => call<OpsStatusResponse>("GET", "/api/ops/status", undefined, false, signal);
export const getOpsDismissals = (signal: AbortSignal) => call<OpsDismissalsResponse>("GET", "/api/ops/dismissals", undefined, false, signal);
export const getOwnerHolds = (signal: AbortSignal) => call<OwnerHoldsResponse>("GET", "/api/ops/holds", undefined, false, signal);
export const getTickets = (signal: AbortSignal) => call<TicketsResponse>("GET", "/api/tickets", undefined, false, signal);
export const getConnectors = (signal: AbortSignal) => call<ConnectorsResponse>("GET", "/api/connectors", undefined, false, signal);
export const startSignin = (start: SigninStart) => call<SigninStatus>("POST", "/api/connectors/signin", start);
export const getSignin = (id: string) => call<SigninStatus>("GET", `/api/connectors/signin?id=${encodeURIComponent(id)}`);
export const sendSigninCode = (id: string, code: string) => call<SigninStatus>("POST", "/api/connectors/signin/code", { id, code });
const dismissPath = (kind: OpsStatusKind, key: string) => `/api/ops/dismissals/${kind}/${encodeURIComponent(key)}`;
export const putOpsDismissal = (kind: OpsStatusKind, key: string, mark: string) => call<OpsDismissal>("PUT", dismissPath(kind, key), { mark });
export const deleteOpsDismissal = (kind: OpsStatusKind, key: string) => call<{ ok: true }>("DELETE", dismissPath(kind, key));
export const getMind = () => call<MindResponse>("GET", "/api/mind");
export const getMindNode = (id: string) => call<MindNodeResponse>("GET", `/api/mind/node?id=${encodeURIComponent(id)}`);
export const searchMind = (q: string) => call<MindSearchResponse>("GET", `/api/mind/search?q=${encodeURIComponent(q)}`);
export const getTimeline = () => call<TimelineResponse>("GET", "/api/ops/timeline");
export const searchHistory = (query: string) => call<{ results: SearchItem[] }>("GET", `/api/ops/search?q=${encodeURIComponent(query)}`);
export const getModelSettings = () => call<ModelSettingsResponse>("GET", "/api/settings/models");
export const getBehaviours = () => call<BehavioursResponse>("GET", "/api/behaviours");
export const putBehaviour = (id: string, value: BehaviourValue) => call<BehaviourRow>("PUT", `/api/behaviours/${encodeURIComponent(id)}`, value);
/** Read as unknown: the route belongs to the send delay, and Behaviours checks the answer against its own copy of the schema. */
export const getChatSendDelay = () => call<unknown>("GET", CHAT_SEND_DELAY_PATH);
export const putChatSendDelay = (value: ChatSendDelayPut) => call<unknown>("PUT", CHAT_SEND_DELAY_PATH, value);
/** Every job's pick, whole, over the save `base` the screen saw; the action's ack says whether the Mac wrote it. */
export const postModels = (clientId: string, jobs: ModelPicks, base: string | null) => call<AuditEntry>("POST", "/api/actions/models", { clientId, jobs, base });


type Options<T> = { flowId: string; options: T };

export async function signIn(): Promise<void> {
  const { flowId, options } = await call<Options<Parameters<typeof startAuthentication>[0]["optionsJSON"]>>(
    "POST",
    "/api/auth/login/options",
    {},
  );
  const response = await startAuthentication({ optionsJSON: options });
  await call("POST", "/api/auth/login/verify", { flowId, response });
}

export async function enrol(code: string | null): Promise<void> {
  const { flowId, options } = await call<Options<Parameters<typeof startRegistration>[0]["optionsJSON"]>>(
    "POST",
    "/api/auth/register/options",
    code ? { code } : {},
  );
  const response = await startRegistration({ optionsJSON: options });
  await call("POST", "/api/auth/register/verify", { flowId, response });
}

/** Cards' Answered list: the cards answered in the last 30 days, and the Reopen of each open card. */
export const getAnswered = () => call<AnsweredResponse>("GET", "/api/answered");

/** Send again: a Reopen's notice its chat never got is offered for another 24 hours. */
export const sendReopenAgain = (id: string) => call<Reopen>("POST", "/api/answered/reopen-send", { id });
