// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { closeInfoTip, infoTip } from "../web/src/views/info-tip.js";

// The shared (i) (a-17): a tap opens its note, a tap outside or Escape closes it, a press in the note keeps it, and a
// redraw that takes the (i) away takes the note too.

const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
const pop = () => document.querySelector<HTMLElement>(".info-pop");

const mount = () => {
  const sheet = document.createElement("div");
  const tip = infoTip("this figure", ["What it means.", "When it was read."])!;
  const other = document.createElement("button");
  sheet.append(tip, other);
  document.body.append(sheet);
  return { sheet, tip, other };
};

afterEach(() => {
  closeInfoTip();
  document.body.replaceChildren();
});

describe("the (i) info tip", () => {
  it("has no button for no lines, and names what it explains", () => {
    expect(infoTip("nothing", [])).toBeNull();
    const { tip } = mount();
    expect(tip.getAttribute("aria-label")).toBe("About this figure");
    expect(tip.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens on a tap with its lines, and the same tap again closes it", () => {
    const { tip } = mount();
    tip.click();
    expect([...pop()!.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["What it means.", "When it was read."]);
    expect(tip.getAttribute("aria-expanded")).toBe("true");
    expect(tip.getAttribute("aria-describedby")).toBe(pop()!.id);
    tip.click();
    expect(pop()).toBeNull();
    expect(tip.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a tap outside, and a press inside the note is the note's, not the sheet's", () => {
    const { sheet, tip, other } = mount();
    let sheetSaw = 0;
    document.addEventListener("pointerdown", () => sheetSaw++);
    tip.click();
    pop()!.querySelector("p")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(pop()).not.toBeNull();
    expect(sheetSaw).toBe(0);
    other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(pop()).toBeNull();
    expect(sheetSaw).toBe(1);
    expect(sheet.isConnected).toBe(true);
  });

  it("takes Escape for itself when opened, so the sheet it sits in stays open, and gives focus back to the (i)", () => {
    const { tip } = mount();
    let sheetSaw = 0;
    document.addEventListener("keydown", (event) => void (event.key === "Escape" && sheetSaw++));
    tip.focus();
    tip.click();
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(pop()).toBeNull();
    expect(sheetSaw).toBe(0);
    expect(document.activeElement).toBe(tip);
  });

  it("stays open while focus moves into the note, goes when focus leaves both, and hands focus back to its (i)", () => {
    const { tip, other } = mount();
    tip.focus();
    tip.click();
    // A press in the note moves focus to it (it takes focus from a press only).
    pop()!.focus();
    expect(document.activeElement).toBe(pop());
    expect(pop()).not.toBeNull();
    other.focus();
    expect(pop()).toBeNull();
    tip.focus();
    tip.click();
    pop()!.focus();
    other.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(pop()).toBeNull();
    expect(document.activeElement).toBe(tip);
  });

  it("keeps one note open at a time", () => {
    const one = mount();
    const two = mount();
    one.tip.click();
    two.tip.click();
    expect(document.querySelectorAll(".info-pop")).toHaveLength(1);
    expect(one.tip.getAttribute("aria-expanded")).toBe("false");
  });

  it("goes when a redraw takes its (i) away or hides it", async () => {
    const { sheet, tip } = mount();
    tip.click();
    await frame();
    expect(pop()).not.toBeNull();
    sheet.hidden = true;
    await frame();
    expect(pop()).toBeNull();
    sheet.hidden = false;
    tip.click();
    sheet.remove();
    await frame();
    expect(pop()).toBeNull();
  });
});
