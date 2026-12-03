import { FIX_IT_NOTE, PICKUP_WHY } from "./command.js";
import { STORED_NAME } from "./names.js";
import type { OpsStatus } from "./ops-status.js";

// The lines a pick-up writes on an Ops record while a chat is being opened, waited for or queued. They say what is under
// way, never what broke or what was done, so a record that is fixed (or a chat that has closed) never shows one.

export const PICKUP_NOTE = `${STORED_NAME} picked this up on its own and is opening a chat on it.`;
export const QUEUE_FULL = "queue full";
export const CHAT_CLOSED = "chat closed";
/** scripts/rivet.mjs FIX_OPENING_NOTE: rivet fix's note while its chat opens. */
export const FIX_OPENING_NOTE = "Opening the fix chat…";

/** The notes that say a chat is opening: stale once it has opened or closed, or the item is fixed. */
const OPENING_NOTES = new Set([PICKUP_NOTE, FIX_IT_NOTE, FIX_OPENING_NOTE]);
const PICKUP_LINES = new Set([...OPENING_NOTES, QUEUE_FULL, CHAT_CLOSED, PICKUP_WHY]);

/** A note that only says a chat is opening on the item. */
export const isOpeningNote = (text: string | null | undefined): boolean => !!text && OPENING_NOTES.has(text.trim());

/** A note or why a pick-up wrote: it says nothing about what broke or what was done. */
export const isPickupLine = (text: string | null | undefined): boolean => !!text && PICKUP_LINES.has(text.trim());

/** What the fixing chat wrote it did: the record's note, unless the note is a pick-up's own line. */
export function whatWasDone(status: Pick<OpsStatus, "note">): string | null {
  const note = status.note?.trim();
  return note && !isPickupLine(note) ? note : null;
}

/** The record with no pick-up note, as Rivet sets it fixed (a fixed write drops one too: routes/ops-status.ts applied). */
export function withoutPickupNote<T extends { note?: string }>(status: T): T {
  if (!isPickupLine(status.note)) return status;
  const { note: _note, ...rest } = status;
  return rest as T;
}

/**
 * A key read as a name, for an item no longer in the readings: no repo before a "/", no "_<hash>" a hashed name ends in
 * (ops-status-key.ts keyPart), and words for dashes: "security-scan_1vqg1f0" reads "Security scan".
 */
export function keyName(key: string): string {
  const words = key
    .slice(key.lastIndexOf("/") + 1)
    .replace(/_[0-9a-z]{7}$/, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "An Ops item";
}

/** An Ops record's item by a plain name, never its raw key: "PR #42", "Security scan on main", "Nightly". */
export function plainName(kind: string, key: string): string {
  const bare = key.slice(key.lastIndexOf("/") + 1);
  if ((kind === "pr" || kind === "coming") && /^\d+$/.test(bare)) return `PR #${bare}`;
  return kind === "ci" ? `${keyName(key)} on main` : keyName(key);
}

/** A line as a sentence: one line, its first letter capital and a full stop, so the card's lines read alike. */
const sentence = (text: string): string => {
  const one = text.replace(/\s+/g, " ").trim();
  const upper = `${one[0]!.toUpperCase()}${one.slice(1)}`;
  return /[.!?…)]$/.test(upper) ? upper : `${upper}.`;
};

/** Planned Coming work never broke: its card says only what was done, or that nothing was recorded. */
export function plannedLines(status: Pick<OpsStatus, "note">): string[] {
  const done = whatWasDone(status);
  return [done ? `What was done: ${sentence(done)}` : "No details were recorded."];
}

/**
 * A fixed record's own account, one line each: what was done first (a push shows only its start), its cause and what
 * stops it again. One line saying so when nothing was recorded, never a pick-up's line.
 */
export function fixedLines(status: Pick<OpsStatus, "note" | "cause" | "prevent">): string[] {
  const done = whatWasDone(status);
  const cause = status.cause?.trim();
  const prevent = status.prevent?.trim();
  const stops = prevent ? [`So it stops: ${sentence(prevent)}`] : [];
  if (!done && !cause) return [prevent ? "Fixed. What was done and why it broke were not recorded." : "Fixed. No details were recorded.", ...stops];
  return [`What was done: ${done ? sentence(done) : "not recorded."}`, `Cause: ${cause ? sentence(cause) : "not recorded."}`, ...stops];
}
