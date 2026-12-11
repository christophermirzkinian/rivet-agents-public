/**
 * Text that is a machine's, not a sentence for the owner: api.ts's own "Request failed (N)" for an answer with no
 * sentence in it, the server's catch-all, a malformed-request refusal, and raw internals such as `SQLITE_BUSY: database
 * is locked`, an errno, a snake_case code, a JavaScript error's name, markup, JSON or a stack.
 */
const MACHINE_TEXT = [
  /^Request failed \(\d+\)$/,
  /^internal error$/i,
  /^(invalid|bad|malformed)\b/i,
  // A code such as SQLITE_BUSY that leads the text or a clause; a sentence may still name a setting like CI_RUNNER.
  /(?:^|:\s*)[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/,
  // Any errno code (EIO, ENOENT, ENOSPC, EROFS …) or resolver code (EAI_AGAIN).
  /\bE(?:[A-Z]{3,}|IO|[A-Z]{2,}(?:_[A-Z]+)+)\b/,
  // A path into a home or system folder, a file URL's included. A "~/" path alone is not one: the Mac's own sentences
  // name a file to clear that way ("clears ~/.rivet/rng-alarm/STOP").
  /(?:^|[\s'"(=:]|file:\/\/)~?\/(?:Users|home|private|tmp|var|opt|etc|usr|Library|Volumes|Applications|System)\//,
  // A tool's quoted request line, as gh's stderr gives one: Post "https://api.github.com/graphql".
  /"https?:\/\//,
  // A command's exit, as the bridge's ExecError words it: "launchctl exit 5", "gh exit ? SIGKILL".
  /\b[\w.-]+ exit (?:-?\d+\b|\?|[A-Z][A-Z0-9_]*\b)/,
  // A JSON parser's own words: "Unexpected end of JSON input", "Unterminated string in JSON at position 8".
  /\b(?:Unexpected (?:end of|token|non-whitespace)|Unterminated string|Bad control character)\b|\bin JSON at position\b|\bis not valid JSON\b/,
  // A JavaScript error's message without its name: "Cannot read properties of undefined", "x is not a function".
  /\bCannot read propert(?:y|ies) of\b|\bis not a function\b|\bInvalid time value\b/,
  /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/,
  /\b\w*(?:Error|Exception)\b/,
  /[{}<>[\]\\`\n]/,
  /\bat \S+ \(/,
];

/** Whether `text` is a machine's (MACHINE_TEXT), not words for the owner. */
export const machineText = (text: string): boolean => MACHINE_TEXT.some((pattern) => pattern.test(text));

/**
 * The Mac's reason as the server keeps it in a note or a line: the reason, trimmed, when it is a sentence, or
 * `fallback` when it is missing or carries a raw error.
 */
export function macReason(reason: unknown, fallback: string): string {
  const words = typeof reason === "string" ? reason.trim() : "";
  return words && !machineText(words) ? words : fallback;
}

const RUN_FALLBACK: Readonly<Record<string, string>> = { green: "It passed.", missed: "It did not run.", skipped: "It was skipped." };

/**
 * A job run's line for the owner (a card, a note, the Scheduled page): the whole line when it is a sentence, else a
 * plain line for its result. Never a part of it: a line cut before its error can read green on a red run. A failure of
 * a job the server reads as money (its view's `money`, the card's quiet rule) says so. The fix chat still gets the line whole.
 */
export function ownerRunLine(run: { readonly line?: string | null; readonly result: string }, money = false): string {
  return macReason(run.line, RUN_FALLBACK[run.result] ?? (money ? "It failed, and it is about money." : "It failed."));
}
