// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UPLOAD_PIECE_BYTES } from "../src/shared/uploads.js";
import { ApiError, WRITE_TIMEOUT_MS } from "../web/src/api.js";
import { finishTimeoutMs, retryable, uploadResumable, type UploadPhase } from "../web/src/uploads.js";
import { useFetchXhr } from "./fake-xhr.js";

// The phone's half of resumable uploads (a-18): pieces in order from the server's offset, a wait for the signal
// that carries on where the server is, and Cancel that deletes what was sent.

const MB = 1024 * 1024;
const PIECE = UPLOAD_PIECE_BYTES;

let calls: string[] = [];
let server = { offset: 0, size: 0 };
/** Where a new upload starts: the server's offset when it already holds part of the file. */
let startAt = 0;
/** One per PATCH in turn: a way to answer it other than the plain one. */
let patchHooks: ((body: Blob) => Promise<Response> | Response)[] = [];
let createAnswer: (() => Response | Promise<Response>) | null = null;

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const state = () => json({ id: "u1", offset: server.offset, size: server.size });

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input);
  const method = init.method ?? "GET";
  const headers = (init.headers ?? {}) as Record<string, string>;
  if (method !== "GET") expect(headers["x-rivet"]).toBe("1");
  calls.push(method === "PATCH" ? `PATCH ${url} @${Number(headers["upload-offset"]) / MB} +${(init.body as Blob).size / MB}` : `${method} ${url}`);
  if (url === "/api/files") return Promise.resolve(json({ sha256: "a".repeat(64), name: decodeURIComponent(headers["x-file-name"]!), type: "text/csv", size: 1 }, 201));
  if (url === "/api/uploads" && method === "POST") {
    if (createAnswer) return Promise.resolve(createAnswer());
    const { size } = JSON.parse(String(init.body)) as { size: number };
    server = { offset: startAt, size };
    return Promise.resolve(json({ id: "u1", offset: startAt, size }, startAt ? 200 : 201));
  }
  if (url === "/api/uploads/u1" && method === "PATCH") {
    const body = init.body as Blob;
    const hook = patchHooks.shift();
    if (hook) return Promise.resolve(hook(body));
    if (Number(headers["upload-offset"]) !== server.offset) return Promise.resolve(json({ id: "u1", offset: server.offset, size: server.size }, 409));
    server.offset += body.size;
    return Promise.resolve(state());
  }
  if (url === "/api/uploads/u1" && method === "GET") return Promise.resolve(state());
  if (url === "/api/uploads/u1/finish") return Promise.resolve(json({ sha256: "b".repeat(64), name: "monkey.mp4", type: "video/mp4", size: server.size }, 201));
  if (url === "/api/uploads/u1" && method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
  return Promise.resolve(json({ error: "not found" }, 404));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !check(); i += 1) await settle();
  expect(check()).toBe(true);
}

/** A file of `megabytes`, real bytes so its pieces can be sliced. */
const video = (megabytes: number) => new File([new Uint8Array(megabytes * MB)], "monkey.mp4", { type: "video/mp4", lastModified: 1700000000000 });

beforeEach(() => {
  calls = [];
  server = { offset: 0, size: 0 };
  startAt = 0;
  patchHooks = [];
  createAnswer = null;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  useFetchXhr();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("uploadResumable", () => {
  it("sends a small file, and a text file of any size, as one POST /api/files", async () => {
    const small = new File([new Uint8Array(MB)], "clip.mp4", { type: "video/mp4" });
    const sheet = new File([new Uint8Array(30 * MB)], "sheet.csv", { type: "text/csv" });
    const seen: [number, number][] = [];
    await uploadResumable(small, { onProgress: (sent, total) => seen.push([sent, total]) });
    await uploadResumable(sheet);
    expect(calls).toEqual(["POST /api/files", "POST /api/files"]);
    expect(seen).toEqual([
      [MB / 2, MB],
      [MB, MB],
    ]);
  });

  it("sends a big file's pieces in order, counting every byte, then finishes it", async () => {
    const seen: number[] = [];
    const stored = await uploadResumable(video(30), { onProgress: (sent, total) => (expect(total).toBe(30 * MB), seen.push(sent / MB)) });
    expect(calls).toEqual([
      "POST /api/uploads",
      "PATCH /api/uploads/u1 @0 +8",
      "PATCH /api/uploads/u1 @8 +8",
      "PATCH /api/uploads/u1 @16 +8",
      "PATCH /api/uploads/u1 @24 +6",
      "POST /api/uploads/u1/finish",
    ]);
    expect(seen).toEqual([0, 4, 8, 8, 12, 16, 16, 20, 24, 24, 27, 30, 30]);
    expect(stored).toEqual({ sha256: "b".repeat(64), name: "monkey.mp4", type: "video/mp4", size: 30 * MB });
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toEqual({ name: "monkey.mp4", size: 30 * MB, lastModified: 1700000000000 });
  });

  it("carries on from where the server is: an upload opened before, and a 409's offset", async () => {
    startAt = PIECE;
    // The first piece's answer is a 409: the server already holds 16 MB.
    patchHooks = [() => ((server.offset = 2 * PIECE), json({ id: "u1", offset: 2 * PIECE, size: server.size }, 409))];
    await uploadResumable(video(28));
    expect(calls).toEqual(["POST /api/uploads", "PATCH /api/uploads/u1 @8 +8", "PATCH /api/uploads/u1 @16 +8", "PATCH /api/uploads/u1 @24 +4", "POST /api/uploads/u1/finish"]);
  });

  it("waits when the signal drops, then reads the server's offset and carries on when it is back", async () => {
    const phases: [UploadPhase, number][] = [];
    // The second piece is cut off half way: the server kept 4 MB of it.
    patchHooks = [
      () => ((server.offset += PIECE), state()),
      () => {
        server.offset += 4 * MB;
        return Promise.reject(new TypeError("network"));
      },
    ];
    const done = uploadResumable(video(28), { onState: (phase, safe) => phases.push([phase, safe / MB]) });
    await until(() => phases.length === 1);
    expect(phases).toEqual([["waiting", 8]]);
    window.dispatchEvent(new Event("online"));
    await done;
    // The resume read's offset shows while still waiting, before the next piece goes.
    expect(phases).toEqual([
      ["waiting", 8],
      ["waiting", 12],
      ["sending", 12],
    ]);
    expect(calls).toEqual([
      "POST /api/uploads",
      "PATCH /api/uploads/u1 @0 +8",
      "PATCH /api/uploads/u1 @8 +8",
      "GET /api/uploads/u1",
      "PATCH /api/uploads/u1 @12 +8",
      "PATCH /api/uploads/u1 @20 +8",
      "POST /api/uploads/u1/finish",
    ]);
  });

  it("tries again after 1 s, then 2 s, while a server fault lasts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    patchHooks = [() => new Response("<html>Bad gateway</html>", { status: 502 }), () => new Response("", { status: 503 })];
    const done = uploadResumable(video(26));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(calls.filter((call) => call === "GET /api/uploads/u1")).toHaveLength(2);
  });

  it("Cancel while it waits deletes the upload", async () => {
    const abort = new AbortController();
    const phases: UploadPhase[] = [];
    patchHooks = [() => Promise.reject(new TypeError("network"))];
    const done = uploadResumable(video(26), { signal: abort.signal, onState: (phase) => phases.push(phase) });
    await until(() => phases.length === 1);
    abort.abort();
    await expect(done).rejects.toThrow("cancelled");
    await settle();
    expect(calls.at(-1)).toBe("DELETE /api/uploads/u1");
  });

  it("Cancel mid-piece deletes the upload too", async () => {
    const abort = new AbortController();
    patchHooks = [() => new Promise(() => {})];
    const done = uploadResumable(video(26), { signal: abort.signal });
    await until(() => calls.length === 2);
    abort.abort();
    await expect(done).rejects.toBeInstanceOf(Error);
    await settle();
    expect(calls).toEqual(["POST /api/uploads", "PATCH /api/uploads/u1 @0 +8", "DELETE /api/uploads/u1"]);
  });

  it("Cancel while the upload is being opened deletes it once the server says its id", async () => {
    const abort = new AbortController();
    let open!: () => void;
    createAnswer = () => new Promise((resolve) => (open = () => resolve(json({ id: "u1", offset: 0, size: 26 * MB }, 201))));
    const done = uploadResumable(video(26), { signal: abort.signal });
    await until(() => calls.length === 1);
    abort.abort();
    open();
    await expect(done).rejects.toThrow("cancelled");
    await settle();
    expect(calls).toEqual(["POST /api/uploads", "DELETE /api/uploads/u1"]);
  });

  it("a refusal is the answer: the server's own words, and no retry", async () => {
    createAnswer = () => json({ error: "Two uploads are already going. Wait for one to finish." }, 429);
    const error = await uploadResumable(video(26)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe("Two uploads are already going. Wait for one to finish.");
    expect(calls).toEqual(["POST /api/uploads"]);
  });

  it("a server out of room (507) is the answer too, never a wait for signal", async () => {
    createAnswer = () => json({ error: "no room for media" }, 507);
    const phases: UploadPhase[] = [];
    const error = await uploadResumable(video(26), { onState: (phase) => phases.push(phase) }).catch((caught: unknown) => caught);
    expect((error as ApiError).status).toBe(507);
    expect(phases).toEqual([]);
    expect(calls).toEqual(["POST /api/uploads"]);
    expect(retryable(new ApiError(507, "no room"))).toBe(false);
    expect([0, 500, 502, 503].map((status) => retryable(new ApiError(status, "lost")))).toEqual([true, true, true, true]);
  });

  it("keeps an upload a refusal stopped for its Try again, and deletes it when the tile is removed", async () => {
    const abort = new AbortController();
    patchHooks = [() => json({ error: "no room for media" }, 507)];
    const error = await uploadResumable(video(26), { signal: abort.signal }).catch((caught: unknown) => caught);
    expect((error as ApiError).status).toBe(507);
    expect(calls).toEqual(["POST /api/uploads", "PATCH /api/uploads/u1 @0 +8"]);
    abort.abort();
    await settle();
    expect(calls.at(-1)).toBe("DELETE /api/uploads/u1");
  });

  it("gives the finish a deadline for hashing the whole file on the server", () => {
    expect(finishTimeoutMs(26 * MB)).toBe(WRITE_TIMEOUT_MS + 2000);
    expect(finishTimeoutMs(2 * 1024 ** 3)).toBe(WRITE_TIMEOUT_MS + 108_000);
  });
});
