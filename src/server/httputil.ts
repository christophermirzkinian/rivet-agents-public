import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { bodyBudgetRefusal, takeBody, type BodyBudgetBound } from "./bodyBudget.js";
import { sha256 } from "./config.js";
import { flyClientIp } from "./flyClientIp.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A path segment percent-decoded; a malformed escape is a 404 with `notFound`, like an unknown id. */
export function decodeSegment(raw: string, notFound: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(404, notFound);
  }
}

/** Past the server's or this address's share of bodies held at once. */
export class BodyBudgetRefused extends HttpError {
  readonly retryAfterSeconds: number;
  constructor(bound: BodyBudgetBound) {
    const refusal = bodyBudgetRefusal(bound);
    super(refusal.status, refusal.message);
    this.retryAfterSeconds = refusal.retryAfterSeconds;
  }
}

/**
 * The whole of a JSON body arrives inside this, measured from when its route
 * starts reading it: the server's own request timeout is an hour, for a sent
 * file, and the media uploads do not read through here.
 */
export const JSON_BODY_DEADLINE_MS = 15_000;

/** The request's headers say a body follows: a length over zero, or chunks. */
export function declaresBody(request: IncomingMessage): boolean {
  return request.headers["transfer-encoding"] !== undefined || Number(request.headers["content-length"] ?? 0) > 0;
}

export function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  response.end(payload);
}

export function readBytes(request: IncomingMessage, maxBytes: number, deadlineMs = JSON_BODY_DEADLINE_MS): Promise<Buffer> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (declared > maxBytes) return Promise.reject(new HttpError(413, "request body too large"));
  if (request.readableEnded) return Promise.resolve(Buffer.alloc(0));
  // Events, not the iterator: a refused or late body must keep its socket for the refusal.
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (error?: Error): void => {
      clearTimeout(timer);
      request.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
      if (!error) return resolve(Buffer.concat(chunks));
      request.pause();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) return stop(new HttpError(413, "request body too large"));
      const bound = takeBody(request, chunk.length);
      if (bound) return stop(new BodyBudgetRefused(bound));
      chunks.push(chunk);
    };
    const onEnd = (): void => stop();
    const onError = (error: Error): void => stop(error);
    const onClose = (): void => stop(new Error("request closed before its body was read"));
    const timer = setTimeout(() => stop(new HttpError(408, "request body took too long")), deadlineMs);
    request.on("data", onData).on("end", onEnd).on("error", onError).on("close", onClose);
  });
}

export async function readJson(request: IncomingMessage, maxBytes: number, deadlineMs = JSON_BODY_DEADLINE_MS): Promise<unknown> {
  const body = await readBytes(request, maxBytes, deadlineMs);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

/**
 * Compares a bearer token against a stored digest. A null digest means the
 * token is not configured, which disables the route (503) rather than opening it.
 */
export function requireBearer(request: IncomingMessage, digest: Buffer | null): void {
  if (!digest) throw new HttpError(503, "not configured");
  const header = request.headers.authorization ?? "";
  const [scheme, value] = header.split(" ");
  if (scheme !== "Bearer" || !value || !timingSafeEqual(sha256(value), digest)) {
    if (bearerFailureOverLimit(clientIp(request))) throw new HttpError(429, "too many failed attempts");
    throw new HttpError(401, "unauthorized");
  }
}

/**
 * Refused bearer checks one address may make in a window. Past it the rest are
 * answered 429 and one line is logged; a request with the right token is never
 * counted or refused, so the Mac's bridge keeps working beside a script with a
 * stale token. Set far above anything a configured caller produces: it never fails.
 */
export const BEARER_FAILS_PER_IP = 30;
export const BEARER_FAIL_WINDOW_MS = 15 * 60_000;
const BEARER_FAIL_ADDRESSES = 10_000;
const bearerFails = new Map<string, { start: number; count: number }>();

function bearerFailureOverLimit(ip: string): boolean {
  const now = Date.now();
  let window = bearerFails.get(ip);
  if (!window || now - window.start >= BEARER_FAIL_WINDOW_MS) {
    for (const [address, seen] of bearerFails) {
      if (now - seen.start >= BEARER_FAIL_WINDOW_MS) bearerFails.delete(address);
    }
    // Insertion order is oldest window first, so a full map drops the address nearest its reset.
    while (bearerFails.size >= BEARER_FAIL_ADDRESSES) bearerFails.delete(bearerFails.keys().next().value as string);
    window = { start: now, count: 0 };
    bearerFails.set(ip, window);
  }
  window.count += 1;
  if (window.count === BEARER_FAILS_PER_IP + 1) {
    console.warn(JSON.stringify({ event: "bearer_auth_fail_limit", ip, failures: BEARER_FAILS_PER_IP, windowMs: BEARER_FAIL_WINDOW_MS }));
  }
  return window.count > BEARER_FAILS_PER_IP;
}

/** Test-only: forgets every counted failure. */
export function __resetBearerFailsForTest(): void {
  bearerFails.clear();
}

/**
 * Whether the request carries the right bearer token. A route that takes the
 * token or a session asks this first, so an offered token that is wrong is a
 * failed check like requireBearer's, counted the same way (429 past the limit);
 * a request offering no bearer token at all is the session path and counts nothing.
 */
export function hasBearer(request: IncomingMessage, digest: Buffer | null): boolean {
  if (!digest) return false;
  const [scheme, value] = (request.headers.authorization ?? "").split(" ");
  if (scheme !== "Bearer" || !value) return false;
  if (timingSafeEqual(sha256(value), digest)) return true;
  if (bearerFailureOverLimit(clientIp(request))) throw new HttpError(429, "too many failed attempts");
  return false;
}

export function requireSameOrigin(request: IncomingMessage, origin: string): void {
  if (request.headers.origin !== origin || request.headers["x-rivet"] !== "1") {
    throw new HttpError(403, "cross-origin request refused");
  }
}

export function readCookie(request: IncomingMessage, name: string): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    // Strip only HTTP whitespace: String.trim() also drops U+00A0, which would
    // let a sibling-planted "\xa0__Host-…" cookie (no prefix protection) match.
    if (part.slice(0, index).replace(/^[ \t]+|[ \t]+$/g, "") === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function clientIp(request: IncomingMessage): string {
  return flyClientIp(request) || "unknown";
}
