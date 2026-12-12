/**
 * How the owner has arranged the desktop layout: which side panes are open and how wide they are. It is kept per device
 * and survives a reload. The phone layout never reads it.
 */

export type Pane = "rail" | "chat";

export interface DeskLayout {
  /** "auto" shows the menu's names on every computer window; "icons" folds it. */
  rail: "auto" | "full" | "icons";
  chat: boolean;
  /** Chat's dragged width in px; null keeps the default. */
  chatW: number | null;
}

export const WIDE_RAIL_QUERY = "(min-width: 1080px)";
export const WIDTHS = { chat: { min: 300, max: 640 } } as const;
export const DEFAULT_LAYOUT: DeskLayout = { rail: "auto", chat: true, chatW: null };

const KEY = "rivet.desk.layout";
/** Before the layout was kept as a whole, only chat's open state was. */
const OLD_CHAT_KEY = "rivet.desk.chat";

export function clampWidth(pane: "chat", px: number): number {
  const { min, max } = WIDTHS[pane];
  return Math.round(Math.min(max, Math.max(min, px)));
}

/**
 * A stored layout, with anything missing or malformed replaced by its default. A "focus" an older build saved is
 * dropped now Focus mode is gone: Focus never changed the panes it hid, so they show as set.
 */
export function parseLayout(raw: string | null, oldChat: string | null = null): DeskLayout {
  let saved: Partial<Record<keyof DeskLayout, unknown>> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") saved = parsed;
  } catch {
    // A damaged entry: start from the defaults.
  }
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  const width = (pane: "chat", value: unknown) => (typeof value === "number" && Number.isFinite(value) ? clampWidth(pane, value) : null);
  return {
    rail: saved.rail === "full" || saved.rail === "icons" ? saved.rail : "auto",
    chat: flag(saved.chat, oldChat !== "closed"),
    chatW: width("chat", saved.chatW),
  };
}

/** Whether a pane shows open right now. */
export function paneOpen(layout: DeskLayout, pane: Pane, wideRail: boolean): boolean {
  if (pane === "rail") return layout.rail === "auto" ? wideRail : layout.rail === "full";
  return layout[pane];
}

/** Opens or collapses one pane. */
export function togglePane(layout: DeskLayout, pane: Pane, wideRail: boolean): DeskLayout {
  const open = !paneOpen(layout, pane, wideRail);
  if (pane === "rail") return { ...layout, rail: open ? "full" : "icons" };
  return { ...layout, [pane]: open };
}

let current: DeskLayout | null = null;

export function readLayout(): DeskLayout {
  if (current) return current;
  try {
    current = parseLayout(localStorage.getItem(KEY), localStorage.getItem(OLD_CHAT_KEY));
  } catch {
    current = { ...DEFAULT_LAYOUT };
  }
  return current;
}

export function writeLayout(next: DeskLayout): void {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Private mode: the layout lasts until the page closes.
  }
}

/** Forgets the cached layout, so the next read comes from storage (tests, sign-out). */
export function forgetLayout(): void {
  current = null;
}
