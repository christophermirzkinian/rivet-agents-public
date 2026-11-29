// Talk's routes as the app calls them (src/shared/talk.ts): both builds send through here and nowhere else, so a line
// said in a talk never goes to /api/chat.
import { TALK_PATH, TALK_STREAM, type Talk, type TalkAnswer, type TalkAnswered, type TalkCard, type TalkLine, type TalkPage, type TalkSent, type TalkState } from "../../../src/shared/talk.js";
import { call } from "../api.js";

export const talkState = () => call<TalkState>("GET", TALK_PATH.root);
export const startTalk = (clientId: string) => call<{ talk: Talk }>("POST", TALK_PATH.root, { clientId });
export const getTalk = (id: string) => call<TalkPage>("GET", TALK_PATH.talk(id));
/** A line stored while the Mac was offline comes back with `offline`, its words to show; the same clientId sends it again. */
export const sendTalkLine = (id: string, clientId: string, text: string) => call<TalkSent>("POST", TALK_PATH.lines(id), { clientId, text });
/** Refused with a 503 whose message is the words to show while the Mac is offline. */
export const wrapTalk = (id: string) => call<{ talk: Talk }>("POST", TALK_PATH.wrap(id));
export const endTalk = (id: string) => call<{ talk: Talk }>("POST", TALK_PATH.end(id));
export const answerTalkCard = (id: string, clientId: string, card: string, answer: TalkAnswer) => call<TalkAnswered>("POST", TALK_PATH.answer(id), { clientId, card, answer });

/**
 * One talk's stream: each event is the whole row as it now stands. Returns its close. `open` runs on each (re)connect,
 * which sends no snapshot; `closed` once the browser has given up reconnecting (a non-200 answer), the stream is dead.
 */
export function talkStream(
  id: string,
  on: { line?(line: TalkLine): void; card?(card: TalkCard): void; talk?(talk: Talk): void; open?(): void; closed?(): void },
): () => void {
  const source = new EventSource(TALK_PATH.stream(id));
  if (on.open) source.addEventListener("open", () => on.open?.());
  if (on.closed) source.addEventListener("error", () => source.readyState === EventSource.CLOSED && on.closed?.());
  const hear = <T>(event: string, heard?: (value: T) => void) =>
    source.addEventListener(event, (message) => {
      let value: T;
      try {
        value = JSON.parse((message as MessageEvent<string>).data) as T;
      } catch {
        return;
      }
      heard?.(value);
    });
  hear<TalkLine>(TALK_STREAM.line, on.line);
  hear<TalkCard>(TALK_STREAM.card, on.card);
  hear<Talk>(TALK_STREAM.talk, on.talk);
  return () => source.close();
}
