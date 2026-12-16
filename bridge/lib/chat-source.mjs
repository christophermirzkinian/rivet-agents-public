import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatDir } from "./config.mjs";

// The chat runner (scripts/rivet-chat.mjs), the one way the bridge reaches a chat: every list, read, send, Pause and new
// chat shells out to its CLI, so a hung tmux never holds the bridge's loop. A chat is named by its name.

/** The runner's CLI in the same app folder as this file: the install copy or the checkout it runs from. */
export const CHAT_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "rivet-chat.mjs");

const LIST_TIMEOUT_MS = 15_000;
const SEND_TIMEOUT_MS = 35_000;
const START_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
/** Screen rows read to tell whether a typed line was submitted. */
const SUBMIT_READ_LINES = 40;
const SUBMIT_POLLS = 6;
const SUBMIT_POLL_MS = 500;
/** The poll after which a line still in the input gets one more Enter: a long line can swallow the first. */
const SUBMIT_ENTER_AT = 2;
/** Escape must arrive alone: text straight after it would read as an Alt key. */
const INTERRUPT_SETTLE_MS = 400;
/** scripts/chat-runner.mjs BOX_RULE_RE, held equal by bridge/test/rivet-chat.test.mjs. */
const RULE_RE = /^\s*(?:─{10,}|─{10,} [^─\s](?:[^─]*[^─\s])? ─+|─{1,3} [^─\s](?:[^─]*[^─\s])? ─{10,})\s*$/;
const PROMPT_RE = /^\s*[│|]?\s*[❯>]/;
const MENU_RE = /^\s*[│|]?\s*[❯>]\s*\d+\.\s/;
const CODEX_PROMPT_RE = /^›(\s|$)/;
const CODEX_MENU_RE = /^›\s*\d+\.\s/;
/** How much of a line's end the input is searched for: enough not to match by chance, short enough to fit a wrap. */
const NEEDLE_CHARS = 24;

/**
 * A runner row as a Terminal. `pending`: a chat that is not finished but has no running agent now. Nothing can type to
 * it, and it has not closed.
 * @param {unknown} raw one row of `rivet-chat ls --json`
 * @returns {import("./terminals.mjs").Terminal | null}
 */
export function runnerTerminal(raw) {
  const chat = /** @type {any} */ (raw);
  if (!chat || typeof chat.name !== "string" || !chat.name || typeof chat.provider !== "string") return null;
  const alive = chat.state === "alive";
  if (chat.status === "finished" && !alive) return null;
  const startedAt = Date.parse(chat.started);
  return {
    handle: chat.name,
    name: chat.name,
    ...(typeof chat.worktree === "string" ? { worktreePath: chat.worktree } : {}),
    ...(typeof chat.repo === "string" && chat.repo ? { repo: chat.repo } : {}),
    connected: alive,
    writable: alive,
    agentIdentity: chat.provider,
    pending: !alive,
    ...(typeof chat.lastOutputAt === "number" ? { lastOutputAt: chat.lastOutputAt } : {}),
    ...(typeof chat.title === "string" ? { title: chat.title } : {}),
    ...(typeof chat.branch === "string" ? { branch: `refs/heads/${chat.branch}` } : {}),
    ...(Number.isFinite(startedAt) ? { startedAt } : {}),
  };
}

/** @typedef {"submitted" | "in-input" | "unknown"} SubmitState */

/** The end of a line, as an input that holds it shows it. @param {string} line */
const needleOf = (line) => line.replace(/\s+/g, "").slice(-NEEDLE_CHARS);

/**
 * An input whose first row is a numbered choice: our own line only when the line starts with that row and the input
 * ends with it. Anything else is a menu drawn there, which an Enter would answer, so it is never "in-input", even when
 * a short line is part of a choice's text ("Yes", "No", "Quit").
 * @param {string} first the first row, its prompt removed @param {string} box the input, whitespace removed
 * @param {string} line @returns {SubmitState}
 */
function numberedState(first, box, line) {
  const head = first.replace(/\s+/g, "");
  return head && line.replace(/\s+/g, "").startsWith(head) && box.endsWith(needleOf(line)) ? "in-input" : "unknown";
}

/**
 * Claude's input box, which GitHub Copilot's CLI draws the same way (1.0.123): the rows between the last two full
 * width rules, the first starting with its prompt. "unknown" when there is no such box.
 * @param {string[]} screen @param {string} line @returns {SubmitState}
 */
function ruledBoxState(screen, line) {
  const rules = screen.flatMap((row, at) => (RULE_RE.test(row) ? [at] : []));
  if (rules.length < 2) return "unknown";
  const rows = screen.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]);
  // Two rules in the output are not the box, and a prompt below the last rule is a box still being drawn.
  if (!PROMPT_RE.test(rows[0] ?? "") || screen.slice(rules[rules.length - 1] + 1).some((row) => PROMPT_RE.test(row))) return "unknown";
  const box = rows.join("").replace(/\s+/g, "");
  if (box.includes("[Pastedtext")) return "in-input";
  if (MENU_RE.test(rows[0])) return numberedState(rows[0].replace(PROMPT_RE, ""), box, line);
  const needle = needleOf(line);
  return needle && box.includes(needle) ? "in-input" : "submitted";
}

/**
 * Codex's composer (0.162): no rules, a `›` at the row's start and the line's own wrap below it, then a blank row and
 * the footer. The lines a chat already took are drawn with the same `›` above it, so the composer is the last such
 * block, and only with a footer below it: a block at the screen's foot is history with the composer not drawn. A line
 * shorter than the needle is read only at the composer's end, as an empty one shows a placeholder it could be part of.
 * "unknown" when there is no composer.
 * @param {string[]} screen @param {string} line @returns {SubmitState}
 */
function codexComposerState(screen, line) {
  const top = screen.findLastIndex((row) => CODEX_PROMPT_RE.test(row));
  if (top < 0) return "unknown";
  const end = screen.findIndex((row, at) => at > top && row.trim() === "");
  if (end < 0 || !screen.slice(end).some((row) => row.trim() !== "")) return "unknown";
  const box = screen.slice(top, end).join("").replace(/^›/, "").replace(/\s+/g, "");
  if (box.includes("[PastedContent")) return "in-input";
  if (CODEX_MENU_RE.test(screen[top])) return numberedState(screen[top].replace(/^›/, ""), box, line);
  const needle = needleOf(line);
  const held = needle.length < NEEDLE_CHARS ? box.endsWith(needle) : box.includes(needle);
  return needle && held ? "in-input" : "submitted";
}

/** Each provider's read of its own input, by the provider names the runners list. */
const SUBMIT_READS = Object.freeze({ claude: ruledBoxState, copilot: ruledBoxState, codex: codexComposerState });

/** Whether a chat on `provider` has a screen this can read a submit from. @param {unknown} provider */
export const readsSubmit = (provider) => typeof provider === "string" && Object.hasOwn(SUBMIT_READS, provider);

/** The provider the rows name, or null when they name none or more than one: then nobody knows which screen it is. @param {any[]} rows */
const onlyProvider = (rows) => {
  const providers = new Set(rows.map((chat) => chat.provider));
  return providers.size === 1 ? [...providers][0] : null;
};

/**
 * Whether a typed line left the input, read from the chat's screen as its provider draws it. "unknown" for a screen
 * not understood or a provider with no read, so neither is ever counted as submitted.
 * @param {string[]} screen @param {string} line @param {string} [provider]
 * @returns {SubmitState}
 */
export function submitState(screen, line, provider = "claude") {
  return readsSubmit(provider) ? SUBMIT_READS[/** @type {keyof typeof SUBMIT_READS} */ (provider)](screen, line) : "unknown";
}

/**
 * The runner, through its CLI.
 * @param {{ exec: import("./config.mjs").Exec, nodeBin?: string, cli?: string, cwd?: string, env?: Record<string, string>,
 *   sleep?: (ms: number) => Promise<void> }} deps cwd: where a new chat runs, chatDir() unless given
 */
export function createChatRunner(deps) {
  const node = deps.nodeBin ?? process.execPath;
  const cli = deps.cli ?? CHAT_CLI;
  const sleep = deps.sleep ?? ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const run = (/** @type {string[]} */ args, /** @type {number} */ timeout, /** @type {string | undefined} */ input) =>
    deps.exec(node, [cli, ...args], { timeout, maxBuffer: 16 * 1024 * 1024, ...(deps.env ? { env: deps.env } : {}), ...(input === undefined ? {} : { input }) });
  const rows = async () => {
    const { stdout } = await run(["ls", "--json"], LIST_TIMEOUT_MS);
    const doc = JSON.parse(stdout);
    if (!Array.isArray(doc)) throw new Error("unexpected rivet-chat ls output");
    return doc;
  };

  /** @param {string} name @param {number} lines @returns {Promise<string[]>} */
  async function read(name, lines) {
    const { stdout } = await run(["read", name, "--lines", String(lines)], READ_TIMEOUT_MS);
    return stdout.replace(/\n$/, "").split("\n");
  }

  return {
    /** No registry is an empty list; a registry the runner cannot read is an error. */
    async list() {
      return (await rows()).flatMap((row) => runnerTerminal(row) ?? []);
    },
    read,
    /** @param {string} name */
    async interrupt(name) {
      await run(["interrupt", name], READ_TIMEOUT_MS);
      await sleep(INTERRUPT_SETTLE_MS);
    },
    /**
     * Starts a new chat named `name` with `prompt` as its first message, on stdin.
     * @param {string} name @param {string} prompt
     */
    async start(name, prompt) {
      // Read at each start: the folder can turn into a link while the bridge runs.
      await run(["new", name, "--cwd", deps.cwd ?? chatDir(), "--prompt-file", "-"], START_TIMEOUT_MS, prompt);
    },
    /**
     * Types one line and presses Enter: taken input counts as delivered and is never typed again. Only a screen that
     * moved and shows the line gone from the input confirms it: one unchanged since before the line went in is an agent
     * that has not read it. Each provider's screen is read its own way (submitState); a chat on any other, or one the
     * list cannot name, is typed to and left unconfirmed.
     * @param {string} name @param {string} line
     * @returns {Promise<{ confirmed: boolean, stages: string[] }>}
     */
    async send(name, line) {
      const provider = await rows()
        .then((doc) => onlyProvider(doc.filter((/** @type {any} */ chat) => chat?.name === name)))
        .catch(() => null);
      const reads = readsSubmit(provider);
      const before = reads ? await read(name, SUBMIT_READ_LINES).then((screen) => screen.join("\n")).catch(() => null) : null;
      // The line goes on stdin, never in the runner's arguments.
      await run(["send", name, "--text-file", "-"], SEND_TIMEOUT_MS, line);
      if (!reads) return { confirmed: false, stages: ["accepted"] };
      for (let poll = 0; poll < SUBMIT_POLLS; poll += 1) {
        await sleep(SUBMIT_POLL_MS);
        let screen;
        try {
          screen = await read(name, SUBMIT_READ_LINES);
        } catch {
          continue;
        }
        const state = submitState(screen, line, provider);
        if (state === "submitted" && before !== null && screen.join("\n") !== before) return { confirmed: true, stages: ["accepted", "submitted"] };
        if (state === "in-input" && poll === SUBMIT_ENTER_AT) await run(["send", name, "--text", ""], READ_TIMEOUT_MS).catch(() => {});
      }
      return { confirmed: false, stages: ["accepted"] };
    },
  };
}

/** @typedef {ReturnType<typeof createChatRunner>} ChatRunner */
