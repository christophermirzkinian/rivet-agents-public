import type { Worker } from "../../../src/shared/workers.js";
import { isWorkshop, type Workshop } from "../../../src/shared/workshops.js";
import { pinBox } from "./box-pin.js";

// Drag a chat's row into the box it belongs in (a-12): a long press lifts the row, a project box or a project chip
// under the finger lights up, and letting go there pins the chat to it. A short tap still opens the row, and a finger
// that moves before the press lands is a scroll, which the press gives way to.

/** How long a press must hold before the row lifts. */
export const PRESS_MS = 450;
/** A finger or mouse moving further than this before the row lifts is scrolling or selecting, not a press. */
const SLOP = 8;
/** Within this of the scroller's top or bottom, a lifted row scrolls it. */
const EDGE = 64;
const SCROLL_STEP = 12;

const TARGETS = ".desk.is-project[data-desk], .desk-slot[data-place]";

/** The box a drop target stands for. */
const placeOfTarget = (target: HTMLElement): Workshop | null => {
  const place = target.dataset.desk ?? target.dataset.place;
  return isWorkshop(place) ? place : null;
};

/** The nearest ancestor that scrolls up and down, else the page. */
function scrollerOf(node: HTMLElement): HTMLElement {
  for (let at: HTMLElement | null = node.parentElement; at; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

export interface DeskDrag {
  /** True from a row's press until its drop: a rebuild then would take the row from under the finger. */
  busy(): boolean;
  stop(): void;
}

/**
 * Wires long-press drag on `el`'s rows. `find` reads a row's live chat by its id (none for a row with no chat to pin,
 * which never lifts), `placeOf` the box it sits in now, and `idle` runs each time a press or drag ends.
 */
export function deskDrag(el: HTMLElement, find: (id: string) => Worker | undefined, placeOf: (w: Worker) => Workshop, idle: () => void): DeskDrag {
  let press: { id: string; pointer: number; x: number; y: number; timer: number; row: HTMLElement } | null = null;
  let drag: { w: Worker; pointer: number; from: Workshop; row: HTMLElement; ghost: HTMLElement; dx: number; dy: number; x: number; y: number; over: HTMLElement | null; frame: number; scroller: HTMLElement } | null = null;
  let swallow = 0;
  const settle = () => {
    if (press || drag) return;
    idle();
  };

  const endPress = () => {
    if (!press) return;
    window.clearTimeout(press.timer);
    press = null;
    settle();
  };

  const light = (target: HTMLElement | null) => {
    if (!drag || drag.over === target) return;
    drag.over?.classList.remove("is-drop");
    drag.over = target;
    target?.classList.add("is-drop");
  };

  const hit = (x: number, y: number): HTMLElement | null => {
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>(TARGETS) ?? null;
    if (!target || !el.contains(target) || !drag) return null;
    return placeOfTarget(target) === drag.from ? null : target;
  };

  const place = () => {
    if (!drag) return;
    drag.ghost.style.transform = `translate(${drag.x - drag.dx}px, ${drag.y - drag.dy}px)`;
  };

  const tick = () => {
    if (!drag) return;
    const { scroller, y } = drag;
    const page = scroller === document.scrollingElement || scroller === document.documentElement;
    const top = page ? 0 : scroller.getBoundingClientRect().top;
    const bottom = page ? window.innerHeight : scroller.getBoundingClientRect().bottom;
    const step = y < top + EDGE ? -SCROLL_STEP : y > bottom - EDGE ? SCROLL_STEP : 0;
    if (step) {
      scroller.scrollTop += step;
      light(hit(drag.x, drag.y));
    }
    drag.frame = requestAnimationFrame(tick);
  };

  const lift = () => {
    if (!press) return;
    const { row, x, y, id, pointer } = press;
    press = null;
    const w = find(id);
    if (!w || !row.isConnected) return settle();
    const box = row.getBoundingClientRect();
    const ghost = row.cloneNode(true) as HTMLElement;
    ghost.classList.add("desk-drag-ghost");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${box.width}px`;
    ghost.style.left = `${box.left}px`;
    ghost.style.top = `${box.top}px`;
    document.body.append(ghost);
    row.classList.add("is-lifted");
    el.classList.add("is-dragging");
    document.documentElement.classList.add("is-desk-drag");
    drag = { w, pointer, from: placeOf(w), row, ghost, dx: x, dy: y, x, y, over: null, frame: 0, scroller: scrollerOf(el) };
    place();
    drag.frame = requestAnimationFrame(tick);
    navigator.vibrate?.(15);
  };

  const finish = (drop: boolean) => {
    if (!drag) return;
    const { w, over, ghost, row, frame } = drag;
    cancelAnimationFrame(frame);
    light(null);
    ghost.remove();
    row.classList.remove("is-lifted");
    el.classList.remove("is-dragging");
    document.documentElement.classList.remove("is-desk-drag");
    drag = null;
    // The tap under the finger would open the row's sheet as it lands.
    swallow = Date.now() + 600;
    settle();
    const target = drop && over ? placeOfTarget(over) : null;
    if (target) void pinBox(w, target);
  };

  const down = (event: PointerEvent) => {
    if (event.button !== 0 || drag || press) return;
    const row = (event.target as Element | null)?.closest<HTMLElement>(".desk-agent[data-agent]");
    if (!row || !el.contains(row) || !find(row.dataset.agent!)) return;
    press = { id: row.dataset.agent!, pointer: event.pointerId, x: event.clientX, y: event.clientY, row, timer: window.setTimeout(lift, PRESS_MS) };
  };

  const move = (event: PointerEvent) => {
    if (press && event.pointerId === press.pointer && Math.hypot(event.clientX - press.x, event.clientY - press.y) > SLOP) endPress();
    if (!drag || event.pointerId !== drag.pointer) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    place();
    light(hit(event.clientX, event.clientY));
  };

  const up = (event: PointerEvent) => {
    if (press && event.pointerId === press.pointer) endPress();
    if (drag && event.pointerId === drag.pointer) finish(event.type === "pointerup");
  };

  // Once a row is lifted the finger drags it, not the page nor the tab's pull to refresh (pull-refresh.ts, which
  // listens on an ancestor); before then a moving finger scrolls as ever. The listener is on `el` from mount: a phone
  // decides at touchstart whether a touch's moves can be cancelled, from the listeners it already knows, so one added
  // at pointerdown comes too late. The desks hold every rebuild while a press is live, so the row stays in `el`.
  const touchMove = (event: TouchEvent) => {
    if (!drag) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };
  const menu = (event: Event) => {
    if (press || drag) event.preventDefault();
  };
  const click = (event: MouseEvent) => {
    if (Date.now() < swallow) {
      event.preventDefault();
      event.stopPropagation();
    }
    swallow = 0;
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape") finish(false);
  };
  // A press or drag whose pointerup never comes (the app sent to the background, a system gesture) would hold the
  // desks' rebuilds for good.
  const away = () => {
    endPress();
    finish(false);
  };
  const hidden = () => {
    if (document.hidden) away();
  };

  el.addEventListener("pointerdown", down);
  el.addEventListener("touchmove", touchMove, { passive: false });
  window.addEventListener("blur", away);
  document.addEventListener("visibilitychange", hidden);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  el.addEventListener("contextmenu", menu);
  el.addEventListener("click", click, true);
  window.addEventListener("keydown", key);
  return {
    busy: () => press !== null || drag !== null,
    stop: () => {
      endPress();
      finish(false);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("touchmove", touchMove);
      window.removeEventListener("blur", away);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      el.removeEventListener("contextmenu", menu);
      el.removeEventListener("click", click, true);
      window.removeEventListener("keydown", key);
    },
  };
}
