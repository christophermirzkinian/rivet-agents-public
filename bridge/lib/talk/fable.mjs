// The Fable build's talk runner (index.mjs has what a runner does and is handed). Not built yet.

/** @typedef {import("./index.mjs").TalkRunner} TalkRunner */
/** @typedef {import("./index.mjs").TalkModel} TalkModel */

/** True once this runner answers: the bridge says the build's feature to the server only then (index.mjs). */
export const built = false;

/**
 * @param {{ model?: TalkModel }} [seams] `model`: stands in for the build's own Claude session, for a test.
 * @returns {TalkRunner}
 */
export function createRunner(seams = {}) {
  void seams;
  return {
    async line(event, ctx) {
      ctx.log("talk-not-built", { build: "fable", event: "talk.line", talk: event.talk });
    },
    async wrap(event, ctx) {
      ctx.log("talk-not-built", { build: "fable", event: "talk.wrap", talk: event.talk });
    },
    async end(event, ctx) {
      ctx.log("talk-not-built", { build: "fable", event: "talk.end", talk: event.talk });
    },
  };
}
