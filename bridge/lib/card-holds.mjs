import fs from "node:fs";

import { defaultRepo } from "../../src/shared/repos.ts";
import { mayActByCode } from "./answer-acts.mjs";
import { HOLDS_FILE, updateHolds } from "./holds-file.mjs";

// A video card about a PR holds its merge from the moment it is posted until the owner's yes on that card, so a PR can't
// merge before its video is approved. The hold is a holds.json entry, which every merge door reads
// (the merge check, the shepherd, the bridge's one-tap merge); a GitHub write would start CI, or land after the review
// evidence and block the gate. Entries carry no repository, so only the main repository's PRs (the first of RIVET_REPOS)
// are held, and none while RIVET_REPOS names no repo.

const escape = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const PR_WORD = /\b(?:pr|pull request)(?: #?|#)(\d+)(?!\w)/gi;
// A bare #n is the main repository's (issues share its numbers, so holding one blocks nothing), read as the server's
// namedPrs reads it (src/shared/threads.ts); owner/repo#n and an HTML &#39; are not.
const BARE = /(?<![\w&./-])#(\d{2,9})\b/g;
/** The main repository's own patterns, read when asked, so a RIVET_REPOS set after start is used. @param {string} repo */
const ownPatterns = (repo) => {
  const [owner, name] = repo.split("/").map(escape);
  return {
    pullLink: new RegExp(String.raw`https?:\/\/(?:www\.)?github\.com\/${owner}\/${name}\/pull\/(\d+)(?!\w)`, "gi"),
    ownRef: new RegExp(String.raw`(?<![\w/.-])(?:${owner}\/)?${name}#(\d+)(?!\w)`, "gi"),
  };
};
// Whole labels only: "Keep it held" and "Keep it on hold" are his no.
const YES = /^(?:yes|yes, keep it|yes, merge it|yes, ship it|approve|approved|ok|okay|ship it|merge it|lgtm|looks good)[.!]?$/i;

/** @param {any} card */
export function isVideoCard(card) {
  return ["before", "after"].some((role) => {
    const type = card?.media?.[role]?.type;
    return typeof type === "string" && type.startsWith("video/");
  });
}

/** The main repository's PRs a card is about: its own PR, those its title or ask names, and its links'. @param {any} card */
export function cardHoldPrs(card) {
  const main = defaultRepo();
  if (!main) return [];
  const { pullLink: PULL_LINK, ownRef: OWN_REF } = ownPatterns(main);
  const own = card?.repo === undefined || card?.repo === null || (typeof card.repo === "string" && card.repo.toLowerCase() === main.toLowerCase());
  /** @type {unknown[]} */
  const found = own ? [card?.pr] : [];
  const text = [card?.title, card?.ask].filter((t) => typeof t === "string").join("\n");
  const links = Array.isArray(card?.links) ? card.links.map((/** @type {any} */ l) => l?.url).filter((u) => typeof u === "string") : [];
  for (const m of [text, ...links].join("\n").matchAll(PULL_LINK)) found.push(Number(m[1]));
  for (const m of text.matchAll(OWN_REF)) found.push(Number(m[1]));
  if (own) for (const re of [PR_WORD, BARE]) for (const m of text.matchAll(re)) found.push(Number(m[1]));
  return [...new Set(found.filter((n) => Number.isSafeInteger(n) && /** @type {number} */ (n) > 0))].map(Number);
}

/**
 * The comparison a hold is bound to, as the server's ReplyItem videoSha names it: on a card with a video in either
 * role, the after media's sha256 and the before media's, joined by `+` (either alone when the card has only one), so a
 * new after or a new before is a new comparison.
 * @param {any} card @returns {string | undefined}
 */
const cardVideo = (card) => {
  const { after, before } = card?.media ?? {};
  const isVideo = (/** @type {any} */ clip) => typeof clip?.type === "string" && clip.type.startsWith("video/");
  if (!isVideo(after) && !isVideo(before)) return undefined;
  const shas = [after, before].flatMap((clip) => (typeof clip?.sha256 === "string" ? [clip.sha256] : []));
  return shas.length ? shas.join("+") : undefined;
};

/** @param {string} id */
const reasonFor = (id) => `video card ${id} waits for the owner's yes; his yes on that card releases it (by hand: rivet unhold --card ${id})`;

// His yeses on video cards, kept beside the holds file and changed only under its lock: the card, the time, the
// comparison it showed, the PRs that revision named, and the newest board version among the entries it released. A
// hold placed again after a write, or moved from a provisional id, reads it, so a yes the bridge already took is not
// held over again. It is never a hold and never releases one: no merge door reads it, and one that
// cannot be read records nothing, so the hold is placed.
const YESES_KEPT = 500;
/** @param {string} file */
const yesesFile = (file) => `${file}.yeses.json`;

/** @typedef {{ card: string, at: string, video: string, prs: number[], version?: number, landed?: number }} Yes */

/** @param {string} file @returns {Yes[]} */
function readYeses(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(yesesFile(file), "utf8"));
    if (!Array.isArray(doc)) return [];
    return doc.filter((y) => typeof y?.card === "string" && typeof y.video === "string" && typeof y.at === "string" && Number.isFinite(Date.parse(y.at)) && Array.isArray(y.prs));
  } catch {
    return [];
  }
}

/** @param {string} file @param {Yes[]} yeses */
function writeYeses(file, yeses) {
  const tmp = `${yesesFile(file)}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(yeses.slice(-YESES_KEPT), null, 2)}\n`, { flag: "wx", mode: 0o644 });
    fs.renameSync(tmp, yesesFile(file));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** @param {string} file @param {Yes} yes */
function recordYes(file, yes) {
  // Heard again, a yes keeps what a landed write put on its record.
  const same = (/** @type {Yes} */ y) => y.card === yes.card && y.at === yes.at && y.video === yes.video;
  const all = readYeses(file);
  const was = all.find(same);
  const seen = [was?.version, was?.landed, yes.version].filter((n) => typeof n === "number");
  const kept = { ...(typeof was?.landed === "number" ? { landed: was.landed } : {}), ...(seen.length ? { version: Math.max(...seen) } : {}) };
  writeYeses(file, [...all.filter((y) => !same(y)), { ...yes, ...kept }]);
}

/**
 * Whether a recorded yes covers a hold of `card` on `pr`: the checks releaseForYes makes on an entry. It showed that
 * video, named that PR, and came no earlier than `since`. A hold with no video is covered by none.
 * @param {Yes[]} yeses @param {{ card: string, pr: unknown, video: unknown, since: number }} hold
 */
const covered = (yeses, { card, pr, video, since }) =>
  typeof video === "string" && yeses.some((y) => y.card === card && y.video === video && y.prs.includes(/** @type {number} */ (pr)) && Date.parse(y.at) >= since);

/**
 * Holds the merge of each PR a video card is about, once per card and PR. Nothing for another card. A new entry records
 * the card's video, and only a yes to a card showing that video releases it. The PRs in `skip` are left as they are.
 *
 * A write that brings a video (`restamp` with `write`) holds under entries of its own, bound to its video and marked
 * `pending` until it lands, beside whatever the card already holds: a yes to the video the board still shows releases
 * that video's entries and leaves this one, and a refused write takes back only its own (dropCardHold). Called again
 * once the write is over, with `placed` (when its hold was first placed): an entry his yes released since is not
 * placed again (`approved` in the result); with the board `version` the write returned, its entries lose `pending`
 * and take the card's older entries with them (those on a PR the card no longer names move to this video and stay),
 * while a write that finds a newer version on the card, in an entry or in a yes, was published over and takes back its
 * own. Another write's pending entries are that write's alone.
 *
 * Otherwise: `restamp` moves the card's entries to now and to its video, `write` marks the entries on the card's PRs
 * as this write's for its rollback, and with `placed` a PR a yes since then covers is not held. A restamp with no
 * write (a reopen) never moves an entry's time back, keeps its video where the card now shows none, and leaves alone
 * an entry of a write newer than the board it read. `read`: `version` is a read of the board, not what this write's
 * own answer returned; the board's version counts every card's writes, so it is never put on a yes record.
 * @param {any} card
 * @param {{ file?: string, now?: Date, platform?: string, restamp?: boolean, skip?: number[], write?: string, version?: number, placed?: Date, read?: boolean }} [opts]
 * @returns {{ pr: number, added: boolean, approved?: true, over?: true }[]} `over`: a later write was published over this one
 */
export function holdForCard(card, { file = HOLDS_FILE, now = new Date(), platform, restamp = false, skip = [], write, version, placed, read = false } = {}) {
  const prs = isVideoCard(card) ? cardHoldPrs(card).filter((pr) => !skip.includes(pr)) : [];
  if (!prs.length && !restamp) return [];
  const id = String(card.id);
  const since = now.toISOString();
  const video = cardVideo(card);
  const stamped = (/** @type {Record<string, unknown>} */ h) => {
    const { video: _, ...rest } = h;
    return { ...rest, since, ...(video ? { video } : {}), ...(version !== undefined ? { version } : {}) };
  };
  const entry = (/** @type {number} */ pr, /** @type {Record<string, unknown>} */ mark) =>
    ({ pr, reason: reasonFor(id), card: id, since, ...(video ? { video } : {}), ...(version !== undefined ? { version } : {}), ...mark });
  return updateHolds(
    (holds) => {
      const own = restamp && write !== undefined;
      const yeses = placed !== undefined || (own && version !== undefined) ? readYeses(file) : [];
      const approved = (/** @type {number} */ pr) => placed !== undefined && covered(yeses, { card: id, pr, video, since: placed.getTime() });
      const of = holds.filter((h) => h.card === id);
      if (own) {
        const mine = of.filter((h) => h.write === write);
        const others = of.filter((h) => h.write !== write);
        const newer = (/** @type {{ version?: unknown }} */ x) => typeof x.version === "number" && x.version > /** @type {number} */ (version);
        // A yes he gave before this write's hold was placed saw nothing published after it, whatever version the entries
        // it released carried (a board read's counts every card's writes). The version a write's own answer put on a
        // yes it covers (`landed`) is that write's place on this card, and one above this write's was published over it.
        const before = (/** @type {Yes} */ y) => placed !== undefined && Date.parse(y.at) < placed.getTime();
        const after = (/** @type {Yes} */ y) => typeof y.landed === "number" && y.landed > /** @type {number} */ (version);
        const ahead = version === undefined ? [] : others.filter(newer);
        const heard = version === undefined ? [] : yeses.filter((y) => y.card === id && (after(y) || (newer(y) && !before(y))));
        if (ahead.length || heard.length) {
          // Published over. Its entry goes where what was published over it holds the PR or his yes named it; an entry
          // on a PR none of those names was never answered for, and stays, on the newest of their videos.
          const named = (/** @type {unknown} */ pr) => ahead.some((h) => h.pr === pr) || heard.some((y) => y.prs.includes(/** @type {number} */ (pr)));
          const top = [
            ...ahead.map((h) => ({ at: /** @type {number} */ (h.version), video: h.video })),
            ...heard.map((y) => ({ at: Math.max(y.landed ?? -Infinity, y.version ?? -Infinity), video: /** @type {unknown} */ (y.video) })),
          ].sort((a, b) => b.at - a.at)[0];
          const stays = mine.filter((h) => !named(h.pr));
          return {
            holds: mine.length
              ? holds.flatMap((h) => {
                  if (!mine.includes(h)) return [h];
                  if (!stays.includes(h)) return [];
                  const { pending: _, ...rest } = h;
                  return [{ ...rest, ...(typeof top.video === "string" ? { video: top.video } : {}), version: top.at }];
                })
              : null,
            result: prs.map((pr) => (stays.some((h) => h.pr === pr) ? { pr, added: false } : { pr, added: false, over: /** @type {const} */ (true) })),
          };
        }
        /** @type {{ pr: number, added: boolean, approved?: true }[]} */
        const result = prs.map((pr) => (mine.some((h) => h.pr === pr) ? { pr, added: false } : approved(pr) ? { pr, added: false, approved: true } : { pr, added: true }));
        const added = result.filter((r) => r.added).map((r) => entry(r.pr, version === undefined ? { write, pending: true } : { write }));
        if (version === undefined) return { holds: added.length ? [...holds, ...added] : null, result };
        // Landed. Another write's pending entries wait for that write; the rest of the card's are older than this one,
        // and go where this write's own entry now holds the PR. Where his yes took this write's entry, only what that yes
        // came after goes with it: a hold placed since (he reopened the card) is not this write's to take.
        const older = others.filter((h) => h.pending !== true);
        const holding = (/** @type {unknown} */ pr) => mine.some((h) => h.pr === pr) || added.some((h) => h.pr === pr);
        const yesAt = (/** @type {unknown} */ pr) => Math.max(...yeses.filter((y) => covered([y], { card: id, pr, video, since: /** @type {Date} */ (placed).getTime() })).map((y) => Date.parse(y.at)));
        const superseded = (/** @type {Record<string, unknown>} */ h) => holding(h.pr) || (placed !== undefined && Date.parse(String(h.since)) <= yesAt(h.pr));
        // The yes that took this write's entry had no version to keep (a pending entry carries none): it takes this
        // write's, so a write the board had before this one, heard from later, finds it was published over. Best effort.
        if (!read && placed !== undefined && result.some((r) => r.approved)) {
          const at = /** @type {number} */ (version);
          const mark = (/** @type {Yes} */ y) => y.card === id && y.video === video && Date.parse(y.at) >= placed.getTime() && !(typeof y.landed === "number" && y.landed >= at);
          try {
            if (yeses.some(mark)) writeYeses(file, yeses.map((y) => (mark(y) ? { ...y, version: Math.max(at, typeof y.version === "number" ? y.version : at), landed: at } : y)));
          } catch {}
        }
        return {
          holds: [
            ...holds.flatMap((h) => {
              if (mine.includes(h)) {
                const { pending: _, ...rest } = h;
                return [{ ...rest, version }];
              }
              if (!older.includes(h)) return [h];
              if (!prs.includes(/** @type {number} */ (h.pr))) return [stamped(h)];
              return superseded(h) ? [] : [h];
            }),
            ...added,
          ],
          // A PR his yes covers, still held by an entry placed since that yes, is held: it is not reported approved.
          result: result.map((r) => (r.approved && older.some((h) => h.pr === r.pr && !superseded(h)) ? { pr: r.pr, added: false } : r)),
        };
      }
      const ahead = (/** @type {Record<string, unknown>} */ h) => version !== undefined && typeof h.version === "number" && h.version > version;
      if (!restamp && of.some(ahead)) return { holds: null, result: prs.map((pr) => ({ pr, added: false })) };
      // Another write's pending entry holds only until that write is refused, so it never stands in for this card's own.
      const settled = of.filter((h) => h.pending !== true);
      const missing = prs.filter((pr) => !settled.some((h) => h.pr === pr) && !approved(pr));
      // A reopen's restamp: an entry of a write the board read did not have yet is that write's, an entry placed after
      // the reopen keeps its later time (a yes before it must not release it), and a card now showing no video keeps
      // the video the entry was placed for.
      const late = (/** @type {Record<string, unknown>} */ h) => Date.parse(String(h.since)) >= now.getTime();
      const stale = restamp
        ? settled.filter((h) => !ahead(h) && ((!late(h) && h.since !== since) || (video !== undefined && h.video !== video) || (version !== undefined && h.version !== version)))
        : [];
      const restamped = (/** @type {Record<string, unknown>} */ h) => ({ ...stamped(h), ...(late(h) ? { since: h.since } : {}), ...(video === undefined && h.video !== undefined ? { video: h.video } : {}) });
      // On a reopen (a restamp from a board read) a write still on its way, or one newer than that read, keeps its entry
      // as it is but for the time: when it lands that entry stands in for the reopen's, and a yes he gave before the
      // reopen must not release it.
      const moved = restamp && read ? of.filter((h) => !stale.includes(h) && !late(h) && (h.pending === true || ahead(h))) : [];
      const taken = write === undefined ? [] : settled.filter((h) => prs.includes(/** @type {number} */ (h.pr)) && h.write !== write);
      /** @type {{ pr: number, added: boolean, approved?: true }[]} */
      const result = prs.map((pr) => (!missing.includes(pr) && !settled.some((h) => h.pr === pr) ? { pr, added: false, approved: true } : { pr, added: missing.includes(pr) }));
      // A settled entry the reopen counts on is the reopen's from here: a write not yet answered that placed it, then
      // refused, must not take it back with its own (dropCardHold by `write`).
      // Only on the PRs the reopen holds: a write's entry on a PR the card read does not name stays that write's.
      const freed = restamp && read ? settled.filter((h) => h.write !== undefined && prs.includes(/** @type {number} */ (h.pr))) : [];
      const unmarked = (/** @type {Record<string, unknown>} */ h) => {
        const { write: _, ...rest } = h;
        return rest;
      };
      if (!missing.length && !stale.length && !taken.length && !moved.length && !freed.length) return { holds: null, result };
      const mark = write === undefined ? {} : { write };
      return {
        holds: [
          ...holds.map((h) => {
            const next = stale.includes(h) ? restamped(h) : moved.includes(h) ? { ...h, since } : h;
            if (freed.includes(h)) return unmarked(next);
            return taken.includes(h) ? { ...next, ...mark } : next;
          }),
          ...missing.map((pr) => entry(pr, mark)),
        ],
        result,
      };
    },
    { file, platform },
  );
}

/**
 * Whether two cards show the same video comparison (and show one at all) and name the same PRs: what a card on the
 * board must match before a write whose answer was lost is taken as the one it shows.
 * @param {any} a @param {any} b
 */
export const sameVideo = (a, b) =>
  cardVideo(a) !== undefined && cardVideo(a) === cardVideo(b) && JSON.stringify(cardHoldPrs(a).toSorted((x, y) => x - y)) === JSON.stringify(cardHoldPrs(b).toSorted((x, y) => x - y));

/**
 * Puts back the merge hold of a video card he reopened: his yes no longer stands. With the card as the board has it
 * (`version`: the board's, so a write that landed since that read keeps its newer entries), each PR it names is held
 * again unless a yes given since the reopen already covers it (the reopen was offered again after he answered). A PR
 * the card does not name now (any, when it is no longer on the board or shows no video) is held from his last yes to
 * it before the reopen: the PRs and video that yes named, until his next yes to that video or `unhold --card`. Either
 * way an entry the card still has moves to the reopen's time, so a yes he gave before the reopen, heard after it,
 * releases nothing.
 * @param {string} id @param {any} card @param {{ file?: string, now: Date, version?: number, platform?: string }} opts
 * @returns {{ pr: number, added: boolean }[]}
 */
export function holdReopened(id, card, { file = HOLDS_FILE, now, version, platform }) {
  if (!Number.isFinite(now.getTime())) throw new Error(`reopen of card ${id}: no usable time`);
  const named = card ? holdForCard(card, { file, now, restamp: true, placed: now, platform, read: true, ...(typeof version === "number" ? { version } : {}) }) : [];
  const rest = updateHolds(
    (holds) => {
      const yeses = readYeses(file).filter((y) => y.card === id);
      const since = now.toISOString();
      // An entry the card still has moves to the reopen's time, a write's pending one too: a yes before the reopen
      // releases none of them.
      const early = holds.filter((h) => h.card === id && !(Date.parse(String(h.since)) >= now.getTime()));
      // The yes he took back, and each PR it named that the card does not name now (all of them, the card gone): held
      // again on that yes's video, unless a yes since the reopen names the PR (the reopen was offered again).
      const last = yeses.filter((y) => !(Date.parse(y.at) > now.getTime())).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
      const again = (/** @type {number} */ pr) => yeses.some((y) => Date.parse(y.at) > now.getTime() && y.prs.includes(pr));
      const prs = (last?.prs ?? []).filter((pr) => Number.isSafeInteger(pr) && pr > 0 && !named.some((r) => r.pr === pr) && !again(pr));
      const missing = prs.filter((pr) => !holds.some((h) => h.card === id && h.pr === pr && h.pending !== true));
      const added = missing.map((pr) => ({ pr, reason: reasonFor(id), card: id, since, video: /** @type {Yes} */ (last).video }));
      // A settled entry the reopen counts on is the reopen's from here, not a write's to take back if it is refused.
      // A card gone from the board names no PR to tell them by, so every settled entry of it is the reopen's; one
      // still there keeps a write its entry on a PR neither the card read nor the yes he took back names.
      const marked = holds.filter((h) => h.card === id && h.pending !== true && h.write !== undefined && (!card || prs.includes(/** @type {number} */ (h.pr))));
      return {
        holds:
          added.length || early.length || marked.length
            ? [
                ...holds.map((h) => {
                  const next = early.includes(h) ? { ...h, since } : h;
                  if (!marked.includes(h)) return next;
                  const { write: _, ...rest } = next;
                  return rest;
                }),
                ...added,
              ]
            : null,
        result: prs.map((pr) => ({ pr, added: missing.includes(pr) })),
      };
    },
    { file, platform },
  );
  return [...named, ...rest];
}

/**
 * Removes a card's holds (all, those on `prs`, or those still marked as `write`'s): for a card whose write failed after
 * its hold was placed, or by hand. Returns the PRs whose hold it removed.
 * @param {string} id @param {{ file?: string, prs?: number[], write?: string, platform?: string }} [opts]
 * @returns {number[]}
 */
export function dropCardHold(id, { file = HOLDS_FILE, prs, write, platform } = {}) {
  return updateHolds(
    (holds) => {
      const gone = holds.filter((h) => h.card === id && (prs === undefined || prs.includes(/** @type {number} */ (h.pr))) && (write === undefined || h.write === write));
      return { holds: gone.length ? holds.filter((h) => !gone.includes(h)) : null, result: [...new Set(gone.map((h) => /** @type {number} */ (h.pr)))] };
    },
    { file, platform },
  );
}

/**
 * Moves a card's holds to another id: say.mjs holds under a provisional id before the server names the card. A hold
 * his yes on that card already covers (he answered before the post's response came back, so the bridge found nothing
 * under the card's id) is dropped, not moved onto a card he has answered.
 * @param {string} from @param {string} to @param {{ file?: string, platform?: string }} [opts]
 * @returns {number[]} the PRs now held for `to`
 */
export function rekeyCardHold(from, to, { file = HOLDS_FILE, platform } = {}) {
  return updateHolds(
    (holds) => {
      const all = holds.filter((h) => h.card === from);
      if (!all.length) return { holds: null, result: [] };
      const yeses = readYeses(file);
      const moving = all.filter((h) => !covered(yeses, { card: to, pr: h.pr, video: h.video, since: Date.parse(String(h.since)) }));
      // Kept beside an entry another write placed under the card's id since, so that write's rollback leaves this one.
      const has = (/** @type {Record<string, unknown>} */ m) => holds.some((h) => h.card === to && h.pr === m.pr && h.write === m.write);
      const moved = moving.filter((h) => !has(h)).map((h) => ({ ...h, reason: reasonFor(to), card: to }));
      return {
        holds: [...holds.filter((h) => h.card !== from), ...moved],
        result: [...new Set(moving.map((h) => /** @type {number} */ (h.pr)))],
      };
    },
    { file, platform },
  );
}

/** A write the server refused for good (so nothing was posted): a 4xx other than a timeout, conflict or rate limit.
 * @param {number} status */
export const definitiveRefusal = (status) => status >= 400 && status < 500 && ![408, 409, 429].includes(status);

/** The owner's yes: approve, a choice whose whole label is one, or the answer the server found arms the card's merge.
 * "Change it", "Keep it held", "Send to the owner" and the rest are not.
 * @param {{ decision?: string, choice?: string, item?: { merge?: boolean } }} reply */
export function isYes(reply) {
  if (reply.item?.merge === true || reply.decision === "approve") return true;
  return reply.decision === "choice" && typeof reply.choice === "string" && YES.test(reply.choice.trim());
}

/**
 * On the owner's yes, removes the answered card's own holds that the revision he answered covers: a PR that revision names,
 * no other video than it showed, and placed no later than his answer. An answer with no time keeps its holds. Another
 * card's hold on the same PR is its own card's to release; the monitor's and the owner's own holds (no `card`) are never
 * touched. Returns the PRs released, and each video card still holding one of the answered card's PRs; for the answered
 * card's own, `why`: the answer may not act (answer-acts.mjs), or the revision he answered did not name the PR, showed
 * another video, or came before the hold.
 * @param {{ itemId: string, at?: string, decision?: string, choice?: string, item?: any }} reply
 * @param {{ file?: string, platform?: string }} [opts]
 * @returns {{ released: number[], kept: { pr: number, card: string, why?: "passkey" | "unnamed" | "video" | "write" | "earlier" }[] }}
 */
export function releaseForYes(reply, { file = HOLDS_FILE, platform } = {}) {
  if (!isYes(reply)) return { released: [], kept: [] };
  const at = Date.parse(String(reply.at));
  const named = cardHoldPrs(reply.item);
  // The server's videoSha (the comparison, cardVideo's form); an older server sends only the after video, which matches
  // no hold on a card with a before as well (it fails safe).
  const shown = reply.item?.videoSha ?? reply.item?.video?.sha256;
  const acts = mayActByCode(reply);
  /** @param {Record<string, unknown>} h @returns {"passkey" | "unnamed" | "video" | "write" | "earlier" | undefined} */
  const why = (h) => {
    if (!acts) return "passkey";
    if (!named.includes(/** @type {number} */ (h.pr))) return "unnamed";
    // A pending entry is a write still on its way: the card he answered does not show its video yet.
    if (h.video !== undefined && h.video !== shown) return h.pending === true ? "write" : "video";
    if (!(at >= Date.parse(String(h.since)))) return "earlier";
    return undefined;
  };
  return updateHolds(
    (holds) => {
      const answered = holds.filter((h) => h.card === reply.itemId);
      const gone = answered.filter((h) => why(h) === undefined);
      const left = holds.filter((h) => !gone.includes(h));
      const prs = new Set(answered.map((h) => h.pr));
      /** @type {{ pr: number, card: string, why?: "passkey" | "unnamed" | "video" | "write" | "earlier" }[]} */
      const kept = [];
      for (const h of left) {
        if (typeof h.card !== "string" || !prs.has(h.pr) || kept.some((k) => k.pr === h.pr && k.card === h.card)) continue;
        const pr = /** @type {number} */ (h.pr);
        kept.push(h.card === reply.itemId ? { pr, card: h.card, why: why(h) } : { pr, card: h.card });
      }
      // A PR another entry of this card still holds (another write's video) is not released yet.
      const released = [...new Set(gone.map((h) => /** @type {number} */ (h.pr)))].filter((pr) => !left.some((h) => h.card === reply.itemId && h.pr === pr)).sort((a, b) => a - b);
      // Recorded whether or not an entry was there to release: say.mjs may still hold under its provisional id.
      if (acts && typeof shown === "string" && Number.isFinite(at)) {
        const versions = gone.flatMap((h) => (typeof h.version === "number" ? [h.version] : []));
        try {
          recordYes(file, { card: reply.itemId, at: String(reply.at), video: shown, prs: named, ...(versions.length ? { version: Math.max(...versions) } : {}) });
        } catch {}
      }
      return { holds: gone.length ? left : null, result: { released, kept } };
    },
    { file, platform },
  );
}
