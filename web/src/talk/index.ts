// Talk in the app (src/shared/talk.ts): two builds, ./fable and ./opus, each the whole of its own screen, voice picker
// and call. Chat calls talkBeside once; while the Talk build row is off, or absent, it adds nothing to the page.
import { TALK_BUILD_ID, TALK_BUILDS, type TalkBuild, type TalkRunner } from "../../../src/shared/talk.js";
import * as api from "../api.js";

export interface TalkDeps {
  build: TalkRunner;
  /** Chat's own section, which Talk sits beside and never rebuilds. */
  chat: HTMLElement;
}
export type TalkUnmount = () => void;
/** What each build's index.ts exports. */
export interface TalkBuildModule {
  mount(host: HTMLElement, deps: TalkDeps): TalkUnmount;
}

export async function mountTalk(host: HTMLElement, deps: TalkDeps): Promise<TalkUnmount> {
  const build: TalkBuildModule = deps.build === "fable" ? await import("./fable/index.js") : await import("./opus/index.js");
  return build.mount(host, deps);
}

let asked: Promise<TalkBuild> | null = null;

/** The build the row is set to, read once a page: a change to it shows on the next load. */
function buildOn(): Promise<TalkBuild> {
  asked ??= (async () => {
    try {
      const { behaviours } = await api.getBehaviours();
      const build = (behaviours.find((row) => row.id === TALK_BUILD_ID)?.value as { build?: TalkBuild } | null | undefined)?.build;
      return build && TALK_BUILDS.includes(build) ? build : "off";
    } catch {
      asked = null;
      return "off";
    }
  })();
  return asked;
}

/** Chat's one call: Talk mounted in a host of its own at the end of `chat`, when a build is on. Returns its unmount. */
export function talkBeside(chat: HTMLElement): TalkUnmount {
  let gone = false;
  let host: HTMLElement | null = null;
  let unmount: TalkUnmount | null = null;
  void buildOn().then(async (build) => {
    if (build === "off" || gone) return;
    host = document.createElement("div");
    host.className = "talk";
    chat.append(host);
    const made = await mountTalk(host, { build, chat });
    if (gone) made();
    else unmount = made;
  });
  return () => {
    gone = true;
    unmount?.();
    host?.remove();
  };
}
