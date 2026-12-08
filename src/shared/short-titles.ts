import { z } from "zod";

import { saysUnsaid, unsay } from "./unsaid-words.js";

// Short row titles. The home rows and the desk bubbles show an ask's or a chat's short title,
// "App or area: what", which the bridge's Haiku pass writes (bridge/lib/row-titler.mjs). Your own words stay on the ask,
// one tap away; until Haiku has named a row, or when it cannot, the row reads a trimmed first clause, never a blank.

/** A short title runs to this many characters at most. */
export const MAX_SHORT_TITLE = 32;
/** What the titler is given of a row's words. */
export const MAX_SHORT_SOURCE = 600;
/** The bridge takes at most this many rows a pass. */
export const SHORT_PENDING_MAX = 20;
/** A merge or ship this recent is the floor's news, and wears a short title. */
export const NEWS_MS = 12 * 3_600_000;
/** The server's key for a row's words: a SHA-256 in hex. */
export const SHORT_HASH_PATTERN = /^[0-9a-f]{64}$/;

// One line: no C0, DEL, C1 or bidi controls.
const ONE_LINE = /^[^\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/;

// Copy a row may never show: the words in unsaid-words.ts, such as "live", which reads as a broadcast.

/** A title that fits on a row: one line, short, and none of the copy a row may never show. */
export function isShowable(title: string): boolean {
  return title.length > 0 && title.length <= MAX_SHORT_TITLE && ONE_LINE.test(title) && !saysUnsaid(title);
}

/** The bridge's answer for one row: its title, or null when Haiku could not name it (the row keeps its fallback). */
export const shortTitleAnswerSchema = z
  .object({ title: z.string().trim().min(1).max(MAX_SHORT_TITLE).regex(ONE_LINE, "title is one line").refine(isShowable, "title is not showable").nullable() })
  .strict();

/** One row the bridge is asked to name. */
export interface PendingShortTitle {
  hash: string;
  text: string;
}

const URL_RE = /\bhttps?:\/\/\S+/gi;

/** `text` cut to `max` at a word, with an ellipsis when cut. */
export function cutAtWord(text: string, max = MAX_SHORT_TITLE): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,:;·–—-]+$/, "")}…`;
}

/**
 * The title a row wears until Haiku names it: the words' first clause (to the first full stop, question mark, semicolon,
 * dash or line break), links left out, cut at a word. Never blank: words that are only a link read as the link's host.
 */
export function fallbackTitle(words: string, max = MAX_SHORT_TITLE): string {
  const kept = words.replace(/\r/g, "");
  // Links come out before the words do: a word dropped from a link would leave half a link ("https:// .local/x") standing.
  const noLinks = unsayChunks(kept.replace(URL_RE, " "), " ").replace(/[^\S\n]+/g, " ").trim();
  const clauses = noLinks.split(/(?<=[^\d])[.?!;](?=\s|$)|\n|\s[–—-]\s/).map((one) => one.trim().replace(/[\s,:;]+$/, ""));
  const host = /\bhttps?:\/\/([^/\s?#]+)/i.exec(kept)?.[1];
  // A host with a dropped word in it would show half a host (".local"): the row reads "Untitled" instead.
  const last = host ? (saysUnsaid(host) ? [] : [host]) : [unsayChunks(kept, " ").trim()];
  // The first clause with something to read, else the words, the link's host or the text.
  for (const one of [...clauses, noLinks, ...last]) {
    // A cut can leave a word standing alone ("…-livestream" cut to "…-live…"): drop it once more.
    const shown = one && unsayChunks(cutAtWord(one, max), "").replace(/\s+/g, " ").replace(/^[\s,:;·–—-]+|[\s,:;·–—-]+$/g, "").trim();
    if (shown && READABLE.test(shown.replace(HIDDEN, ""))) return shown;
  }
  return "Untitled";
}

// A letter, a digit or a symbol a reader sees (not "+" or "→" alone, not a hidden character, a Hangul filler or a blank
// braille cell).
const READABLE = /[\p{L}\p{N}\p{So}]/u;
const HIDDEN = new RegExp(`[\\p{Cf}\\p{Default_Ignorable_Code_Point}${String.fromCodePoint(0x2800)}]`, "gu");
// Where unsayChunks marks a dropped word: a character no row title holds (it is taken out of the text first).
const DROPPED = String.fromCharCode(0);
const DROPPED_CHUNK = new RegExp(`\\S*${DROPPED}\\S*`, "g");
// A dropped word that is part of a host or an address: joined to a dot or an at sign, or before a port.
const HOST_LIKE = new RegExp(`[.@]${DROPPED}|${DROPPED}(?:[.@]|:\\d)`);

/**
 * unsay, and a dropped word's whole chunk (to the spaces around it) when the word is part of a host or an address
 * ("deploy to <word>.local/build", "ssh root@<word>", "<word>:22" all go whole), so no half host stands.
 */
function unsayChunks(text: string, fill: string): string {
  return unsay(text.replaceAll(DROPPED, ""), DROPPED).replace(DROPPED_CHUNK, (chunk) =>
    HOST_LIKE.test(chunk) ? fill : chunk.replaceAll(DROPPED, fill),
  );
}

/** A short title as it may be shown: the given one when it is a fit, else the fallback from `words`, cut to `max`. */
export function shownTitle(title: string | null | undefined, words: string, max = MAX_SHORT_TITLE): string {
  const clean = title?.replace(/\s+/g, " ").trim();
  return clean && isShowable(clean) ? clean : fallbackTitle(words, max);
}

/**
 * Whether shownTitle shows `words`, cut, rather than a title of Haiku's. The app's lists serve `short` already shown, so
 * until Haiku names a row its short is fallbackTitle(words) itself.
 */
export function showsWords(title: string | null | undefined, words: string): boolean {
  const clean = title?.replace(/\s+/g, " ").trim();
  return !(clean && isShowable(clean)) || clean === fallbackTitle(words);
}
