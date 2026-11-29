import type { Worker } from "../../../src/shared/workers.js";
import { PROJECTS, type Workshop } from "../../../src/shared/workshops.js";
import { setBoxPin } from "../api.js";
import { app, changed } from "../state.js";
import { clearUndo, flash, showUndo } from "./toast.js";

// The owner's own box for a chat (a-12): dragged on the desks or picked on its sheet. The row moves at once; the server
// keeps the pin, and Undo puts back the pin it had, or none.

/** How long Moved to … · Undo stays up. */
export const PIN_UNDO_MS = 6_000;

const BOX_KEYS = ["pin", "boxFrom", "boxGuess", "project"] as const;

type Box = Pick<Worker, (typeof BOX_KEYS)[number]>;

const boxOf = (w: Worker): Box => ({ pin: w.pin, boxFrom: w.boxFrom, boxGuess: w.boxGuess, project: w.project });

/** Each chat's pending Undo timer: a newer move of the same chat replaces it. */
const timers = new Map<string, number>();

/** Sets the live chat's box fields as they are read now, and redraws. */
function show(id: string, box: Box): void {
  const w = app.workers?.workers.find((one) => one.id === id);
  if (!w) return;
  for (const key of BOX_KEYS) {
    if (box[key] === undefined) delete w[key];
    else Object.assign(w, { [key]: box[key] });
  }
  changed();
}

async function save(w: Worker, place: Workshop | null, shown: Box, back: Box): Promise<boolean> {
  show(w.id, shown);
  try {
    await setBoxPin(w.repo, w.chat, place);
    return true;
  } catch {
    show(w.id, back);
    flash("Couldn't move it. Try again.", "error");
    return false;
  }
}

/** Moves the chat to `place` with an Undo toast. */
export async function pinBox(w: Worker, place: Workshop): Promise<void> {
  const before = boxOf(w);
  if (before.pin === place) return;
  const key = `pin:${w.id}`;
  const pinned: Box = { ...before, pin: place, boxFrom: "pin", boxGuess: undefined };
  if (!(await save(w, place, pinned, before))) return;
  window.clearTimeout(timers.get(key));
  const timer = window.setTimeout(() => {
    timers.delete(key);
    clearUndo(key);
  }, PIN_UNDO_MS);
  timers.set(key, timer);
  showUndo({
    key,
    verb: "Moved to",
    title: PROJECTS[place],
    tone: "note",
    ms: PIN_UNDO_MS,
    group: "archive",
    onUndo: () => {
      window.clearTimeout(timer);
      timers.delete(key);
      clearUndo(key);
      void save(w, before.pin ?? null, before, pinned);
    },
  });
}
