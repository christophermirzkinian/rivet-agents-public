import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PAD_GREY, SIDE } from "../lib/clip-check.mjs";
import { makeExec, resolveBin } from "../lib/config.mjs";
import {
  blankFrame,
  blankImage,
  composite,
  countStretch,
  displayedSize,
  EDGE_WIDTH,
  edgeStripe,
  frameSpread,
  MOTION_FILTER,
  motionRate,
  parseMotion,
  parseRate,
  parseStretch,
  parseViewport,
  preflight,
  preflightDroppingChoppy,
  steadyReport,
  stretchWarning,
} from "../lib/media-preflight.mjs";
import { run } from "../../scripts/rivet.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rivet-preflight-test-"));

/** A SIDE × SIDE frame: `fill(x, y)` gives each pixel's colour. @param {(x: number, y: number) => number[]} fill */
function frame(fill) {
  const rgb = Buffer.alloc(SIDE * SIDE * 3);
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) rgb.set(fill(x, y), (y * SIDE + x) * 3);
  return rgb;
}
/** @param {number} x @param {number} y */
const page = (x, y) => [(x * 37) % 256, (y * 53) % 256, ((x + y) * 29) % 256];
const CONTENT = frame(page);

/** @param {string} name @param {number} [bytes] */
function file(name, bytes = 1000) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, Buffer.alloc(1));
  fs.truncateSync(p, bytes);
  return p;
}

/** A SIDE × SIDE rgba frame: `fill(x, y)` gives each pixel's colour and alpha. @param {(x: number, y: number) => number[]} fill */
function rgbaFrame(fill) {
  const rgba = Buffer.alloc(SIDE * SIDE * 4);
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) rgba.set(fill(x, y), (y * SIDE + x) * 4);
  return rgba;
}
/** @param {Buffer} rgb */
function opaque(rgb) {
  return rgbaFrame((x, y) => [...rgb.subarray((y * SIDE + x) * 3, (y * SIDE + x) * 3 + 3), 255]);
}

/**
 * ffprobe and ffmpeg as one fake exec: `probe` answers per file name, `frames` gives the decoded frame
 * (rgb24 frames are decoded opaque).
 * @param {Record<string, { codec?: string, width?: number, height?: number, pix?: string, duration?: string, format?: string,
 *   rotation?: number, rotate?: string, fps?: string }>} probe
 * @param {Record<string, Buffer>} [frames]
 * @param {Record<string, string>} [motion] the motion pass's stderr per file name (none: nothing moves)
 */
function fakeExec(probe, frames = {}, motion = {}) {
  /** @type {string[][]} */
  const calls = [];
  /** @type {import("../lib/config.mjs").Exec} */
  const exec = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin.endsWith("ffprobe")) {
      const name = path.basename(/** @type {string} */ (args.at(-1)));
      const p = probe[name];
      if (!p) throw Object.assign(new Error("ffprobe exit 1"), { stderrFirstLine: "Invalid data found when processing input" });
      const video = /\.(mp4|webm)$/.test(name);
      return {
        stdout: JSON.stringify({
          streams: [
            {
              codec_name: p.codec ?? (video ? "h264" : name.endsWith(".png") ? "png" : "mjpeg"),
              width: p.width ?? 780,
              height: p.height ?? 1688,
              pix_fmt: p.pix ?? (video ? "yuv420p" : "rgb24"),
              avg_frame_rate: p.fps ?? (video ? "25/1" : "0/0"),
              tags: p.rotate === undefined ? {} : { rotate: p.rotate },
              ...(p.rotation === undefined ? {} : { side_data_list: [{ rotation: p.rotation }] }),
            },
          ],
          format: { format_name: p.format ?? (video ? (name.endsWith(".webm") ? "matroska,webm" : "mov,mp4,m4a,3gp,3g2,mj2") : "png_pipe"), ...(video ? { duration: p.duration ?? "4.2" } : {}) },
        }),
        stderr: "",
      };
    }
    const input = path.basename(args[args.indexOf("-i") + 1]);
    if (args.includes(MOTION_FILTER)) return { stdout: "", stderr: motion[input] ?? motionLog(30, 2, () => 0.05) };
    const decoded = frames[input] ?? CONTENT;
    fs.writeFileSync(/** @type {string} */ (args.at(-1)), decoded.length === SIDE * SIDE * 3 ? opaque(decoded) : decoded);
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

/** @param {import("../lib/media-preflight.mjs").MediaFile[]} files @param {ReturnType<typeof fakeExec>} fake @param {object} [extra] */
function check(files, fake, extra = {}) {
  return preflight(files, { exec: fake.exec, ffprobe: "/fake/ffprobe", ffmpeg: "/fake/ffmpeg", tmpdir: TMP, ...extra });
}

test("a flat frame is blank and a page is not", () => {
  assert.equal(frameSpread(frame(() => [255, 255, 255])), 0);
  assert.ok(blankFrame(frame(() => [255, 255, 255])));
  assert.ok(blankFrame(frame(() => [17, 17, 17])));
  assert.ok(blankFrame(frame((x, y) => [126 + ((x + y) % 3), 129, 126])), "compression noise on a flat grey is still blank");
  assert.ok(!blankFrame(CONTENT));
  assert.ok(!blankFrame(frame((x, y) => (y === 10 && x > 4 && x < 60 ? [40, 40, 40] : [255, 255, 255]))), "one line of text on white is a page");
});

test("an H.264 mp4 and a png pass", async () => {
  const fake = fakeExec({ "a.mp4": {}, "s.png": {} });
  const r = await check([{ role: "after", file: file("a.mp4") }, { role: "still", file: file("s.png") }], fake);
  assert.deepEqual(r, { ok: true, problems: [], warnings: [] });
  assert.ok(fake.calls.some((c) => c.includes("stream=codec_name,width,height,pix_fmt,avg_frame_rate:stream_side_data=rotation:stream_tags=rotate:format=duration,format_name")));
  const decodes = fake.calls.filter((c) => c[0] === "/fake/ffmpeg");
  assert.equal(decodes.length, 5, "each file decoded once for the checks and once for the edge, and the video once more for its motion");
  for (const c of decodes) assert.equal(c[c.indexOf("-map") + 1], "0:v:0", "decodes the stream ffprobe probed");
});

test("a still is checked by what is inside, not its name", async () => {
  const fake = fakeExec({ "clip.png": { codec: "h264" }, "png.jpg": { codec: "png" }, "photo.jpeg": {} });
  const r = await check(
    [
      { role: "still", file: file("clip.png") },
      { role: "still", file: file("png.jpg") },
      { role: "still", file: file("photo.jpeg") },
    ],
    fake,
  );
  assert.deepEqual(r.problems, ["clip.png: not a png image inside (ffprobe reads h264)", "png.jpg: not a jpg image inside (ffprobe reads png)"]);
});

test("sizes are the displayed size, after the stream's rotation", async () => {
  assert.deepEqual(displayedSize({ width: 1688, height: 780, side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }] }), { width: 780, height: 1688 });
  assert.deepEqual(displayedSize({ width: 1688, height: 780, tags: { rotate: "270" } }), { width: 780, height: 1688 });
  assert.deepEqual(displayedSize({ width: 1688, height: 780, side_data_list: [{ rotation: 180 }] }), { width: 1688, height: 780 });
  // A jpg's EXIF orientation arrives on its first frame; the stream's own rotation wins when both are there.
  assert.deepEqual(displayedSize({ width: 640, height: 320 }, { side_data_list: [{ rotation: -90 }, {}] }), { width: 320, height: 640 });
  assert.deepEqual(displayedSize({ width: 640, height: 320, side_data_list: [{ rotation: 0 }] }, { side_data_list: [{ rotation: -90 }] }), { width: 640, height: 320 });
  const fake = fakeExec({ "b.mp4": { width: 1688, height: 780, rotation: 90 }, "a.mp4": {}, "turned.mp4": { width: 1688, height: 780, rotate: "90" }, "flat.mp4": { width: 1688, height: 780 } });
  const viewport = { width: 390, height: 844 };
  assert.deepEqual(await check([{ role: "before", file: file("b.mp4") }, { role: "after", file: file("a.mp4") }], fake, { viewport }), { ok: true, problems: [], warnings: [] });
  const r = await check([{ role: "before", file: file("turned.mp4") }, { role: "after", file: file("flat.mp4") }], fake);
  assert.deepEqual(r.problems, ["before turned.mp4 is 780x1688 but after flat.mp4 is 1688x780; record both at the same size"]);
});

test("transparency: hidden colour is blank, an opaque shape on clear is not", async () => {
  const hidden = rgbaFrame((x, y) => [...page(x, y), 0]);
  const silhouette = rgbaFrame((x, y) => [0, 0, 0, Math.abs(x - 32) + Math.abs(y - 32) < 20 ? 255 : 0]);
  assert.ok(blankImage(hidden));
  assert.ok(!blankImage(silhouette));
  assert.ok(blankImage(rgbaFrame(() => [250, 250, 250, 255])));
  assert.deepEqual([...composite(rgbaFrame(() => [200, 100, 0, 128]), 255).subarray(0, 3)], [227, 177, 127]);
  const fake = fakeExec({ "hidden.png": { pix: "rgba" }, "shape.png": { pix: "rgba" } }, { "hidden.png": hidden, "shape.png": silhouette });
  const r = await check([{ role: "still", file: file("hidden.png") }, { role: "still", file: file("shape.png") }], fake);
  assert.deepEqual(r.problems, ["hidden.png: the image is blank (one flat colour)"]);
});

test("refuses HEVC, wrong pixel format, short, oversize and webm", async () => {
  const fake = fakeExec({ "hevc.mp4": { codec: "hevc" }, "pix.mp4": { pix: "yuv444p" }, "short.mp4": { duration: "0.4" }, "big.mp4": {}, "w.webm": { codec: "vp9" } });
  const r = await check(
    [
      { role: "video", file: file("hevc.mp4") },
      { role: "video", file: file("pix.mp4") },
      { role: "video", file: file("short.mp4") },
      { role: "video", file: file("big.mp4", 26 * 1024 * 1024) },
      { role: "video", file: file("w.webm") },
    ],
    fake,
  );
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    "hevc.mp4: video codec hevc, not H.264; a phone may not play it (re-encode with -c:v libx264 -pix_fmt yuv420p)",
    "pix.mp4: pixel format yuv444p, not yuv420p; phones may not play it (re-encode with -pix_fmt yuv420p)",
    "short.mp4: 0.4 s; a clip runs longer than 0.5 s",
    "big.mp4: 26.0 MB, over the 25 MB limit",
    "w.webm: not H.264 mp4; a phone may not play it (re-encode to mp4, or add --allow-webm)",
  ]);
  assert.deepEqual(await check([{ role: "video", file: file("w.webm") }], fake, { allowWebm: true }), { ok: true, problems: [], warnings: [] });
});

test("refuses a blank first frame, a blank still and grey padding", async () => {
  const padded = frame((x, y) => (x < SIDE / 2 ? page(x, y) : PAD_GREY));
  const fake = fakeExec({ "blank.mp4": {}, "blank.png": {}, "pad.mp4": {} }, { "blank.mp4": frame(() => [17, 17, 17]), "blank.png": frame(() => [250, 250, 250]), "pad.mp4": padded });
  const r = await check(
    [
      { role: "video", file: file("blank.mp4") },
      { role: "still", file: file("blank.png") },
      { role: "video", file: file("pad.mp4") },
    ],
    fake,
  );
  assert.equal(r.problems.length, 3);
  assert.match(r.problems[0], /^blank\.mp4: the first frame is blank/);
  assert.match(r.problems[1], /^blank\.png: the image is blank/);
  assert.match(r.problems[2], /^pad\.mp4: the page sits in the top-left corner, with grey padding along the right edge/);
  assert.deepEqual(await check([{ role: "video", file: file("pad.mp4") }], fake, { skipCorner: true }), { ok: true, problems: [], warnings: [] });
});

test("before and after must be the same size", async () => {
  const fake = fakeExec({ "b.mp4": { width: 780, height: 1688 }, "a.mp4": { width: 800, height: 1688 } });
  const r = await check([{ role: "before", file: file("b.mp4") }, { role: "after", file: file("a.mp4") }], fake);
  assert.deepEqual(r.problems, ["before b.mp4 is 780x1688 but after a.mp4 is 800x1688; record both at the same size"]);
});

test("--viewport takes exact multiples at DPR 1 to 4", async () => {
  assert.deepEqual(parseViewport("390x844"), { width: 390, height: 844 });
  for (const bad of ["390", "0x844", "390x", "390X844", "20000x10"]) assert.equal(parseViewport(bad), null, bad);
  const viewport = { width: 390, height: 844 };
  const fake = fakeExec({ "one.mp4": { width: 390, height: 844 }, "three.png": { width: 1170, height: 2532 }, "off.png": { width: 1200, height: 2532 }, "five.mp4": { width: 1950, height: 4220 } });
  const ok = await check([{ role: "video", file: file("one.mp4") }, { role: "still", file: file("three.png") }], fake, { viewport });
  assert.deepEqual(ok, { ok: true, problems: [], warnings: [] });
  const r = await check([{ role: "still", file: file("off.png") }, { role: "video", file: file("five.mp4") }], fake, { viewport });
  assert.deepEqual(r.problems, [
    "off.png: 1200x2532 is not the 390x844 viewport at DPR 1 to 4; expected 390x844, 780x1688, 1170x2532 or 1560x3376",
    "five.mp4: 1950x4220 is not the 390x844 viewport at DPR 1 to 4; expected 390x844, 780x1688, 1170x2532 or 1560x3376",
  ]);
  assert.equal((await check([{ role: "still", file: file("off.png") }], fake)).ok, true, "no --viewport, no multiple check");
});

test("maxStill refuses a still longer than it on either side, and only a still", async () => {
  const fake = fakeExec({ "wide.png": { width: 2000, height: 900 }, "tall.jpg": { width: 900, height: 1601 }, "edge.png": { width: 1600, height: 1600 }, "s.png": { width: 390, height: 844 }, "a.mp4": { width: 1920, height: 1080 }, "p.png": { width: 1920, height: 1080 } });
  const stills = ["wide.png", "tall.jpg", "edge.png", "s.png"].map((name) => /** @type {const} */ ({ role: "still", file: file(name) }));
  const r = await check(stills, fake, { maxStill: 1600 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    "wide.png: 2000x900, over 1600 px on its longest side; scale it down (sips -Z 1600 wide.png)",
    "tall.jpg: 900x1601, over 1600 px on its longest side; scale it down (sips -Z 1600 tall.jpg)",
  ]);
  // With no maxStill a still is any size, and a clip and its poster are never held to it.
  assert.deepEqual(await check(stills, fake), { ok: true, problems: [], warnings: [] });
  assert.deepEqual(await check([{ role: "after", file: file("a.mp4") }, { role: "poster", file: file("p.png") }], fake, { maxStill: 1600 }), { ok: true, problems: [], warnings: [] });
});

test("fails closed without ffprobe or ffmpeg", async () => {
  const fake = fakeExec({ "a.mp4": {} });
  const missing = await preflight([{ role: "video", file: file("a.mp4") }], { exec: fake.exec, ffmpeg: "/fake/ffmpeg", tmpdir: TMP });
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /^ffprobe not found on PATH: media is not sent unchecked/);
  assert.equal(fake.calls.length, 0);
  const enoent = await check([{ role: "video", file: file("a.mp4") }], {
    exec: async () => {
      throw Object.assign(new Error("ffprobe exit ENOENT"), { code: "ENOENT" });
    },
    calls: [],
  });
  assert.deepEqual(enoent, { ok: false, warnings: [], problems: ["ffprobe could not run: media is not sent unchecked (brew install ffmpeg)"] });
  const unreadable = await check([{ role: "video", file: file("junk.mp4") }], fake);
  assert.deepEqual(unreadable.problems, ["junk.mp4: ffprobe cannot read it (Invalid data found when processing input)"]);
});

/**
 * A dark page EDGE_WIDTH wide with one box drawn on it: `paint(x, y)` gives a pixel's colour, or null for the page.
 * @param {number} height @param {(x: number, y: number) => number[] | null} paint
 */
function darkPage(height, paint) {
  const rgb = Buffer.alloc(EDGE_WIDTH * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < EDGE_WIDTH; x++) rgb.set(paint(x, y) ?? [24, 24, 28], (y * EDGE_WIDTH + x) * 3);
  return rgb;
}
const BOX = (/** @type {number} */ x, /** @type {number} */ y) => x >= 40 && x < 372 && y >= 100 && y < 220;
const ACCENT = [230, 160, 20];

test("edgeStripe finds a thick coloured line on a box's edge, and nothing in a plain box, a button or a 1px line", () => {
  const box = (/** @type {number} */ x, /** @type {number} */ y) => (BOX(x, y) ? [44, 44, 50] : null);
  assert.ok(edgeStripe(darkPage(320, (x, y) => (BOX(x, y) && x < 46 ? ACCENT : box(x, y))), EDGE_WIDTH, 320), "a 6px left accent");
  assert.ok(edgeStripe(darkPage(320, (x, y) => (BOX(x, y) && x >= 368 ? ACCENT : box(x, y))), EDGE_WIDTH, 320), "a 4px right accent");
  assert.ok(!edgeStripe(darkPage(320, box), EDGE_WIDTH, 320), "a plain box");
  assert.ok(!edgeStripe(darkPage(320, (x, y) => (BOX(x, y) && x >= 60 && x < 200 ? [40, 120, 230] : box(x, y))), EDGE_WIDTH, 320), "a wide coloured button");
  assert.ok(!edgeStripe(darkPage(320, (x, y) => (BOX(x, y) && x === 40 ? ACCENT : box(x, y))), EDGE_WIDTH, 320), "a 1px line");
  assert.ok(!edgeStripe(darkPage(320, (x, y) => (BOX(x, y) && y < 130 && x < 46 ? ACCENT : box(x, y))), EDGE_WIDTH, 320), "a short coloured mark");
});

test("a thick coloured edge is a warning: the media still passes", async () => {
  const stripe = darkPage(900, (x, y) => (BOX(x, y) && x < 46 ? ACCENT : BOX(x, y) ? [44, 44, 50] : null));
  const fake = fakeExec({ "accent.png": {} });
  /** @type {import("../lib/config.mjs").Exec} */
  const exec = async (bin, args) => {
    if (bin.endsWith("ffmpeg") && args.includes(`scale=${EDGE_WIDTH}:-2`)) {
      fs.writeFileSync(/** @type {string} */ (args.at(-1)), stripe);
      return { stdout: "", stderr: "" };
    }
    return fake.exec(bin, args);
  };
  const r = await check([{ role: "still", file: file("accent.png") }], { exec, calls: [] });
  assert.deepEqual(r, { ok: true, problems: [], warnings: ["accent.png: looks like a thick coloured line on one edge of a box; check the still"] });
  const card = await cli(["media", "check", file("accent.png")], { exec });
  assert.equal(card.code, 0, card.stderr);
  assert.match(card.stderr, /rivet: warning: accent\.png: looks like a thick coloured line/);
  const failing = async (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    if (bin.endsWith("ffmpeg") && args.includes(`scale=${EDGE_WIDTH}:-2`)) throw new Error("ffmpeg exit 1");
    return fake.exec(bin, args);
  };
  assert.deepEqual(await check([{ role: "still", file: file("accent.png") }], { exec: failing, calls: [] }), { ok: true, problems: [], warnings: [] }, "an edge frame that will not decode is skipped");
});

/** @param {string[]} argv @param {Partial<import("../../scripts/rivet.mjs").Deps>} deps */
async function cli(argv, deps) {
  let stdout = "";
  let stderr = "";
  let fetches = 0;
  const code = await run(argv, {
    env: { RIVET_BRIDGE_DEV: "1", RIVET_BOARD_TOKEN: "cd".repeat(32), RIVET_URL: "http://localhost:5999", PATH: "" },
    bin: (name) => `/fake/${name}`,
    tmpdir: TMP,
    fetch: async () => {
      fetches++;
      return new Response("{}", { status: 500 });
    },
    ...deps,
    stdout: (s) => void (stdout += s),
    stderr: (s) => void (stderr += s),
  });
  return { code, stdout, stderr, fetches };
}

test("card add with refused media exits 5 and calls no server", async () => {
  const fake = fakeExec({ "hevc.mp4": { codec: "hevc" } });
  const r = await cli(["card", "add", "cam-pick", "--title", "Camera", "--ask", "Which?", "--after", file("hevc.mp4")], { exec: fake.exec });
  assert.equal(r.code, 5);
  assert.equal(r.fetches, 0);
  assert.match(r.stderr, /rivet: hevc\.mp4: video codec hevc, not H\.264/);
  assert.match(r.stderr, /media refused; nothing was uploaded or carded/);
  const edit = await cli(["card", "edit", "cam-pick", "--still", file("s.png")], {
    exec: fake.exec,
    bin: (name) => {
      if (name === "ffprobe") throw new Error("ffprobe not found on PATH");
      return `/fake/${name}`;
    },
  });
  assert.equal(edit.code, 5);
  assert.equal(edit.fetches, 0);
  assert.match(edit.stderr, /ffprobe not found on PATH/);
});

test("a clip refused for its frame rate alone is left out, logged, and the card goes on without it", async () => {
  const fake = fakeExec(
    { "choppy.mp4": { fps: "25/1" }, "slow.mp4": { fps: "15/1" }, "b.mp4": {}, "s.png": { width: 390, height: 844 }, "hevc.mp4": { codec: "hevc", fps: "15/1" } },
    {},
    { "choppy.mp4": repeating(25, 2) },
  );
  const opts = { exec: fake.exec, ffprobe: "/fake/ffprobe", ffmpeg: "/fake/ffmpeg", tmpdir: TMP };
  const still = { role: /** @type {const} */ ("still"), file: file("s.png") };
  const r = await preflightDroppingChoppy([still, { role: "after", file: file("choppy.mp4") }, { role: "before", file: file("b.mp4") }], opts);
  assert.equal(r.ok, true, r.problems.join("\n"));
  assert.deepEqual(r.files, [still], "the choppy after takes its before with it");
  assert.equal(r.dropped.length, 2);
  assert.match(r.dropped[0], /^left out: choppy\.mp4: 12\.5 new frames a second .* under 24/);
  assert.equal(r.dropped[1], "left out: b.mp4, as its after was");
  const alone = await preflightDroppingChoppy([{ role: "video", file: file("slow.mp4") }], opts);
  assert.deepEqual([alone.ok, alone.files, alone.problems], [true, [], []], "nothing left is still no refusal");
  assert.match(alone.dropped[0], /^left out: slow\.mp4: the file runs at 15\.00 fps/);
  // Any other problem refuses the whole, the choppy clip with it, as before.
  const mixed = await preflightDroppingChoppy([{ role: "video", file: file("choppy.mp4") }, { role: "video", file: file("hevc.mp4") }], opts);
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.dropped, []);
  assert.equal(mixed.problems.length, 3, mixed.problems.join("\n"));

  const card = await cli(["card", "add", "cam-pick", "--ask", "Which?", "--still", file("s.png"), "--after", file("choppy.mp4")], { exec: fake.exec });
  assert.match(card.stderr, /rivet: left out: choppy\.mp4: 12\.5 new frames a second .*; the card goes on without it/);
  assert.doesNotMatch(card.stderr, /media refused/);
  assert.ok(card.fetches > 0, "the card goes on to the server");
  const check = await cli(["media", "check", file("choppy.mp4")], { exec: fake.exec });
  assert.equal(check.code, 5, "media check itself still refuses");

  // An ask's close whose only clip is left out closes with no media, its poster with it, never a refused write.
  /** @type {{ method: string, body: unknown }[]} */
  const writes = [];
  const close = await cli(["ask", "close", "a-1", "done", "--note", "The new bull ride is out on the Lab", "--media", file("choppy.mp4"), "--poster", file("s.png")], {
    exec: fake.exec,
    fetch: async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
      writes.push({ method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ id: "a-1", version: 2, stage: "done", title: "Ride" }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(close.code, 0, close.stderr);
  assert.match(close.stderr, /rivet: left out: choppy\.mp4: 12\.5 new frames a second/);
  const patch = writes.find((w) => w.method === "PATCH");
  assert.ok(patch, JSON.stringify(writes.map((w) => w.method)));
  assert.equal(/** @type {Record<string, unknown>} */ (patch.body).doneMedia, undefined, "no media, not an empty or poster-only set");
  assert.ok(!writes.some((w) => w.method === "PUT" || (w.method === "POST" && w.body === undefined)), "nothing was uploaded");
});

test("--skip-preflight warns and goes on to the server", async () => {
  const fake = fakeExec({});
  const r = await cli(["card", "add", "cam-pick", "--ask", "Which?", "--still", file("s.png"), "--after", file("junk.mp4"), "--skip-preflight"], { exec: fake.exec });
  assert.match(r.stderr, /WARNING --skip-preflight: this media is NOT checked/);
  assert.doesNotMatch(r.stderr, /corner check|grey padding/, "the legacy corner check is skipped too");
  assert.ok(r.fetches > 0);
  assert.equal(fake.calls.length, 0);
});

test("media check exits 0 clean and 5 on a problem", async () => {
  const fake = fakeExec({ "b.mp4": {}, "a.mp4": {}, "s.png": { width: 390, height: 844 } });
  const clean = await cli(["media", "check", file("s.png"), "--before", file("b.mp4"), "--after", file("a.mp4")], { exec: fake.exec });
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.stdout, "media ok: 3 files checked\n");
  const bad = await cli(["media", "check", "--before", file("b.mp4"), "--after", file("a.mp4"), "--viewport", "400x800"], { exec: fake.exec });
  assert.equal(bad.code, 5);
  assert.match(bad.stderr, /b\.mp4: 780x1688 is not the 400x800 viewport/);
  assert.equal(bad.fetches, 0);
  assert.equal((await cli(["media", "check"], { exec: fake.exec })).code, 2);
  assert.equal((await cli(["media", "check", "x.mp4", "--viewport", "big"], { exec: fake.exec })).code, 2);
});

let ffmpeg = "";
let ffprobe = "";
try {
  ffmpeg = resolveBin("ffmpeg");
  ffprobe = resolveBin("ffprobe");
} catch {}

test("a real testsrc clip passes and a flat grey one is blank", { skip: !ffmpeg || !ffprobe ? "ffmpeg not installed" : false }, async () => {
  const exec = makeExec();
  /** @param {string} name @param {string} src */
  const make = async (name, src) => {
    const out = path.join(TMP, name);
    await exec(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", `${src}:size=160x320:rate=25:duration=1`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", out], { timeout: 60_000 });
    return out;
  };
  const busy = await make("busy.mp4", "testsrc=decimals=0");
  const grey = await make("grey.mp4", "color=c=0x404040");
  const opts = { exec, ffprobe, ffmpeg, tmpdir: TMP };
  assert.deepEqual(await preflight([{ role: "before", file: busy }], opts), { ok: true, problems: [], warnings: [] });
  const r = await preflight([{ role: "after", file: grey }], opts);
  assert.deepEqual(r.problems, ["grey.mp4: the first frame is blank (one flat colour); start the clip after the page has painted"]);

  // -display_rotation arrived after FFmpeg 5.1; older installs skip only this part.
  const turned = path.join(TMP, "turned.mp4");
  const rotates = await exec(ffmpeg, ["-v", "error", "-nostdin", "-display_rotation", "90", "-i", busy, "-c", "copy", "-y", turned], { timeout: 60_000 }).then(
    () => true,
    () => false,
  );
  if (rotates) assert.deepEqual(await preflight([{ role: "before", file: turned }], { ...opts, viewport: { width: 320, height: 160 } }), { ok: true, problems: [], warnings: [] });

  // A jpg coded 640x320 with EXIF Orientation 6 shows as 320 wide by 640 tall. The APP1 segment is written by hand: no exiftool.
  const coded = path.join(TMP, "coded.jpg");
  await exec(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=640x320", "-frames:v", "1", "-y", coded], { timeout: 60_000 });
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const jpg = fs.readFileSync(coded);
  const oriented = path.join(TMP, "oriented.jpg");
  fs.writeFileSync(oriented, Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255]), app1, jpg.subarray(2)]));
  assert.deepEqual(await preflight([{ role: "still", file: oriented }], { ...opts, viewport: { width: 320, height: 640 } }), { ok: true, problems: [], warnings: [] });

  const clear = path.join(TMP, "clear.png");
  await exec(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=64x64,format=rgba,colorchannelmixer=aa=0", "-frames:v", "1", "-y", clear], { timeout: 60_000 });
  assert.deepEqual((await preflight([{ role: "still", file: clear }], opts)).problems, ["clear.png: the image is blank (one flat colour)"]);
  const renamed = path.join(TMP, "renamed.png");
  fs.copyFileSync(busy, renamed);
  assert.deepEqual((await preflight([{ role: "still", file: renamed }], opts)).problems, ["renamed.png: not a png image inside (ffprobe reads h264)"]);
  const boxed = path.join(TMP, "boxed.jpg");
  await exec(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=1", "-t", "1", "-c:v", "mjpeg", "-f", "avi", "-y", boxed], { timeout: 60_000 });
  assert.deepEqual((await preflight([{ role: "still", file: boxed }], opts)).problems, ["boxed.jpg: a avi file, not a single jpg image"]);
});

test("rates and stretches parse; a short stretch warns and a steady one does not", () => {
  assert.equal(parseRate("25/1"), 25);
  assert.ok(Math.abs(/** @type {number} */ (parseRate("30000/1001")) - 29.97) < 0.01);
  assert.equal(parseRate("0/0"), null);
  assert.equal(parseRate(undefined), null);
  assert.deepEqual(parseStretch("2.5+3"), { start: 2.5, secs: 3 });
  assert.deepEqual(parseStretch("0+1"), { start: 0, secs: 1 });
  for (const bad of ["2+0.5", "-1+2", "2", "2+", "a+b", "2+3+4"]) assert.equal(parseStretch(bad), null, bad);
  const at = { start: 1, secs: 2 };
  assert.equal(stretchWarning("v.mp4", at, { frames: 50, fresh: 48 }), null, "25 fps, 96 in 100 new");
  assert.match(/** @type {string} */ (stretchWarning("v.mp4", at, { frames: 50, fresh: 40 })), /^v\.mp4 1\+2 s: 40 of 50 frames new \(80\.0%\), under 95 in 100; looks choppy/);
  assert.match(/** @type {string} */ (stretchWarning("v.mp4", at, { frames: 40, fresh: 40 })), /20\.00 fps, under 24/);
  assert.match(/** @type {string} */ (stretchWarning("v.mp4", at, { frames: 0, fresh: 0 })), /no frames in that stretch/);
  assert.match(/** @type {string} */ (stretchWarning("v.mp4", at, { frames: 1000, fresh: 947 })), /\(94\.7%\)/, "94.7 in 100 is not printed as 95");
  // A 24 fps clip cut at 1.3 s holds 31 frames, not 31.2: one frame of rounding is not a short stretch.
  assert.equal(stretchWarning("v.mp4", { start: 0, secs: 1.3 }, { frames: 31, fresh: 31 }), null);
  // 23.976 fps (24000/1001) passes the file-rate check, so a long stretch of it is not short either: 45 s holds 1078.
  assert.equal(stretchWarning("v.mp4", { start: 0, secs: 45 }, { frames: 1078, fresh: 1078 }), null);
  assert.match(/** @type {string} */ (stretchWarning("v.mp4", { start: 0, secs: 45 }, { frames: 1060, fresh: 1060 })), /23\.56 fps, under 24/);
});

test("steadyReport counts showinfo's frame lines only, over the video stream's length", async () => {
  /** @param {number} n @param {string} [tag] */
  const showinfo = (n, tag = "") =>
    `  Metadata:\n    comment         : [Parsed_showinfo_0 @ 0x1] n:   9 pts:9 pts_time:9 ${tag}\n` +
    Array.from({ length: n }, (_, i) => `[Parsed_showinfo_0 @ 0x600001] n:${String(i).padStart(4)} pts:${i} pts_time:${i / 25} duration:1\n`).join("");
  /** @type {string[][]} */
  const calls = [];
  /** @param {{ stream?: string, format?: string, fail?: boolean }} o */
  const fake = (o) => ({
    exec: async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push(args);
      if (cmd === "ffprobe") return { stdout: JSON.stringify({ streams: [{ duration: o.stream }], format: { duration: o.format } }), stderr: "" };
      if (o.fail) throw new Error("ffmpeg exited 1");
      return { stdout: "", stderr: showinfo(args.includes("mpdecimate,showinfo") ? 60 : 75) };
    },
    ffprobe: "ffprobe",
    ffmpeg: "ffmpeg",
  });
  const r = await steadyReport("/x/v.mp4", [{ start: 1, secs: 3 }, { start: 4, secs: 2 }], fake({ stream: "4.5", format: "9.0" }));
  assert.deepEqual(r.lines, ["steady v.mp4 1+3 s: 75 frames (25.00 fps), 60 new"]);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0], /^v\.mp4 1\+3 s: 60 of 75 frames new \(80\.0%\)/);
  assert.equal(r.warnings[1], "v.mp4 4+2 s runs past the video's end (4.5 s); not counted");
  assert.deepEqual(calls[1], ["-hide_banner", "-nostats", "-nostdin", "-ss", "1", "-t", "3", "-i", "/x/v.mp4", "-map", "0:v:0", "-vf", "showinfo", "-f", "null", "-"]);
  assert.equal(calls[2][12], "mpdecimate,showinfo");
  assert.deepEqual(await countStretch("/x/v.mp4", { start: 0, secs: 1 }, fake({})), { frames: 75, fresh: 60 }, "a tag holding showinfo's words is not a frame");
  const failed = await steadyReport("/x/v.mp4", [{ start: 0, secs: 1 }], fake({ format: "5", fail: true }));
  assert.deepEqual(failed, { lines: [], warnings: ["v.mp4 0+1 s: ffmpeg could not count it (ffmpeg exited 1)"] });
});

/**
 * What MOTION_FILTER prints for a clip at `fps` lasting `secs`: `changed(i)` gives frame i's share of changed pixels.
 * @param {number} fps @param {number} secs @param {(i: number) => number} changed
 */
function motionLog(fps, secs, changed) {
  let out = "  Metadata:\n    comment: [Parsed_metadata_6 @ 0x1] frame:9 pts:9 pts_time:0.5\n";
  for (let i = 1; i < fps * secs; i++)
    out += `[Parsed_metadata_6 @ 0x6000] frame:${i - 1}    pts:${i}     pts_time:${(i / fps).toFixed(6)}\n[Parsed_metadata_6 @ 0x6000] lavfi.signalstats.YAVG=${(changed(i) * 255).toFixed(4)}\n`;
  return out;
}
/** A capture at `fps` that shows a new picture every `every`th frame. @param {number} fps @param {number} every */
const repeating = (fps, every) => motionLog(fps, 4, (i) => (i % every === 0 ? 0.3 : 0.00004));

test("a file under 24 fps is refused, with the fix; 23.976 passes", async () => {
  const fake = fakeExec({ "slow.mp4": { fps: "15/1" }, "ntsc.mp4": { fps: "24000/1001" } });
  const r = await check([{ role: "video", file: file("slow.mp4") }, { role: "video", file: file("ntsc.mp4") }], fake);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^slow\.mp4: the file runs at 15\.00 fps, under 24, so it plays choppy; record fixed-timestep frames .* or a CDP screencast, then encode with ffmpeg at 30 to 60 fps/);
  assert.equal(fake.calls.filter((c) => c.includes(MOTION_FILTER)).length, 1, "a file refused for its rate is not decoded again for its motion");
});

test("motion: repeated frames at 25 fps are refused; a still clip and a smooth one pass", async () => {
  // parseMotion reads the metadata filter's own lines only, not a tag in the input dump.
  assert.deepEqual(parseMotion(motionLog(25, 0.12, () => 0.5)), [
    { t: 0.04, changed: 0.5 },
    { t: 0.08, changed: 0.5 },
  ]);
  assert.equal(motionRate(parseMotion(motionLog(30, 4, () => 0))), null, "nothing moves");
  assert.equal(motionRate(parseMotion(motionLog(30, 4, (i) => (i % 15 === 0 ? 0.2 : 0)))), null, "a blink twice a second is not motion");
  const smooth = motionRate(parseMotion(motionLog(60, 4, () => 0.02)));
  assert.ok(smooth && Math.abs(smooth.rate - 60) < 0.01, JSON.stringify(smooth));
  const held = motionRate(parseMotion(motionLog(30, 6, (i) => (i < 60 || i >= 120 ? 0.05 : 0))));
  assert.ok(held && Math.abs(held.rate - 30) < 0.01 && Math.abs(held.seconds - 3.9) < 0.05, `a 2 s hold in the middle does not count: ${JSON.stringify(held)}`);
  const paused = motionRate(parseMotion(motionLog(30, 4, (i) => (i % 37 < 30 ? 0.05 : 0))));
  assert.ok(paused && Math.abs(paused.rate - 30) < 0.01, `a 0.27 s pause after each second of motion does not count: ${JSON.stringify(paused)}`);
  // A capture that freezes again and again is not pausing: 14 frames, then 0.33 s frozen; 3 frames, then 0.23 s.
  const stutter = motionRate(parseMotion(motionLog(30, 4, (i) => (i % 23 < 14 ? 0.05 : 0))));
  assert.ok(stutter && stutter.rate < 19 && stutter.rate > 18, `a freeze every half second counts: ${JSON.stringify(stutter)}`);
  const bursts = motionRate(parseMotion(motionLog(30, 4, (i) => (i % 9 < 3 ? 0.05 : 0))));
  assert.ok(bursts && bursts.rate > 9.5 && bursts.rate < 11, `bursts of 3 frames count whole: ${JSON.stringify(bursts)}`);
  const slideshow = motionRate(parseMotion(motionLog(30, 4, (i) => (i % 8 === 0 ? 0.3 : 0))));
  assert.ok(slideshow && Math.abs(slideshow.rate - 3.75) < 0.01, `a new picture every 0.27 s counts whole: ${JSON.stringify(slideshow)}`);
  // pts_time prints rounded: an exact 23.976 reads a hair under 24/1.001 and still passes.
  const film = Array.from({ length: 72 }, (_, i) => ({ t: Number(((i + 1) * 1.001 / 24).toFixed(6)) + (i === 71 ? 2e-6 : 0), changed: 0.05 }));
  const filmRate = /** @type {{ rate: number }} */ (motionRate(film)).rate;
  assert.ok(filmRate < 24 / 1.001 - 1e-9 && filmRate > 24 / 1.001 - 1e-3, String(filmRate));
  assert.deepEqual(
    parseMotion(
      "[Parsed_metadata_6 @ 0x1] frame:0 pts:NOPTS pts_time:NOPTS\n[Parsed_metadata_6 @ 0x1] lavfi.signalstats.YAVG=9\n" +
        "\x1b[0;36m[Parsed_metadata_6 @ 0x1] \x1b[0mframe:1 pts:2 pts_time:0.066667\n\x1b[0;36m[Parsed_metadata_6 @ 0x1] \x1b[0mlavfi.signalstats.YAVG=25.5\n",
    ),
    [{ t: 0.066667, changed: 0.1 }],
    "a frame with no time gives no row; colour codes are read past",
  );

  const fake = fakeExec(
    { "choppy.mp4": { fps: "25/1" }, "still.mp4": { fps: "30/1" }, "smooth.mp4": { fps: "60/1" }, "edge.mp4": { fps: "30/1" }, "stall.mp4": { fps: "30/1" } },
    {},
    {
      "choppy.mp4": repeating(25, 2),
      "still.mp4": motionLog(30, 4, () => 0.00001),
      "smooth.mp4": motionLog(60, 4, () => 0.01),
      "edge.mp4": repeating(30, 1),
      "stall.mp4": repeating(30, 8),
    },
  );
  const r = await check(["choppy.mp4", "still.mp4", "smooth.mp4", "edge.mp4", "stall.mp4"].map((n) => ({ role: /** @type {const} */ ("video"), file: file(n) })), fake);
  assert.deepEqual(r.problems.length, 2, r.problems.join("\n"));
  assert.match(
    r.problems[0],
    /^choppy\.mp4: 12\.5 new frames a second over the 3\.8 s where it moves, under 24: the capture repeats frames, so it plays choppy; record fixed-timestep frames .*; Playwright recordVideo alone is not enough$/,
  );
  assert.match(r.problems[1], /^stall\.mp4: 3\.\d new frames a second over the 3\.5 s where it moves, under 24/, "a capture of a few frames a second is no still clip");
  const empty = fakeExec({ "quiet.mp4": {} }, {}, { "quiet.mp4": "  Metadata:\n    encoder: Lavf\n" });
  assert.deepEqual((await check([{ role: "video", file: file("quiet.mp4") }], empty)).problems, ["quiet.mp4: ffmpeg cannot count its new frames (it printed no frame lines to count)"], "nothing read fails closed");

  const failing = async (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    if (args.includes(MOTION_FILTER)) throw Object.assign(new Error("ffmpeg exit 1"), { stderrFirstLine: "Conversion failed!" });
    return fake.exec(bin, args);
  };
  assert.deepEqual((await check([{ role: "video", file: file("smooth.mp4") }], { exec: failing, calls: [] })).problems, ["smooth.mp4: ffmpeg cannot count its new frames (Conversion failed!)"], "fails closed");
});

test("media check --steady takes START+SECS with exactly one video", async () => {
  const fake = fakeExec({ "a.mp4": {}, "b.mp4": {} });
  assert.equal((await cli(["media", "check", file("a.mp4"), "--steady", "1+0.5"], { exec: fake.exec })).code, 2);
  assert.equal((await cli(["media", "check", file("a.mp4"), file("b.mp4"), "--steady", "0+1"], { exec: fake.exec })).code, 2);
  assert.equal((await cli(["media", "check", file("s.png"), "--steady", "0+1"], { exec: fake.exec })).code, 2);
});

test("real clips: under 24 and repeated frames are refused; still and smooth pass; --steady still counts", { skip: !ffmpeg || !ffprobe ? "ffmpeg not installed" : false }, async () => {
  const exec = makeExec();
  /** @param {string} name @param {string} src @param {string} vf */
  const make = async (name, src, vf) => {
    const out = path.join(TMP, name);
    await exec(ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", src, "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", out], { timeout: 60_000 });
    return out;
  };
  // testsrc's gradient scrolls every frame; testsrc2's picture is one held frame looped.
  const moving = (/** @type {number} */ rate) => `testsrc=decimals=2:size=160x320:rate=${rate}:duration=3`;
  const smooth = await make("smooth60.mp4", moving(60), "null");
  const slow = await make("slow20.mp4", moving(20), "null");
  // Every other frame repeated: 25 fps in the file, 12.5 a second new, as a capture that skipped frames.
  const choppy = await make("choppy25.mp4", moving(25), "fps=12.5,fps=25");
  const still = await make("still30.mp4", "testsrc2=size=160x320:rate=30:duration=3", "trim=end_frame=1,loop=loop=-1:size=1,trim=duration=3,setpts=N/30/TB");
  const opts = { exec, ffprobe, ffmpeg, tmpdir: TMP };
  for (const ok of [smooth, still]) assert.deepEqual(await preflight([{ role: "video", file: ok }], opts), { ok: true, problems: [], warnings: [] }, path.basename(ok));
  assert.match((await preflight([{ role: "video", file: slow }], opts)).problems.join("\n"), /^slow20\.mp4: the file runs at 20\.00 fps, under 24, so it plays choppy; /);
  assert.match((await preflight([{ role: "video", file: choppy }], opts)).problems.join("\n"), /^choppy25\.mp4: 1[23]\.\d new frames a second over the 2\.\d s where it moves, under 24: /);

  const deps = { exec, bin: (/** @type {string} */ name) => (name === "ffmpeg" ? ffmpeg : ffprobe) };
  const good = await cli(["media", "check", smooth, "--steady", "0.5+2"], deps);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /^steady smooth60\.mp4 0\.5\+2 s: 1(19|20|21) frames \(\d+\.\d{2} fps\), 1(19|20|21) new$/m);
  assert.doesNotMatch(good.stderr, /warning/);
  const bad = await cli(["media", "check", choppy, "--steady", "0.5+2"], deps);
  assert.equal(bad.code, 5, "a choppy clip is refused before any card");
  assert.match(bad.stderr, /rivet: choppy25\.mp4: 1[23]\.\d new frames a second/);
  assert.match(bad.stdout, /^steady choppy25\.mp4 0\.5\+2 s: /m, "--steady still counts a refused clip");
  assert.doesNotMatch(bad.stdout, /media ok/);
  const past = await cli(["media", "check", smooth, "--steady", "2.5+2"], deps);
  assert.match(past.stderr, /runs past the video's end/);
  const choppyStretch = await steadyReport(choppy, [{ start: 0.5, secs: 2 }], { exec, ffprobe, ffmpeg });
  assert.match(choppyStretch.warnings.join("\n"), /choppy25\.mp4 0\.5\+2 s: 2\d of \d+ frames new \(\d+\.\d%\), under 95 in 100/);

  // A say --card asks for a yes on its video: with the video refused it is not sent at all (no server is reached).
  const say = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "../../scripts/say.mjs"), "--reply-to", "msg-ride-1", "--card", "--text", "New ride, OK?", "--video", choppy],
    { env: { PATH: `${path.dirname(ffmpeg)}:${path.dirname(ffprobe)}:${process.env.PATH}`, HOME: TMP, RIVET_URL: "http://127.0.0.1:9", RIVET_BRIDGE_DEV: "1", RIVET_BOARD_TOKEN: "0".repeat(64) }, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(say.status, 5, say.stderr);
  assert.match(say.stderr, /say: choppy25\.mp4: 1[23]\.\d new frames a second/);
  assert.match(say.stderr, /a --card asks the owner to OK its video, and its video was refused, so he would OK what he cannot see; nothing was sent\. Re-record it at 24 or more new frames a second/);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
