// Talk (a-16): he talks a thing through with Rivet and gets an answer at once. Nothing said in a talk is an ask, a
// card or a line to the monitor chat. Only at the end, when he asks for the wrap, Rivet offers one card, and only its
// "Make it an ask" opens one ask and sends one line.
// Two builds stand on this file, picked by the Talk build row of Settings › Behaviours: neither changes it alone.

export const TALK_BUILD_ID = "talk.build";
export const TALK_BUILDS = ["off", "fable", "opus"] as const;
export type TalkBuild = (typeof TALK_BUILDS)[number];
export type TalkRunner = Exclude<TalkBuild, "off">;

export const MAX_TALK_TEXT = 2000;
/** His lines in one talk. */
export const MAX_TALK_LINES = 200;
export const MAX_OPEN_TALKS = 3;
/** A talk with no line for this long is ended, so it stops counting as open. */
export const TALK_IDLE_MS = 24 * 60 * 60_000;
/** An ended talk and its lines are kept this long. */
export const TALK_KEEP_MS = 30 * 24 * 60 * 60_000;
/**
 * One piece of Rivet's answer, and the whole of it, both counted on the runner's own text. The server redacts the
 * whole answer each time it grows, and the redactor reads no line past 4,096 characters: it takes a longer line out
 * whole, as "[redacted]". Breaking a long answer into lines is the runner's job.
 */
export const MAX_TALK_DELTA = 2000;
export const MAX_TALK_REPLY = 8000;
export const MAX_CARD_TITLE = 80;
export const MAX_CARD_POINT = 160;
export const MAX_CARD_POINTS = 3;

export const TALK_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type TalkCardState = "offered" | "asked" | "not-now";

/** The one card a talk has at a time: offered after he asked for the wrap, never before. */
export interface TalkCard {
  /** An answer names the card it is for, so a late tap never answers the card that replaced it. */
  id: string;
  title: string;
  points: string[];
  state: TalkCardState;
  /** The ask "Make it an ask" opened. */
  askId?: string;
}

export interface Talk {
  id: string;
  startedAt: string;
  /** Set by End, and by "Make it an ask": an ended talk takes no more lines. */
  endedAt: string | null;
  /** The build that was on when it started; its lines go to that build's runner. */
  build: TalkRunner;
  /** When he asked for the wrap, until its card is in. */
  wrapAt: string | null;
  card: TalkCard | null;
}

export interface TalkLine {
  id: string;
  talk: string;
  who: "you" | "rivet";
  /**
   * Rivet's line while `streaming`: its whole lines so far, redacted. The line still being sent is held back until a
   * line feed after it (one straight after a backslash ends no line) or `done`, so no part of a secret is shown before
   * the redactor has read all of its line. A runner sends its model's text unchanged and asks the model for one
   * sentence per line, so each sentence is shown as soon as it is in.
   */
  text: string;
  at: string;
  state: "streaming" | "done";
  /** Rivet's line: the line of his it answers, one answer each. */
  answers?: string;
  /** His line, stored while the Mac was offline: Rivet has not had it. Posting it again with its clientId sends it. */
  unsent?: true;
}

/** `GET /api/talk`: the build that is on and the talks still open, newest first. */
export interface TalkState {
  build: TalkRunner;
  talks: Talk[];
}

/** `GET /api/talk/<id>`, and the runner's `GET /api/bridge/talk/<id>`. */
export interface TalkPage {
  talk: Talk;
  lines: TalkLine[];
}

/** `POST /api/talk/<id>/lines`. */
export interface TalkSent {
  line: TalkLine;
  /** The line asked for the wrap (wrapAsked), so no answer comes for it. */
  wrap: boolean;
  /** Words to show when the line is stored and Rivet has not had it. */
  offline?: string;
}

/** `POST /api/talk/<id>/card/answer`. */
export interface TalkAnswered {
  card: TalkCard;
  ask?: string;
}

export const TALK_OFFLINE = "Rivet's Mac is offline";
export const TALK_ASK = "Make it an ask";
export const TALK_NOT_NOW = "Not now";
export type TalkAnswer = "ask" | "not-now";

/**
 * `POST /api/bridge/talk/reply`: more of Rivet's answer to `line`, a line of his, and `done: true` once, with the last
 * piece or by itself. `offset` is how much of the answer the runner sent before this piece, counted on its own text.
 * A piece is added only at the answer's end, so a piece sent twice changes nothing (200), and one that skips ahead or
 * differs from what was sent is refused with a TalkReplyGap.
 */
export interface TalkReply {
  talk: string;
  line: string;
  offset: number;
  delta?: string;
  done?: true;
}

/**
 * The 409 for a piece out of place: `expected` is the offset to send from. It is 0 when the server no longer holds the
 * answer (it started again), and the runner then sends the whole answer once more.
 */
export interface TalkReplyGap {
  error: string;
  expected: number;
}

/**
 * The bridge feature a Mac says for each build whose runner it has, and the events that runner gets. A line for a
 * build the Mac did not say is stored unsent, as with no Mac at all.
 */
export const talkFeature = <B extends TalkRunner>(build: B) => `talk-${build}` as const;
export const TALK_EVENT = { line: "talk.line", wrap: "talk.wrap", end: "talk.end" } as const;
/** `talk.line`: his line, for an answer. */
export interface TalkLineEvent {
  talk: string;
  line: string;
  text: string;
  build: TalkRunner;
}
/** `talk.wrap`: he asked for the wrap; `line` when a line of his did. `talk.end`: the talk is over. */
export interface TalkWrapEvent {
  talk: string;
  build: TalkRunner;
  line?: string;
}

/** The app's stream of one talk (`GET /api/talk/<id>/stream`): each event carries the whole row as it now stands. */
export const TALK_STREAM = { line: "line", card: "card", talk: "talk", ping: "ping" } as const;

export const TALK_PATH = {
  root: "/api/talk",
  talk: (id: string) => `/api/talk/${id}`,
  lines: (id: string) => `/api/talk/${id}/lines`,
  wrap: (id: string) => `/api/talk/${id}/wrap`,
  end: (id: string) => `/api/talk/${id}/end`,
  answer: (id: string) => `/api/talk/${id}/card/answer`,
  stream: (id: string) => `/api/talk/${id}/stream`,
  bridgeTalk: (id: string) => `/api/bridge/talk/${id}`,
  bridgeReply: "/api/bridge/talk/reply",
  bridgeCard: "/api/bridge/talk/card",
} as const;

/**
 * The `data-use` names both builds put on their controls, so one test list reads either design.
 * `open`: Talk's way in, beside Chat. `pane`: the talk on screen. `line`: one line, with `data-who`.
 * `voice`: the voice picker; each choice is a `voicePick` with `data-voice`, its voiceURI, and `aria-pressed` or
 * `selected` on the one picked. `call`: starts the hands-free call; `callEnd`: End and wrap up.
 */
export const TALK_USE = {
  open: "talk.open",
  pane: "talk.pane",
  line: "talk.line",
  input: "talk.input",
  send: "talk.send",
  wrap: "talk.wrap",
  card: "talk.card",
  cardAsk: "talk.card.ask",
  cardNotNow: "talk.card.not-now",
  offline: "talk.offline",
  voice: "talk.voice",
  voicePick: "talk.voice.pick",
  call: "talk.call",
  callEnd: "talk.call.end",
} as const;

/** Where the picked voice's voiceURI is kept on the phone. */
export const TALK_VOICE_KEY = "talk.voice";

const WRAP_WORDS = new Set(["wrap up", "wrap it up", "wrap this up", "lets wrap up", "lets wrap it up", "action this", "action that", "action it"]);

/**
 * True for a line that is only the words asking for the wrap ("wrap up", "action this"), with a "please", an "ok" or
 * Rivet's name around them at most. A line that says anything else is a line to answer: "wrap up the PR tomorrow" is not.
 */
export function wrapAsked(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z]+/g, " ")
    .trim()
    .replace(/^(?:(?:ok|okay|right|rivet|please) )+/, "")
    .replace(/(?: (?:please|now|rivet|thanks))+$/, "");
  return WRAP_WORDS.has(words);
}
