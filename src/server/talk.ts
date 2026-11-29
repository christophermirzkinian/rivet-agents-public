import { z } from "zod";

import { askCreateSchema } from "../shared/asks.js";
import {
  MAX_CARD_POINT,
  MAX_CARD_POINTS,
  MAX_CARD_TITLE,
  MAX_TALK_DELTA,
  MAX_TALK_REPLY,
  MAX_TALK_TEXT,
  TALK_BUILD_ID,
  TALK_ID_PATTERN,
  type Talk,
  type TalkBuild,
  type TalkCard,
  type TalkLine,
} from "../shared/talk.js";
import { ALL_BEHAVIOURS, OWNER, type BehavioursStore } from "./behaviours.js";

// Talk's rows and bodies (shared/talk.ts; routes/talk.ts). A talk's lines live in talks and talk_lines alone: never an
// audit row or a chat message, so nothing that reads those can send one to the monitor chat.

const ROW = ALL_BEHAVIOURS.find((behaviour) => behaviour.id === TALK_BUILD_ID);

/** The Talk build that is on: "off" by default, and wherever the owner's rows are absent. */
export function talkBuild(store: Pick<BehavioursStore, "get">): TalkBuild {
  return ROW ? (store.get(OWNER, ROW).value as { build: TalkBuild }).build : "off";
}

const clientId = z.string().uuid();
const talkId = z.string().regex(TALK_ID_PATTERN);
const oneLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => value.trim() !== "" && !/[\n\r]/.test(value), "one line with words");

export const talkStartSchema = z.object({ clientId }).strict();
export const talkLineSchema = z
  .object({
    clientId,
    text: z
      .string()
      .max(MAX_TALK_TEXT)
      .refine((value) => value.trim() !== "", "a line has words"),
  })
  .strict();
export const talkAnswerSchema = z.object({ clientId, card: talkId, answer: z.enum(["ask", "not-now"]) }).strict();
export const talkReplySchema = z
  .object({ talk: talkId, line: talkId, offset: z.number().int().min(0).max(MAX_TALK_REPLY), delta: z.string().min(1).max(MAX_TALK_DELTA).optional(), done: z.literal(true).optional() })
  .strict()
  .refine((value) => value.delta !== undefined || value.done === true, "a delta, done, or both");

/** A card's words as the ask "Make it an ask" opens holds them. */
export const cardWords = (card: Pick<TalkCard, "title" | "points">): string => [card.title, ...card.points.map((point) => `- ${point}`)].join("\n");

// A card is taken only when its words could be an ask's: one an ask would refuse (a tab, a bidi override) could never be made one.
export const talkCardSchema = z
  .object({ talk: talkId, title: oneLine(MAX_CARD_TITLE), points: z.array(oneLine(MAX_CARD_POINT)).max(MAX_CARD_POINTS) })
  .strict()
  .refine((card) => askCreateSchema.safeParse({ id: "a-1", words: cardWords(card) }).success, "words an ask can hold");

type Row = Record<string, unknown>;

/** A row of the store's talks. */
export function toTalk(row: Row): Talk {
  return {
    id: row.id as string,
    startedAt: row.started_at as string,
    endedAt: (row.ended_at as string | null) ?? null,
    build: row.build as Talk["build"],
    wrapAt: (row.wrap_at as string | null) ?? null,
    card: row.card ? (JSON.parse(row.card as string) as TalkCard) : null,
  };
}

/** A row of the store's talk_lines. */
export function toTalkLine(row: Row): TalkLine {
  return {
    id: row.id as string,
    talk: row.talk as string,
    who: row.who as TalkLine["who"],
    text: row.text as string,
    at: row.at as string,
    state: row.state as TalkLine["state"],
    ...(row.answers ? { answers: row.answers as string } : {}),
    ...(row.who === "you" && !row.sent ? { unsent: true as const } : {}),
  };
}

/** Rivet's answer to a line of his: one each, so its id is made from his. */
export const replyId = (line: string): string => `r-${line}`;
