import "./info-tip.css";

import { h } from "../dom.js";

// A sentence that explains a figure sits behind an (i) beside it, not inline on the page (a-17): a mouse shows it on hover,
// a tap or Enter opens it, and a tap outside it, Escape, or the (i) again closes it. One is open at a time.

/** A mouse leaving the (i) has this long to reach its note. */
const LEAVE_MS = 250;

let open: { button: HTMLButtonElement; node: HTMLElement; hover: boolean; off: () => void } | null = null;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let ids = 0;

/** Closes the open note, if any; `refocus` puts the keyboard back on its (i). */
export function closeInfoTip(refocus = false): void {
  clearTimeout(leaveTimer);
  if (!open) return;
  const { button, node, off } = open;
  open = null;
  off();
  // Focus pressed into the note goes back to its (i), not to the page's end, while the (i) is still drawn.
  const held = node.contains(document.activeElement);
  node.remove();
  button.setAttribute("aria-expanded", "false");
  button.removeAttribute("aria-describedby");
  if ((refocus || held) && button.isConnected) button.focus();
}

/** Under its (i), or above it with no room under, and never past the screen's edges. */
function place(node: HTMLElement, button: HTMLElement): void {
  const at = button.getBoundingClientRect();
  const width = document.documentElement.clientWidth || window.innerWidth;
  const height = document.documentElement.clientHeight || window.innerHeight;
  const left = Math.max(8, Math.min(at.left + at.width / 2 - node.offsetWidth / 2, width - node.offsetWidth - 8));
  const below = at.bottom + 6;
  const top = below + node.offsetHeight + 8 <= height || at.top - node.offsetHeight - 6 < 8 ? below : at.top - node.offsetHeight - 6;
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
}

function show(button: HTMLButtonElement, lines: readonly string[], hover: boolean): void {
  clearTimeout(leaveTimer);
  if (open?.button === button) {
    if (!hover) open.hover = false;
    return;
  }
  closeInfoTip();
  const id = `info-tip-${++ids}`;
  const node = h(
    "div",
    {
      class: "info-pop",
      // Focusable from a press only, so pressing in the note to read or copy it keeps focus inside and it stays open.
      attrs: { id, role: "tooltip", tabindex: "-1" },
      on: {
        pointerenter: () => clearTimeout(leaveTimer),
        pointerleave: (event) => void ((event as PointerEvent).pointerType === "mouse" && open?.hover && (leaveTimer = setTimeout(closeInfoTip, LEAVE_MS))),
      },
    },
    ...lines.map((line) => h("p", {}, line)),
  );
  document.body.append(node);
  place(node, button);
  // On the window, so these run before a menu's or a sheet's own listeners on the document.
  const outside = (event: Event) => {
    const target = event.target as Node;
    // A tap on the note is the note's: the menu or sheet its (i) sits in mustn't read it as a tap outside.
    if (node.contains(target)) event.stopPropagation();
    else if (!button.contains(target)) closeInfoTip();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // A note only hovered is closed, but the Escape stays the keyboard's: it may be in Chat's composer.
    if (open?.hover) return closeInfoTip();
    // Else the sheet or menu the page sits in would take the same Escape and close.
    event.preventDefault();
    event.stopImmediatePropagation();
    closeInfoTip(true);
  };
  // Tab on from an opened (i), or from inside its note, and the note goes.
  const blur = (event: FocusEvent) => {
    const to = event.relatedTarget as Node | null;
    if (!open?.hover && !node.contains(to) && !button.contains(to)) closeInfoTip();
  };
  // It follows its (i) while the page scrolls, and goes when a redraw takes the (i) away or hides it.
  let frame = 0;
  const follow = () => {
    if (!button.isConnected || button.closest("[hidden], details:not([open]) > :not(summary)")) return closeInfoTip();
    place(node, button);
    frame = requestAnimationFrame(follow);
  };
  frame = requestAnimationFrame(follow);
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("keydown", key, true);
  button.addEventListener("focusout", blur);
  node.addEventListener("focusout", blur);
  open = {
    button,
    node,
    hover,
    off: () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
      button.removeEventListener("focusout", blur);
      node.removeEventListener("focusout", blur);
    },
  };
  button.setAttribute("aria-expanded", "true");
  button.setAttribute("aria-describedby", id);
}

/**
 * An (i) for `about` (a figure's or a heading's name) holding `lines`, or null with nothing to say. `warn` marks a
 * note that changes what its figure means, so the (i) stands out.
 */
export function infoTip(about: string, lines: readonly string[], options: { warn?: boolean } = {}): HTMLButtonElement | null {
  const said = lines.filter((line) => line.trim());
  if (!said.length) return null;
  const button: HTMLButtonElement = h(
    "button",
    {
      class: `info-tip${options.warn ? " is-warn" : ""}`,
      attrs: { type: "button", "aria-label": `About ${about}`, "aria-expanded": "false", "data-use": "info.tip" },
      on: {
        click: (event) => {
          // An (i) inside a row or a tile that opens something opens only its note.
          event.stopPropagation();
          if (open?.button === button && !open.hover) closeInfoTip();
          else show(button, said, false);
        },
        pointerenter: (event) => void ((event as PointerEvent).pointerType === "mouse" && show(button, said, true)),
        pointerleave: (event) => void ((event as PointerEvent).pointerType === "mouse" && open?.button === button && open.hover && (leaveTimer = setTimeout(closeInfoTip, LEAVE_MS))),
      },
    },
    // The "i" is drawn by CSS, so a heading's or a figure's own text stays its words alone.
    h("span", { class: "info-tip-i", attrs: { "aria-hidden": "true" } }),
  );
  return button;
}
