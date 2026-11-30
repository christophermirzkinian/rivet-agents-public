// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { autoSpeak, setAutoSpeak } from "../web/src/voice.js";
import { voiceSettings } from "../web/src/views/voice-settings.js";

// Read-aloud on tap: Chat's auto-speak starts off.

beforeEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

afterEach(() => vi.unstubAllGlobals());

describe("auto-speak", () => {
  it("starts off, even on a phone that had the old switch on", () => {
    localStorage.setItem("rivet.speak", "1");
    expect(autoSpeak()).toBe(false);
    setAutoSpeak(true);
    expect(autoSpeak()).toBe(true);
    setAutoSpeak(false);
    expect(autoSpeak()).toBe(false);
  });
});

describe("voiceSettings", () => {
  it("has the auto-speak switch and the speech engine, and no budget", () => {
    vi.stubGlobal("webkitSpeechRecognition", class {});
    const panel = voiceSettings();
    document.body.append(panel);
    const toggle = panel.querySelector<HTMLButtonElement>(".voice-auto")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toBe("Read new messages aloud: Off");
    toggle.click();
    expect(autoSpeak()).toBe(true);
    expect(toggle.textContent).toBe("Read new messages aloud: On");
    // The engine there is goes in Voice's (i); only "none here" is a state said on the page.
    expect(panel.querySelector(".voice-engine")).toBeNull();
    expect(panel.querySelector(".voice-budget")).toBeNull();
    expect(panel.textContent).not.toContain("Read aloud starts off");
    const tip = panel.querySelector<HTMLButtonElement>(".panel-title .info-tip")!;
    tip.click();
    expect([...document.querySelectorAll(".info-pop p")].map((p) => p.textContent)).toEqual([
      expect.stringMatching(/^Read aloud starts off\. On, Chat reads each new message from .+ in an English voice when the phone has one: your phone's own English first, then any other English it has\.$/),
      "Voice typing: your phone's own speech engine, as you speak.",
    ]);
    tip.click();
    expect(document.querySelector(".info-pop")).toBeNull();
  });
});
