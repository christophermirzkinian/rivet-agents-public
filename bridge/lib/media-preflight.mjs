import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_MEDIA_BYTES } from "./board-client.mjs";
import { paddedEdge, SIDE } from "./clip-check.mjs";

// The checks a card's videos and stills pass before anything is uploaded, so media
// the owner would reject (a clip a phone cannot play, a blank first frame, a page in
// the corner of grey padding, before and after at different sizes) goes back to the
// chat that made it and never reaches a card.

/**
 * A frame whose luma standard deviation (0-255, read at SIDE × SIDE) is below this is
 * one flat colour. Measured over 113 clips and stills: the one blank first frame read 0.00,
 * every frame with a page on it 15 or more.
 */
export const BLANK_SD = 3;
/** Phones play 8-bit 4:2:0; yuvj420p is the same layout at full range. */
const PIXEL_FORMATS = ["yuv420p", "yuvj420p"];
/** ffprobe format names for a single png or jpg image. */
const STILL_FORMATS = ["png_pipe", "jpeg_pipe", "image2"];
const MIN_SECONDS = 0.5;
/** The frame rate a clip for the owner runs at or above (AGENTS.md: the worker `video` job writes 25). */
export const MIN_FPS = 24;
/** Over a stretch where the scene moves steadily, at least this share of frames are new (AGENTS.md). */
export const MIN_NEW = 0.95;
/** A steady stretch is a second or more (AGENTS.md). */
export const MIN_STRETCH_SECONDS = 1;
const MAX_DPR = 4;
const VIDEO_RE = /\.(mp4|webm)$/i;
const STILL_RE = /\.(png|jpe?g)$/i;

/**
 * @typedef {{ role: "before" | "after" | "poster" | "still" | "video", file: string }} MediaFile
 * @typedef {{ width: number, height: number }} Viewport
 * @typedef {{ exec: import("./config.mjs").Exec, ffprobe?: string, ffmpeg?: string, viewport?: Viewport,
 *   allowWebm?: boolean, skipCorner?: boolean, tmpdir?: string, maxStill?: number }} PreflightOptions
 */

/**
 * "390x844" as a viewport; null when it is not two whole numbers from 1 to 10000.
 * @param {string} text
 * @returns {Viewport | null}
 */
export function parseViewport(text) {
  const m = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/.exec(text);
  if (!m || Number(m[1]) > 10_000 || Number(m[2]) > 10_000) return null;
  return { width: Number(m[1]), height: Number(m[2]) };
}

/**
 * The luma standard deviation of a SIDE × SIDE rgb24 frame.
 * @param {Buffer} rgb
 */
export function frameSpread(rgb) {
  const n = rgb.length / 3;
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < n; i++) {
    const y = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
    sum += y;
    squares += y * y;
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, squares / n - mean * mean));
}

/** @param {Buffer} rgb */
export function blankFrame(rgb) {
  return frameSpread(rgb) < BLANK_SD;
}

/**
 * An rgba frame laid over one grey level, as rgb24.
 * @param {Buffer} rgba
 * @param {number} bg 0 black to 255 white
 */
export function composite(rgba, bg) {
  const n = rgba.length / 4;
  const rgb = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round(rgba[i * 4 + c] * a + bg * (1 - a));
  }
  return rgb;
}

/**
 * Blank whatever the card shows behind it: over black and over white alike, so hidden
 * colour under full transparency does not count and an opaque shape on clear does.
 * @param {Buffer} rgba
 */
export function blankImage(rgba) {
  return blankFrame(composite(rgba, 0)) && blankFrame(composite(rgba, 255));
}

/** The width a still or first frame is read at for a thick coloured edge: about a phone's CSS width. */
export const EDGE_WIDTH = 400;
const STRIPE_MIN = 3;
const STRIPE_MAX = 10;
const STRIPE_TALL = 40;
/** Plain pixels beside a stripe on its box's side. */
const STRIPE_INSIDE = 6;
/** How far a stripe's pixels may stray from its first, per channel. */
const STRIPE_SPREAD = 30;

/** @param {Buffer} rgb @param {number} i the pixel's index */
function saturated(rgb, i) {
  const r = rgb[i * 3];
  const g = rgb[i * 3 + 1];
  const b = rgb[i * 3 + 2];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max / 255 > 0.3 && (max - min) / max > 0.4;
}

/** @param {Buffer} rgb @param {number} i @param {number} j */
function near(rgb, i, j) {
  for (let c = 0; c < 3; c++) if (Math.abs(rgb[i * 3 + c] - rgb[j * 3 + c]) > STRIPE_SPREAD) return false;
  return true;
}

/**
 * A heuristic for the thick coloured line on one side of a box (a border-left or border-right accent): a vertical stripe STRIPE_MIN to STRIPE_MAX px thick of one saturated colour (HSV s > 0.4, v > 0.3), at
 * least STRIPE_TALL px tall, with a plain pixel on each side and a plain run beside it on the box's side. Vertical
 * only: a top or bottom rule is not read, and a wide coloured button or a 1px line does not count.
 * @param {Buffer} rgb rgb24, `width` × `height`
 * @param {number} width
 * @param {number} height
 */
export function edgeStripe(rgb, width, height) {
  const run = new Int32Array(width);
  const thick = new Int32Array(width);
  const first = new Int32Array(width).fill(-1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const seen = new Uint8Array(width);
    for (let x = 1; x < width - 1; x++) {
      const at = row + x;
      if (!saturated(rgb, at) || saturated(rgb, at - 1)) continue;
      let t = 1;
      while (x + t < width && t <= STRIPE_MAX && saturated(rgb, at + t) && near(rgb, at, at + t)) t++;
      if (t < STRIPE_MIN || t > STRIPE_MAX || x + t >= width || saturated(rgb, at + t)) continue;
      const plain = (/** @type {number} */ from, /** @type {number} */ step) => {
        for (let k = 0; k < STRIPE_INSIDE; k++) {
          const px = from + k * step;
          if (px < 0 || px >= width || saturated(rgb, row + px)) return false;
        }
        return true;
      };
      if (!plain(x + t, 1) && !plain(x - 1, -1)) continue;
      // The same stripe as the row above: its start, its thickness give or take a pixel, its colour.
      const same = run[x] > 0 && Math.abs(thick[x] - t) <= 1 && near(rgb, first[x], at);
      run[x] = same ? run[x] + 1 : 1;
      thick[x] = t;
      if (!same) first[x] = at;
      seen[x] = 1;
      if (run[x] >= STRIPE_TALL) return true;
    }
    for (let x = 0; x < width; x++) if (!seen[x]) run[x] = 0;
  }
  return false;
}

/**
 * The size a player shows: the coded size turned by the stream's rotation, or for a jpg by its EXIF orientation,
 * which FFmpeg puts on the first frame rather than the stream.
 * @param {any} stream an ffprobe stream with side_data_list and tags
 * @param {any} [frame] the first ffprobe frame, with its side_data_list
 */
export function displayedSize(stream, frame) {
  const width = Number(stream?.width);
  const height = Number(stream?.height);
  /** @param {any} owner */
  const turn = (owner) => (Array.isArray(owner?.side_data_list) ? owner.side_data_list.find((/** @type {any} */ s) => s?.rotation !== undefined)?.rotation : undefined);
  const rotation = Number(turn(stream) ?? stream?.tags?.rotate ?? turn(frame) ?? 0);
  return Math.abs(rotation) % 180 === 90 ? { width: height, height: width } : { width, height };
}

/**
 * An ffprobe rate such as "30000/1001" or "25/1" in frames a second; null when it is not one ("0/0").
 * @param {unknown} text
 */
export function parseRate(text) {
  const m = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(String(text ?? ""));
  if (!m) return null;
  const rate = Number(m[1]) / (m[2] === undefined ? 1 : Number(m[2]));
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * "START+SECS" in seconds, e.g. "2.5+3"; null unless START is 0 or more and SECS at least MIN_STRETCH_SECONDS.
 * @param {string} text
 * @returns {{ start: number, secs: number } | null}
 */
export function parseStretch(text) {
  const m = /^(\d{1,5}(?:\.\d{1,3})?)\+(\d{1,5}(?:\.\d{1,3})?)$/.exec(text);
  if (!m) return null;
  const start = Number(m[1]);
  const secs = Number(m[2]);
  return secs >= MIN_STRETCH_SECONDS ? { start, secs } : null;
}

/**
 * Counts one stretch of a clip the way AGENTS.md does: every frame (`showinfo`) and the new ones
 * (`mpdecimate,showinfo`, which drops a frame that repeats the one before it).
 * @param {string} file
 * @param {{ start: number, secs: number }} stretch
 * @param {{ exec: import("./config.mjs").Exec, ffmpeg: string }} opts
 * @returns {Promise<{ frames: number, fresh: number }>}
 */
export async function countStretch(file, { start, secs }, { exec, ffmpeg }) {
  /** @param {string} filter */
  const count = async (filter) => {
    const { stderr } = await exec(
      ffmpeg,
      ["-hide_banner", "-nostats", "-nostdin", "-ss", String(start), "-t", String(secs), "-i", file, "-map", "0:v:0", "-vf", filter, "-f", "null", "-"],
      { timeout: 300_000, maxBuffer: 256 * 1024 * 1024 },
    );
    // Only showinfo's own frame lines: the input dump above them can carry a tag holding any text.
    return (String(stderr).match(SHOWINFO_FRAME) ?? []).length;
  };
  return { frames: await count("showinfo"), fresh: await count("mpdecimate,showinfo") };
}

/** One frame line of the showinfo filter: `[Parsed_showinfo_1 @ 0x…] n:   0 pts: … pts_time:0 …`. */
const SHOWINFO_FRAME = /^\[Parsed_showinfo_\d+ @ [^\]\n]+\] n: *\d+ .*pts_time:/gm;

/**
 * Counts each given stretch of one clip and says what the counts mean: a line per stretch with both counts, and the
 * warnings (a short stretch, one past the video's end, one ffmpeg could not count). Never a refusal.
 * @param {string} file
 * @param {{ start: number, secs: number }[]} stretches
 * @param {{ exec: import("./config.mjs").Exec, ffprobe: string, ffmpeg: string }} opts
 * @returns {Promise<{ lines: string[], warnings: string[] }>}
 */
export async function steadyReport(file, stretches, { exec, ffprobe, ffmpeg }) {
  const name = path.basename(file);
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const warnings = [];
  // The video stream's own length: the container's can run on with a longer audio track.
  const length = await exec(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration:format=duration", "-of", "json", file], { timeout: 30_000 }).then(
    (r) => {
      const probe = JSON.parse(r.stdout);
      const stream = Number(probe?.streams?.[0]?.duration);
      return Number.isFinite(stream) && stream > 0 ? stream : Number(probe?.format?.duration);
    },
    () => NaN,
  );
  for (const stretch of stretches) {
    const at = `${name} ${stretch.start}+${stretch.secs} s`;
    if (Number.isFinite(length) && stretch.start + stretch.secs > length + 0.05) {
      warnings.push(`${at} runs past the video's end (${length} s); not counted`);
      continue;
    }
    let counts;
    try {
      counts = await countStretch(file, stretch, { exec, ffmpeg });
    } catch (err) {
      warnings.push(`${at}: ffmpeg could not count it (${String(/** @type {any} */ (err)?.message ?? "failed").slice(0, 200)})`);
      continue;
    }
    lines.push(`steady ${at}: ${counts.frames} frames (${(counts.frames / stretch.secs).toFixed(2)} fps), ${counts.fresh} new`);
    const warning = stretchWarning(name, stretch, counts);
    if (warning) warnings.push(warning);
  }
  return { lines, warnings };
}

/**
 * What a stretch's counts say: a warning when the stretch runs under MIN_FPS or keeps fewer than MIN_NEW new frames,
 * else null. Only ever a warning: slow, low-contrast motion can fall under mpdecimate's thresholds and count short.
 * @param {string} name
 * @param {{ start: number, secs: number }} stretch
 * @param {{ frames: number, fresh: number }} counts
 */
export function stretchWarning(name, { start, secs }, { frames, fresh }) {
  const at = `${name} ${start}+${secs} s`;
  if (frames === 0) return `${at}: no frames in that stretch; is it inside the clip?`;
  const short = [];
  // A stretch holds a whole number of frames, so one frame short of MIN_FPS × SECS is rounding, not a low rate.
  // 24000/1001 (23.976) counts as 24, as in the file-rate check; one frame of rounding is not short either.
  if (frames + 1 < (MIN_FPS / 1.001) * secs) short.push(`${(frames / secs).toFixed(2)} fps, under ${MIN_FPS}`);
  if (fresh / frames < MIN_NEW) short.push(`${fresh} of ${frames} frames new (${((fresh / frames) * 100).toFixed(1)}%), under ${Math.round(MIN_NEW * 100)} in 100`);
  if (!short.length) return null;
  return `${at}: ${short.join("; ")}; looks choppy (or a hold or slow motion mpdecimate cannot see): watch it, re-record once, and if still short send the monitor both counts`;
}

// Real motion: a video for the owner shows at least 24 new frames a second. A capture that
// repeats frames (Playwright recordVideo under load) runs at 25-30 fps in the file and far fewer on screen. Each
// frame is compared with the one before, in grey at MOTION_WIDTH: it is new when at least MOTION_NEW of its pixels
// moved more than MOTION_LEVEL. Measured at 240 wide on a choppy Bull Rider clip (30 fps, 869 diffs):
// a repeated frame changed 0 to ~40 pixels (h264 noise), a new one hundreds to all of them; its moving stretches
// read 12 to 16 new frames a second for every threshold from 0.01% to 0.1% and gaps from 0.2 to 0.34 s. A
// fixed-timestep 60 fps clip read 60.0.
/** Frames are compared at this width, in grey. */
export const MOTION_WIDTH = 240;
/** A pixel changed when its grey level moved more than this (0-255) from the frame before. */
export const MOTION_LEVEL = 10;
/** A frame is new when at least this share of its pixels changed (26 at 240 x 533). */
export const MOTION_NEW = 0.0002;
/** New frames at most this many seconds apart belong to one moving stretch; a longer gap is a hold (a blink twice a second is two). */
export const MOTION_GAP = 0.45;
/**
 * Inside a stretch, a gap over this is a pause in the picture (a card lands, then the next slides), left out of the
 * count while the pauses take up at most MOTION_PAUSE_SHARE of the moving time. Past that they are the capture's own
 * stalls (a freeze every half second under load, or a slideshow) and every gap counts.
 */
export const MOTION_PAUSE = 0.15;
/** The most of the moving time pauses may take up and still be left out of the count. */
export const MOTION_PAUSE_SHARE = 0.25;

/** How to make a clip that plays smoothly, in every frame-rate refusal. */
export const SMOOTH_FIX =
  "record fixed-timestep frames (step the app clock 1/60 s per screenshot) or a CDP screencast, then encode with ffmpeg at 30 to 60 fps " +
  "(ffmpeg -framerate 60 -i frame-%05d.png -c:v libx264 -pix_fmt yuv420p clip.mp4); Playwright recordVideo alone is not enough";

/** The ffmpeg filter that prints, per frame after the first, the share of pixels that changed, as signalstats' YAVG (0-255). */
export const MOTION_FILTER =
  `scale=${MOTION_WIDTH}:-2:flags=area,format=gray,tblend=all_mode=difference,` +
  `lutyuv=y='if(gt(val,${MOTION_LEVEL}),255,0)',signalstats,metadata=print:key=lavfi.signalstats.YAVG`;

/** The metadata filter's own lines: `[Parsed_metadata_6 @ 0x…] frame:0 pts:512 pts_time:0.0333` then `… lavfi.signalstats.YAVG=12.5`. */
// A frame with no timestamp (pts:NOPTS) gives no row; colour codes, if a build forces them, are read past.
const MOTION_LINE =
  /^(?:\x1b\[[\d;]*m)*\[Parsed_metadata_\d+ @ [^\]\n]+\] ?(?:\x1b\[[\d;]*m)* ?(?:frame:\s*\d+\s+pts:\s*\S+\s+pts_time:(\S+)|lavfi\.signalstats\.YAVG=([\d.]+))/gm;
/** Motion rates this close under the home pass: pts_time prints rounded, so an exact 23.976 can read a hair under. */
const MOTION_SLACK = 1e-3;

/**
 * The frames MOTION_FILTER printed, each with its time and the share of its pixels that changed.
 * @param {string} stderr
 * @returns {{ t: number, changed: number }[]}
 */
export function parseMotion(stderr) {
  const rows = [];
  let t = NaN;
  for (const m of String(stderr).matchAll(MOTION_LINE)) {
    if (m[1] !== undefined) t = Number(m[1]);
    else if (Number.isFinite(t)) {
      rows.push({ t, changed: Number(m[2]) / 255 });
      t = NaN;
    }
  }
  return rows;
}

/**
 * New frames a second over the stretches where something moves: runs of new frames no more than MOTION_GAP apart
 * that last MIN_STRETCH_SECONDS or more. Holds, a lone change and a blink fall outside them; pauses inside a stretch
 * (gaps over MOTION_PAUSE) do too, unless they take up more than MOTION_PAUSE_SHARE of the stretches' time, as in a
 * capture that stalls again and again or shows a few frames a second, which counts whole. `seconds` is the time
 * counted. Null when nothing moves that long (a still clip).
 * @param {{ t: number, changed: number }[]} rows
 * @returns {{ rate: number, seconds: number } | null}
 */
export function motionRate(rows) {
  /** @type {number[][]} */
  const stretches = [];
  let last = NaN;
  for (const { t } of rows.filter((r) => r.changed >= MOTION_NEW)) {
    if (t - last <= MOTION_GAP + 1e-6) stretches.at(-1)?.push(t - last);
    else stretches.push([]);
    last = t;
  }
  const gaps = stretches.filter((g) => g.reduce((a, b) => a + b, 0) >= MIN_STRETCH_SECONDS - 1e-6).flat();
  if (!gaps.length) return null;
  const sum = (/** @type {number[]} */ list) => list.reduce((a, b) => a + b, 0);
  const moving = gaps.filter((g) => g <= MOTION_PAUSE + 1e-6);
  const counted = sum(gaps) - sum(moving) > MOTION_PAUSE_SHARE * sum(gaps) ? gaps : moving;
  const seconds = counted.reduce((a, b) => a + b, 0);
  return { rate: counted.length / seconds, seconds };
}

/**
 * Decodes the whole clip once and measures its real motion rate.
 * @param {string} file
 * @param {{ exec: import("./config.mjs").Exec, ffmpeg: string }} opts
 */
export async function measureMotion(file, { exec, ffmpeg }) {
  const { stderr } = await exec(ffmpeg, ["-hide_banner", "-nostats", "-nostdin", "-i", file, "-map", "0:v:0", "-vf", MOTION_FILTER, "-f", "null", "-"], {
    timeout: 300_000,
    maxBuffer: 256 * 1024 * 1024,
    env: { AV_LOG_FORCE_NOCOLOR: "1" },
  });
  const rows = parseMotion(stderr);
  // Nothing read is never a still clip: the check would be off.
  if (!rows.length) throw Object.assign(new Error("no frame lines"), { stderrFirstLine: "it printed no frame lines to count" });
  return motionRate(rows);
}

/** @param {number} w @param {number} h @param {Viewport} v */
function fitsViewport(w, h, v) {
  const k = w / v.width;
  return Number.isInteger(k) && k >= 1 && k <= MAX_DPR && h === v.height * k;
}

/** @param {Viewport} v */
function viewportSizes(v) {
  const sizes = [];
  for (let k = 1; k <= MAX_DPR; k++) sizes.push(`${v.width * k}x${v.height * k}`);
  return `${sizes.slice(0, -1).join(", ")} or ${sizes.at(-1)}`;
}

/** @param {unknown} err */
function notFound(err) {
  return /** @type {any} */ (err)?.code === "ENOENT";
}

/** @param {unknown} err */
function why(err) {
  const e = /** @type {any} */ (err);
  return String(e?.stderrFirstLine || e?.message || "failed").slice(0, 200);
}

/**
 * Checks every video and still before a card is made. Audio and PDFs are not checked here. A warning (a thick
 * coloured edge) never refuses the media. `maxStill` refuses a still longer than it on either side.
 * @param {MediaFile[]} files
 * @param {PreflightOptions} opts
 * @returns {Promise<{ ok: boolean, problems: string[], warnings: string[] }>}
 */
export async function preflight(files, opts) {
  const { ok, problems, warnings } = await checkMedia(files, opts);
  return { ok, problems, warnings };
}

/**
 * Like preflight, for a card or a message: a video refused for its frame rate alone is left out, with its reason in
 * `dropped`, and the rest is checked again and goes on without it (a choppy clip is never shown
 * and never holds up a card). A before or after left out takes the other with it: one side alone compares nothing.
 * Any other problem refuses the whole as preflight does.
 * @param {MediaFile[]} files
 * @param {PreflightOptions} opts
 * @returns {Promise<{ ok: boolean, problems: string[], warnings: string[], files: MediaFile[], dropped: string[] }>}
 */
export async function preflightDroppingChoppy(files, opts) {
  const first = await checkMedia(files, opts);
  if (first.ok || !first.choppy.length || first.problems.length !== first.choppy.length) {
    const { ok, problems, warnings } = first;
    return { ok, problems, warnings, files, dropped: [] };
  }
  const gone = new Set(first.choppy.map((c) => c.file));
  const pair = (/** @type {MediaFile} */ f) => f.role === "before" || f.role === "after";
  const dropped = first.choppy.map((c) => `left out: ${c.problem}`);
  if (files.some((f) => pair(f) && gone.has(f.file)))
    for (const f of files.filter((f) => pair(f) && !gone.has(f.file))) {
      gone.add(f.file);
      dropped.push(`left out: ${path.basename(f.file)}, as its ${f.role === "before" ? "after" : "before"} was`);
    }
  const kept = files.filter((f) => !gone.has(f.file));
  const rest = kept.length ? await checkMedia(kept, opts) : { ok: true, problems: [], warnings: [] };
  return { ok: rest.ok, problems: rest.problems, warnings: rest.warnings, files: kept, dropped };
}

/**
 * The checks behind preflight; `choppy` holds each video whose one problem is its frame rate.
 * @param {MediaFile[]} files
 * @param {PreflightOptions} opts
 * @returns {Promise<{ ok: boolean, problems: string[], warnings: string[], choppy: { file: string, problem: string }[] }>}
 */
async function checkMedia(files, { exec, ffprobe, ffmpeg, viewport, allowWebm = false, skipCorner = false, tmpdir = os.tmpdir(), maxStill }) {
  const missing = [!ffprobe && "ffprobe", !ffmpeg && "ffmpeg"].filter(Boolean);
  if (missing.length) return { ok: false, warnings: [], choppy: [], problems: [`${missing.join(" and ")} not found on PATH: media is not sent unchecked (brew install ffmpeg)`] };
  /** @type {{ file: string, problem: string }[]} */
  const choppy = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {Partial<Record<"before" | "after", { name: string, size: string }>>} */
  const sides = {};
  const dir = fs.mkdtempSync(path.join(tmpdir, "rivet-preflight-"));
  try {
    for (const [index, { role, file }] of files.entries()) {
      const name = path.basename(file);
      const start = problems.length;
      const video = VIDEO_RE.test(file);
      if (!video && !STILL_RE.test(file)) {
        problems.push(`${name}: not an mp4 video or a png or jpg still`);
        continue;
      }
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        problems.push(`${name}: file not found`);
        continue;
      }
      if (!stat.isFile() || stat.size === 0) {
        problems.push(`${name}: not a file, or empty`);
        continue;
      }
      if (stat.size > MAX_MEDIA_BYTES) problems.push(`${name}: ${(stat.size / 1024 / 1024).toFixed(1)} MB, over the 25 MB limit`);

      let probe;
      try {
        const entries = "stream=codec_name,width,height,pix_fmt,avg_frame_rate:stream_side_data=rotation:stream_tags=rotate:format=duration,format_name";
        // A still's first frame carries its EXIF orientation.
        const frames = video ? [] : ["-read_intervals", "%+#1", "-show_entries", "frame_side_data=rotation"];
        const out = await exec(/** @type {string} */ (ffprobe), ["-v", "error", "-select_streams", "v:0", "-show_entries", entries, ...frames, "-of", "json", file], { timeout: 30_000 });
        probe = JSON.parse(out.stdout);
      } catch (err) {
        if (notFound(err)) return { ok: false, warnings: [], choppy: [], problems: ["ffprobe could not run: media is not sent unchecked (brew install ffmpeg)"] };
        problems.push(`${name}: ffprobe cannot read it (${why(err)})`);
        continue;
      }
      const stream = Array.isArray(probe?.streams) ? probe.streams[0] : undefined;
      const { width, height } = displayedSize(stream, Array.isArray(probe?.frames) ? probe.frames[0] : undefined);
      if (!stream || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        problems.push(`${name}: no picture in it`);
        continue;
      }
      /** Refused for its frame rate, in the file or in real motion. */
      let slow = false;
      if (video) {
        const webm = /\.webm$/i.test(file);
        const format = String(probe.format?.format_name ?? "");
        const codec = String(stream.codec_name ?? "unknown");
        if (webm && !allowWebm) problems.push(`${name}: not H.264 mp4; a phone may not play it (re-encode to mp4, or add --allow-webm)`);
        else if (!webm && !format.split(",").includes("mp4")) problems.push(`${name}: named .mp4 but the container is ${format || "unknown"}`);
        else if (!webm && codec !== "h264") problems.push(`${name}: video codec ${codec}, not H.264; a phone may not play it (re-encode with -c:v libx264 -pix_fmt yuv420p)`);
        const pix = String(stream.pix_fmt ?? "unknown");
        if (!PIXEL_FORMATS.includes(pix)) problems.push(`${name}: pixel format ${pix}, not yuv420p; phones may not play it (re-encode with -pix_fmt yuv420p)`);
        const seconds = Number(probe.format?.duration);
        if (!(seconds > MIN_SECONDS)) problems.push(`${name}: ${Number.isFinite(seconds) ? `${seconds} s` : "no duration"}; a clip runs longer than ${MIN_SECONDS} s`);
        // The file's own rate says nothing of repeated captures: the real motion count below does.
        const rate = parseRate(stream.avg_frame_rate);
        // 24000/1001 (23.976) is film's "24p" and passes.
        if (rate !== null && rate < MIN_FPS / 1.001 - 1e-9) {
          problems.push(`${name}: the file runs at ${rate.toFixed(2)} fps, under ${MIN_FPS}, so it plays choppy; ${SMOOTH_FIX}`);
          slow = true;
        }
      } else {
        const want = /\.png$/i.test(file) ? "png" : "mjpeg";
        const codec = String(stream.codec_name ?? "unknown");
        // A single-image container: an mjpeg AVI renamed .jpg has the right codec but the server refuses it.
        const format = String(probe.format?.format_name ?? "");
        if (codec !== want) {
          problems.push(`${name}: not a ${want === "png" ? "png" : "jpg"} image inside (ffprobe reads ${codec})`);
          continue;
        }
        if (!format.split(",").some((f) => STILL_FORMATS.includes(f))) {
          problems.push(`${name}: a ${format || "unknown"} file, not a single ${want === "png" ? "png" : "jpg"} image`);
          continue;
        }
        if (maxStill && role === "still" && Math.max(width, height) > maxStill)
          problems.push(`${name}: ${width}x${height}, over ${maxStill} px on its longest side; scale it down (sips -Z ${maxStill} ${name})`);
      }
      if (viewport && !fitsViewport(width, height, viewport))
        problems.push(`${name}: ${width}x${height} is not the ${viewport.width}x${viewport.height} viewport at DPR 1 to ${MAX_DPR}; expected ${viewportSizes(viewport)}`);
      if (role === "before" || role === "after") sides[role] = { name, size: `${width}x${height}` };

      const raw = path.join(dir, `frame-${index}.rgba`);
      try {
        await exec(
          /** @type {string} */ (ffmpeg),
          ["-v", "error", "-nostdin", "-i", file, "-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${SIDE}:${SIDE}:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgba", "-y", raw],
          { timeout: 60_000 },
        );
      } catch (err) {
        if (notFound(err)) return { ok: false, warnings: [], choppy: [], problems: ["ffmpeg could not run: media is not sent unchecked (brew install ffmpeg)"] };
      }
      const frame = fs.existsSync(raw) ? fs.readFileSync(raw) : null;
      if (!frame || frame.length !== SIDE * SIDE * 4) {
        problems.push(`${name}: ffmpeg cannot decode its ${video ? "first frame" : "image"}`);
        continue;
      }
      const edge = video && !skipCorner ? paddedEdge(composite(frame, 0)) : null;
      if (edge)
        problems.push(
          `${name}: the page sits in the top-left corner, with grey padding along the ${edge} edge; record with recordVideo.size equal to the viewport ` +
            "(or add --skip-corner-check if that grey is the page itself)",
        );
      else if (blankImage(frame))
        problems.push(video ? `${name}: the first frame is blank (one flat colour); start the clip after the page has painted` : `${name}: the image is blank (one flat colour)`);

      // Only ever a warning, so a frame that will not decode at this size is skipped.
      const wide = path.join(dir, `edge-${index}.rgb`);
      try {
        await exec(
          /** @type {string} */ (ffmpeg),
          ["-v", "error", "-nostdin", "-i", file, "-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${EDGE_WIDTH}:-2`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-y", wide],
          { timeout: 60_000 },
        );
        const rgb = fs.readFileSync(wide);
        const rows = rgb.length / (EDGE_WIDTH * 3);
        if (Number.isInteger(rows) && rows > 0 && edgeStripe(rgb, EDGE_WIDTH, rows))
          warnings.push(`${name}: looks like a thick coloured line on one edge of a box; check the still`);
      } catch {}

      // Already refused for its file rate: no second decode.
      if (video && !slow) {
        try {
          const motion = await measureMotion(file, { exec, ffmpeg: /** @type {string} */ (ffmpeg) });
          if (motion && motion.rate < MIN_FPS / 1.001 - MOTION_SLACK) {
            problems.push(
              `${name}: ${motion.rate.toFixed(1)} new frames a second over the ${motion.seconds.toFixed(1)} s where it moves, under ${MIN_FPS}: ` +
                `the capture repeats frames, so it plays choppy; ${SMOOTH_FIX}`,
            );
            slow = true;
          }
        } catch (err) {
          if (notFound(err)) return { ok: false, warnings: [], choppy: [], problems: ["ffmpeg could not run: media is not sent unchecked (brew install ffmpeg)"] };
          problems.push(`${name}: ffmpeg cannot count its new frames (${why(err)})`);
        }
      }
      if (slow && problems.length === start + 1) choppy.push({ file, problem: /** @type {string} */ (problems[start]) });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (sides.before && sides.after && sides.before.size !== sides.after.size)
    problems.push(`before ${sides.before.name} is ${sides.before.size} but after ${sides.after.name} is ${sides.after.size}; record both at the same size`);
  return { ok: problems.length === 0, problems, warnings, choppy };
}
