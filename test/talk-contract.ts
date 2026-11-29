// What each Talk build must do (a-16), the same list for both: talk-contract-fable.test.ts and
// talk-contract-opus.test.ts run it against their build. A build still a stub runs every case as `it.fails`; a build
// passes `{ built: true }` once it makes them all pass, and then each runs as `it`. The server's half is talk.test.ts,
// which passes already; neither build changes it, src/shared/talk.ts or this list alone.
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TALK_ASK, TALK_NOT_NOW, TALK_OFFLINE, TALK_PATH, TALK_USE, TALK_VOICE_KEY, type Talk, type TalkCard, type TalkLine, type TalkReplyGap, type TalkRunner } from "../src/shared/talk.js";

const TALK: Talk = { id: randomUUID(), startedAt: "2026-11-28T02:00:00.000Z", endedAt: null, build: "fable", wrapAt: null, card: null };
const LINE = randomUUID();
const CARD: TalkCard = { id: randomUUID(), title: "Tidy the banner", points: ["Fewer tiles", "Bigger names"], state: "offered" };

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export function talkContract(build: TalkRunner, { built = false }: { built?: boolean } = {}): void {
  const check = built ? it : it.fails;
  describe(`the ${build} build's runner on the Mac`, () => {
    let posts: Call[];
    let logged: string[];
    let handle: (event: string, raw: unknown) => Promise<string>;
    /** The reply post, counted from 1, that the server answers as one out of place: it started again and holds none of the answer. */
    let lost: number;
    const replies = () => posts.filter((call) => call.path === TALK_PATH.bridgeReply);

    beforeEach(async () => {
      posts = [];
      logged = [];
      lost = 0;
      // @ts-expect-error the bridge is plain ESM without type declarations
      const { createTalkFamily } = (await import("../bridge/lib/talk/index.mjs")) as { createTalkFamily(options: unknown): { handle(event: string, raw: unknown, ctx: unknown): Promise<string> } };
      const { createRunner } = (await import(`../bridge/lib/talk/${build}.mjs`)) as { createRunner(seams: unknown): unknown };
      // In place of the build's own Claude session: an answer in three pieces, and a card.
      const model = {
        async *answer() {
          yield "The side ";
          yield "panel ";
          yield "first.";
        },
        card: async () => ({ title: CARD.title, points: CARD.points }),
      };
      const family = createTalkFamily({ runners: { [build]: createRunner({ model }) } });
      const deps = {
        origin: "https://rivet.example",
        token: "t".repeat(64),
        log: (event: string) => void logged.push(event),
        fetch: async (url: string, init: RequestInit = {}) => {
          posts.push({ method: init.method ?? "GET", path: new URL(url).pathname, body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {} });
          if (lost && replies().length === lost) return new Response(JSON.stringify({ error: "this piece is out of place", expected: 0 } satisfies TalkReplyGap), { status: 409, headers: { "content-type": "application/json" } });
          return new Response(JSON.stringify({ talk: TALK, lines: [] }), { status: 200, headers: { "content-type": "application/json" } });
        },
      };
      handle = (event, raw) => family.handle(event, raw, { deps });
    });

    check("answers his line with pieces of a reply and then done, and never a card", async () => {
      expect(await handle("talk.line", { talk: TALK.id, line: LINE, text: "what would you cut first?", build })).toBe("delivered");
      expect(replies().length).toBeGreaterThanOrEqual(2);
      expect(replies().every((call) => call.method === "POST" && call.body.talk === TALK.id && call.body.line === LINE)).toBe(true);
      expect(replies().map((call) => call.body.delta ?? "").join("")).toBe("The side panel first.");
      // Each piece says how much of the answer went before it, so the server takes a piece sent twice once.
      let sent = 0;
      for (const call of replies()) {
        expect(call.body.offset).toBe(sent);
        sent += ((call.body.delta as string | undefined) ?? "").length;
      }
      expect(replies().filter((call) => call.body.done === true)).toHaveLength(1);
      expect(replies().at(-1)!.body.done).toBe(true);
      expect(posts.filter((call) => call.path === TALK_PATH.bridgeCard)).toEqual([]);
      expect(logged).not.toContain("talk-not-built");
    });

    check("sends the answer again from the offset the server says when a piece is out of place", async () => {
      lost = 2;
      await handle("talk.line", { talk: TALK.id, line: LINE, text: "what would you cut first?", build });
      expect(replies().length).toBeGreaterThan(lost);
      // What a server holds that took every piece but the refused one, having lost what came before it.
      let held = "";
      for (const [i, call] of replies().entries()) {
        if (i + 1 === lost) held = "";
        else {
          expect(call.body.offset).toBe(held.length);
          held += (call.body.delta as string | undefined) ?? "";
        }
      }
      expect(held).toBe("The side panel first.");
      expect(replies().at(-1)!.body.done).toBe(true);
    });

    check("answers the wrap with one card, and sends a card at no other time", async () => {
      await handle("talk.line", { talk: TALK.id, line: LINE, text: "what would you cut first?", build });
      await handle("talk.end", { talk: TALK.id, build });
      expect(posts.filter((call) => call.path === TALK_PATH.bridgeCard)).toEqual([]);
      await handle("talk.wrap", { talk: TALK.id, build });
      expect(posts.filter((call) => call.path === TALK_PATH.bridgeCard)).toEqual([{ method: "POST", path: TALK_PATH.bridgeCard, body: { talk: TALK.id, title: CARD.title, points: CARD.points } }]);
    });
  });

  describe(`the ${build} build in the app`, () => {
    let calls: Call[];
    let card: TalkCard | null;
    let offline: boolean;
    let host: HTMLElement;
    let chat: HTMLElement;
    let unmount: () => void;
    let spoken: { text: string; voice: string | null }[];
    let ears: FakeRecognition[];
    let sources: FakeSource[];

    const VOICES = [
      { name: "Karen", lang: "en-AU", voiceURI: "karen" },
      { name: "Lee", lang: "en-AU", voiceURI: "lee" },
      { name: "Daniel", lang: "en-GB", voiceURI: "daniel" },
      { name: "Samantha", lang: "en-US", voiceURI: "samantha" },
      { name: "Thomas", lang: "fr-FR", voiceURI: "thomas" },
    ];

    class FakeSource {
      static CLOSED = 2;
      readyState = 1;
      private heard = new Map<string, ((event: MessageEvent<string>) => void)[]>();
      constructor(readonly url: string) {
        sources.push(this);
      }
      addEventListener(event: string, fn: (event: MessageEvent<string>) => void) {
        this.heard.set(event, [...(this.heard.get(event) ?? []), fn]);
      }
      removeEventListener() {}
      close() {
        this.readyState = 2;
      }
      tell(event: string, data: unknown) {
        for (const fn of this.heard.get(event) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent<string>);
      }
    }

    class FakeRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      started = 0;
      onresult: ((event: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onstart: (() => void) | null = null;
      constructor() {
        ears.push(this);
      }
      addEventListener(event: string, fn: (event: unknown) => void) {
        (this as unknown as Record<string, unknown>)[`on${event}`] = fn;
      }
      removeEventListener() {}
      start() {
        this.started += 1;
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
      /** The phone heard him say `text` and is sure of it. */
      hear(text: string) {
        const result = Object.assign([{ transcript: text, confidence: 1 }], { isFinal: true });
        this.onresult?.({ resultIndex: 0, results: [result] });
      }
    }

    const find = (use: string) => document.querySelector<HTMLElement>(`[data-use="${use}"]`);
    const all = (use: string) => [...document.querySelectorAll<HTMLElement>(`[data-use="${use}"]`)];
    const stream = () => sources.find((source) => source.url.endsWith(TALK_PATH.stream(TALK.id)))!;
    const picked = () => all(TALK_USE.voicePick).filter((choice) => choice.getAttribute("aria-pressed") === "true" || (choice as HTMLOptionElement).selected);

    async function mount(): Promise<void> {
      const { mountTalk } = await import("../web/src/talk/index.js");
      chat = document.createElement("section");
      chat.className = "chat";
      chat.innerHTML = '<div class="chat-head"><h1 class="chat-title">Rivet</h1></div><div class="chat-scroller"></div>';
      host = document.createElement("div");
      chat.append(host);
      document.body.replaceChildren(chat);
      unmount = await mountTalk(host, { build, chat });
    }

    /** Opens Talk and types `text` into it, as he would. */
    async function type(text: string): Promise<void> {
      find(TALK_USE.open)!.click();
      const input = await vi.waitFor(() => {
        const box = find(TALK_USE.input) as HTMLTextAreaElement | null;
        expect(box).not.toBeNull();
        return box!;
      });
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      find(TALK_USE.send)!.click();
    }

    const rivetSays = (text: string) => stream().tell("line", { id: `r-${LINE}`, talk: TALK.id, who: "rivet", text, at: TALK.startedAt, state: "done", answers: LINE } satisfies TalkLine);

    beforeEach(() => {
      calls = [];
      card = null;
      offline = false;
      spoken = [];
      ears = [];
      sources = [];
      localStorage.clear();
      vi.stubGlobal("EventSource", FakeSource);
      vi.stubGlobal("SpeechRecognition", FakeRecognition);
      vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
      vi.stubGlobal(
        "SpeechSynthesisUtterance",
        class {
          voice: { voiceURI: string } | null = null;
          lang = "";
          rate = 1;
          pitch = 1;
          volume = 1;
          onend: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(readonly text: string) {}
          addEventListener(event: string, fn: () => void) {
            (this as unknown as Record<string, unknown>)[`on${event}`] = fn;
          }
        },
      );
      vi.stubGlobal("speechSynthesis", {
        speaking: false,
        pending: false,
        paused: false,
        getVoices: () => VOICES,
        speak: (utterance: { text: string; voice: { voiceURI: string } | null; onend: (() => void) | null }) => {
          spoken.push({ text: utterance.text, voice: utterance.voice?.voiceURI ?? null });
          queueMicrotask(() => utterance.onend?.());
        },
        cancel: () => {},
        resume: () => {},
        pause: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      });
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const path = new URL(String(input), "https://rivet.example").pathname;
        const method = init.method ?? "GET";
        const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
        calls.push({ method, path, body });
        const answer = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
        const talk = { ...TALK, build, card };
        if (path === TALK_PATH.root) return method === "GET" ? answer(200, { build, talks: [] }) : answer(201, { talk });
        if (path === TALK_PATH.talk(TALK.id)) return answer(200, { talk, lines: [] });
        if (path === TALK_PATH.lines(TALK.id)) {
          const line: TalkLine = { id: LINE, talk: TALK.id, who: "you", text: String(body.text), at: TALK.startedAt, state: "done", ...(offline ? { unsent: true as const } : {}) };
          return answer(202, { line, wrap: false, ...(offline ? { offline: TALK_OFFLINE } : {}) });
        }
        if (path === TALK_PATH.wrap(TALK.id)) return offline ? answer(503, { error: TALK_OFFLINE }) : answer(202, { talk: { ...talk, wrapAt: TALK.startedAt } });
        if (path === TALK_PATH.end(TALK.id)) return answer(200, { talk: { ...talk, endedAt: TALK.startedAt } });
        if (path === TALK_PATH.answer(TALK.id)) return answer(200, { card: { ...CARD, state: body.answer === "ask" ? "asked" : "not-now" }, ...(body.answer === "ask" ? { ask: "a-1" } : {}) });
        return answer(404, { error: "not found" });
      });
    });

    afterEach(() => {
      unmount?.();
      vi.unstubAllGlobals();
    });

    check("shows Talk beside Chat, which it leaves as it was", async () => {
      await mount();
      const before = chat.querySelector(".chat-head")!.outerHTML + chat.querySelector(".chat-scroller")!.outerHTML;
      expect(find(TALK_USE.open)).not.toBeNull();
      expect(find(TALK_USE.open)!.textContent).toContain("Talk");
      expect(chat.querySelector(".chat-head")!.outerHTML + chat.querySelector(".chat-scroller")!.outerHTML).toBe(before);
      // Talk's way in names the app by neither of its names: the public tree's copy of this line reads the same there.
      expect(find(TALK_USE.open)!.textContent).not.toMatch(/Rivet|Rivet/);
    });

    check("sends what he types to the talk, never to Chat", async () => {
      await mount();
      await type("what would you cut first?");
      await vi.waitFor(() => expect(calls.some((call) => call.path === TALK_PATH.lines(TALK.id))).toBe(true));
      const sent = calls.find((call) => call.path === TALK_PATH.lines(TALK.id))!;
      expect(sent).toMatchObject({ method: "POST", body: { text: "what would you cut first?" } });
      expect(String(sent.body.clientId)).toMatch(/^[0-9a-f-]{36}$/);
      expect(calls.filter((call) => !call.path.startsWith(TALK_PATH.root))).toEqual([]);
      await vi.waitFor(() => expect(all(TALK_USE.line).map((line) => [line.dataset.who, line.textContent])).toContainEqual(["you", "what would you cut first?"]));
      rivetSays("The side panel first.");
      await vi.waitFor(() => expect(all(TALK_USE.line).map((line) => [line.dataset.who, line.textContent])).toContainEqual(["rivet", "The side panel first."]));
    });

    check("shows the card only when the server has one, and each button calls the answer route", async () => {
      await mount();
      await type("what would you cut first?");
      await vi.waitFor(() => expect(stream()).toBeDefined());
      rivetSays("The side panel first.");
      expect(find(TALK_USE.card)).toBeNull();
      find(TALK_USE.wrap)!.click();
      await vi.waitFor(() => expect(calls.some((call) => call.path === TALK_PATH.wrap(TALK.id) && call.method === "POST")).toBe(true));
      expect(find(TALK_USE.card)).toBeNull();
      stream().tell("card", CARD);
      const shown = await vi.waitFor(() => {
        expect(find(TALK_USE.card)).not.toBeNull();
        return find(TALK_USE.card)!;
      });
      expect(shown.textContent).toContain(CARD.title);
      for (const point of CARD.points) expect(shown.textContent).toContain(point);
      expect(find(TALK_USE.cardAsk)!.textContent).toBe(TALK_ASK);
      expect(find(TALK_USE.cardNotNow)!.textContent).toBe(TALK_NOT_NOW);
      find(TALK_USE.cardAsk)!.click();
      await vi.waitFor(() => expect(calls.filter((call) => call.path === TALK_PATH.answer(TALK.id))).toHaveLength(1));
      expect(calls.find((call) => call.path === TALK_PATH.answer(TALK.id))!.body).toMatchObject({ card: CARD.id, answer: "ask" });
      expect(calls.filter((call) => !call.path.startsWith(TALK_PATH.root))).toEqual([]);
    });

    check("sends Not now to the answer route as not-now", async () => {
      await mount();
      await type("what would you cut first?");
      await vi.waitFor(() => expect(stream()).toBeDefined());
      stream().tell("card", CARD);
      await vi.waitFor(() => expect(find(TALK_USE.cardNotNow)).not.toBeNull());
      find(TALK_USE.cardNotNow)!.click();
      await vi.waitFor(() => expect(calls.filter((call) => call.path === TALK_PATH.answer(TALK.id))).toHaveLength(1));
      expect(calls.find((call) => call.path === TALK_PATH.answer(TALK.id))!.body).toMatchObject({ card: CARD.id, answer: "not-now" });
    });

    check("says plainly that Rivet's Mac is offline when a line was not sent", async () => {
      offline = true;
      await mount();
      await type("are you there?");
      await vi.waitFor(() => expect(find(TALK_USE.offline)).not.toBeNull());
      expect(find(TALK_USE.offline)!.textContent).toContain(TALK_OFFLINE);
    });

    check("lists only the phone's Australian and British voices, and keeps the one he picks", async () => {
      await mount();
      find(TALK_USE.open)!.click();
      await vi.waitFor(() => expect(find(TALK_USE.voice)).not.toBeNull());
      find(TALK_USE.voice)!.click();
      await vi.waitFor(() => expect(all(TALK_USE.voicePick).length).toBeGreaterThan(0));
      expect(all(TALK_USE.voicePick).map((choice) => choice.dataset.voice)).toEqual(["karen", "lee", "daniel"]);
      const lee = all(TALK_USE.voicePick).find((choice) => choice.dataset.voice === "lee")!;
      if (lee instanceof HTMLOptionElement) {
        lee.selected = true;
        lee.parentElement!.dispatchEvent(new Event("change", { bubbles: true }));
      } else lee.click();
      expect(localStorage.getItem(TALK_VOICE_KEY)).toBe("lee");

      unmount();
      await mount();
      find(TALK_USE.open)!.click();
      await vi.waitFor(() => expect(find(TALK_USE.voice)).not.toBeNull());
      find(TALK_USE.voice)!.click();
      await vi.waitFor(() => expect(picked().map((choice) => choice.dataset.voice)).toEqual(["lee"]));
    });

    check("runs a call hands-free: it listens, sends what it heard, speaks the answer in his voice, and End asks for the wrap", async () => {
      localStorage.setItem(TALK_VOICE_KEY, "daniel");
      await mount();
      find(TALK_USE.open)!.click();
      await vi.waitFor(() => expect(find(TALK_USE.call)).not.toBeNull());
      find(TALK_USE.call)!.click();
      await vi.waitFor(() => expect(ears.some((ear) => ear.started > 0)).toBe(true));
      ears.find((ear) => ear.started > 0)!.hear("what would you cut first");
      await vi.waitFor(() => expect(calls.some((call) => call.path === TALK_PATH.lines(TALK.id))).toBe(true));
      expect(calls.find((call) => call.path === TALK_PATH.lines(TALK.id))!.body.text).toBe("what would you cut first");
      await vi.waitFor(() => expect(stream()).toBeDefined());
      rivetSays("The side panel first.");
      await vi.waitFor(() => expect(spoken).toEqual([{ text: "The side panel first.", voice: "daniel" }]));
      // It listens again once it has spoken.
      await vi.waitFor(() => expect(ears.reduce((sum, ear) => sum + ear.started, 0)).toBeGreaterThanOrEqual(2));
      expect(calls.some((call) => call.path === TALK_PATH.wrap(TALK.id))).toBe(false);
      find(TALK_USE.callEnd)!.click();
      await vi.waitFor(() => expect(calls.some((call) => call.path === TALK_PATH.wrap(TALK.id) && call.method === "POST")).toBe(true));
      expect(calls.filter((call) => !call.path.startsWith(TALK_PATH.root))).toEqual([]);
    });
  });
}
