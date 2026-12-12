import { onRename, rivetWords } from "../../src/shared/names.js";
import { h, type Child } from "./dom.js";

/** Attributes a person reads or hears: a tooltip, a screen reader's label, an empty box's hint. */
const READ_ATTRS = ["aria-label", "title", "placeholder", "alt"];
/** Not words to read: scripts, styles, typed text, and code as written (a command, a path). */
const NOT_TEXT = new Set(["SCRIPT", "STYLE", "TEXTAREA", "CODE"]);
/**
 * The owner's own words, kept as he typed them (his chat line, a quote of it): he can write the old name and read it back.
 */
export const TYPED = "data-typed";
const LEFT_ALONE = [...NOT_TEXT, `[${TYPED}]`].join(",");
/** On an element whose read attributes (READ_ATTRS) say his own words: they are heard as he typed them. */
export const TYPED_LABEL = "data-typed-label";

/** `text` whose end, `his`, is his own words: that end left as he typed it, the rest read as the page. */
export function typedEnd(text: string, his: string | null | undefined): Child[] {
  // An older server sends `true` for his words: no end of them is known.
  if (typeof his !== "string" || !his || !text.endsWith(his)) return [text];
  return [text.slice(0, text.length - his.length), h("span", { attrs: { [TYPED]: "" } }, his)];
}

/** `text` whose part from `start` to `end` is his own words: that part left as he typed it, the rest read as the page. */
export function typedSpan(text: string, start: number, end: number): Child[] {
  return [text.slice(0, start), h("span", { attrs: { [TYPED]: "" } }, text.slice(start, end)), text.slice(end)];
}

/**
 * The mark and words of an element showing his line `text`, whose end `his` is his own words (hisWords): the whole
 * element marked when it is all his, else that end alone, the tag the app filled in before it read as the page.
 * `words` draws a part (linkify, say).
 */
export function typedLine(
  text: string,
  his: string | null | undefined,
  words: (part: string) => Child[] = (part) => [part],
): { attrs: Record<string, string>; children: Child[] } {
  if (typeof his === "string" && his && his === text) return { attrs: { [TYPED]: "" }, children: words(text) };
  if (typeof his !== "string" || !his || !text.endsWith(his)) return { attrs: {}, children: words(text) };
  return { attrs: {}, children: [...words(text.slice(0, text.length - his.length)), h("span", { attrs: { [TYPED]: "" } }, ...words(his))] };
}

function readAs(node: Text): string {
  return node.parentElement?.closest(LEFT_ALONE) ? node.data : rivetWords(node.data);
}

/**
 * `root`'s words as the page shows them, for a label that holds his own words (TYPED_LABEL): his typed parts as he typed
 * them, every other word renamed.
 */
export function shownText(root: Node): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) text += readAs(node as Text);
  return text;
}

// rivetWords(rivetWords(x)) is rivetWords(x), so what a pass writes raises one more mutation and no change: it ends.
function fixText(node: Text): void {
  const next = readAs(node);
  if (next !== node.data) node.data = next;
}

function fixAttrs(element: Element): void {
  if (element.hasAttribute(TYPED_LABEL)) return;
  for (const name of READ_ATTRS) {
    const value = element.getAttribute(name);
    if (value === null) continue;
    const next = rivetWords(value);
    if (next !== value) element.setAttribute(name, next);
  }
}

function fix(node: Node): void {
  if (node.nodeType === Node.TEXT_NODE) return fixText(node as Text);
  if (!(node instanceof Element)) return;
  fixAttrs(node);
  for (const element of node.querySelectorAll(READ_ATTRS.map((name) => `[${name}]`).join(","))) fixAttrs(element);
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) fixText(text as Text);
}

/**
 * Every word on the page as the owner reads it: PR titles, cards, notes and chat text that agents wrote with the old
 * name show "Rivet" (rivetWords). It rewrites the page only, never the data; typed text in a box, and his own lines
 * once sent (TYPED), are left alone.
 */
export function showRivetWords(root: Element = document.documentElement): () => void {
  fix(root);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach(fix);
      else if (record.type === "characterData") fixText(record.target as Text);
      else fixAttrs(record.target as Element);
    }
  });
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: READ_ATTRS });
  // Words drawn before the agent was named never change again, so the observer alone would never pass them.
  const stopRenames = onRename(() => fix(root));
  return () => {
    observer.disconnect();
    stopRenames();
  };
}
