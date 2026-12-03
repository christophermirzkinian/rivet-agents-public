import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "../src/server/config.js";
import {
  __resetBearerFailsForTest,
  BEARER_FAIL_WINDOW_MS,
  BEARER_FAILS_PER_IP,
  clientIp,
  hasBearer,
  HttpError,
  requireBearer,
} from "../src/server/httputil.js";

const TOKEN = "machine-route-test-token";
const DIGEST = sha256(TOKEN);
// The first address of Fly's proxy range; the shared vectors cover the rest of it.
const FLY_PROXY = "172.16.0.0";

function from(ip: string, token?: string, peer = FLY_PROXY): IncomingMessage {
  return {
    headers: { "fly-client-ip": ip, ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    socket: { remoteAddress: peer },
  } as unknown as IncomingMessage;
}

function status(request: IncomingMessage): number {
  try {
    requireBearer(request, DIGEST);
    return 200;
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
}

describe("failed bearer checks are limited per address", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-02T00:00:00Z") });
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    __resetBearerFailsForTest();
  });

  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
    __resetBearerFailsForTest();
  });

  it("answers 429 past the limit, logs one line, and still admits the right token", () => {
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP; attempt += 1) {
      expect(status(from("203.0.113.7", `guess-${attempt}`))).toBe(401);
    }
    expect(warn).not.toHaveBeenCalled();
    for (let attempt = 0; attempt < 5; attempt += 1) expect(status(from("203.0.113.7", "guess-secret"))).toBe(429);
    expect(status(from("203.0.113.7"))).toBe(429);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: "bearer_auth_fail_limit", ip: "203.0.113.7", failures: BEARER_FAILS_PER_IP, windowMs: BEARER_FAIL_WINDOW_MS,
    });
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("guess");
    expect(status(from("203.0.113.7", TOKEN))).toBe(200);
    expect(status(from("203.0.113.8", "guess"))).toBe(401);
  });

  it("never counts a request with the right token", () => {
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP * 3; attempt += 1) {
      expect(status(from("203.0.113.7", TOKEN))).toBe(200);
    }
    expect(status(from("203.0.113.7", "guess"))).toBe(401);
  });

  it("starts again when the window ends", () => {
    for (let attempt = 0; attempt <= BEARER_FAILS_PER_IP; attempt += 1) status(from("203.0.113.7", "guess"));
    expect(status(from("203.0.113.7", "guess"))).toBe(429);
    vi.advanceTimersByTime(BEARER_FAIL_WINDOW_MS);
    expect(status(from("203.0.113.7", "guess"))).toBe(401);
  });

  it("an unconfigured token stays 503 and counts nothing", () => {
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP * 2; attempt += 1) {
      expect(() => requireBearer(from("203.0.113.7", "guess"), null)).toThrowError("not configured");
    }
    expect(status(from("203.0.113.7", "guess"))).toBe(401);
  });

  it("counts a wrong token offered on a token-or-session route, never a request offering none", () => {
    const offered = (request: IncomingMessage): boolean | number => {
      try {
        return hasBearer(request, DIGEST);
      } catch (error) {
        if (error instanceof HttpError) return error.status;
        throw error;
      }
    };
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP * 2; attempt += 1) expect(offered(from("203.0.113.7"))).toBe(false);
    expect(offered(from("203.0.113.7", TOKEN))).toBe(true);
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP; attempt += 1) {
      expect(offered(from("203.0.113.7", `guess-${attempt}`))).toBe(false);
    }
    expect(offered(from("203.0.113.7", "guess"))).toBe(429);
    expect(status(from("203.0.113.7", "guess"))).toBe(429);
    expect(warn).toHaveBeenCalledTimes(1);
    // The session path and the right token are untouched at the limit.
    expect(offered(from("203.0.113.7"))).toBe(false);
    expect(offered(from("203.0.113.7", TOKEN))).toBe(true);
    expect(hasBearer(from("203.0.113.7", "guess"), null)).toBe(false);
  });

  it("keys on the socket peer when the header does not come from Fly's proxy", () => {
    for (let attempt = 0; attempt < BEARER_FAILS_PER_IP; attempt += 1) {
      expect(status(from(`203.0.113.${attempt}`, "guess", "198.51.100.20"))).toBe(401);
    }
    expect(status(from("203.0.113.200", "guess", "198.51.100.20"))).toBe(429);
    expect(clientIp(from("203.0.113.200", undefined, "198.51.100.20"))).toBe("198.51.100.20");
    expect(clientIp(from("203.0.113.200"))).toBe("203.0.113.200");
    expect(clientIp({ headers: {}, socket: {} } as unknown as IncomingMessage)).toBe("unknown");
  });
});
