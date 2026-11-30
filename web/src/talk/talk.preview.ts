// Dev-only preview of Talk inside the Chat preview (web/preview/talk.html), for stills and screen videos of either
// build: a made-up server, stream, voices and listening, all in the page. ?build=fable|opus picks the build,
// &offline=1 answers as a Mac that is offline. window.talkPreview.hear("words") is what he says in a call.
// Nothing imports this from the app, so the production build leaves it out.
import { TALK_BUILD_ID, TALK_OFFLINE, TALK_STREAM, wrapAsked, type Talk, type TalkAnswer, type TalkCard, type TalkLine, type TalkRunner } from "../../../src/shared/talk.js";

const query = new URLSearchParams(location.search);
const build: TalkRunner = query.get("build") === "opus" ? "opus" : "fable";
const offline = query.has("offline");

const ANSWERS = [
  "I'd cut the side panel first.\nIt repeats what the tiles already say.\nThat gives the names room to be twice the size.",
  "Yes, on a phone that is the one that matters.\nThe tiles would go two across, with the name under each picture.",
  "Then I'd start with the banner and leave the app pages for later.",
];
const CARD = { title: "Tidy the banner for phones", points: ["Drop the side panel", "Tiles two across, names twice the size", "App pages later"] };

let talk: Talk | null = null;
let lines: TalkLine[] = [];
let answered = 0;
const sources = new Set<FakeSource>();
const byClient = new Map<string, TalkLine>();
const now = () => new Date().toISOString();
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tell = (event: string, data: unknown) => {
  for (const source of sources) source.tell(event, data);
};

async function answer(to: TalkLine): Promise<void> {
  const whole = ANSWERS[answered++ % ANSWERS.length]!.split("\n");
  const row: TalkLine = { id: crypto.randomUUID(), talk: to.talk, who: "rivet", text: "", at: now(), state: "streaming", answers: to.id };
  lines.push(row);
  await later(1100);
  for (const [at, sentence] of whole.entries()) {
    const last = at === whole.length - 1;
    row.text += sentence + (last ? "" : "\n");
    if (last) row.state = "done";
    tell(TALK_STREAM.line, { ...row });
    if (!last) await later(900);
  }
}

async function offer(): Promise<void> {
  await later(1600);
  if (!talk) return;
  const card: TalkCard = { id: crypto.randomUUID(), ...CARD, state: "offered" };
  talk = { ...talk, wrapAt: null, card };
  tell(TALK_STREAM.card, card);
  tell(TALK_STREAM.talk, talk);
}

// The Chat preview sets a fetch of its own, which answers every path it does not know with a 404: Talk's routes are
// answered here first, and the rest is the Chat preview's. Until it has set its own, the page's fetch is the browser's.
const browsers = window.fetch.bind(window);
let chats: typeof fetch | null = null;
const talks: typeof fetch = async (input, init) => {
  const path = new URL(String(input), location.origin).pathname;
  const method = init?.method ?? "GET";
  const body = (): Record<string, string> => JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
  if (path === "/api/behaviours") return json({ behaviours: [{ id: TALK_BUILD_ID, value: { build } }] });
  if (!path.startsWith("/api/talk")) return chats!(input, init);
  if (path === "/api/talk" && method === "GET") return json({ build, talks: talk && !talk.endedAt ? [talk] : [] });
  if (path === "/api/talk") {
    talk = { id: crypto.randomUUID(), startedAt: now(), endedAt: null, build, wrapAt: null, card: null };
    lines = [];
    return json({ talk });
  }
  if (!talk) return json({ error: "no such talk" }, 404);
  const [, , , , action, more] = path.split("/");
  if (!action) return json({ talk, lines });
  if (action === "lines") {
    const { clientId, text } = body();
    let line = byClient.get(clientId!);
    if (!line) {
      line = { id: crypto.randomUUID(), talk: talk.id, who: "you", text: text!, at: now(), state: "done", ...(offline ? { unsent: true as const } : {}) };
      byClient.set(clientId!, line);
      lines.push(line);
    }
    if (offline) return json({ line, wrap: false, offline: TALK_OFFLINE });
    const wrap = wrapAsked(text!);
    if (wrap) {
      talk = { ...talk, wrapAt: now() };
      void offer();
    } else void answer(line);
    return json({ line, wrap });
  }
  if (action === "wrap") {
    if (offline) return json({ error: TALK_OFFLINE }, 503);
    talk = { ...talk, wrapAt: now() };
    void offer();
    return json({ talk });
  }
  if (action === "end") {
    talk = { ...talk, endedAt: now() };
    return json({ talk });
  }
  if (action === "card" && more === "answer" && talk.card) {
    const which = body().answer as TalkAnswer;
    const card: TalkCard = which === "ask" ? { ...talk.card, state: "asked", askId: "a-14" } : { ...talk.card, state: "not-now" };
    talk = { ...talk, card, ...(which === "ask" ? { endedAt: now() } : {}) };
    return json({ card, ...(which === "ask" ? { ask: "a-14" } : {}) });
  }
  return json({ error: "not in the preview" }, 404);
};
Object.defineProperty(window, "fetch", {
  configurable: true,
  get: () => (chats ? talks : browsers),
  set: (theirs: typeof fetch) => void (chats = theirs),
});

/** One talk's stream. Any other stream is the browser's own. */
class FakeSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 1;
  constructor(readonly url: string) {
    super();
    sources.add(this);
    setTimeout(() => this.dispatchEvent(new Event("open")), 0);
  }
  tell(event: string, data: unknown): void {
    this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
  }
  close(): void {
    this.readyState = 2;
    sources.delete(this);
  }
}
const RealSource = window.EventSource;
window.EventSource = new Proxy(RealSource, {
  construct: (_target, [url, options]: [string, EventSourceInit?]) => (String(url).includes("/api/talk/") ? new FakeSource(String(url)) : new RealSource(url, options)),
}) as typeof EventSource;

// The voices of an Android phone, and speech that takes as long as the words would.
const VOICES = [
  ["English United States", "en_US"],
  ["English Australia", "en_AU"],
  ["English Australia", "en_AU"],
  ["English Australia", "en_AU"],
  ["English United Kingdom", "en_GB"],
  ["English United Kingdom", "en_GB"],
  ["French France", "fr_FR"],
].map(([name, lang], at) => ({ name, lang, voiceURI: `${name} ${at}`, default: at === 0, localService: true }) as SpeechSynthesisVoice);
/** The browser's own utterance takes none but the browser's own voices. */
class FakeUtterance extends EventTarget {
  voice: SpeechSynthesisVoice | null = null;
  lang = "";
  rate = 1;
  pitch = 1;
  volume = 1;
  onstart: ((event: Event) => void) | null = null;
  onend: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(readonly text = "") {
    super();
  }
  fire(name: "start" | "end"): void {
    const event = new Event(name);
    this[`on${name}`]?.(event);
    this.dispatchEvent(event);
  }
}
const saying = new Set<ReturnType<typeof setTimeout>>();
const mouth = Object.assign(new EventTarget(), {
  speaking: false,
  pending: false,
  paused: false,
  getVoices: () => VOICES,
  resume() {},
  pause() {},
  cancel() {
    for (const one of saying) clearTimeout(one);
    saying.clear();
    mouth.speaking = false;
  },
  speak(utterance: FakeUtterance) {
    mouth.speaking = true;
    utterance.fire("start");
    const done = setTimeout(
      () => {
        saying.delete(done);
        mouth.speaking = saying.size > 0;
        utterance.fire("end");
      },
      400 + utterance.text.length * 55,
    );
    saying.add(done);
  },
});
Object.defineProperty(window, "speechSynthesis", { value: mouth, configurable: true });
Object.assign(window, { SpeechSynthesisUtterance: FakeUtterance });

/** The phone's listening: silent until `talkPreview.hear` says what he said. */
class FakeEar extends EventTarget {
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: ((event: Event) => void) | null = null;
  onresult: ((event: Event) => void) | null = null;
  onend: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  on = false;
  private fire(name: "start" | "result" | "end", more: object = {}): void {
    const event = Object.assign(new Event(name), more);
    this[`on${name}`]?.(event);
    this.dispatchEvent(event);
  }
  start(): void {
    this.on = true;
    ears.add(this);
    setTimeout(() => this.on && this.fire("start"), 0);
  }
  stop(): void {
    this.abort();
  }
  abort(): void {
    if (!this.on) return;
    this.on = false;
    ears.delete(this);
    setTimeout(() => this.fire("end"), 0);
  }
  async hear(text: string): Promise<void> {
    const words = text.split(" ");
    for (let n = 1; n <= words.length && this.on; n += 1) {
      const last = n === words.length;
      this.fire("result", { resultIndex: 0, results: [Object.assign([{ transcript: words.slice(0, n).join(" "), confidence: 0.9 }], { isFinal: last })] });
      if (!last) await later(140);
    }
    if (!this.continuous) this.abort();
  }
}
const ears = new Set<FakeEar>();
Object.assign(window, {
  SpeechRecognition: FakeEar,
  webkitSpeechRecognition: FakeEar,
  talkPreview: { hear: (text: string) => Promise.all([...ears].map((ear) => ear.hear(text))) },
});

await import("../views/chat.preview.js");
