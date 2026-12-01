import { bridgeSources, createBrief } from "./brief.mjs";
import * as fable from "./fable.mjs";
import * as opus from "./opus.mjs";

// Talk on the Mac (src/shared/talk.ts): the server hands a line he said
// in a talk to the runner of the build that talk started on, and the runner answers through the two posts below. A
// talk never types into a chat, the monitor's or a worker's, and the bridge hands its events over as they arrive,
// outside the delivery queue, so a runner keeps one talk's lines in order by itself.

/** @typedef {import("../actions/index.mjs").ActionContext} ActionContext */
/** @typedef {import("../actions/index.mjs").ActionResult} ActionResult */

/**
 * What a runner is handed with each event.
 * `reply`: more of the answer to `line` (a line of his), then `done: true` once, with the last piece or by itself.
 *   `offset` is how much of the answer was sent before this piece, counted on the runner's own text, so a piece whose
 *   post timed out is sent again as it was: the server adds it once and answers 200 to both. On a 409 with `expected`, send
 *   the answer again from that offset; 0 means the server started again and holds none of it. The pieces are the
 *   model's text as it came, unchanged. The app is shown an answer one whole line at a time: the line still coming is
 *   held back until a line feed (one straight after a backslash ends no line) or `done`. So a runner asks its model
 *   for one sentence per line; an answer written as one paragraph shows only once it is done.
 * `card`: the one card of a wrap. The server refuses it (409) unless he asked for the wrap since the last card.
 * `page`: the talk so far, for a runner that started again.
 * `reply` resolves to the HTTP status and a 409's `expected`, `card` to the status; none throws on a refusal.
 * `brief`: what is going on now, as brief.mjs builds and caches it (absent in a test that gives none).
 * @typedef {{
 *   log: (event: string, fields?: Record<string, unknown>) => void,
 *   brief?: { get(): Promise<{ at: number, text: string }> },
 *   reply(body: { talk: string, line: string, offset: number, delta?: string, done?: true }): Promise<{ status: number, expected?: number }>,
 *   card(body: { talk: string, title: string, points: string[] }): Promise<number>,
 *   page(talk: string): Promise<{ talk: Record<string, unknown>, lines: Record<string, unknown>[] } | null>,
 * }} TalkContext
 */

/**
 * One build's runner, the same three functions in fable.mjs and opus.mjs.
 * `line`: answer his line with `reply` pieces and then `done`. Never a card.
 * `wrap`: he asked for the wrap, so send one `card` (a title and up to 3 points) and nothing else.
 * `end`: the talk is over; let go of what was held for it.
 * @typedef {{
 *   line(event: { talk: string, line: string, text: string }, ctx: TalkContext): Promise<void>,
 *   wrap(event: { talk: string, line?: string }, ctx: TalkContext): Promise<void>,
 *   end(event: { talk: string }, ctx: TalkContext): Promise<void>,
 * }} TalkRunner
 */

/**
 * What a test puts in place of the build's own Claude session, the same in both builds (`createRunner({ model })`).
 * `answer`: the answer to his line, piece by piece. `card`: the wrap's title and points.
 * @typedef {{
 *   answer(event: { talk: string, line: string, text: string }): AsyncIterable<string>,
 *   card(event: { talk: string }): Promise<{ title: string, points: string[] }>,
 * }} TalkModel
 */

export const TALK_EVENTS = Object.freeze(["talk.line", "talk.wrap", "talk.end"]);
export const TALK_BUILDS = Object.freeze(["fable", "opus"]);
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const POST_TIMEOUT_MS = 10_000;

/**
 * @param {import("../bridge.mjs").BridgeDeps} deps @param {TalkContext["brief"]} [brief]
 * @returns {TalkContext}
 */
function contextOf(deps, brief) {
  const headers = { authorization: `Bearer ${deps.token}`, "content-type": "application/json" };
  /** @param {string} path @param {unknown} body */
  const post = async (path, body) => {
    const res = await deps.fetch(`${deps.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => {});
    return res.status;
  };
  return {
    log: deps.log,
    ...(brief ? { brief } : {}),
    async reply(body) {
      const res = await deps.fetch(`${deps.origin}/api/bridge/talk/reply`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
      const refusal = res.status === 409 ? /** @type {any} */ (await res.json().catch(() => null)) : null;
      if (res.status !== 409) await res.body?.cancel().catch(() => {});
      return { status: res.status, ...(Number.isInteger(refusal?.expected) ? { expected: refusal.expected } : {}) };
    },
    card: (body) => post("/api/bridge/talk/card", body),
    async page(talk) {
      const res = await deps.fetch(`${deps.origin}/api/bridge/talk/${talk}`, { headers, redirect: "error", signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
      if (res.ok) return /** @type {any} */ (await res.json());
      await res.body?.cancel().catch(() => {});
      return null;
    },
  };
}

/** The builds whose runner answers. A stub answers nothing, and a line sent to one is never answered and never sent again. */
const BUILT = TALK_BUILDS.filter((build) => ({ fable, opus })[build].built);

/**
 * `built`: the builds the bridge says it runs, one feature each (`talk-fable`), joined as the features header joins
 * them. With none there is no feature, and the server stores his lines unsent.
 * `brief`: the brief's sources and cache; made from the bridge's deps at the first event when not given.
 * @param {{ runners?: Partial<Record<string, TalkRunner>>, built?: readonly string[], brief?: TalkContext["brief"] }} [options]
 */
export function createTalkFamily(options = {}) {
  /** @type {Partial<Record<string, TalkRunner>>} */
  const runners = options.runners ?? { fable: fable.createRunner(), opus: opus.createRunner() };
  const built = options.built ?? BUILT;
  /** @type {TalkContext["brief"]} */
  let brief = options.brief;
  return {
    family: "talk",
    events: TALK_EVENTS,
    ...(built.length ? { feature: built.map((build) => `talk-${build}`).join(",") } : {}),
    /**
     * @param {string} event
     * @param {unknown} raw
     * @param {ActionContext} ctx
     * @returns {Promise<ActionResult>}
     */
    async handle(event, raw, ctx) {
      const r = typeof raw === "object" && raw !== null ? /** @type {Record<string, unknown>} */ (raw) : {};
      const runner = typeof r.build === "string" && TALK_BUILDS.includes(r.build) ? runners[r.build] : undefined;
      const talk = typeof r.talk === "string" && ID.test(r.talk) ? r.talk : null;
      const line = typeof r.line === "string" && ID.test(r.line) ? r.line : null;
      if (!runner || !talk || (r.line !== undefined && !line)) {
        ctx.deps.log("drop", { event, reason: "bad-talk" });
        return "dropped";
      }
      brief ??= createBrief({ sources: bridgeSources({ origin: ctx.deps.origin, exec: ctx.deps.exec, fetch: ctx.deps.fetch }), log: ctx.deps.log });
      const talkCtx = contextOf(ctx.deps, brief);
      if (event === "talk.end") await runner.end({ talk }, talkCtx);
      else if (event === "talk.wrap") await runner.wrap({ talk, ...(line ? { line } : {}) }, talkCtx);
      else if (!line || typeof r.text !== "string" || !r.text.trim()) {
        ctx.deps.log("drop", { event, reason: "bad-talk-line" });
        return "dropped";
      } else await runner.line({ talk, line, text: r.text }, talkCtx);
      return "delivered";
    },
  };
}

export const talk = createTalkFamily();
