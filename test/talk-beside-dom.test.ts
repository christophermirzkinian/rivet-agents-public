// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TALK_BUILD_ID } from "../src/shared/talk.js";

// Chat's one call into Talk (a-16): while the Talk build is off, or the row is not there at all, Chat's page is what
// it was before Talk existed, and no talk route is asked for.

const getBehaviours = vi.fn();
const mounts = { fable: vi.fn(), opus: vi.fn() };
vi.mock("../web/src/api.js", () => ({ getBehaviours, call: vi.fn(), ApiError: class extends Error {} }));
vi.mock("../web/src/talk/fable/index.js", () => ({ mount: mounts.fable }));
vi.mock("../web/src/talk/opus/index.js", () => ({ mount: mounts.opus }));

const row = (build: string) => ({ behaviours: [{ id: "chat.send-delay", value: { seconds: 5 } }, { id: TALK_BUILD_ID, value: { build } }] });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function chat(): HTMLElement {
  const section = document.createElement("section");
  section.className = "chat";
  section.innerHTML = '<div class="chat-head"><h1 class="chat-title">Rivet</h1></div><div class="chat-scroller"><p>hello</p></div><form class="chat-form"><textarea></textarea></form>';
  document.body.replaceChildren(section);
  return section;
}

async function beside(section: HTMLElement): Promise<() => void> {
  // The build is read once a page: each test is a page of its own.
  vi.resetModules();
  const { talkBeside } = await import("../web/src/talk/index.js");
  const unmount = talkBeside(section);
  await settle();
  return unmount;
}

beforeEach(() => {
  getBehaviours.mockReset();
  for (const mount of Object.values(mounts)) mount.mockReset().mockReturnValue(() => {});
  vi.stubGlobal("fetch", vi.fn());
});

describe("Talk beside Chat", () => {
  it.each([
    ["off", () => getBehaviours.mockResolvedValue(row("off"))],
    ["not one of his rows", () => getBehaviours.mockResolvedValue({ behaviours: [{ id: "chat.send-delay", value: { seconds: 5 } }] })],
    ["set to something that is no build", () => getBehaviours.mockResolvedValue(row("sonnet"))],
    ["not to be read", () => getBehaviours.mockRejectedValue(new Error("offline"))],
  ])("adds nothing to Chat's page while the build is %s", async (_name, given) => {
    given();
    const section = chat();
    const before = document.body.innerHTML;
    const unmount = await beside(section);
    expect(document.body.innerHTML).toBe(before);
    expect(mounts.fable).not.toHaveBeenCalled();
    expect(mounts.opus).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    unmount();
    expect(document.body.innerHTML).toBe(before);
  });

  it.each(["fable", "opus"] as const)("gives the %s build a host of its own at the end of Chat, and takes it away again", async (build) => {
    getBehaviours.mockResolvedValue(row(build));
    const section = chat();
    const before = section.innerHTML;
    const made = vi.fn();
    mounts[build].mockReturnValue(made);
    const unmount = await beside(section);
    const host = section.lastElementChild as HTMLElement;
    expect(host.className).toBe("talk");
    expect(section.innerHTML).toBe(`${before}<div class="talk"></div>`);
    expect(mounts[build]).toHaveBeenCalledExactlyOnceWith(host, { build, chat: section });
    expect(mounts[build === "fable" ? "opus" : "fable"]).not.toHaveBeenCalled();
    unmount();
    expect(made).toHaveBeenCalledOnce();
    expect(section.innerHTML).toBe(before);
  });

  it("mounts nothing in a Chat that was left before the build was known", async () => {
    let answer!: (value: unknown) => void;
    getBehaviours.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const section = chat();
    const before = section.innerHTML;
    vi.resetModules();
    const { talkBeside } = await import("../web/src/talk/index.js");
    talkBeside(section)();
    answer(row("fable"));
    await settle();
    expect(section.innerHTML).toBe(before);
    expect(mounts.fable).not.toHaveBeenCalled();
  });
});
