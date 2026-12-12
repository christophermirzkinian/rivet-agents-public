import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { withoutRivetTokens } from "../config.mjs";
import { shapeText } from "../redact-cut.mjs";
import { repoAllowlist } from "../../../src/shared/repos.ts";
import { clip } from "./common.mjs";

// A PR's ticket, read from its body, so every ticket carries its plan, progress, stills, description and solution: its
// problem, plan and outcome sections, its stills, and how many self-review rounds its evidence comments hold. Text goes through the same redaction as the PR's title.

const PROBLEM = /^(problem|why|ask|context|cause)$/;
const PLAN = /^(plan|what changes|what|change|changes|fix|solution)$/;
const OUTCOME = /^(outcome|result)$/;
/** Sections whose text is never the problem's first paragraph. */
const NOT_PROBLEM = /^(stills?|screenshots?|tests?|checkpoint|context checkpoint|review|[a-z]+ update|evidence|sweep|deviations|noted, not fixed|not in this pr|known limits|coordination|threat model)\b/;
/** Lines that only route the PR: its tier, the ask it is for, what it follows. */
const ROUTING = /^(tier:|ask a-\d|refs\b|follows\b|for #\d|closes #\d|fixes #\d|part of\b)/i;
/**
 * A closed HTML comment within a line, as GitHub hides it, or a backtick code span, which shows one as written: a run
 * of backticks to the next run of as many.
 */
const INLINE_COMMENT = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|<!--[\s\S]*?-->/g;

export const PROBLEM_MAX = 300;
export const LEAD_MAX = 300;
export const POINT_MAX = 200;
export const POINTS_MAX = 4;
export const OUTCOME_MAX = 300;
export const IMAGES_MAX = 6;
export const IMAGE_BYTES_MAX = 5 * 1024 * 1024;
const IMAGE_CACHE_MAX = 500;

/**
 * A changed path a screen shows, so its pictures are part of the ticket: anything under a client, web, app-ui, banner,
 * site or play folder, a style sheet or page, or an image or model file. A PR with more changed files than the read
 * lists (VISUAL_FILES_READ) is counted visual, as its unread paths may be.
 */
const VISUAL_PATH = /(^|\/)(client[\w-]*|web|app-ui|banner[\w-]*|site|play)\/|\.(css|scss|html)$|\.(png|jpe?g|webp|gif|svg|glb|gltf)$/i;
export const VISUAL_FILES_READ = 100;
/** Who may post a review round's evidence: the PR's author or the repo's owner or members. */
const REVIEWERS = new Set(["OWNER", "MEMBER"]);

/** @param {string} text */
const plain = (text) =>
  text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** @param {string} text @param {number} max */
const shaped = (text, max) => clip(shapeText(plain(text), max), max);

/**
 * The code fence open after `line`, as CommonMark reads one: a run of three or more backticks or tildes after up to
 * three spaces opens it (a backtick run's info string holds no backtick), and only a run of the same character at least
 * as long, with nothing after it but spaces or tabs, closes it.
 * @param {{ char: string, size: number } | null} open @param {string} line
 * @returns {{ char: string, size: number } | null}
 */
export function fenceAfter(open, line) {
  if (open) {
    const run = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
    return run && run[0] === open.char && run.length >= open.size ? null : open;
  }
  const m = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
  return m && !(m[1][0] === "`" && m[2].includes("`")) ? { char: m[1][0], size: m[1].length } : null;
}

/** @param {string | null} key */
const ticketKey = (key) => key !== null && (PROBLEM.test(key) || PLAN.test(key) || OUTCOME.test(key));

/**
 * The body as sections: each heading's key (lower case, no trailing colon or bracket note) and its lines; the lines
 * before the first heading are the preamble (key null).
 * @param {string} body
 */
function sections(body) {
  /** @type {{ key: string | null, level: number, lines: string[] }[]} */
  const out = [{ key: null, level: 0, lines: [] }];
  /** @type {{ char: string, size: number } | null} */
  let fence = null;
  for (const line of body.split(/\r?\n/)) {
    const next = fenceAfter(fence, line);
    if (next !== fence) {
      fence = next;
      out.at(-1)?.lines.push("");
      continue;
    }
    if (fence) continue;
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    const parent = out.at(-1);
    const key = heading ? plain(heading[2]).toLowerCase().replace(/\s*\(.*$/, "").replace(/[:.]$/, "").trim() : null;
    // A deeper heading under a ticket section is part of it, unless it names a ticket section itself; a title
    // heading over the ticket sections holds none of them.
    if (heading && parent && ticketKey(parent.key) && heading[1].length > parent.level && !ticketKey(key)) parent.lines.push("");
    else if (heading) out.push({ key, level: heading[1].length, lines: [] });
    else parent?.lines.push(line);
  }
  return out;
}

/**
 * A section's paragraphs and its top-level bullets: a paragraph is plain lines in a row, never a table, quote or
 * bullet; a bullet's wrapped lines join it.
 * @param {string[]} lines
 */
function blocks(lines) {
  /** @type {string[]} */
  const paragraphs = [];
  /** @type {string[]} */
  const points = [];
  /** @type {string[]} */
  let para = [];
  let inPoint = false;
  const flush = () => {
    if (para.length) paragraphs.push(para.join(" "));
    para = [];
  };
  for (const line of lines) {
    const bullet = /^([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!line.trim() || /^\s*(\||>|<!--)/.test(line)) {
      flush();
      inPoint = false;
    } else if (bullet) {
      flush();
      points.push(bullet[2]);
      inPoint = true;
    } else if (/^\s+/.test(line)) {
      if (inPoint && !/^\s+([-*+]|\d+[.)])\s/.test(line)) points[points.length - 1] += ` ${line.trim()}`;
      else if (!inPoint) para.push(line.trim());
    } else {
      inPoint = false;
      para.push(line.trim());
    }
  }
  flush();
  return { paragraphs, points };
}

/** @param {string} text */
const routing = (text) => ROUTING.test(text.trim());

/**
 * The body without the HTML comments GitHub hides, so the template's guidance is no ticket text: a block comment (a
 * line opening with `<!--` after up to three spaces, outside fenced code) through the line holding its `-->`, or to the
 * end when unclosed, each line kept blank; and a closed comment within a line, outside fenced code and code spans.
 * @param {string} body
 */
export function uncommented(body) {
  /** @type {string[]} */
  const out = [];
  /** @type {{ char: string, size: number } | null} */
  let fence = null;
  let comment = false;
  for (const line of body.split(/\r?\n/)) {
    if (comment) {
      if (line.includes("-->")) comment = false;
      out.push("");
    } else if (!fence && /^ {0,3}<!--/.test(line)) {
      comment = !line.includes("-->", line.indexOf("<!--") + 4);
      out.push("");
    } else {
      fence = fenceAfter(fence, line);
      out.push(fence ? line : line.replace(INLINE_COMMENT, (match) => (match.startsWith("`") ? match : "")));
    }
  }
  return out.join("\n");
}

/**
 * The image URLs a body shows, `![](url)` and `<img src>`, in order, once each.
 * @param {string} body
 */
export function bodyImages(body) {
  const urls = [...body.matchAll(/!\[[^\]]*\]\(\s*<?(https:\/\/[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<img\b[^>]*\bsrc\s*=\s*["'](https:\/\/[^"']+)["']/gi)].map((m) => m[1] ?? m[2]);
  return [...new Set(urls)].slice(0, IMAGES_MAX);
}

/**
 * The review rounds a PR's comments hold: comments by its author or the repo's owner or members whose first line is a
 * `Self-review (` header, one per distinct `Reviewed head:` commit.
 * @param {readonly { body?: unknown, association?: unknown, login?: unknown }[]} comments
 * @param {string} [author]
 */
export function reviewRounds(comments, author) {
  const heads = new Set();
  for (const one of comments) {
    if (typeof one?.body !== "string" || !/^Self-review \(/.test(one.body.trimStart())) continue;
    if (!REVIEWERS.has(String(one.association)) && !(author && one.login === author)) continue;
    const head = /^\s*Reviewed head:\s*`?([0-9a-f]{7,40})`?/im.exec(one.body)?.[1];
    if (head) heads.add(head.slice(0, 7));
  }
  return heads.size;
}

/**
 * A PR's ticket from its body, its comments and its changed paths. Each field is left out when the body has none of it.
 * @param {unknown} body
 * @param {readonly { body?: unknown, association?: unknown, login?: unknown }[]} [comments]
 * @param {readonly string[]} [files] its changed paths
 * @param {{ author?: string, changedFiles?: number }} [more] its author's login and how many files it changes
 * @returns {{ problem?: string, plan?: { lead: string, points: string[] }, outcome?: string, summary?: string, imageUrls?: string[], rounds?: number, visual?: true }}
 */
export function prTicket(body, comments = [], files = [], more = {}) {
  const text = typeof body === "string" ? uncommented(body) : "";
  const parts = sections(text);
  const first = (/** @type {RegExp} */ re) => parts.find((part) => part.key !== null && re.test(part.key));
  /** @type {ReturnType<typeof prTicket>} */
  const out = {};

  const problemPart = first(PROBLEM);
  const problemText = problemPart
    ? (() => {
        const { paragraphs, points } = blocks(problemPart.lines);
        return [...paragraphs.filter((one) => !routing(one)), ...points].slice(0, 3).join(" ");
      })()
    : parts
        .filter((part) => part.key === null || !(PLAN.test(part.key) || OUTCOME.test(part.key) || NOT_PROBLEM.test(part.key)))
        .flatMap((part) => blocks(part.lines).paragraphs)
        .find((one) => !routing(one) && plain(one));
  const problem = problemText ? shaped(problemText, PROBLEM_MAX) : "";
  if (problem) out.problem = problem;

  const planPart = first(PLAN);
  if (planPart) {
    const { paragraphs, points } = blocks(planPart.lines);
    const kept = points.map((one) => shaped(one, POINT_MAX)).filter(Boolean);
    const lead = paragraphs.map((one) => shaped(one, LEAD_MAX)).find(Boolean) ?? kept.shift();
    if (lead) out.plan = { lead, points: kept.slice(0, POINTS_MAX) };
  }

  const outcomePart = first(OUTCOME);
  if (outcomePart) {
    const { paragraphs, points } = blocks(outcomePart.lines);
    const said = shaped([...paragraphs, ...points].slice(0, 3).join(" "), OUTCOME_MAX);
    if (said) out.outcome = said;
  }

  // What it did, for an Outcome once merged with no Outcome section: its first paragraph, else its plan's lead.
  const opening = parts[0] ? blocks(parts[0].lines).paragraphs.find((one) => !routing(one) && plain(one)) : undefined;
  const summary = opening ? shaped(opening, OUTCOME_MAX) : out.plan?.lead;
  if (summary) out.summary = summary;

  const images = bodyImages(text);
  if (images.length) out.imageUrls = images;
  const rounds = reviewRounds(comments, more.author);
  if (rounds) out.rounds = rounds;
  if ((more.changedFiles ?? 0) > VISUAL_FILES_READ || files.some((path) => VISUAL_PATH.test(path))) out.visual = true;
  return out;
}

/**
 * A release asset's repo, tag and name from its download URL, in a repo Rivet reads; null for any other URL (a
 * user-attachments link needs a browser's sign-in, so it is not fetched).
 * @param {string} url
 */
export function releaseAsset(url) {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([^/?#]+)\/([^/?#]+)$/.exec(url);
  if (!m) return null;
  const repo = repoAllowlist().find((one) => one.toLowerCase() === m[1].toLowerCase());
  const tag = decoded(m[2]);
  const name = decoded(m[3]);
  // The key names the asset however its URL was written, so one asset is fetched once.
  return repo && tag && name ? { repo, tag, name, key: `${repo.toLowerCase()}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}` } : null;
}

/** A URL part decoded once; null when it is not valid percent-encoding. @param {string} part */
function decoded(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** A short digest that names a URL in the log without its words. @param {string} url */
const urlTag = (url) => createHash("sha256").update(url).digest("hex").slice(0, 10);

/** @param {Buffer} bytes */
function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return null;
}

/**
 * Puts each PR's stills in Rivet's media store, as card media gets there (PUT /api/bridge/media/<sha256>, the board
 * token), and swaps the ticket's URLs for the refs. Each asset is fetched once, by the id of the asset the release
 * lists (the repo is private) once its listed size is read; one that is no PNG or JPEG, or is over 5 MB, is remembered as
 * having none (an empty sha256) for RECHECK_MS, so a later upload under its name shows; a failed fetch is tried again next
 * pass. A remembered still is checked to be in the store again every RECHECK_MS, and fetched again when it is gone. Best effort: nothing here throws, so the snapshot still goes.
 * @param {{ number?: number, ticket?: ReturnType<typeof prTicket> & { images?: { sha256: string, type: string }[] } }[]} prs
 * @param {{ exec: import("../config.mjs").Exec, ghBin: string, cache: Map<string, { sha256: string, type: string, checkedAt?: number } | null>,
 *   put: (sha256: string, type: string, bytes: Buffer) => Promise<void>, exists?: (sha256: string) => Promise<boolean>,
 *   now?: () => number, log?: (event: string, data?: object) => void, download?: typeof readAsset }} deps
 */
export async function prImages(prs, { exec, ghBin, cache, put, exists, now = Date.now, log = () => {}, download = readAsset }) {
  for (const pr of prs) {
    try {
      const urls = pr.ticket?.imageUrls;
      if (!pr.ticket || !urls) continue;
      delete pr.ticket.imageUrls;
      /** @type {{ sha256: string, type: string }[]} */
      const refs = [];
      for (const url of urls) {
        const ref = await stillOf(url, pr.number, { exec, ghBin, cache, put, exists, now, log, download });
        if (ref && !refs.some((one) => one.sha256 === ref.sha256)) refs.push(ref);
      }
      if (refs.length) pr.ticket.images = refs;
    } catch (err) {
      if (pr.ticket) delete pr.ticket.imageUrls;
      log("ops-pr-still-failed", { pr: pr.number, error: err instanceof Error ? err.message.slice(0, 120) : "error" });
    }
  }
}

const RECHECK_MS = 10 * 60_000;

/**
 * One still's ref, from the cache or fetched; null when it has none, or could not be read this pass.
 * @param {string} url @param {number | undefined} pr
 * @param {{ exec: import("../config.mjs").Exec, ghBin: string, cache: Map<string, { sha256: string, type: string, checkedAt?: number } | null>,
 *   put: (sha256: string, type: string, bytes: Buffer) => Promise<void>, exists?: (sha256: string) => Promise<boolean>,
 *   now: () => number, log: (event: string, data?: object) => void, download: typeof readAsset }} deps
 */
async function stillOf(url, pr, { exec, ghBin, cache, put, exists, now, log, download }) {
  const asset = releaseAsset(url);
  if (!asset) return null;
  const held = cache.get(asset.key);
  if (held && !held.sha256) {
    if (now() - (held.checkedAt ?? 0) >= RECHECK_MS) cache.delete(asset.key);
  } else if (held && exists && now() - (held.checkedAt ?? 0) >= RECHECK_MS) {
    const there = await exists(held.sha256).catch(() => true);
    if (there) held.checkedAt = now();
    else cache.delete(asset.key);
  }
  if (!cache.has(asset.key)) {
    const got = await fetchImage(asset, pr, { exec, ghBin, put, log, download });
    if (cache.size >= IMAGE_CACHE_MAX) cache.delete(/** @type {string} */ (cache.keys().next().value));
    if (got !== undefined) cache.set(asset.key, { ...(got ?? { sha256: "", type: "" }), checkedAt: now() });
  }
  const ref = cache.get(asset.key);
  return ref?.sha256 ? { sha256: ref.sha256, type: ref.type } : null;
}

/**
 * A release asset's bytes by its id, through `gh api`; null once they pass `max`, when the download is stopped, so
 * no more than `max` and one chunk is ever held.
 * @param {string} ghBin @param {string} repo @param {number} id @param {{ max?: number, timeout?: number }} [opts]
 * @returns {Promise<Buffer | null>}
 */
export function readAsset(ghBin, repo, id, { max = IMAGE_BYTES_MAX, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ghBin, ["api", `repos/${repo}/releases/assets/${id}`, "-H", "Accept: application/octet-stream"], {
      env: withoutRivetTokens(process.env),
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
      windowsHide: true,
    });
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let over = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("asset download timed out"));
    }, timeout);
    // The error listener first: a spawn refused for too many open files (EMFILE/ENFILE) has no stdout, and its error
    // rejects here, never an uncaught one that ends the bridge.
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdout?.on("data", (/** @type {Buffer} */ chunk) => {
      if (over) return;
      size += chunk.length;
      if (size <= max) return void chunks.push(chunk);
      over = true;
      chunks.length = 0;
      child.kill("SIGKILL");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (over) resolve(null);
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`asset download exited ${code}`));
    });
  });
}

/**
 * @param {{ repo: string, tag: string, name: string, key: string }} asset @param {number | undefined} pr
 * @param {{ exec: import("../config.mjs").Exec, ghBin: string, put: (sha256: string, type: string, bytes: Buffer) => Promise<void>, log: (event: string, data?: object) => void,
 *   download: typeof readAsset }} deps
 */
async function fetchImage(asset, pr, { exec, ghBin, put, log, download }) {
  try {
    // Its size from the release first, so a big asset is never downloaded, and the download by that asset's id.
    const release = JSON.parse((await exec(ghBin, ["api", `repos/${asset.repo}/releases/tags/${encodeURIComponent(asset.tag)}`], { timeout: 30_000 })).stdout);
    const listed = Array.isArray(release?.assets) ? release.assets.find((/** @type {any} */ one) => one?.name === asset.name) : undefined;
    if (!listed || !Number.isInteger(listed.id) || !Number.isInteger(listed.size) || listed.size > IMAGE_BYTES_MAX) return null;
    const bytes = await download(ghBin, asset.repo, listed.id);
    if (!bytes || bytes.length > IMAGE_BYTES_MAX) return null;
    const type = imageType(bytes);
    if (!type) return null;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await put(sha256, type, bytes);
    return { sha256, type };
  } catch (err) {
    const said = err instanceof Error ? err.message.split(asset.name).join("[asset]").split(asset.tag).join("[tag]").slice(0, 120) : "error";
    log("ops-pr-still-failed", { pr, still: urlTag(asset.key), error: said });
    return undefined;
  }
}
