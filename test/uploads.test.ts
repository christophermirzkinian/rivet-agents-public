import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { CommandStore } from "../src/server/commandstore.js";
import { MEDIA_GRACE_MS, MEDIA_KEEP_NEW_MS, MediaStore } from "../src/server/media.js";
import { attachmentName } from "../src/shared/board.js";
import { MAX_OPEN_UPLOADS, UPLOAD_EXPIRY_MS, UPLOAD_PIECE_BYTES, type UploadState } from "../src/shared/uploads.js";
import { bearer, BOARD_TOKEN, browser, ORIGIN, oversizedStatus, startServer, type TestServer } from "./helpers.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

// Resumable uploads (a-18): a file the owner attaches in pieces, resumed by offset, answered as POST /api/files answers.

const SEND_CAP = 20 * 1024 * 1024;
const mp4 = (size: number) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), randomBytes(size - 12)]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

let server: TestServer;
let cookie: string;

beforeEach(async () => {
  server = await startServer({}, { sendCapBytes: SEND_CAP });
  cookie = server.cookie();
});

afterEach(async () => {
  await server.close();
});

const mediaDir = (at = server) => join(at.dataDir, "media");
const parts = (at = server) => readdirSync(mediaDir(at)).filter((name) => name.startsWith(".part-"));

const create = (body: unknown, headers: Record<string, string> = browser(cookie), at = server) =>
  fetch(`${at.base}/api/uploads`, { method: "POST", headers, body: JSON.stringify(body) });
const piece = (id: string, offset: number | null, bytes: Buffer, headers: Record<string, string> = browser(cookie), at = server) =>
  fetch(`${at.base}/api/uploads/${id}`, {
    method: "PATCH",
    headers: { ...headers, "content-type": "application/octet-stream", ...(offset === null ? {} : { "upload-offset": String(offset) }) },
    body: new Uint8Array(bytes),
  });
const finish = (id: string, headers: Record<string, string> = browser(cookie), at = server) =>
  fetch(`${at.base}/api/uploads/${id}/finish`, { method: "POST", headers });
const state = (id: string, headers: Record<string, string> = browser(cookie), at = server) => fetch(`${at.base}/api/uploads/${id}`, { headers });
const cancel = (id: string, headers: Record<string, string> = browser(cookie)) => fetch(`${server.base}/api/uploads/${id}`, { method: "DELETE", headers });

async function opened(file: Buffer, name = "clip.mp4", lastModified = 1_700_000_000_000, at = server): Promise<UploadState> {
  const response = await create({ name, size: file.length, lastModified }, browser(cookie), at);
  expect(response.status).toBe(201);
  return (await response.json()) as UploadState;
}

/** Marks upload `id` as last written `ms` ago. */
function age(id: string, ms: number, at = server): void {
  const db = new DatabaseSync(join(at.dataDir, "rivet.sqlite"));
  db.prepare("UPDATE uploads SET updated_at = ? WHERE id = ?").run(Date.now() - ms, id);
  db.close();
}

async function sendAll(id: string, file: Buffer, from = 0, step = 100): Promise<void> {
  for (let offset = from; offset < file.length; offset += step) {
    const response = await piece(id, offset, file.subarray(offset, offset + step));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, offset: Math.min(offset + step, file.length), size: file.length });
  }
}

describe("resumable uploads", () => {
  it("takes a file in pieces and answers as POST /api/files does", async () => {
    const file = mp4(350);
    const upload = await opened(file, "Holiday clip.mp4");
    expect(upload).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), offset: 0, size: 350 });
    expect(statSync(join(mediaDir(), `.part-${upload.id}`)).mode & 0o777).toBe(0o600);
    await sendAll(upload.id, file);
    const done = await finish(upload.id);
    expect(done.status).toBe(201);
    const answer = await done.json();
    expect(answer).toEqual({ sha256: sha(file), name: attachmentName("Holiday clip.mp4", "video/mp4"), type: "video/mp4", size: 350 });
    expect(parts()).toEqual([]);
    expect(existsSync(join(mediaDir(), sha(file)))).toBe(true);
    expect((await state(upload.id)).status).toBe(404);
    // The same bytes sent whole are the file already stored, under the same answer.
    const whole = await fetch(`${server.base}/api/files`, {
      method: "POST",
      headers: { ...browser(cookie), "x-file-name": encodeURIComponent("Holiday clip.mp4") },
      body: new Uint8Array(file),
    });
    expect(whole.status).toBe(200);
    expect(await whole.json()).toEqual(answer);
  });

  it("answers the open upload of the same file again, so it resumes from its offset", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    expect((await piece(upload.id, 0, file.subarray(0, 100))).status).toBe(200);
    const again = await create({ name: "clip.mp4", size: 300, lastModified: 1_700_000_000_000 });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id: upload.id, offset: 100, size: 300 });
    expect(await (await state(upload.id)).json()).toEqual({ id: upload.id, offset: 100, size: 300 });
    // Another file of the same name is another upload.
    expect((await create({ name: "clip.mp4", size: 300, lastModified: 1 })).status).toBe(201);
    await sendAll(upload.id, file, 100);
    expect((await finish(upload.id)).status).toBe(201);
  });

  it("refuses a piece at another offset with the server's state, and a finish before the end", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    expect((await piece(upload.id, 0, file.subarray(0, 100))).status).toBe(200);
    for (const offset of [0, 200]) {
      const wrong = await piece(upload.id, offset, file.subarray(offset, offset + 100));
      expect(wrong.status).toBe(409);
      expect(await wrong.json()).toEqual({ id: upload.id, offset: 100, size: 300 });
    }
    expect((await piece(upload.id, null, file.subarray(100, 200))).status).toBe(400);
    const early = await finish(upload.id);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ id: upload.id, offset: 100, size: 300 });
    expect(statSync(join(mediaDir(), `.part-${upload.id}`)).size).toBe(100);
  });

  it("refuses a piece over UPLOAD_PIECE_BYTES or past the end, and a file over the cap, 413", async () => {
    const small = await opened(mp4(300));
    const past = await piece(small.id, 0, mp4(301));
    expect(past.status).toBe(413);
    expect((await past.json()).error).toMatch(/past the end/);
    const big = await create({ name: "big.mp4", size: UPLOAD_PIECE_BYTES + 100, lastModified: 1 });
    const { id } = (await big.json()) as UploadState;
    // Refused on its declared length before it is read (body-limits.test.ts streams one, for its answer).
    expect(await oversizedStatus(piece(id, 0, mp4(UPLOAD_PIECE_BYTES + 1)))).toBe(413);
    expect(await (await state(id)).json()).toEqual({ id, offset: 0, size: UPLOAD_PIECE_BYTES + 100 });
    expect(statSync(join(mediaDir(), `.part-${id}`)).size).toBe(0);
    const tooBig = await create({ name: "film.mp4", size: SEND_CAP + 1, lastModified: 1 });
    expect(tooBig.status).toBe(413);
    expect((await tooBig.json()).error).toBe("The video or sound file is over 2 GB. Send a shorter one.");
    expect((await (await create({ name: "art.zip", size: SEND_CAP + 1, lastModified: 1 })).json()).error).toBe("The file is over 2 GB. Send a smaller one.");
  });

  it("drops an upload whose first piece is not what its name says, 415", async () => {
    const upload = await opened(mp4(300), "clip.mp4");
    const wrong = await piece(upload.id, 0, Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(91)]));
    expect(wrong.status).toBe(415);
    expect((await wrong.json()).error).toMatch(/isn't what its name says/);
    expect((await state(upload.id)).status).toBe(404);
    expect(parts()).toEqual([]);
  });

  it("refuses text files and emails, which go whole, an unknown type, and a bad start", async () => {
    for (const name of ["notes.txt", "data.csv", "readme.md", "a.json", "mail.eml"]) {
      const response = await create({ name, size: 30 * 1024 * 1024, lastModified: 1 });
      expect(response.status).toBe(415);
      expect((await response.json()).error).toMatch(/sent whole/);
    }
    expect((await create({ name: "page.html", size: 100, lastModified: 1 })).status).toBe(415);
    expect((await create({ name: "clip.mp4", size: 0, lastModified: 1 })).status).toBe(400);
    expect((await create({ name: "", size: 10, lastModified: 1 })).status).toBe(400);
    expect((await create({ name: "clip.mp4", size: 1.5, lastModified: 1 })).status).toBe(400);
    expect(parts()).toEqual([]);
  });

  it("drops the session's least recently written idle upload to open one past MAX_OPEN_UPLOADS", async () => {
    const open: UploadState[] = [];
    for (let n = 0; n < MAX_OPEN_UPLOADS; n += 1) open.push(await opened(mp4(300), `clip-${n}.mp4`));
    // Idle: not written for MEDIA_GRACE_MS. The other, written a second ago, may only be waiting for its signal.
    age(open[1]!.id, MEDIA_GRACE_MS + 60_000);
    age(open[0]!.id, 1_000);
    // The same file again still resumes, and drops nothing.
    expect((await create({ name: "clip-0.mp4", size: 300, lastModified: 1_700_000_000_000 })).status).toBe(200);
    expect(parts()).toHaveLength(MAX_OPEN_UPLOADS);
    const more = await create({ name: "more.mp4", size: 300, lastModified: 1 });
    expect(more.status).toBe(201);
    const { id } = (await more.json()) as UploadState;
    expect((await state(open[1]!.id)).status).toBe(404);
    expect((await state(open[0]!.id)).status).toBe(200);
    expect(parts().sort()).toEqual([`.part-${open[0]!.id}`, `.part-${id}`].sort());
  });

  it("refuses another upload 429 while every open one has a piece arriving", async () => {
    const files = Array.from({ length: MAX_OPEN_UPLOADS }, () => mp4(300));
    const open = await Promise.all(files.map((file, n) => opened(file, `clip-${n}.mp4`)));
    const stalled = open.map((upload, n) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port: server.port,
        method: "PATCH",
        path: `/api/uploads/${upload.id}`,
        headers: { ...browser(cookie), "upload-offset": "0", "content-length": "100" },
      });
      req.on("error", () => {});
      req.write(files[n]!.subarray(0, 40));
      return req;
    });
    await new Promise((r) => setTimeout(r, 100));
    const more = await create({ name: "more.mp4", size: 300, lastModified: 1 });
    expect(more.status).toBe(429);
    expect((await more.json()).error).toMatch(/still uploading/);
    expect(parts()).toHaveLength(MAX_OPEN_UPLOADS);
    stalled.forEach((req) => req.destroy());
    await new Promise((r) => setTimeout(r, 100));
    // Pieces stopped a moment ago: the phone may be waiting for its signal, so neither gives way yet.
    expect((await create({ name: "more.mp4", size: 300, lastModified: 1 })).status).toBe(429);
    // Idle for MEDIA_GRACE_MS, the oldest gives way.
    open.forEach((upload, n) => age(upload.id, MEDIA_GRACE_MS + 60_000 - n));
    expect((await create({ name: "more.mp4", size: 300, lastModified: 1 })).status).toBe(201);
    expect(parts()).toHaveLength(MAX_OPEN_UPLOADS);
    expect((await state(open[0]!.id)).status).toBe(404);
  });

  it("holds an idle upload's bytes on disk only, and checks its whole size when it goes on again, 507", async () => {
    await server.close();
    server = await startServer({}, { sendCapBytes: 20 * 1024 * 1024 * 1024 });
    cookie = server.cookie();
    const gib = 1024 * 1024 * 1024;
    const file = mp4(300);
    const big =(await (await create({ name: "left.mp4", size: 10 * gib, lastModified: 1 })).json()) as UploadState;
    expect((await create({ name: "second.mp4", size: 8 * gib, lastModified: 1 })).status).toBe(507);
    // Left when the app closed: idle, it holds only its bytes on disk (none), so the second fits.
    age(big.id, MEDIA_GRACE_MS + 60_000);
    expect((await create({ name: "second.mp4", size: 8 * gib, lastModified: 1 })).status).toBe(201);
    // Going on again, the idle one needs its whole 10 GiB beside the second's 8: no room, and it says so, after reading
    // a whole piece (a phone still sending must hear the 507, not a cut connection). Its place and offset stay.
    const again = await piece(big.id, 0, mp4(UPLOAD_PIECE_BYTES));
    expect(again.status).toBe(507);
    expect((await again.json()).error).toMatch(/no room/);
    expect(await (await state(big.id)).json()).toEqual({ id: big.id, offset: 0, size: 10 * gib });
    expect(parts()).toContain(`.part-${big.id}`);
    expect((await piece(big.id, 0, file)).status).toBe(507);
  });

  it("cuts a refused piece whose sender stalls, and carries on serving", async () => {
    await server.close();
    server = await startServer({}, { sendCapBytes: 20 * 1024 * 1024 * 1024, uploadIdleMs: 150 });
    cookie = server.cookie();
    const gib = 1024 * 1024 * 1024;
    const big = (await (await create({ name: "left.mp4", size: 10 * gib, lastModified: 1 })).json()) as UploadState;
    age(big.id, MEDIA_GRACE_MS + 60_000);
    expect((await create({ name: "second.mp4", size: 8 * gib, lastModified: 1 })).status).toBe(201);
    const stalled = httpRequest({
      host: "127.0.0.1",
      port: server.port,
      method: "PATCH",
      path: `/api/uploads/${big.id}`,
      headers: { ...browser(cookie), "upload-offset": "0", "content-length": String(UPLOAD_PIECE_BYTES) },
    });
    const ended = new Promise<string>((resolve) => {
      stalled.on("error", () => resolve("cut"));
      stalled.on("response", (response) => (response.resume(), response.on("end", () => resolve(`answered ${response.statusCode}`))));
    });
    stalled.write(Buffer.alloc(40));
    // No 507 comes before the body is in: the stall is what ends this piece, by cutting the connection.
    expect(await ended).toBe("cut");
    // The server is still up, and the idle upload is where it was.
    expect(await (await state(big.id)).json()).toEqual({ id: big.id, offset: 0, size: 10 * gib });
  });

  it("refuses an upload the store has no room for, holding every open upload's whole size, 507", async () => {
    await server.close();
    server = await startServer({}, { sendCapBytes: 20 * 1024 * 1024 * 1024 });
    cookie = server.cookie();
    const gib = 1024 * 1024 * 1024;
    expect((await create({ name: "huge.mp4", size: 18 * gib, lastModified: 1 })).status).toBe(507);
    expect((await create({ name: "first.mp4", size: 10 * gib, lastModified: 1 })).status).toBe(201);
    const second = await create({ name: "second.mp4", size: 8 * gib, lastModified: 1 });
    expect(second.status).toBe(507);
    expect((await second.json()).error).toMatch(/no room/);
    expect((await create({ name: "second.mp4", size: 7 * gib, lastModified: 1 })).status).toBe(201);
  });

  it("is the same origin's and the opening session's only", async () => {
    const upload = await opened(mp4(300));
    expect((await create({ name: "a.mp4", size: 300, lastModified: 1 }, { cookie, "x-rivet": "1" })).status).toBe(403);
    expect((await create({ name: "a.mp4", size: 300, lastModified: 1 }, { cookie, origin: ORIGIN })).status).toBe(403);
    expect((await create({ name: "a.mp4", size: 300, lastModified: 1 }, { origin: ORIGIN, "x-rivet": "1" })).status).toBe(401);
    expect((await create({ name: "a.mp4", size: 300, lastModified: 1 }, bearer(BOARD_TOKEN))).status).toBe(403);
    expect((await state(upload.id, { origin: ORIGIN, "x-rivet": "1" })).status).toBe(401);
    expect((await piece(upload.id, 0, mp4(100), { cookie })).status).toBe(403);
    const other = browser(server.cookie());
    expect((await state(upload.id, other)).status).toBe(404);
    expect((await piece(upload.id, 0, mp4(100), other)).status).toBe(404);
    expect((await finish(upload.id, other)).status).toBe(404);
    expect((await cancel(upload.id, other)).status).toBe(404);
    expect((await state("0".repeat(32))).status).toBe(404);
    expect((await state("not-an-id")).status).toBe(404);
    expect(await (await state(upload.id)).json()).toEqual({ id: upload.id, offset: 0, size: 300 });
    // A browser sends no Origin on a same-origin GET: the state read (the resume after a drop) passes without one, still
    // with the session; a foreign Origin is refused.
    expect(await (await state(upload.id, { cookie })).json()).toEqual({ id: upload.id, offset: 0, size: 300 });
    expect((await state(upload.id, {})).status).toBe(401);
    expect((await state(upload.id, { cookie, origin: "https://evil.example", "x-rivet": "1" })).status).toBe(403);
    // Every write still needs the matching Origin (and x-rivet), whatever the read allows.
    const foreign = { cookie, origin: "https://evil.example", "x-rivet": "1" };
    const refused: Record<string, string>[] = [{ cookie }, { cookie, "x-rivet": "1" }, foreign];
    for (const headers of refused) {
      expect((await create({ name: "w.mp4", size: 300, lastModified: 2 }, headers)).status).toBe(403);
      expect((await piece(upload.id, 0, mp4(100), headers)).status).toBe(403);
      expect((await finish(upload.id, headers)).status).toBe(403);
      expect((await cancel(upload.id, headers)).status).toBe(403);
    }
    // The board's bearer token reaches no upload route.
    const board = bearer(BOARD_TOKEN);
    expect([401, 403]).toContain((await state(upload.id, board)).status);
    expect((await piece(upload.id, 0, mp4(100), board)).status).toBe(403);
    expect((await finish(upload.id, board)).status).toBe(403);
    expect((await cancel(upload.id, board)).status).toBe(403);
    // Nor with the browser headers forged on top: past the Origin check, the session is still the cookie's alone.
    const forged = { ...board, origin: ORIGIN, "x-rivet": "1" };
    expect((await create({ name: "w.mp4", size: 300, lastModified: 2 }, forged)).status).toBe(401);
    expect((await state(upload.id, forged)).status).toBe(401);
    expect((await piece(upload.id, 0, mp4(100), forged)).status).toBe(401);
    expect((await finish(upload.id, forged)).status).toBe(401);
    expect((await cancel(upload.id, forged)).status).toBe(401);
    expect(await (await state(upload.id)).json()).toEqual({ id: upload.id, offset: 0, size: 300 });
  });

  it("cancels an upload with its part file", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    expect((await piece(upload.id, 0, file.subarray(0, 100))).status).toBe(200);
    const gone = await cancel(upload.id);
    expect(gone.status).toBe(204);
    expect(parts()).toEqual([]);
    expect((await state(upload.id)).status).toBe(404);
    expect((await cancel(upload.id)).status).toBe(404);
  });

  it("drops an upload not written for UPLOAD_EXPIRY_MS, and a part file with no upload", async () => {
    const stale = await opened(mp4(300), "stale.mp4");
    const fresh = await opened(mp4(300), "fresh.mp4");
    writeFileSync(join(mediaDir(), `.part-${"f".repeat(32)}`), "left by a crash");
    const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
    db.prepare("UPDATE uploads SET updated_at = ? WHERE id = ?").run(Date.now() - UPLOAD_EXPIRY_MS - 1, stale.id);
    db.close();
    // Swept as an upload opens: the stale one's slot is free again.
    expect((await create({ name: "next.mp4", size: 300, lastModified: 1 })).status).toBe(201);
    expect((await state(stale.id)).status).toBe(404);
    expect((await state(fresh.id)).status).toBe(200);
    expect(parts()).toHaveLength(2);
    expect(parts()).toContain(`.part-${fresh.id}`);
  });

  it("answers 200 with the stored file's name and type when the bytes are already here", async () => {
    const file = mp4(300);
    const whole = await fetch(`${server.base}/api/files`, {
      method: "POST",
      headers: { ...browser(cookie), "x-file-name": encodeURIComponent("first.mp4") },
      body: new Uint8Array(file),
    });
    expect(whole.status).toBe(201);
    const upload = await opened(file, "again.mov");
    // A QuickTime name over MP4 bytes: the ftyp box is both's.
    await sendAll(upload.id, file);
    const done = await finish(upload.id);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ sha256: sha(file), name: attachmentName("again.mov", "video/mp4"), type: "video/mp4", size: 300 });
    expect(parts()).toEqual([]);
  });

  it("keeps a file sent again as new, from when it was sent again", async () => {
    const file = mp4(300);
    const first = await opened(file, "first.mp4");
    await sendAll(first.id, file);
    expect((await finish(first.id)).status).toBe(201);
    const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
    const keptAt = () => (db.prepare("SELECT kept_at FROM media WHERE sha = ?").get(sha(file)) as { kept_at: number }).kept_at;
    db.prepare("UPDATE media SET kept_at = ? WHERE sha = ?").run(Date.now() - 3 * MEDIA_KEEP_NEW_MS, sha(file));
    const before = Date.now();
    const again = await opened(file, "again.mp4");
    await sendAll(again.id, file);
    expect((await finish(again.id)).status).toBe(200);
    expect(keptAt()).toBeGreaterThanOrEqual(before);
    db.close();
  });

  it("answers a finish tried again as the first finish answered, even while it still hashes", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    await sendAll(upload.id, file);
    const [one, two] = await Promise.all([finish(upload.id), finish(upload.id)]);
    expect([one.status, two.status]).toEqual([201, 201]);
    const answer = { sha256: sha(file), name: attachmentName("clip.mp4", "video/mp4"), type: "video/mp4", size: 300 };
    expect([await one.json(), await two.json()]).toEqual([answer, answer]);
    const later = await finish(upload.id);
    expect(later.status).toBe(201);
    expect(await later.json()).toEqual(answer);
    // Another session's finish of the same id is as unknown as ever.
    expect((await finish(upload.id, browser(server.cookie()))).status).toBe(404);
  });

  it("keeps the offset of a piece cut mid-way where it was, the part file cut back to it", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    expect((await piece(upload.id, 0, file.subarray(0, 100))).status).toBe(200);
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        host: "127.0.0.1",
        port: server.port,
        method: "PATCH",
        path: `/api/uploads/${upload.id}`,
        headers: { ...browser(cookie), "upload-offset": "100", "content-length": "100" },
      });
      req.on("error", () => resolve());
      req.write(file.subarray(100, 150));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 200);
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(await (await state(upload.id)).json()).toEqual({ id: upload.id, offset: 100, size: 300 });
    expect(statSync(join(mediaDir(), `.part-${upload.id}`)).size).toBe(100);
    await sendAll(upload.id, file, 100);
    expect((await (await finish(upload.id)).json()).sha256).toBe(sha(file));
  });

  it("lets a newer piece at the same offset cut one still arriving", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    const stalled = httpRequest({
      host: "127.0.0.1",
      port: server.port,
      method: "PATCH",
      path: `/api/uploads/${upload.id}`,
      headers: { ...browser(cookie), "upload-offset": "0", "content-length": "100" },
    });
    stalled.on("error", () => {});
    stalled.write(file.subarray(0, 40));
    await new Promise((r) => setTimeout(r, 100));
    await sendAll(upload.id, file);
    stalled.destroy();
    expect((await (await finish(upload.id)).json()).sha256).toBe(sha(file));
  });

  it("keeps an open upload across a restart", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    expect((await piece(upload.id, 0, file.subarray(0, 100))).status).toBe(200);
    const restarted = await startServer({ RIVET_DATA_DIR: server.dataDir }, { sendCapBytes: SEND_CAP });
    try {
      expect(await (await state(upload.id, browser(cookie), restarted)).json()).toEqual({ id: upload.id, offset: 100, size: 300 });
      for (const offset of [100, 200]) expect((await piece(upload.id, offset, file.subarray(offset, offset + 100), browser(cookie), restarted)).status).toBe(200);
      const done = await finish(upload.id, browser(cookie), restarted);
      expect(done.status).toBe(201);
      expect((await done.json()).sha256).toBe(sha(file));
    } finally {
      await restarted.close();
    }
  });

  it("keeps the part file until a finish's answer is stored, so a finish cut short is tried again from it", async () => {
    // The media routes' CommandStore is their own, so the one step is failed on the class, once.
    const store = CommandStore.prototype as unknown as Record<"putMedia" | "finishUpload", unknown>;
    const real = { putMedia: store.putMedia, finishUpload: store.finishUpload };
    const failOnce = (name: "putMedia" | "finishUpload") => {
      store[name] = () => {
        store[name] = real[name];
        throw new Error(`${name} failed`);
      };
    };
    // Put back whatever happens, so one failure here does not fail every later test that stores a file.
    onTestFinished(() => void Object.assign(store, real));
    // Cut before the media row: the file is linked under its sha with no row, and the retry links again over it.
    const first = mp4(300);
    const one = await opened(first);
    await sendAll(one.id, first);
    failOnce("putMedia");
    expect((await finish(one.id)).status).toBe(500);
    expect(parts()).toContain(`.part-${one.id}`);
    const again = await finish(one.id);
    expect(again.status).toBe(201);
    expect((await again.json()).sha256).toBe(sha(first));
    // Cut after the media row but before the answer: the retry finds the stored copy and answers as a resend does.
    const second = mp4(300);
    const two = await opened(second);
    await sendAll(two.id, second);
    failOnce("finishUpload");
    expect((await finish(two.id)).status).toBe(500);
    expect(parts()).toContain(`.part-${two.id}`);
    const retried = await finish(two.id);
    expect(retried.status).toBe(200);
    expect((await retried.json()).sha256).toBe(sha(second));
    expect(parts()).toEqual([]);
    expect(existsSync(join(mediaDir(), sha(first))) && existsSync(join(mediaDir(), sha(second)))).toBe(true);
  });

  it("answers a finish tried again after a restart as the first did, and not once its file is gone", async () => {
    const file = mp4(300);
    const upload = await opened(file);
    await sendAll(upload.id, file);
    const first = await finish(upload.id);
    expect(first.status).toBe(201);
    const answer = await first.json();
    const restarted = await startServer({ RIVET_DATA_DIR: server.dataDir }, { sendCapBytes: SEND_CAP });
    try {
      const again = await finish(upload.id, browser(cookie), restarted);
      expect(again.status).toBe(201);
      expect(await again.json()).toEqual(answer);
      expect((await finish(upload.id, browser(restarted.cookie()), restarted)).status).toBe(404);
      // Evicted since: the answer would name a file that is not there, so the upload is unknown.
      const db = new DatabaseSync(join(server.dataDir, "rivet.sqlite"));
      db.prepare("DELETE FROM media WHERE sha = ?").run(answer.sha256);
      db.close();
      rmSync(join(mediaDir(), answer.sha256), { force: true });
      expect((await finish(upload.id, browser(cookie), restarted)).status).toBe(404);
    } finally {
      await restarted.close();
    }
  });
});

describe("eviction", () => {
  const HOUR = 60 * 60 * 1000;
  let dir: string;
  let store: CommandStore;
  const now = 10 ** 13;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rivet-evict-"));
    store = new CommandStore(dir);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stored file of `size` bytes, stored and last used `age` ago. */
  const stored = (name: string, size: number, age: number) => {
    const sha = name.repeat(64);
    writeFileSync(join(dir, "media", sha), Buffer.alloc(size));
    store.putMedia(sha, "video/mp4", size, now - age);
    return sha;
  };

  it("keeps a file stored in the last MEDIA_KEEP_NEW_MS, and drops an older unused one", () => {
    expect(MEDIA_KEEP_NEW_MS).toBe(24 * HOUR);
    const media = new MediaStore(dir, store, () => new Set(), 300, () => now);
    const old = stored("a", 100, 25 * HOUR);
    const recent = stored("b", 100, HOUR);
    const added = stored("c", 150, 0);
    expect(media.evict(added)).toEqual([old]);
    expect(existsSync(join(dir, "media", old))).toBe(false);
    expect(existsSync(join(dir, "media", recent))).toBe(true);
    expect(store.mediaBytes()).toBe(250);
  });

  it("never evicts the file it keeps for, nor an open upload's part file", () => {
    const media = new MediaStore(dir, store, () => new Set(), 300, () => now);
    const big = stored("d", 400, 25 * HOUR + MEDIA_GRACE_MS);
    const part = join(dir, "media", `.part-${"e".repeat(32)}`);
    writeFileSync(part, Buffer.alloc(100));
    store.addUpload({ id: "e".repeat(32), session: "s", name: "x.mp4", size: 200, lastModified: 1, offset: 100, type: "video/mp4", updatedAt: now });
    expect(media.evict(big)).toEqual([]);
    expect(existsSync(join(dir, "media", big))).toBe(true);
    expect(existsSync(part)).toBe(true);
    expect(media.evict("none")).toEqual([big]);
    expect(existsSync(part)).toBe(true);
    expect(store.getUpload("e".repeat(32))?.offset).toBe(100);
  });

  it("does not wait on a refused piece whose request has already gone", async () => {
    const media = new MediaStore(dir, store, () => new Set(), 300, () => now);
    const gone = new IncomingMessage(new Socket());
    gone.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    // It would never hear 'end' or 'close' again, so a wait on it would never settle.
    const discard = (media as unknown as { discard(request: IncomingMessage, maxBytes: number): Promise<void> }).discard(gone, 100);
    await expect(Promise.race([discard.then(() => "done"), new Promise((resolve) => setTimeout(resolve, 500, "hung"))])).resolves.toBe("done");
  });
});
